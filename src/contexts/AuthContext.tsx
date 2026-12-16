import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useLocation, useNavigate, type NavigateFunction } from 'react-router-dom'
import type { Models } from 'appwrite'
import type { AuthMode } from '../components/AuthModal'
import {
  account,
  APPWRITE_DATABASE_ID,
  APPWRITE_PROFILES_TABLE_ID,
  cleanUsername,
  clearAppwriteSessionCache,
  findProfileByUserId,
  findProfileByUsername,
  getAppwriteErrorMessage,
  getCurrentAccount,
  ID,
  MIN_AGE_ERROR_MESSAGE,
  Permission,
  Role,
  setCachedAccount,
  setCachedProfileRow,
  tablesDB,
  uploadProfileBanner,
  uploadProfileImage,
  validateMinimumAge,
  type AppwriteAccountType,
  type ProfileRow,
} from '../lib/appwrite'
import { resolveBannerUrlForNewProfile } from '../services/profileService'
import { syncFollowedArtistsFromRemote } from '../services/followedArtistsService'
import { syncLikedTracksFromRemote } from '../services/likedTracksService'
import { syncPlaylistsFromRemote } from '../services/playlistsService'
import {
  LISTENING_HISTORY_KEY_PREFIX,
  syncListeningHistoryFromRemote,
} from '../services/listeningHistory'
import {
  LAST_PLAYED_STORAGE_PREFIX,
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
  USER_SETTINGS_GLOBAL_KEY,
  USER_SETTINGS_STORAGE_PREFIX,
  loadUserSettings,
} from '../services/userSettingsService'
import { resetAudioSettings } from '../services/audioSettingsService'
import { clearUserReleasesMirror } from '../services/creatorService'
import {
  LIKED_TRACKS_KEY_PREFIX,
  RECENT_PLAYS_KEY,
  RECENT_PLAYS_KEY_PREFIX,
  notifyLibraryAccountChanged,
} from '../services/libraryStorage'
import { invalidateFollowedArtistsNewReleasesCache } from '../services/spotify'
import {
  getPasswordError,
  normalizeEmail,
  RATE_LIMIT_MESSAGE,
  safeInternalPath,
} from '../utils/authSecurity'
import { STREAM_API_URL } from '../lib/apiConfig'
import { fetchWithColdStartRetry } from '../lib/apiFetch'
import { resetListeningSession } from '../services/listeningHistoryService'
import { clearHomeRecommendationsCache } from '../services/recommendationService'
import {
  accountIntentToType,
  applyRemoteProfile,
  clearAuthenticatedSession,
  createGuestProfile,
  getUserProfile,
  updateUserProfile,
  type AccountIntent,
  type UserProfile,
  type UserProfileUpdate,
} from '../services/userProfileService'
import {
  applyPlayerPreferencesToStore,
  clearPlaybackHistory,
  usePlayerStore,
} from '../store/usePlayerStore'

/**
 * Navigate fora do ciclo AuthProvider ↔ Router.
 * AuthProvider fica acima do BrowserRouter; o binder registra o navigate.
 */
let authNavigate: NavigateFunction | null = null

export function AuthNavigateBinder() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const ctx = useContext(AuthContext)
  const isSigningOut = ctx?.isSigningOut ?? false
  const finishSignOut = ctx?.finishSignOut

  useEffect(() => {
    authNavigate = navigate
    return () => {
      if (authNavigate === navigate) authNavigate = null
    }
  }, [navigate])

  // O flag só cai depois que a rota pública já foi commitada, para que
  // RequireAuth nunca veja "deslogado + não saindo" durante o redirect.
  useEffect(() => {
    if (isSigningOut && pathname === '/') finishSignOut?.()
  }, [isSigningOut, pathname, finishSignOut])

  return null
}

function navigateAuth(to: string, options?: { replace?: boolean }) {
  const target = safeInternalPath(to, '/')
  if (authNavigate) {
    authNavigate(target, options)
    return
  }
  if (typeof window !== 'undefined') {
    window.location.assign(target)
  }
}

/** Remove do localStorage os espelhos privados que o Appwrite reidrata no próximo login. */
function clearPrivateUserStorage(userId: string | null | undefined) {
  const id = userId?.trim()
  const keys = ['azuri_listening_history', RECENT_PLAYS_KEY]
  if (id) {
    keys.push(
      `${LISTENING_HISTORY_KEY_PREFIX}${id}`,
      `${LIKED_TRACKS_KEY_PREFIX}${id}`,
      `${RECENT_PLAYS_KEY_PREFIX}${id}`,
      `${LAST_PLAYED_STORAGE_PREFIX}${id}`,
      `${USER_SETTINGS_STORAGE_PREFIX}${id}`,
    )
  }
  for (const key of keys) {
    try {
      localStorage.removeItem(key)
    } catch {
      // private mode / quota
    }
  }
  invalidateFollowedArtistsNewReleasesCache()
}

/**
 * Zera tudo que é da conta anterior e vive fora do React: "anterior" do player,
 * sessão de escuta, caches da Home, espelho de lançamentos e EQ/qualidade.
 * Preferências de volume/mute (azuri_player_prefs_global) são preservadas.
 */
function resetUserScopedState() {
  clearPlaybackHistory()
  resetListeningSession()
  clearHomeRecommendationsCache()
  clearUserReleasesMirror()
  try {
    localStorage.removeItem(USER_SETTINGS_GLOBAL_KEY)
  } catch {
    // ignore
  }
  resetAudioSettings()
  notifyLibraryAccountChanged()
}

function quietSync(task: Promise<unknown> | void) {
  if (!task || typeof (task as Promise<unknown>).then !== 'function') return
  void (task as Promise<unknown>).catch(() => {
    // Sync remoto é best-effort (CORS / offline não bloqueia boot).
  })
}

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
  /** `redirectTo` só é aceito se for um caminho interno (anti open-redirect). */
  login: (
    identifier: string,
    password: string,
    options?: { redirectTo?: string },
  ) => Promise<void>
  logout: () => Promise<void>
  /** Exclui dados + conta Appwrite, limpa sessão local e redireciona. */
  deleteAccount: () => Promise<void>
  register: (input: RegisterAccountInput) => Promise<void>
  updateProfile: (input: UpdateProfileInput) => Promise<UserProfile>
  refreshSession: () => Promise<void>
  /** Modal Entrar / Criar conta — só abre por ação explícita do usuário. */
  authModalOpen: boolean
  authModalMode: AuthMode
  openAuthModal: (mode?: AuthMode) => void
  setAuthModalOpen: (open: boolean) => void
  setAuthModalMode: (mode: AuthMode) => void
  /** true entre o clique em Sair e a chegada em `/` — rotas privadas redirecionam sem modal. */
  isSigningOut: boolean
  finishSignOut: () => void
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

/** Fail-safe global do splash — nunca fica preso em "Sincronizando Núcleo Azuri...". */
export const AUTH_BOOT_FAILSAFE_MS = 4000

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

/** Perfil em memória quando Auth existe mas profiles falhou / ainda não existe. */
function createFallbackProfileFromAccount(
  current: Models.User<Models.Preferences>,
): UserProfile {
  const fullName = String(current.name ?? '').trim()
  const parts = fullName.split(/\s+/).filter(Boolean)
  const firstName = parts[0] || 'Usuário'
  const lastName = parts.slice(1).join(' ')
  const handleBase = (current.email?.split('@')[0] || current.$id.slice(0, 8))
    .toLowerCase()
    .replace(/[^a-z0-9._]/g, '')
    .slice(0, 30)

  return applyRemoteProfile({
    userId: current.$id,
    firstName,
    lastName,
    username: handleBase || `user${current.$id.slice(0, 6)}`,
    email: current.email || '',
    birthDate: '',
    cpf: '',
    favoriteGenres: [],
    accountType: 'listener',
    bio: '',
    location: '',
    avatarUrl: '',
    bannerUrl: '',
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

/** E-mail estrito: nicknames como "@think._.mind" começam com "@" e não passam aqui. */
const LOGIN_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const LOGIN_NICK_INVALID_ERROR = 'E-mail, @nick ou senha inválidos.'

function loginAuthError(message: string, status: number): Error {
  const error = new Error(message) as Error & { status: number; code: number }
  error.status = status
  error.code = status
  return error
}

async function loginWithNickSession(identifier: string, password: string) {
  let response: Response
  try {
    response = await fetchWithColdStartRetry(
      `${STREAM_API_URL}/api/auth/login-nick`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, password }),
      },
    )
  } catch {
    throw new Error('Não foi possível conectar ao servidor do Azuri Music')
  }

  const payload = (await response.json().catch(() => null)) as
    | { userId?: unknown; secret?: unknown; error?: unknown }
    | null

  if (response.status === 401) {
    const message =
      typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : LOGIN_NICK_INVALID_ERROR
    throw loginAuthError(message, 401)
  }
  if (response.status === 429) {
    throw loginAuthError(RATE_LIMIT_MESSAGE, 429)
  }
  if (!response.ok) {
    throw new Error('Não foi possível concluir o login. Tente novamente.')
  }

  const userId =
    typeof payload?.userId === 'string' ? payload.userId.trim() : ''
  const secret =
    typeof payload?.secret === 'string' ? payload.secret.trim() : ''
  if (!userId || !secret) {
    throw new Error('Não foi possível validar a sessão. Tente novamente.')
  }

  await account.createSession({ userId, secret })
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(`[Azuri] Timeout ${ms}ms: ${label}`))
    }, ms)
    promise.then(
      (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        window.clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<Models.User<Models.Preferences> | null>(
    null,
  )
  // Snapshot guest sem write/emit — evita side-effects antes do Provider montar.
  const [profile, setProfile] = useState<UserProfile>(createGuestProfile)
  const [hasRemoteProfile, setHasRemoteProfile] = useState(false)
  /** Apenas boot inicial / refreshSession explícito — nunca login/register. */
  const [isInitializing, setIsInitializing] = useState(true)
  const [authModalOpen, setAuthModalOpen] = useState(false)
  const [authModalMode, setAuthModalMode] = useState<AuthMode>('login')
  const [isSigningOut, setIsSigningOut] = useState(false)

  const openAuthModal = useCallback((mode: AuthMode = 'login') => {
    setAuthModalMode(mode)
    setAuthModalOpen(true)
  }, [])

  const finishSignOut = useCallback(() => {
    setIsSigningOut(false)
  }, [])

  const hydrateFromSession = useCallback(async (options?: { force?: boolean }) => {
    try {
      let current: Models.User<Models.Preferences> | null
      try {
        current = await withTimeout(
          getCurrentAccount({ force: options?.force }),
          AUTH_BOOT_FAILSAFE_MS,
          'account.get',
        )
      } catch {
        // Sem sessão, 401, timeout, CORS → visitante (não trava a UI).
        clearAppwriteSessionCache()
        setUser(null)
        setHasRemoteProfile(false)
        setProfile(clearAuthenticatedSession())
        return
      }

      if (!current) {
        setUser(null)
        setHasRemoteProfile(false)
        setProfile(clearAuthenticatedSession())
        return
      }

      let row: ProfileRow | null = null
      try {
        row = await withTimeout(
          findProfileByUserId(current.$id, { force: options?.force }),
          AUTH_BOOT_FAILSAFE_MS,
          'findProfileByUserId',
        )
      } catch {
        // Rede/CORS/timeout no profiles → fallback em memória, não bloqueia.
        row = null
      }

      if (!row) {
        const fallback = createFallbackProfileFromAccount(current)
        setUser(current)
        setHasRemoteProfile(true)
        setProfile(fallback)
        restorePlayerPreferencesForUser(current.$id, current.prefs)
        quietSync(syncListeningHistoryFromRemote(current.$id))
        quietSync(syncLikedTracksFromRemote(current.$id))
        quietSync(syncFollowedArtistsFromRemote(current.$id))
        quietSync(syncPlaylistsFromRemote(current.$id))
        quietSync(loadUserSettings(current.$id))
        restoreLastPlayedForUser(current.$id)
        return
      }

      const localProfile = mapRowToLocal(row, current.email)
      setUser(current)
      setHasRemoteProfile(true)
      setProfile(localProfile)

      // Preferências do player (volume/mute/shuffle/repeat)
      restorePlayerPreferencesForUser(current.$id, current.prefs)

      // Cache local + sync Appwrite (best-effort; nunca bloqueia o splash)
      quietSync(syncListeningHistoryFromRemote(current.$id))
      quietSync(syncLikedTracksFromRemote(current.$id))
      quietSync(syncFollowedArtistsFromRemote(current.$id))
      quietSync(syncPlaylistsFromRemote(current.$id))
      quietSync(loadUserSettings(current.$id))
      restoreLastPlayedForUser(current.$id)
    } catch {
      clearAppwriteSessionCache()
      setUser(null)
      setHasRemoteProfile(false)
      setProfile(clearAuthenticatedSession())
    }
  }, [])

  const refreshSession = useCallback(async () => {
    setIsInitializing(true)
    try {
      // Revalidação explícita — bypass do singleton de sessão/perfil.
      clearAppwriteSessionCache()
      await hydrateFromSession({ force: true })
    } finally {
      setIsInitializing(false)
    }
  }, [hydrateFromSession])

  /**
   * Boot inicial — compatível com React StrictMode:
   * sem early-return por ref; sempre setIsInitializing(false) no finally
   * se o efeito ainda estiver ativo; fail-safe de 4s garante abertura da UI.
   */
  useEffect(() => {
    let mounted = true
    const failSafeId = window.setTimeout(() => {
      if (mounted) setIsInitializing(false)
    }, AUTH_BOOT_FAILSAFE_MS)

    void (async () => {
      try {
        await hydrateFromSession()
      } catch {
        if (!mounted) return
        setUser(null)
        setHasRemoteProfile(false)
        setProfile(clearAuthenticatedSession())
      } finally {
        window.clearTimeout(failSafeId)
        if (mounted) setIsInitializing(false)
      }
    })()

    return () => {
      mounted = false
      window.clearTimeout(failSafeId)
    }
  }, [hydrateFromSession])

  /** Um login/cadastro/logout por vez — evita sessões duplicadas por clique duplo. */
  const authActionRef = useRef<Promise<void> | null>(null)

  const runExclusiveAuthAction = useCallback(
    (action: () => Promise<void>): Promise<void> => {
      if (authActionRef.current) return authActionRef.current
      const run = action().finally(() => {
        if (authActionRef.current === run) authActionRef.current = null
      })
      authActionRef.current = run
      return run
    },
    [],
  )

  const login = useCallback(
    (identifier: string, password: string, options?: { redirectTo?: string }) =>
      runExclusiveAuthAction(async () => {
        const trimmedIdentifier = String(identifier ?? '').trim()
        if (!trimmedIdentifier) throw new Error('Informe seu e-mail ou @nick')
        const passwordError = getPasswordError(password)
        if (passwordError) throw new Error(passwordError)

        // Não toca isInitializing — o AuthModal usa isSubmitting local.
        // Encerra sessão residual antes de criar a nova.
        await clearCurrentSessionQuietly()
        resetUserScopedState()

        if (LOGIN_EMAIL_RE.test(trimmedIdentifier)) {
          await account.createEmailPasswordSession(
            normalizeEmail(trimmedIdentifier),
            password,
          )
        } else {
          await loginWithNickSession(trimmedIdentifier, password)
        }

        clearAppwriteSessionCache()
        const current = await getCurrentAccount({ force: true })
        if (!current) {
          setUser(null)
          setHasRemoteProfile(false)
          setProfile(clearAuthenticatedSession())
          throw new Error('Não foi possível validar a sessão. Tente novamente.')
        }
        const row = await findProfileByUserId(current.$id, { force: true })

        if (!row) {
          await clearCurrentSessionQuietly()
          clearAppwriteSessionCache()
          setUser(null)
          setHasRemoteProfile(false)
          setProfile(clearAuthenticatedSession())
          throw new Error(PROFILE_MISSING_ERROR)
        }

        setCachedAccount(current)
        setCachedProfileRow(current.$id, row)
        setUser(current)
        setHasRemoteProfile(true)
        setProfile(mapRowToLocal(row, current.email))
        restorePlayerPreferencesForUser(current.$id, current.prefs)
        quietSync(syncListeningHistoryFromRemote(current.$id))
        quietSync(syncLikedTracksFromRemote(current.$id))
        quietSync(syncFollowedArtistsFromRemote(current.$id))
        quietSync(syncPlaylistsFromRemote(current.$id))
        quietSync(loadUserSettings(current.$id))
        restoreLastPlayedForUser(current.$id)
        setAuthModalOpen(false)
        navigateAuth(safeInternalPath(options?.redirectTo, '/home'), {
          replace: true,
        })
      }),
    [runExclusiveAuthAction],
  )

  const logout = useCallback(
    () =>
      runExclusiveAuthAction(async () => {
        const leavingUserId = user?.$id || getUserProfile().userId || null
        setIsSigningOut(true)
        setAuthModalOpen(false)

        // Preserva azuri_player_prefs_global (nunca localStorage.clear()).
        const state = usePlayerStore.getState()
        savePlayerPreferences({
          volume: state.volume,
          isMuted: state.isMuted,
          shuffle: state.shuffle,
          repeat: state.repeatMode,
        })

        try {
          await account.deleteSession('current')
        } catch (error) {
          console.warn('[Azuri] account.deleteSession falhou:', error)
        }

        clearAppwriteSessionCache()
        setAuthModalOpen(false)
        setUser(null)
        setHasRemoteProfile(false)
        // stopPlayback ainda persiste a última faixa na conta que está saindo.
        usePlayerStore.getState().stopPlayback()
        // clearAuthenticatedSession só reescreve o perfil guest — não apaga prefs do player.
        setProfile(clearAuthenticatedSession())
        clearPrivateUserStorage(leavingUserId)
        resetUserScopedState()
        navigateAuth('/', { replace: true })
      }),
    [runExclusiveAuthAction, user],
  )

  const deleteAccount = useCallback(async () => {
    const userId = user?.$id?.trim()
    if (!userId) {
      throw new Error('Nenhuma sessão ativa para excluir a conta.')
    }

    // Import dinâmico evita ciclo AuthContext ↔ accountService no boot.
    const { deleteAccountCompletely } = await import('../services/accountService')
    await deleteAccountCompletely(userId)

    clearAppwriteSessionCache()
    setIsSigningOut(true)
    setAuthModalOpen(false)
    setUser(null)
    setHasRemoteProfile(false)
    usePlayerStore.getState().stopPlayback()
    setProfile(clearAuthenticatedSession())
    clearPrivateUserStorage(userId)
    resetUserScopedState()
    navigateAuth('/', { replace: true })
  }, [user])

  const register = useCallback(
    (input: RegisterAccountInput) =>
      runExclusiveAuthAction(async () => {
        // Não toca isInitializing — submit fica no AuthModal (isSubmitting).
        const email = normalizeEmail(input.email)
        if (!email) throw new Error('Informe seu e-mail')
        const passwordError = getPasswordError(input.password)
        if (passwordError) throw new Error(passwordError)
        const firstName = input.firstName.trim()
        const lastName = input.lastName.trim()
        const username = cleanUsername(input.handle)
        const cpf = input.cpf.replace(/\D/g, '')
        const accountType: AppwriteAccountType = accountIntentToType(
          input.accountIntent,
        )
        const fullName = `${firstName} ${lastName}`.trim()

        // Trava: impede account.create / profiles abaixo da idade mínima.
        const ageCheck = validateMinimumAge(input.birthDate)
        if (!ageCheck.valid) {
          throw new Error(MIN_AGE_ERROR_MESSAGE)
        }

        // Revalida unicidade antes de criar no Auth (reduz conta órfã).
        const { checkAvailability, getUsernameFormatError } = await import(
          '../services/authAvailabilityService'
        )
        const formatError = getUsernameFormatError(username)
        if (formatError) {
          throw new Error(formatError)
        }

        try {
          const availability = await checkAvailability({ email, username, cpf })
          if (!availability.available.email) {
            throw new Error(availability.messages.email || 'E-mail já cadastrado')
          }
          if (!availability.available.username) {
            throw new Error(
              availability.messages.username ||
                'Este nome de usuário já está em uso',
            )
          }
          if (!availability.available.cpf) {
            throw new Error(
              availability.messages.cpf || 'Este CPF já está vinculado a uma conta',
            )
          }
        } catch (error) {
          if (
            error instanceof Error &&
            /já (cadastrado|está)|vinculado|disponível|username/i.test(error.message)
          ) {
            throw error
          }
          console.warn('[Azuri] check-availability no cadastro falhou:', error)
        }

        await clearCurrentSessionQuietly()
        resetUserScopedState()

        const { cleanupOrphanAuthUser } = await import('../services/accountService')

        let created: Models.User<Models.Preferences>
        try {
          created = await account.create(
            ID.unique(),
            email,
            input.password,
            fullName,
          )
        } catch (error) {
          throw new Error(
            getAppwriteErrorMessage(
              error,
              'Não foi possível criar sua conta Azuri. Tente novamente.',
            ),
          )
        }

        async function abortOrphan(reason: unknown): Promise<never> {
          try {
            // Precisa de sessão para JWT admin; tenta logar antes da limpeza.
            try {
              await account.createEmailPasswordSession(email, input.password)
            } catch {
              // Já pode haver sessão — ok.
            }
            await cleanupOrphanAuthUser(created.$id)
          } catch (cleanupError) {
            console.warn('[Azuri] Limpeza de conta órfã falhou:', cleanupError)
          }
          await clearCurrentSessionQuietly()
          clearAppwriteSessionCache()
          setUser(null)
          setHasRemoteProfile(false)
          setProfile(clearAuthenticatedSession())
          throw new Error(
            getAppwriteErrorMessage(
              reason,
              'Não foi possível concluir o cadastro. Tente novamente com outros dados.',
            ),
          )
        }

        try {
          await account.createEmailPasswordSession(email, input.password)
        } catch (error) {
          await abortOrphan(error)
        }

        let avatarUrl = ''
        let bannerUrl = ''

        try {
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
          // Sem upload: sorteia capa musical e grava em banner_url no Appwrite.
          bannerUrl = resolveBannerUrlForNewProfile(bannerUrl)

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
        } catch (error) {
          await abortOrphan(error)
        }

        const row = await findProfileByUserId(created.$id, { force: true })
        if (!row) {
          return abortOrphan(new Error(PROFILE_MISSING_ERROR))
        }

        setCachedAccount(created)
        setCachedProfileRow(created.$id, row)
        setUser(created)
        setHasRemoteProfile(true)
        setProfile(mapRowToLocal(row, email))
        // Conta nova: espelha prefs atuais (global) na chave do usuário + Appwrite.
        restorePlayerPreferencesForUser(created.$id, null)
        quietSync(syncListeningHistoryFromRemote(created.$id))
        quietSync(syncLikedTracksFromRemote(created.$id))
        quietSync(syncFollowedArtistsFromRemote(created.$id))
        quietSync(syncPlaylistsFromRemote(created.$id))
        quietSync(loadUserSettings(created.$id))
        setAuthModalOpen(false)
        navigateAuth('/home', { replace: true })
      }),
    [runExclusiveAuthAction],
  )

  const updateProfileRemote = useCallback(
    async (input: UpdateProfileInput) => {
      const currentUser = user ?? (await getCurrentAccount())
      if (!currentUser) {
        throw new Error('Nenhuma sessão ativa para atualizar o perfil.')
      }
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

      const { checkAvailability, getUsernameFormatError } = await import(
        '../services/authAvailabilityService'
      )
      const formatError = getUsernameFormatError(username)
      if (formatError) {
        throw new Error(formatError)
      }

      // Valida disponibilidade do handle se foi alterado
      if (username !== currentUsername) {
        try {
          const availability = await checkAvailability({
            username,
            excludeUserId: currentUser.$id,
          })
          if (!availability.available.username) {
            throw new Error(
              availability.messages.username ||
                'Este nome de usuário já está em uso',
            )
          }
        } catch (error) {
          if (
            error instanceof Error &&
            /já está|disponível|username|nome de usuário/i.test(error.message)
          ) {
            throw error
          }
          // Fallback local se o endpoint estiver offline
          const existing = await findProfileByUsername(username)
          if (
            existing &&
            existing.user_id !== currentUser.$id &&
            existing.$id !== currentUser.$id
          ) {
            throw new Error('Este nome de usuário já está em uso. Escolha outro.')
          }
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
        bannerUrl = await uploadProfileBanner(input.bannerFile, currentUser.$id)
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

      setCachedAccount({
        ...currentUser,
        name: fullName || currentUser.name,
      })
      setCachedProfileRow(currentUser.$id, {
        $id: currentUser.$id,
        user_id: currentUser.$id,
        first_name: nextFirstName,
        last_name: nextLastName,
        username,
        email: current.email || currentUser.email,
        birth_date: current.birthDate,
        cpf: current.cpf,
        favorite_genres: input.favoriteGenres ?? current.favoriteGenres,
        account_type: accountType,
        bio,
        location,
        avatar_url: avatarUrl,
        banner_url: bannerUrl,
        onboarding_completed: true,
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
      deleteAccount,
      register,
      updateProfile: updateProfileRemote,
      refreshSession,
      authModalOpen,
      authModalMode,
      openAuthModal,
      setAuthModalOpen,
      setAuthModalMode,
      isSigningOut,
      finishSignOut,
    }),
    [
      user,
      profile,
      isAuthenticated,
      isInitializing,
      login,
      logout,
      deleteAccount,
      register,
      updateProfileRemote,
      refreshSession,
      authModalOpen,
      authModalMode,
      openAuthModal,
      isSigningOut,
      finishSignOut,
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
