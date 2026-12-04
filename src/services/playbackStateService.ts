/**
 * Persistência da última faixa ouvida por usuário (Appwrite TablesDB + localStorage).
 *
 * ## Tabela Appwrite: user_last_played
 * - Database: azuri_db
 * - Table ID: 6b12a4fe0000fb3a8717
 * - Env: VITE_APPWRITE_USER_LAST_PLAYED_TABLE_ID
 *
 * ### Atributos (criar no Console Appwrite → Databases → azuri_db → user_last_played)
 * | Key              | Type     | Size  | Required | Default | Index                          |
 * |------------------|----------|-------|----------|---------|--------------------------------|
 * | user_id          | string   | 64    | yes      | —       | unique (key: user_id_unique)   |
 * | track_id         | string   | 64    | yes      | —       | —                              |
 * | title            | string   | 200   | yes      | —       | —                              |
 * | artist           | string   | 200   | yes      | —       | —                              |
 * | album            | string   | 200   | no       | —       | —                              |
 * | release_date     | string   | 32    | no       | —       | —                              |
 * | cover_url        | string   | 500   | no       | —       | —                              |
 * | duration         | float    | —     | no       | 0       | —                              |
 * | progress_seconds | float    | —     | no       | 0       | —                              |
 * | track_payload    | string   | 16384 | no       | —       | —                              |
 * | updated_at       | datetime | —     | no       | —       | —                              |
 *
 * ### Permissões da tabela (Row security / Permissions)
 * - Create: Users (qualquer autenticado) — ou Role.users()
 * - Read / Update / Delete: document-level via Role.user(userId) no createRow
 * - Não expor a tabela como Role.any() em write
 *
 * Sem API key de servidor no frontend: a tabela precisa existir no Console.
 * Se ainda não existir (404), as funções falham de forma silenciosa e o
 * espelho localStorage continua funcionando.
 */

import {
  account,
  APPWRITE_DATABASE_ID,
  USER_LAST_PLAYED_TABLE_ID,
  ID,
  Permission,
  Query,
  Role,
  tablesDB,
  type UserLastPlayedRow,
} from '../lib/appwrite'
import type { PlayerTrack } from '../store/usePlayerStore'
import { getUserProfile } from './userProfileService'
import { resolveListeningUserId } from './listeningHistory'

export const LAST_PLAYED_STORAGE_PREFIX = 'azuri_last_played_'
export const LAST_PLAYED_UPDATED_EVENT = 'azuri-last-played-updated'

/** Preferências do player — sobrevivem a F5 e log off. */
export const PLAYER_PREFS_GLOBAL_KEY = 'azuri_player_prefs_global'
export const PLAYER_PREFS_USER_PREFIX = 'azuri_player_prefs_'
/** Chave legada (só volume) — migrada automaticamente. */
const LEGACY_VOLUME_STORAGE_KEY = 'azuri_player_volume'

export type PlayerRepeatPreference = 'off' | 'all'

export type PlayerPreferences = {
  volume: number
  isMuted: boolean
  shuffle: boolean
  repeat: PlayerRepeatPreference
}

export type AzuriPlayerPrefsRemote = PlayerPreferences & {
  updatedAt: string
}

const DEFAULT_PLAYER_PREFERENCES: PlayerPreferences = {
  volume: 0.5,
  isMuted: false,
  shuffle: false,
  repeat: 'off',
}

const VOLUME_PREFS_DEBOUNCE_MS = 500
let volumePrefsDebounceTimer: ReturnType<typeof setTimeout> | null = null
let volumePrefsDebouncePayload: PlayerPreferences | null = null
let prefsAuthFailureSilenced = false

const REMOTE_LIMITS = {
  user_id: 64,
  track_id: 64,
  title: 200,
  artist: 200,
  album: 200,
  release_date: 32,
  cover_url: 500,
  track_payload: 16384,
} as const

const REMOTE_DEBOUNCE_MS = 750

export type UserLastPlayedState = {
  userId: string
  trackId: string
  title: string
  artist: string
  album: string | null
  releaseDate: string | null
  coverUrl: string
  /** Duração total em segundos. */
  duration: number
  progressSeconds: number
  track: PlayerTrack
  updatedAt: string
  remoteRowId?: string
}

/** Evita upserts concorrentes duplicados para o mesmo usuário. */
const upsertInFlight = new Map<string, Promise<void>>()

let remoteMissingSilenced = false
let authFailureSilenced = false
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let debouncePayload: {
  userId: string
  track: PlayerTrack
  progressSeconds: number
} | null = null

function storageKey(userId: string): string {
  return `${LAST_PLAYED_STORAGE_PREFIX}${userId}`
}

function clampField(value: string | undefined | null, max: number): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed.length <= max) return trimmed
  return trimmed.slice(0, max)
}

function isUnauthorizedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as {
    code?: number | string
    status?: number | string
    type?: string
    message?: string
  }
  const code = Number(err.code ?? err.status)
  if (code === 401) return true
  const type = String(err.type ?? '').toLowerCase()
  if (type.includes('unauthorized') || type.includes('general_unauthorized')) {
    return true
  }
  const message = String(err.message ?? '')
  return /401|unauthorized|not authorized|missing scopes|invalid session/i.test(
    message,
  )
}

function isCollectionMissingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as {
    code?: number | string
    status?: number | string
    type?: string
    message?: string
  }
  const code = Number(err.code ?? err.status)
  if (code === 404) return true
  const type = String(err.type ?? '').toLowerCase()
  if (
    type.includes('collection') ||
    type.includes('table') ||
    type.includes('not_found')
  ) {
    return true
  }
  const message = String(err.message ?? '').toLowerCase()
  return (
    message.includes('collection') ||
    message.includes('table') ||
    message.includes('not found') ||
    message.includes('could not be found')
  )
}

function warnRemoteUnavailable(error: unknown, action: string) {
  if (isUnauthorizedError(error)) {
    if (!authFailureSilenced) {
      authFailureSilenced = true
      console.info(
        `[Azuri] user_last_played remoto indisponível (401) em ${action} — usando localStorage`,
      )
    }
    return
  }
  if (isCollectionMissingError(error)) {
    if (!remoteMissingSilenced) {
      remoteMissingSilenced = true
      console.info(
        `[Azuri] Tabela user_last_played (${USER_LAST_PLAYED_TABLE_ID}) ainda não disponível — configure os atributos no Console Appwrite. Persistência só local por enquanto.`,
      )
    }
    return
  }
  console.warn(`[Azuri] Falha em user_last_played (${action}):`, error)
}

function trackDurationSeconds(track: PlayerTrack): number {
  if (typeof track.duration_ms === 'number' && Number.isFinite(track.duration_ms)) {
    return Math.max(0, track.duration_ms / 1000)
  }
  return 0
}

function buildArtistLabel(track: PlayerTrack): string {
  return (
    track.artists?.map((a) => a.name).filter(Boolean).join(', ') || 'Artista'
  )
}

function isValidPlayerTrack(value: unknown): value is PlayerTrack {
  if (!value || typeof value !== 'object') return false
  const track = value as Partial<PlayerTrack>
  return typeof track.id === 'string' && typeof track.name === 'string'
}

function parseUpdatedAt(value: string | number | undefined): string {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value
    return new Date(ms).toISOString()
  }
  return new Date().toISOString()
}

function stateFromParts(
  userId: string,
  track: PlayerTrack,
  progressSeconds: number,
  updatedAt = new Date().toISOString(),
  remoteRowId?: string,
): UserLastPlayedState {
  const duration = trackDurationSeconds(track)
  const safeProgress = Math.max(
    0,
    Math.min(
      Number.isFinite(progressSeconds) ? progressSeconds : 0,
      duration > 0 ? duration : Number.POSITIVE_INFINITY,
    ),
  )

  return {
    userId,
    trackId: track.id,
    title: track.name,
    artist: buildArtistLabel(track),
    album: track.album?.name?.trim() || null,
    releaseDate: track.album?.release_date?.trim() || null,
    coverUrl: track.album?.images?.[0]?.url ?? '',
    duration,
    progressSeconds: Number.isFinite(safeProgress) ? safeProgress : 0,
    track,
    updatedAt,
    remoteRowId,
  }
}

function rowToState(
  userId: string,
  row: UserLastPlayedRow,
): UserLastPlayedState | null {
  let track: PlayerTrack | null = null
  if (row.track_payload?.trim()) {
    try {
      const parsed = JSON.parse(row.track_payload) as unknown
      if (isValidPlayerTrack(parsed)) track = parsed
    } catch {
      // fallback abaixo
    }
  }

  const trackId = row.track_id?.trim() || track?.id
  if (!trackId) return null

  const cover = row.cover_url?.trim() || ''
  const rowAlbum = row.album?.trim() || undefined
  const rowRelease = row.release_date?.trim() || undefined

  if (!track) {
    track = {
      id: trackId,
      name: row.title?.trim() || 'Faixa',
      artists: row.artist?.trim()
        ? [{ name: row.artist.trim() }]
        : [{ name: 'Artista' }],
      duration_ms:
        typeof row.duration === 'number' && Number.isFinite(row.duration)
          ? Math.max(0, row.duration) * 1000
          : undefined,
      album: {
        name: rowAlbum,
        release_date: rowRelease,
        images: cover ? [{ url: cover }] : null,
      },
    }
  } else {
    // Mescla colunas album/release_date do row quando o payload veio incompleto
    const albumName = track.album?.name?.trim() || rowAlbum
    const releaseDate = track.album?.release_date?.trim() || rowRelease
    const images =
      track.album?.images?.length
        ? track.album.images
        : cover
          ? [{ url: cover }]
          : track.album?.images ?? null
    if (albumName || releaseDate || images) {
      track = {
        ...track,
        album: {
          ...track.album,
          name: albumName,
          release_date: releaseDate,
          images,
        },
      }
    }
  }

  const durationFromRow =
    typeof row.duration === 'number' && Number.isFinite(row.duration)
      ? Math.max(0, row.duration)
      : trackDurationSeconds(track)

  if (
    (!track.duration_ms || track.duration_ms <= 0) &&
    durationFromRow > 0
  ) {
    track = { ...track, duration_ms: durationFromRow * 1000 }
  }

  return stateFromParts(
    userId,
    track,
    typeof row.progress_seconds === 'number' &&
      Number.isFinite(row.progress_seconds)
      ? row.progress_seconds
      : 0,
    parseUpdatedAt(row.updated_at),
    row.$id,
  )
}

function readLocal(userId: string): UserLastPlayedState | null {
  try {
    const raw = localStorage.getItem(storageKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<UserLastPlayedState>
    if (!parsed || typeof parsed !== 'object') return null
    if (!isValidPlayerTrack(parsed.track)) return null
    return stateFromParts(
      userId,
      parsed.track,
      typeof parsed.progressSeconds === 'number' ? parsed.progressSeconds : 0,
      typeof parsed.updatedAt === 'string'
        ? parsed.updatedAt
        : new Date().toISOString(),
      parsed.remoteRowId,
    )
  } catch {
    return null
  }
}

function writeLocal(state: UserLastPlayedState) {
  try {
    localStorage.setItem(storageKey(state.userId), JSON.stringify(state))
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(LAST_PLAYED_UPDATED_EVENT, {
          detail: { userId: state.userId },
        }),
      )
    }
  } catch {
    // quota / private mode
  }
}

function buildRemoteData(state: UserLastPlayedState) {
  let payload = ''
  try {
    payload = JSON.stringify(state.track)
  } catch {
    payload = ''
  }
  if (payload.length > REMOTE_LIMITS.track_payload) {
    payload = payload.slice(0, REMOTE_LIMITS.track_payload)
  }

  return {
    user_id: clampField(state.userId, REMOTE_LIMITS.user_id),
    track_id: clampField(state.trackId, REMOTE_LIMITS.track_id),
    title: clampField(state.title, REMOTE_LIMITS.title) || 'Faixa',
    artist: clampField(state.artist, REMOTE_LIMITS.artist) || 'Artista',
    album: state.album
      ? clampField(state.album, REMOTE_LIMITS.album)
      : null,
    release_date: state.releaseDate
      ? clampField(state.releaseDate, REMOTE_LIMITS.release_date)
      : null,
    cover_url: clampField(state.coverUrl, REMOTE_LIMITS.cover_url),
    duration: Number.isFinite(state.duration) ? state.duration : 0,
    progress_seconds: Number.isFinite(state.progressSeconds)
      ? state.progressSeconds
      : 0,
    track_payload: payload,
    updated_at: state.updatedAt,
  }
}

async function findRowByUserId(
  userId: string,
): Promise<UserLastPlayedRow | null> {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: USER_LAST_PLAYED_TABLE_ID,
    queries: [Query.equal('user_id', userId), Query.limit(1)],
  })
  const row = result.rows[0] as unknown as UserLastPlayedRow | undefined
  return row ?? null
}

/**
 * Upsert remoto + espelho local. Preferir `saveUserLastPlayedDebounced` na UI.
 */
export async function saveUserLastPlayed(
  userId: string,
  track: PlayerTrack,
  progressSeconds: number,
): Promise<void> {
  const id = userId?.trim()
  if (!id || !track?.id) return

  try {
    const profile = getUserProfile()
    if (!profile.isAuthenticated) return
  } catch {
    return
  }

  const state = stateFromParts(id, track, progressSeconds)
  writeLocal(state)

  const previous = upsertInFlight.get(id)
  const run = (async () => {
    if (previous) {
      try {
        await previous
      } catch {
        // continua com o estado mais recente
      }
    }

    const data = buildRemoteData(state)
    const permissions = [
      Permission.read(Role.user(id)),
      Permission.update(Role.user(id)),
      Permission.delete(Role.user(id)),
    ]

    const existing = await findRowByUserId(id)
    if (existing?.$id) {
      await tablesDB.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: USER_LAST_PLAYED_TABLE_ID,
        rowId: existing.$id,
        data,
      })
      writeLocal({ ...state, remoteRowId: existing.$id })
      return
    }

    const created = await tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: USER_LAST_PLAYED_TABLE_ID,
      rowId: ID.unique(),
      data,
      permissions,
    })
    writeLocal({ ...state, remoteRowId: created.$id })
  })()

  upsertInFlight.set(id, run)
  try {
    await run
    authFailureSilenced = false
    remoteMissingSilenced = false
  } catch (error) {
    warnRemoteUnavailable(error, 'save')
  } finally {
    if (upsertInFlight.get(id) === run) upsertInFlight.delete(id)
  }
}

/** Espelho local imediato + upsert remoto com debounce (não trava a UI). */
export function saveUserLastPlayedDebounced(
  userId: string,
  track: PlayerTrack,
  progressSeconds: number,
): void {
  const id = userId?.trim()
  if (!id || !track?.id) return

  const state = stateFromParts(id, track, progressSeconds)
  writeLocal(state)

  debouncePayload = { userId: id, track, progressSeconds }
  if (debounceTimer != null) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    const pending = debouncePayload
    debouncePayload = null
    debounceTimer = null
    if (!pending) return
    void saveUserLastPlayed(
      pending.userId,
      pending.track,
      pending.progressSeconds,
    )
  }, REMOTE_DEBOUNCE_MS)
}

/** Flush imediato do debounce pendente (pause / beforeunload). */
export function flushUserLastPlayedSave(): void {
  if (debounceTimer != null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  const pending = debouncePayload
  debouncePayload = null
  if (!pending) return
  void saveUserLastPlayed(
    pending.userId,
    pending.track,
    pending.progressSeconds,
  )
}

/**
 * Lê localStorage primeiro; depois sincroniza com Appwrite.
 * Retorna o estado mais recente disponível (local ou remoto).
 */
export async function getUserLastPlayed(
  userId: string,
): Promise<UserLastPlayedState | null> {
  const id = userId?.trim()
  if (!id) return null

  const local = readLocal(id)

  try {
    const row = await findRowByUserId(id)
    authFailureSilenced = false
    remoteMissingSilenced = false

    if (!row) return local

    const remote = rowToState(id, row)
    if (!remote) return local

    const localMs = local ? Date.parse(local.updatedAt) || 0 : 0
    const remoteMs = Date.parse(remote.updatedAt) || 0

    if (!local || remoteMs >= localMs) {
      writeLocal(remote)
      return remote
    }

    // Local mais novo (ex.: offline) — reenvia ao remoto em background
    void saveUserLastPlayed(id, local.track, local.progressSeconds)
    return local
  } catch (error) {
    warnRemoteUnavailable(error, 'get')
    return local
  }
}

/** Atalho: localStorage síncrono para hidratação instantânea no boot. */
export function getUserLastPlayedLocal(
  userId: string,
): UserLastPlayedState | null {
  const id = userId?.trim()
  if (!id) return null
  return readLocal(id)
}

/** Resolve userId autenticado e persiste o estado atual do player. */
export function persistPlaybackForCurrentUser(
  track: PlayerTrack | null | undefined,
  progressSeconds: number,
): void {
  if (!track?.id) return
  const userId = resolveListeningUserId()
  if (!userId) return
  saveUserLastPlayedDebounced(userId, track, progressSeconds)
}

/* ─────────────────────────────────────────────────────────────
 * Preferências do player (volume / mute / shuffle / repeat)
 * ───────────────────────────────────────────────────────────── */

function playerPrefsUserKey(userId: string): string {
  return `${PLAYER_PREFS_USER_PREFIX}${userId}`
}

function clampPrefVolume(value: unknown, fallback = 0.5): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  const normalized = n > 1 && n <= 100 ? n / 100 : n
  return Math.min(1, Math.max(0, normalized))
}

function normalizeRepeat(value: unknown): PlayerRepeatPreference {
  return value === 'all' ? 'all' : 'off'
}

function normalizePlayerPreferences(raw: unknown): PlayerPreferences | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  return {
    volume: clampPrefVolume(obj.volume, DEFAULT_PLAYER_PREFERENCES.volume),
    isMuted: Boolean(obj.isMuted),
    shuffle: Boolean(obj.shuffle),
    repeat: normalizeRepeat(obj.repeat ?? obj.repeatMode),
  }
}

function readPrefsFromKey(key: string): PlayerPreferences | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return normalizePlayerPreferences(JSON.parse(raw))
  } catch {
    return null
  }
}

function writePrefsToKey(key: string, prefs: PlayerPreferences): void {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        volume: clampPrefVolume(prefs.volume),
        isMuted: Boolean(prefs.isMuted),
        shuffle: Boolean(prefs.shuffle),
        repeat: normalizeRepeat(prefs.repeat),
      } satisfies PlayerPreferences),
    )
  } catch {
    // quota / private mode
  }
}

function readLegacyVolume(): number | null {
  try {
    const raw = localStorage.getItem(LEGACY_VOLUME_STORAGE_KEY)
    if (raw == null) return null
    return clampPrefVolume(JSON.parse(raw))
  } catch {
    return null
  }
}

/**
 * Carrega preferências do player de forma síncrona (useState initializer).
 * Prioridade: `azuri_player_prefs_${userId}` → global → legado volume → defaults.
 */
export function loadPlayerPreferences(
  userId?: string | null,
): PlayerPreferences {
  const id = userId?.trim() || resolveListeningUserId() || null

  if (id) {
    const userPrefs = readPrefsFromKey(playerPrefsUserKey(id))
    if (userPrefs) return userPrefs
  }

  const globalPrefs = readPrefsFromKey(PLAYER_PREFS_GLOBAL_KEY)
  if (globalPrefs) return globalPrefs

  const legacyVolume = readLegacyVolume()
  if (legacyVolume != null) {
    return { ...DEFAULT_PLAYER_PREFERENCES, volume: legacyVolume }
  }

  return { ...DEFAULT_PLAYER_PREFERENCES }
}

/**
 * Salva em `azuri_player_prefs_global` e, se autenticado, em
 * `azuri_player_prefs_${userId}`. Nunca apaga a chave global no logout.
 */
export function savePlayerPreferences(
  prefs: PlayerPreferences,
  userId?: string | null,
): void {
  const normalized: PlayerPreferences = {
    volume: clampPrefVolume(prefs.volume),
    isMuted: Boolean(prefs.isMuted),
    shuffle: Boolean(prefs.shuffle),
    repeat: normalizeRepeat(prefs.repeat),
  }

  writePrefsToKey(PLAYER_PREFS_GLOBAL_KEY, normalized)

  const id = userId?.trim() || resolveListeningUserId() || null
  if (id) {
    writePrefsToKey(playerPrefsUserKey(id), normalized)
  }

  // Mantém chave legada em sincronia (outros leitores antigos).
  try {
    localStorage.setItem(
      LEGACY_VOLUME_STORAGE_KEY,
      JSON.stringify(normalized.volume),
    )
  } catch {
    // ignore
  }
}

/** Normaliza blob remoto `user.prefs.azuriPlayerPrefs`. */
export function parseRemotePlayerPreferences(
  raw: unknown,
): PlayerPreferences | null {
  return normalizePlayerPreferences(raw)
}

/**
 * Atualiza account prefs no Appwrite sem sobrescrever outras chaves.
 * `account.getPrefs()` → merge → `account.updatePrefs(...)`.
 */
export async function syncPlayerPreferencesToAppwrite(
  prefs: PlayerPreferences,
): Promise<void> {
  try {
    const profile = getUserProfile()
    if (!profile.isAuthenticated) return
  } catch {
    return
  }

  try {
    const currentPrefs = await account.getPrefs()
    const payload: AzuriPlayerPrefsRemote = {
      volume: clampPrefVolume(prefs.volume),
      isMuted: Boolean(prefs.isMuted),
      shuffle: Boolean(prefs.shuffle),
      repeat: normalizeRepeat(prefs.repeat),
      updatedAt: new Date().toISOString(),
    }

    await account.updatePrefs({
      prefs: {
        ...currentPrefs,
        azuriPlayerPrefs: payload,
      },
    })
    prefsAuthFailureSilenced = false
  } catch (error) {
    if (isUnauthorizedError(error)) {
      if (!prefsAuthFailureSilenced) {
        prefsAuthFailureSilenced = true
        console.info(
          '[Azuri] Persistência remota de player prefs ignorada (401)',
        )
      }
      return
    }
    console.warn('[Azuri] Falha ao sincronizar player prefs:', error)
  }
}

/**
 * Debounce de 500ms só para arraste contínuo do volume.
 * Shuffle / repeat / mute devem chamar `syncPlayerPreferencesToAppwrite` direto.
 */
export function syncPlayerPreferencesToAppwriteDebounced(
  prefs: PlayerPreferences,
): void {
  volumePrefsDebouncePayload = { ...prefs }
  if (volumePrefsDebounceTimer != null) {
    clearTimeout(volumePrefsDebounceTimer)
  }
  volumePrefsDebounceTimer = setTimeout(() => {
    volumePrefsDebounceTimer = null
    const pending = volumePrefsDebouncePayload
    volumePrefsDebouncePayload = null
    if (pending) void syncPlayerPreferencesToAppwrite(pending)
  }, VOLUME_PREFS_DEBOUNCE_MS)
}

export function flushPlayerPreferencesAppwriteSync(): void {
  if (volumePrefsDebounceTimer != null) {
    clearTimeout(volumePrefsDebounceTimer)
    volumePrefsDebounceTimer = null
  }
  const pending = volumePrefsDebouncePayload
  volumePrefsDebouncePayload = null
  if (pending) void syncPlayerPreferencesToAppwrite(pending)
}

/**
 * Aplica preferências remotas no localStorage (global + user) e devolve
 * o objeto normalizado para hidratar o store/contexto.
 */
export function restorePlayerPreferencesFromRemote(
  raw: unknown,
  userId?: string | null,
): PlayerPreferences | null {
  const parsed = parseRemotePlayerPreferences(raw)
  if (!parsed) return null
  savePlayerPreferences(parsed, userId)
  return parsed
}
