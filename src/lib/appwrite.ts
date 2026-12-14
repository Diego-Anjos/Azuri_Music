import {
  Account,
  Client,
  ID,
  Permission,
  Query,
  Role,
  Storage,
  TablesDB,
  type Models,
} from 'appwrite'
import { isRateLimitError, RATE_LIMIT_MESSAGE } from '../utils/authSecurity'

/**
 * Permissões de linha do dono (read/update/delete). `publicRead` adiciona
 * Role.any() só para leitura — usado apenas em lançamentos públicos da vitrine.
 */
export function ownerPermissions(
  userId: string,
  options?: { publicRead?: boolean },
): string[] {
  const permissions = [
    Permission.read(Role.user(userId)),
    Permission.update(Role.user(userId)),
    Permission.delete(Role.user(userId)),
  ]
  if (options?.publicRead) permissions.push(Permission.read(Role.any()))
  return permissions
}

function envOr(value: unknown, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || fallback
}

/**
 * Aceita só IDs reais do Appwrite.
 * Ignora vazio, placeholders (`[COLE_AQUI...]`) e lixo tipo `::: 6b0ede...`.
 */
export function isValidAppwriteTableId(
  value: string | null | undefined,
): boolean {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return false
  if (/[\[\]]|COLE_AQUI|:::/i.test(trimmed)) return false
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/.test(trimmed)
}

function envTableId(value: unknown, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (isValidAppwriteTableId(trimmed)) return trimmed
  return fallback
}

export const APPWRITE_ENDPOINT = envOr(
  import.meta.env.VITE_APPWRITE_ENDPOINT,
  'https://nyc.cloud.appwrite.io/v1',
)
export const APPWRITE_PROJECT_ID = envOr(
  import.meta.env.VITE_APPWRITE_PROJECT_ID,
  '6b09a3ac000d5909c4f8',
)
export const APPWRITE_DATABASE_ID = envOr(
  import.meta.env.VITE_APPWRITE_DATABASE_ID,
  'azuri_db',
)
export const APPWRITE_PROFILES_TABLE_ID = envOr(
  import.meta.env.VITE_APPWRITE_PROFILES_TABLE_ID,
  '6b09ab200019e24a121e',
)
export const APPWRITE_AVATARS_BUCKET_ID = envOr(
  import.meta.env.VITE_APPWRITE_AVATARS_BUCKET_ID,
  '6b09a94a0025a34cf773',
)

/**
 * Bucket único de mídia (capas, faixas, avatares — organização por prefixo).
 * Override: VITE_APPWRITE_MEDIA_BUCKET_ID — fallback = avatars bucket.
 */
export const APPWRITE_MEDIA_BUCKET_ID = envOr(
  import.meta.env.VITE_APPWRITE_MEDIA_BUCKET_ID,
  APPWRITE_AVATARS_BUCKET_ID || '6b09a94a0025a34cf773',
)

/**
 * Tabela releases (azuri_db) — lançamentos do Azuri Studio.
 * Override: VITE_APPWRITE_RELEASES_TABLE_ID
 */
export const RELEASES_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_RELEASES_TABLE_ID,
  '6b181a810007635b6827',
)

export const APPWRITE_RELEASES_TABLE_ID = RELEASES_TABLE_ID

/**
 * Tabela release_tracks (azuri_db) — faixas vinculadas a um lançamento.
 * Override: VITE_APPWRITE_RELEASE_TRACKS_TABLE_ID
 */
export const RELEASE_TRACKS_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_RELEASE_TRACKS_TABLE_ID,
  '6b1826ef001d88d3c240',
)

export const APPWRITE_RELEASE_TRACKS_TABLE_ID = RELEASE_TRACKS_TABLE_ID

export type ReleaseRow = {
  $id: string
  userId: string
  artistName?: string | null
  artistHandle?: string | null
  format?: string | null
  title?: string | null
  coverUrl?: string | null
  coverFileId?: string | null
  genre?: string | null
  tags?: string | string[] | null
  description?: string | null
  visibility?: string | null
  tracksCount?: number | null
  $createdAt?: string
}

export type ReleaseTrackRow = {
  $id: string
  releaseId: string
  userId?: string | null
  artistName?: string | null
  trackNumber?: number | null
  title?: string | null
  visibility?: string | null
  featuring?: string | null
  audioUrl?: string | null
  audioFileId?: string | null
  coverUrl?: string | null
  coverFileId?: string | null
  duration?: number | null
  youtubeUrl?: string | null
  lyrics?: string | null
  playsCount?: number | null
  /** Nomes legados (linhas antigas). */
  featArtists?: string | null
  durationSec?: number | null
  videoUrl?: string | null
  plays?: number | null
}

/**
 * Tabela listening_history (azuri_db).
 * Override: VITE_APPWRITE_LISTENING_HISTORY_TABLE_ID
 */
export const LISTENING_HISTORY_TABLE_ID =
  import.meta.env.VITE_APPWRITE_LISTENING_HISTORY_TABLE_ID ||
  '6b0d9984003012a50a03'

/** Alias legado / explícito Appwrite. */
export const APPWRITE_LISTENING_HISTORY_TABLE_ID = LISTENING_HISTORY_TABLE_ID

/**
 * Tabela liked_tracks (azuri_db).
 * Override: VITE_APPWRITE_LIKED_TRACKS_TABLE_ID
 */
export const LIKED_TRACKS_TABLE_ID =
  import.meta.env.VITE_APPWRITE_LIKED_TRACKS_TABLE_ID ||
  '6b0ed0b90000bd277ecc'

export const APPWRITE_LIKED_TRACKS_TABLE_ID = LIKED_TRACKS_TABLE_ID

/**
 * Tabela followed_artists (azuri_db).
 * Override: VITE_APPWRITE_FOLLOWED_ARTISTS_TABLE_ID
 * IDs placeholder / inválidos caem no fallback real do painel.
 */
export const FOLLOWED_ARTISTS_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_FOLLOWED_ARTISTS_TABLE_ID,
  '6b0ede3e0013bfab68a3',
)

export const APPWRITE_FOLLOWED_ARTISTS_TABLE_ID = FOLLOWED_ARTISTS_TABLE_ID

/**
 * Tabela user_last_played (azuri_db) — última faixa + progresso por usuário.
 * Override: VITE_APPWRITE_USER_LAST_PLAYED_TABLE_ID
 */
export const USER_LAST_PLAYED_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_USER_LAST_PLAYED_TABLE_ID,
  '6b12a4fe0000fb3a8717',
)

export const APPWRITE_USER_LAST_PLAYED_TABLE_ID = USER_LAST_PLAYED_TABLE_ID

/**
 * Tabela track_reactions (azuri_db) — reações emoji na waveform por faixa.
 * Override: VITE_APPWRITE_TRACK_REACTIONS_TABLE_ID
 */
export const TRACK_REACTIONS_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_TRACK_REACTIONS_TABLE_ID,
  '6b12ce62000b0059e5ce',
)

export const APPWRITE_TRACK_REACTIONS_TABLE_ID = TRACK_REACTIONS_TABLE_ID

/**
 * Tabela user_settings (azuri_db) — qualidade, EQ e preferências de reprodução.
 * Override: VITE_APPWRITE_USER_SETTINGS_TABLE_ID
 */
export const USER_SETTINGS_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_USER_SETTINGS_TABLE_ID,
  '6b12d8e30036f5c935df',
)

export const APPWRITE_USER_SETTINGS_TABLE_ID = USER_SETTINGS_TABLE_ID

/**
 * Tabela pulse_readings (azuri_db) — leituras do Meu Pulso por usuário.
 * Override: VITE_APPWRITE_PULSE_READINGS_TABLE_ID
 */
export const PULSE_READINGS_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_PULSE_READINGS_TABLE_ID,
  '6b12f4d2002d57e3bcc6',
)

export const APPWRITE_PULSE_READINGS_TABLE_ID = PULSE_READINGS_TABLE_ID

/**
 * Tabela playlists (azuri_db) — playlists do usuário (isolamento por user_id).
 * Override: VITE_APPWRITE_PLAYLISTS_TABLE_ID
 */
export const PLAYLISTS_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_PLAYLISTS_TABLE_ID,
  '6b1ff00f002a09e7b941',
)

export const APPWRITE_PLAYLISTS_TABLE_ID = PLAYLISTS_TABLE_ID

/**
 * Tabela playlist_tracks (azuri_db) — faixas de cada playlist.
 * Override: VITE_APPWRITE_PLAYLIST_TRACKS_TABLE_ID
 */
export const PLAYLIST_TRACKS_TABLE_ID = envTableId(
  import.meta.env.VITE_APPWRITE_PLAYLIST_TRACKS_TABLE_ID,
  '6b1ff16e003b3e026727',
)

export const APPWRITE_PLAYLIST_TRACKS_TABLE_ID = PLAYLIST_TRACKS_TABLE_ID

/**
 * Tabela lyrics_cache (azuri_db) — letras sincronizadas compartilhadas (track_key).
 * Override: VITE_APPWRITE_LYRICS_TABLE_ID (sem fallback — só ativa se configurada).
 */
const rawLyricsCacheTableId =
  typeof import.meta.env.VITE_APPWRITE_LYRICS_TABLE_ID === 'string'
    ? import.meta.env.VITE_APPWRITE_LYRICS_TABLE_ID.trim()
    : ''
export const LYRICS_CACHE_TABLE_ID = isValidAppwriteTableId(rawLyricsCacheTableId)
  ? rawLyricsCacheTableId
  : ''

export const APPWRITE_LYRICS_TABLE_ID = LYRICS_CACHE_TABLE_ID

export type PlaylistRow = {
  $id: string
  user_id: string
  name?: string | null
  description?: string | null
  cover_url?: string | null
  /** Algumas respostas TablesDB devolvem camelCase. */
  coverUrl?: string | null
  $createdAt?: string
  $updatedAt?: string
}

export type PlaylistTrackRow = {
  $id: string
  playlist_id: string
  user_id: string
  track_id: string
  title?: string | null
  artist?: string | null
  album?: string | null
  cover_url?: string | null
  duration?: number | null
  position?: number | null
}

export type UserSettingsRow = {
  $id: string
  userId: string
  audioQuality?: string | null
  bassBoost?: boolean | null
  eqPreset?: string | null
  eq60Hz?: number | null
  eq230Hz?: number | null
  eq910Hz?: number | null
  eq3600Hz?: number | null
  eq14000Hz?: number | null
  normalizeVolume?: boolean | null
  autoplay?: boolean | null
  crossfadeSeconds?: number | null
  /** JSON string: number[] na ordem 60Hz, 230Hz, 910Hz, 3.6kHz, 14kHz. */
  eqBands?: string | null
  /** JSON string: { normalizeVolume, crossfadeSeconds, autoplaySimilar }. */
  playbackPrefs?: string | null
}

export type UserLastPlayedRow = {
  $id: string
  /** Colunas Appwrite em camelCase (user_last_played). */
  userId: string
  trackId: string
  title?: string
  artist?: string
  album?: string | null
  releaseDate?: string | null
  coverUrl?: string
  duration?: number
  progressSeconds?: number
  /** Controles do player. */
  shuffle?: boolean | null
  repeatMode?: string | null
  volume?: number | null
  isMuted?: boolean | null
  /** Legado (leitura defensiva se a tabela ainda tiver snake_case). */
  track_id?: string
  release_date?: string | null
  cover_url?: string
  progress_seconds?: number
  track_payload?: string
  updated_at?: string | number
  updatedAt?: string | number
}

export type ListeningHistoryRow = {
  $id: string
  user_id: string
  track_id: string
  title?: string
  artist?: string
  cover_url?: string
  genre?: string
  play_count?: number
  last_played_at?: string | number
  /** Segundos reais ouvidos (acumulados no PlayerContext). */
  listened_seconds?: number
}

export type PulseReadingRow = {
  $id: string
  userId: string
  period: string
  diagnosis?: string
  dnaConnection?: string
  nextFrequency?: string
  totalMinutes?: number
  tracksCount?: number
  topArtist?: string
  generatedAt?: string | number
}

export type LikedTrackRow = {
  $id: string
  user_id: string
  track_id: string
  title?: string
  artist?: string
  cover_url?: string
  genre?: string
  duration?: number
  liked_at?: string | number
  /** Nome do álbum (opcional — criar atributo no Console Appwrite). */
  album?: string | null
  /** Data de lançamento YYYY-MM-DD (opcional). */
  release_date?: string | null
}

export type FollowedArtistRow = {
  $id: string
  user_id: string
  artist_id: string
  artist_name?: string
  avatar_url?: string
  genres?: string
  followed_at?: string | number
}

const client = new Client()
  .setEndpoint(APPWRITE_ENDPOINT)
  .setProject(APPWRITE_PROJECT_ID)

export const account = new Account(client)
export const tablesDB = new TablesDB(client)
export const storage = new Storage(client)

export { client, ID, Permission, Query, Role }

/**
 * Singleton de sessão Appwrite: account.get() e profiles uma vez por ciclo
 * (boot / login), compartilhados entre StrictMode e callers — sem refetch
 * a cada troca de página.
 */
type AppwriteAccount = Models.User<Models.Preferences>

/** undefined = ainda não resolvido; null = visitante sem sessão. */
let cachedAccount: AppwriteAccount | null | undefined = undefined
let accountInFlight: Promise<AppwriteAccount | null> | null = null

const profileByUserIdCache = new Map<string, ProfileRow | null>()
const profileByUserIdInFlight = new Map<string, Promise<ProfileRow | null>>()

/** Injeta a conta já obtida (login/register) — evita novo account.get(). */
export function setCachedAccount(user: AppwriteAccount | null): void {
  cachedAccount = user
  accountInFlight = null
}

/** Atualiza o cache de profiles após create/update remoto. */
export function setCachedProfileRow(
  userId: string,
  row: ProfileRow | null,
): void {
  const id = userId.trim()
  if (!id) return
  profileByUserIdCache.set(id, row)
  profileByUserIdInFlight.delete(id)
}

/** Limpa sessão + profiles em memória (logout / troca de conta). */
export function clearAppwriteSessionCache(): void {
  cachedAccount = null
  accountInFlight = null
  profileByUserIdCache.clear()
  profileByUserIdInFlight.clear()
}

/** `$id` da sessão Appwrite em cache — null se visitante / ainda sem boot. */
export function getCachedAccountId(): string | null {
  const id = cachedAccount?.$id?.trim()
  return id || null
}

/** true só com account.$id conhecido (evita writes Appwrite em modo visitante). */
export function hasActiveAppwriteSession(): boolean {
  return Boolean(getCachedAccountId())
}

/**
 * account.get() com coalesce in-flight + cache em memória.
 * `force: true` ignora cache (refreshSession / revalidação explícita).
 */
export async function getCurrentAccount(options?: {
  force?: boolean
}): Promise<AppwriteAccount | null> {
  if (!options?.force && cachedAccount !== undefined) {
    return cachedAccount
  }
  if (!options?.force && accountInFlight) {
    return accountInFlight
  }

  const flight = account
    .get()
    .then((user) => {
      cachedAccount = user
      return user
    })
    .catch(() => {
      cachedAccount = null
      return null
    })
    .finally(() => {
      if (accountInFlight === flight) accountInFlight = null
    })

  accountInFlight = flight
  return flight
}

export type AppwriteAccountType = 'listener' | 'artist'

/** Idade mínima obrigatória para criar conta no Azuri Music. */
export const MIN_USER_AGE = 13

/** Ano mínimo aceito para data de nascimento. */
export const MIN_BIRTH_YEAR = 1920

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Interpreta YYYY-MM-DD como data local (evita shift de fuso com `new Date(iso)`). */
function parseLocalISODate(iso: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
  const [ys, ms, ds] = iso.split('-')
  const y = Number(ys)
  const m = Number(ms) - 1
  const d = Number(ds)
  const date = new Date(y, m, d)
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== m ||
    date.getDate() !== d
  ) {
    return null
  }
  date.setHours(0, 0, 0, 0)
  return date
}

function formatLocalISODate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** Última data de nascimento permitida (hoje − minAge), em YYYY-MM-DD local. */
export function getMaxAllowedBirthDateISO(minAge = MIN_USER_AGE): string {
  const max = new Date()
  max.setHours(0, 0, 0, 0)
  max.setFullYear(max.getFullYear() - minAge)
  return formatLocalISODate(max)
}

/**
 * Idade exata em anos completos (aniversário ainda não ocorrido no ano corrente
 * conta como idade anterior — ex.: nascido em dez/2013 ainda tem 12 em nov/2026).
 */
export function getExactAge(birthDateISO: string, onDate = new Date()): number {
  const birth = parseLocalISODate(birthDateISO)
  if (!birth) return NaN
  const today = new Date(onDate)
  today.setHours(0, 0, 0, 0)
  let age = today.getFullYear() - birth.getFullYear()
  const monthDiff = today.getMonth() - birth.getMonth()
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birth.getDate())) {
    age -= 1
  }
  return age
}

export type MinimumAgeValidation = {
  valid: boolean
  age: number
  maxAllowedDateISO: string
}

/**
 * Valida idade mínima a partir de birthDate em YYYY-MM-DD.
 * `valid` exige data real, ano ≥ 1920 e idade completa ≥ minAge.
 */
export function validateMinimumAge(
  birthDateISO: string,
  minAge = MIN_USER_AGE,
): MinimumAgeValidation {
  const maxAllowedDateISO = getMaxAllowedBirthDateISO(minAge)
  const birth = parseLocalISODate(birthDateISO.trim())
  if (!birth) {
    return { valid: false, age: NaN, maxAllowedDateISO }
  }
  const age = getExactAge(birthDateISO.trim())
  if (Number.isNaN(age) || birth.getFullYear() < MIN_BIRTH_YEAR) {
    return { valid: false, age, maxAllowedDateISO }
  }
  // Comparação por ISO local garante bloqueio no dia exato (hoje − minAge).
  const valid = birthDateISO.trim() <= maxAllowedDateISO && age >= minAge
  return { valid, age, maxAllowedDateISO }
}

export const MIN_AGE_ERROR_MESSAGE =
  'É necessário ter pelo menos 13 anos para criar uma conta no Azuri Music.'

export type ProfileRow = {
  $id: string
  user_id: string
  first_name: string
  last_name: string
  username: string
  email: string
  birth_date: string
  cpf: string
  favorite_genres: string[]
  account_type: AppwriteAccountType
  bio: string
  location: string
  avatar_url: string
  banner_url: string
  onboarding_completed: boolean
}

/** Traduz erros técnicos do backend em mensagens naturais do Azuri Music. */
export function getAppwriteErrorMessage(
  error: unknown,
  fallback: string,
): string {
  let raw = ''
  let code = ''
  let type = ''
  if (error && typeof error === 'object') {
    const obj = error as {
      message?: unknown
      code?: unknown
      type?: unknown
    }
    if ('message' in obj) raw = String(obj.message ?? '').trim()
    if ('code' in obj) code = String(obj.code ?? '').trim()
    if ('type' in obj) type = String(obj.type ?? '').trim()
  } else if (error instanceof Error) {
    raw = error.message.trim()
  }

  if (isRateLimitError(error)) return RATE_LIMIT_MESSAGE

  if (!raw) return fallback

  const lower = raw.toLowerCase()
  const codeLower = `${code} ${type}`.toLowerCase()

  if (
    /invalid credentials|invalid `?email`? or `?password`?|unauthorized|401/.test(
      lower,
    )
  ) {
    return 'E-mail ou senha inválidos'
  }

  // Unicidade: username / handle
  if (
    /(username|handle).{0,40}(taken|exists|unique|duplicate|already|in use)/.test(
      lower,
    ) ||
    (/unique|duplicate|conflict|409|user_already_exists/.test(
      `${lower} ${codeLower}`,
    ) &&
      /(username|handle)/.test(lower))
  ) {
    return 'Este nome de usuário já está em uso. Escolha outro.'
  }

  // Unicidade: CPF
  if (
    /cpf.{0,40}(taken|exists|unique|duplicate|already|vinculad)/.test(lower) ||
    (/unique|duplicate|conflict|409/.test(`${lower} ${codeLower}`) &&
      /cpf/.test(lower))
  ) {
    return 'Este CPF já está vinculado a uma conta'
  }

  // Unicidade: e-mail / conta já existente
  if (
    /user_already_exists|user with the (same )?email|email already exists|already exists|conflict|409/.test(
      `${lower} ${codeLower}`,
    )
  ) {
    return 'Já existe uma conta com este e-mail'
  }

  if (/password.{0,40}(least|minimum|short|8)/.test(lower)) {
    return 'A senha precisa ter pelo menos 8 caracteres'
  }
  if (/network|failed to fetch|fetch failed|cors|load failed|timeout/.test(lower)) {
    return 'Não foi possível conectar ao servidor do Azuri Music'
  }
  if (/rate limit|too many requests|429/.test(lower)) {
    return RATE_LIMIT_MESSAGE
  }
  // Nunca expor nomes de provedores ou detalhes técnicos ao usuário.
  if (
    /appwrite|nyc\.cloud|project|collection|document|table|index|constraint|duplicate/i.test(
      raw,
    )
  ) {
    return fallback || 'Não foi possível conectar ao servidor do Azuri Music'
  }

  return raw
}

export function cleanUsername(handle: string): string {
  return handle.replace(/^@+/, '').trim().toLowerCase()
}

export async function uploadProfileImage(
  file: File,
  userId: string,
  kind: 'avatar' | 'banner',
): Promise<string> {
  const extension = file.name.includes('.')
    ? file.name.slice(file.name.lastIndexOf('.'))
    : '.jpg'
  const namedFile = new File([file], `${kind}-${userId}${extension}`, {
    type: file.type || 'image/jpeg',
  })

  const uploaded = await storage.createFile({
    bucketId: APPWRITE_AVATARS_BUCKET_ID,
    fileId: ID.unique(),
    file: namedFile,
    permissions: [
      Permission.read(Role.any()),
      Permission.update(Role.user(userId)),
      Permission.delete(Role.user(userId)),
    ],
  })

  return storage.getFileView({
    bucketId: APPWRITE_AVATARS_BUCKET_ID,
    fileId: uploaded.$id,
  })
}

/** Capa do perfil → bucket único de mídia; retorna URL pública via getFileView. */
export async function uploadProfileBanner(
  file: File,
  userId: string,
): Promise<string> {
  const bucketId = APPWRITE_MEDIA_BUCKET_ID || '6b09a94a0025a34cf773'
  const namedFile = new File([file], `banner-${userId}-${Date.now()}`, {
    type: file.type || 'image/jpeg',
  })

  const uploadedFile = await storage.createFile({
    bucketId,
    fileId: ID.unique(),
    file: namedFile,
    permissions: [
      Permission.read(Role.any()),
      Permission.update(Role.user(userId)),
      Permission.delete(Role.user(userId)),
    ],
  })

  return storage.getFileView({ bucketId, fileId: uploadedFile.$id }).toString()
}

/**
 * Leitura de profiles com cache + coalesce in-flight (uma rede por userId
 * até invalidate / setCachedProfileRow / clearAppwriteSessionCache).
 */
export async function findProfileByUserId(
  userId: string,
  options?: { force?: boolean },
): Promise<ProfileRow | null> {
  const id = userId.trim()
  if (!id) return null

  if (!options?.force && profileByUserIdCache.has(id)) {
    return profileByUserIdCache.get(id) ?? null
  }

  const existing = profileByUserIdInFlight.get(id)
  if (!options?.force && existing) return existing

  const flight = (async (): Promise<ProfileRow | null> => {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: APPWRITE_PROFILES_TABLE_ID,
      queries: [Query.equal('user_id', id), Query.limit(1)],
    })

    const row = (result.rows[0] as unknown as ProfileRow | undefined) ?? null
    profileByUserIdCache.set(id, row)
    return row
  })().finally(() => {
    if (profileByUserIdInFlight.get(id) === flight) {
      profileByUserIdInFlight.delete(id)
    }
  })

  profileByUserIdInFlight.set(id, flight)
  return flight
}

/** Ping real de leitura mínima na tabela profiles (diagnóstico de CORS/permissões). */
export async function checkDatabaseConnection(): Promise<{
  ok: boolean
  latencyMs: number
  error?: string
}> {
  const started = performance.now()
  try {
    await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: APPWRITE_PROFILES_TABLE_ID,
      queries: [Query.limit(1)],
    })
    return { ok: true, latencyMs: Math.round(performance.now() - started) }
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started)
    const message =
      err && typeof err === 'object' && 'message' in err
        ? String((err as { message: unknown }).message ?? '').trim()
        : err instanceof Error
          ? err.message
          : 'Falha desconhecida'
    return {
      ok: false,
      latencyMs,
      error: message || 'Falha desconhecida',
    }
  }
}

export async function findProfileByUsername(
  username: string,
): Promise<ProfileRow | null> {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: APPWRITE_PROFILES_TABLE_ID,
    queries: [Query.equal('username', username), Query.limit(1)],
  })

  const row = result.rows[0] as unknown as ProfileRow | undefined
  return row ?? null
}
