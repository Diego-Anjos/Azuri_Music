import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { useNavigate } from 'react-router-dom'
import type { Models } from 'appwrite'
import {
  account,
  APPWRITE_DATABASE_ID,
  APPWRITE_PROFILES_TABLE_ID,
  cleanUsername,
  findProfileByUserId,
  findProfileByUsername,
  ID,
  MIN_AGE_ERROR_MESSAGE,
  Permission,
  Role,
  tablesDB,
  uploadProfileImage,
  validateMinimumAge,
  type AppwriteAccountType,
  type ProfileRow,
} from '../lib/appwrite'
import { syncFollowedArtistsFromRemote } from '../services/followedArtistsService'
import { syncLikedTracksFromRemote } from '../services/likedTracksService'
import { syncListeningHistoryFromRemote } from '../services/listeningHistory'
import {
  getUserLastPlayed,
  getUserLastPlayedLocal,
  lastPlayedHasPlayerControls,
  loadPlayerPreferences,
  playerPreferencesFromLastPlayed,
  restorePlayerPreferencesFromRemote,
  savePlayerPreferences,
  type UserLastPlayedState,
} from '../services/playbackStateService'
import {
  accountIntentToType,
  applyRemoteProfile,
  clearAuthenticatedSession,
  getUserProfile,
  updateUserProfile,
  type AccountIntent,
  type UserProfile,
  type UserProfileUpdate,
} from '../services/userProfileService'
import {
  applyPlayerPreferencesToStore,
  usePlayerStore,
} from '../store/usePlayerStore'

/** Restaura volume/mute/shuffle/repeat a partir de account.prefs ou localStorage. */
function restorePlayerPreferencesForUser(
  userId: string,
  accountPrefs: Models.Preferences | null | undefined,
) {
  const remoteRaw =
    accountPrefs &&
    typeof accountPrefs === 'object' &&
    'azuriPlayerPrefs' in accountPrefs
      ? (accountPrefs as Record<string, unknown>).azuriPlayerPrefs
      : null

  const fromRemote = restorePlayerPreferencesFromRemote(remoteRaw, userId)
  if (fromRemote) {
    applyPlayerPreferencesToStore(fromRemote)
    return
  }

  // Sem prefs remotas: hidrata do local do usuário (ou global).
  const local = loadPlayerPreferences(userId)
  applyPlayerPreferencesToStore(local)
}

export type RegisterAccountInput = {
  firstName: string
  lastName: string
  handle: string
  email: string
  password: string
  birthDate: string
  cpf: string
  favoriteGenres: string[]
  accountIntent: AccountIntent
  bio?: string
  location?: string
  avatarFile?: File | null
  bannerFile?: File | null
}

export type UpdateProfileInput = UserProfileUpdate & {
  avatarFile?: File | null
  bannerFile?: File | null
}

type AuthContextValue = {
  user: Models.User<Models.Preferences> | null
  profile: UserProfile
  /** true só com sessão válida + perfil remoto carregado. */
  isAuthenticated: boolean
  /**
   * Boot inicial da sessão (account.get). Nunca muda durante login/register
   * do formulário — o submit usa estado local no AuthModal.
   */
  isInitializing: boolean
  /** @deprecated Preferir `isInitializing` — alias do boot de autenticação. */
  isLoading: boolean
  /** Alias explícito do boot de autenticação (= isInitializing). */
  isLoadingAuth: boolean
  login: (email: string, password: string) => Promise<void>
  logout: () => Promise<void>
  register: (input: RegisterAccountInput) => Promise<void>
  updateProfile: (input: UpdateProfileInput) => Promise<UserProfile>
  refreshSession: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

const PROFILE_MISSING_ERROR =
  'Não encontramos seu perfil Azuri. Complete o cadastro ou contate o suporte.'

/** Aplica shuffle/repeat/volume/mute de user_last_played (?? preserva 0/false). */
function applyLastPlayedControls(state: UserLastPlayedState | null | undefined) {
  if (!lastPlayedHasPlayerControls(state)) return
  const current = usePlayerStore.getState()
  const currentRepeat =
    current.repeatMode === 'all' || current.repeatMode === 'one'
      ? current.repeatMode
      : 'off'
  const prefs = playerPreferencesFromLastPlayed(state, {
    volume: current.volume,
    isMuted: current.isMuted,
    shuffle: current.shuffle,
    repeat: currentRepeat,
  })
  applyPlayerPreferencesToStore(prefs)
}

/** Hidrata o player com a última faixa + controles (local instantâneo + sync Appwrite). */
function restoreLastPlayedForUser(userId: string) {
  const local = getUserLastPlayedLocal(userId)
  applyLastPlayedControls(local)
  if (local?.track && local.track.id !== 'none') {
    void usePlayerStore
      .getState()
      .restoreLastPlayed(local.track, local.progressSeconds)
  }

  void getUserLastPlayed(userId)
    .then((remote) => {
      applyLastPlayedControls(remote)
      if (!remote?.track || remote.track.id === 'none') return
      const state = usePlayerStore.getState()
      if (state.isPlaying) return
      if (state.currentTrack && state.currentTrack.id !== remote.track.id) {
        return
      }
      void state.restoreLastPlayed(remote.track, remote.progressSeconds)
    })
    .catch(() => {
      // local já aplicado; remoto opcional
    })
}

function mapRowToLocal(row: ProfileRow, fallbackEmail = ''): UserProfile {
  return applyRemoteProfile({
    userId: row.user_id || row.$id,
    firstName: row.first_name ?? '',
    lastName: row.last_name ?? '',
    username: row.username ?? '',
    email: row.email || fallbackEmail,
    birthDate: row.birth_date ?? '',
    cpf: row.cpf ?? '',
    favoriteGenres: Array.isArray(row.favorite_genres)
      ? row.favorite_genres
      : [],
    accountType: row.account_type,
    bio: row.bio ?? '',
    location: row.location ?? '',
    avatarUrl: row.avatar_url ?? '',
    bannerUrl: row.banner_url ?? '',
    acceptedTerms: true,
  })
}

async function clearCurrentSessionQuietly() {
  try {
    await account.deleteSession('current')
  } catch {
    // Sem sessão residual — ok.
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  const [user, setUser] = useState<Models.User<Models.Preferences> | null>(
    null,
  )
  // Nunca hidrata "autenticado" a partir de localStorage / mock local.
  const [profile, setProfile] = useState<UserProfile>(() =>
    clearAuthenticatedSession(),
  )
  const [hasRemoteProfile, setHasRemoteProfile] = useState(false)
  /** Apenas boot inicial / refreshSession explícito — nunca login/register. */
  const [isInitializing, setIsInitializing] = useState(true)

  const hydrateFromSession = useCallback(async () => {
    try {
      const current = await account.get()
      const row = await findProfileByUserId(current.$id)

      if (!row) {
        await clearCurrentSessionQuietly()
        setUser(null)
        setHasRemoteProfile(false)
        setProfile(clearAuthenticatedSession())
        return
      }

      const localProfile = mapRowToLocal(row, current.email)
      setUser(current)
      setHasRemoteProfile(true)
      setProfile(localProfile)

      // Preferências do player (volume/mute/shuffle/repeat)
      restorePlayerPreferencesForUser(current.$id, current.prefs)

      // Cache local + sync Appwrite (histórico + curtidas + artistas + última faixa)
      void syncListeningHistoryFromRemote(current.$id)
      void syncLikedTracksFromRemote(current.$id)
      void syncFollowedArtistsFromRemote(current.$id)
      restoreLastPlayedForUser(current.$id)
    } catch {
      setUser(null)
      setHasRemoteProfile(false)
      setProfile(clearAuthenticatedSession())
    }
  }, [])

  const refreshSession = useCallback(async () => {
    setIsInitializing(true)
    try {
      await hydrateFromSession()
    } finally {
      setIsInitializing(false)
    }
  }, [hydrateFromSession])

  /** Boot inicial (F5 / montagem): mínimo ~1000ms — não usado em login/register. */
  useEffect(() => {
    let cancelled = false
    const BOOT_MIN_MS = 1000
    const startedAt = Date.now()

    void (async () => {
      try {
        await hydrateFromSession()
      } finally {
        const remaining = Math.max(0, BOOT_MIN_MS - (Date.now() - startedAt))
        if (remaining > 0) {
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, remaining)
          })
        }
        if (!cancelled) setIsInitializing(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [hydrateFromSession])

  const login = useCallback(
    async (email: string, password: string) => {
      const normalizedEmail = email.trim().toLowerCase()

      // Não toca isInitializing — o AuthModal usa isSubmitting local.
      // Encerra sessão residual antes de criar a nova.
      await clearCurrentSessionQuietly()

      await account.createEmailPasswordSession(normalizedEmail, password)

      const current = await account.get()
      const row = await findProfileByUserId(current.$id)

      if (!row) {
        await clearCurrentSessionQuietly()
        setUser(null)
        setHasRemoteProfile(false)
        setProfile(clearAuthenticatedSession())
        throw new Error(PROFILE_MISSING_ERROR)
      }

      setUser(current)
      setHasRemoteProfile(true)
      setProfile(mapRowToLocal(row, current.email))
      restorePlayerPreferencesForUser(current.$id, current.prefs)
      void syncListeningHistoryFromRemote(current.$id)
      void syncLikedTracksFromRemote(current.$id)
      void syncFollowedArtistsFromRemote(current.$id)
      restoreLastPlayedForUser(current.$id)
      navigate('/home', { replace: true })
    },
    [navigate],
  )

  const logout = useCallback(async () => {
    // Preserva azuri_player_prefs_global (nunca localStorage.clear()).
    const state = usePlayerStore.getState()
    savePlayerPreferences({
      volume: state.volume,
      isMuted: state.isMuted,
      shuffle: state.shuffle,
      repeat: state.repeatMode,
    })

    await clearCurrentSessionQuietly()
    setUser(null)
    setHasRemoteProfile(false)
    // clearAuthenticatedSession só reescreve o perfil guest — não apaga prefs do player.
    setProfile(clearAuthenticatedSession())
    usePlayerStore.getState().stopPlayback()
    navigate('/', { replace: true })
  }, [navigate])

  const register = useCallback(async (input: RegisterAccountInput) => {
    // Não toca isInitializing — submit fica no AuthModal (isSubmitting).
    const email = input.email.trim().toLowerCase()
    const firstName = input.firstName.trim()
    const lastName = input.lastName.trim()
    const username = cleanUsername(input.handle)
    const cpf = input.cpf.replace(/\D/g, '')
    const accountType: AppwriteAccountType = accountIntentToType(
      input.accountIntent,
    )
    const fullName = `${firstName} ${lastName}`.trim()

    // Trava server-side no cliente: impede account.create / profiles abaixo da idade mínima.
    const ageCheck = validateMinimumAge(input.birthDate)
    if (!ageCheck.valid) {
      throw new Error(MIN_AGE_ERROR_MESSAGE)
    }

    await clearCurrentSessionQuietly()

    const created = await account.create(
      ID.unique(),
      email,
      input.password,
      fullName,
    )

    await account.createEmailPasswordSession(email, input.password)

    let avatarUrl = ''
    let bannerUrl = ''

    if (input.avatarFile) {
      avatarUrl = await uploadProfileImage(
        input.avatarFile,
        created.$id,
        'avatar',
      )
    }
    if (input.bannerFile) {
      bannerUrl = await uploadProfileImage(
        input.bannerFile,
        created.$id,
        'banner',
      )
    }

    const permissions = [
      Permission.read(Role.any()),
      Permission.update(Role.user(created.$id)),
      Permission.delete(Role.user(created.$id)),
    ]

    await tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: APPWRITE_PROFILES_TABLE_ID,
      rowId: created.$id,
      data: {
        user_id: created.$id,
        first_name: firstName,
        last_name: lastName,
        username,
        email,
        birth_date: input.birthDate,
        cpf,
        favorite_genres: input.favoriteGenres,
        account_type: accountType,
        bio: input.bio?.trim() ?? '',
        location: input.location?.trim() ?? '',
        avatar_url: avatarUrl,
        banner_url: bannerUrl,
        onboarding_completed: true,
      },
      permissions,
    })

    const row = await findProfileByUserId(created.$id)
    if (!row) {
      await clearCurrentSessionQuietly()
      setUser(null)
      setHasRemoteProfile(false)
      setProfile(clearAuthenticatedSession())
      throw new Error(PROFILE_MISSING_ERROR)
    }

    setUser(created)
    setHasRemoteProfile(true)
    setProfile(mapRowToLocal(row, email))
    // Conta nova: espelha prefs atuais (global) na chave do usuário + Appwrite.
    restorePlayerPreferencesForUser(created.$id, null)
    void syncListeningHistoryFromRemote(created.$id)
    void syncLikedTracksFromRemote(created.$id)
    void syncFollowedArtistsFromRemote(created.$id)
    navigate('/home', { replace: true })
  }, [navigate])

  const updateProfileRemote = useCallback(
    async (input: UpdateProfileInput) => {
      const currentUser = user ?? (await account.get())
      const current = getUserProfile()

      const nextFirstName =
        input.firstName?.trim() ||
        (input.name ? input.name.trim().split(/\s+/)[0] : '') ||
        current.firstName
      const nextLastName =
        input.lastName?.trim() ||
        (input.name
          ? input.name.trim().split(/\s+/).slice(1).join(' ')
          : '') ||
        current.lastName
      const nextHandle = input.handle ?? current.handle
      const username = cleanUsername(nextHandle).toLowerCase()
      const currentUsername = cleanUsername(current.handle).toLowerCase()

      if (!username || username.length < 3) {
        throw new Error('O @username precisa ter pelo menos 3 caracteres')
      }

      // Valida disponibilidade do handle se foi alterado
      if (username !== currentUsername) {
        const existing = await findProfileByUsername(username)
        if (
          existing &&
          existing.user_id !== currentUser.$id &&
          existing.$id !== currentUser.$id
        ) {
          throw new Error('Este @username já está em uso. Escolha outro.')
        }
      }

      let avatarUrl = input.avatarUrl ?? current.avatarUrl
      let bannerUrl = input.bannerUrl ?? current.bannerUrl

      if (input.avatarFile) {
        avatarUrl = await uploadProfileImage(
          input.avatarFile,
          currentUser.$id,
          'avatar',
        )
      }
      if (input.bannerFile) {
        bannerUrl = await uploadProfileImage(
          input.bannerFile,
          currentUser.$id,
          'banner',
        )
      }

      const accountType: AppwriteAccountType =
        input.accountType ??
        (input.accountIntent
          ? accountIntentToType(input.accountIntent)
          : current.accountType)

      const bio = input.bio !== undefined ? input.bio.trim() : current.bio
      const location =
        input.location !== undefined ? input.location.trim() : current.location

      await tablesDB.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: APPWRITE_PROFILES_TABLE_ID,
        rowId: currentUser.$id,
        data: {
          first_name: nextFirstName,
          last_name: nextLastName,
          username,
          bio,
          location,
          avatar_url: avatarUrl,
          banner_url: bannerUrl,
          account_type: accountType,
          ...(input.favoriteGenres
            ? { favorite_genres: input.favoriteGenres }
            : {}),
        },
      })

      const fullName = `${nextFirstName} ${nextLastName}`.trim()
      if (
        (input.name || input.firstName || input.lastName) &&
        fullName &&
        fullName !== currentUser.name
      ) {
        try {
          await account.updateName(fullName)
        } catch {
          try {
            await account.updateName({ name: fullName })
          } catch {
            // Nome no Auth é best-effort.
          }
        }
      }

      const next = applyRemoteProfile({
        userId: currentUser.$id,
        firstName: nextFirstName,
        lastName: nextLastName,
        username,
        email: current.email || currentUser.email,
        birthDate: current.birthDate,
        cpf: current.cpf,
        favoriteGenres: input.favoriteGenres ?? current.favoriteGenres,
        accountType,
        bio,
        location,
        avatarUrl,
        bannerUrl,
        acceptedTerms: current.acceptedTerms,
        createdAt: current.createdAt,
      })

      setUser((prev) =>
        prev
          ? {
              ...prev,
              name: fullName || prev.name,
            }
          : prev,
      )
      setHasRemoteProfile(true)
      setProfile(next)
      return next
    },
    [user],
  )

  const isAuthenticated = Boolean(user) && hasRemoteProfile

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      profile,
      isAuthenticated,
      isInitializing,
      isLoading: isInitializing,
      isLoadingAuth: isInitializing,
      login,
      logout,
      register,
      updateProfile: updateProfileRemote,
      refreshSession,
    }),
    [
      user,
      profile,
      isAuthenticated,
      isInitializing,
      login,
      logout,
      register,
      updateProfileRemote,
      refreshSession,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) {
    throw new Error('useAuth deve ser usado dentro de AuthProvider')
  }
  return ctx
}

/** Atualização local otimista — preferir useAuth().updateProfile. */
export { updateUserProfile }
