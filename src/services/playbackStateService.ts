/**
 * Persistência da última faixa ouvida por usuário (Appwrite TablesDB + localStorage).
 *
 * ## Tabela Appwrite: user_last_played
 * - Database: azuri_db
 * - Table ID: 6b12a4fe0000fb3a8717
 * - Env: VITE_APPWRITE_USER_LAST_PLAYED_TABLE_ID
 *
 * ### Atributos (camelCase estrito no Console Appwrite)
 * | Key             | Type    | Size | Required | Default | Index                       |
 * |-----------------|---------|------|----------|---------|-----------------------------|
 * | userId          | string  | 64   | yes      | —       | unique (key: userId_unique) |
 * | trackId         | string  | 64   | yes      | —       | —                           |
 * | title           | string  | 200  | yes      | —       | —                           |
 * | artist          | string  | 200  | yes      | —       | —                           |
 * | album           | string  | 200  | no       | —       | —                           |
 * | releaseDate     | string  | 32   | no       | —       | —                           |
 * | coverUrl        | string  | 500  | no       | —       | —                           |
 * | duration        | float   | —    | no       | 0       | —                           |
 * | progressSeconds | float   | —    | no       | 0       | —                           |
 * | shuffle         | boolean | —    | no       | false   | —                           |
 * | repeatMode      | string  | 8    | no       | off     | —                           |
 * | volume          | float   | —    | no       | 0.5     | —                           |
 * | isMuted         | boolean | —    | no       | false   | —                           |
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

export type PlayerRepeatPreference = 'off' | 'all' | 'one'

export type PlayerPreferences = {
  volume: number
  isMuted: boolean
  shuffle: boolean
  repeat: PlayerRepeatPreference
}

/** Controles gravados nas colunas de user_last_played. */
export type UserLastPlayedControls = {
  shuffle: boolean
  repeatMode: PlayerRepeatPreference
  volume: number
  isMuted: boolean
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

/** Fallback quando o usuário altera controles sem faixa atual (schema required). */
export const EMPTY_LAST_PLAYED_TRACK: PlayerTrack = {
  id: 'none',
  name: 'Nenhuma música',
  artists: [{ name: '' }],
}

const VOLUME_PREFS_DEBOUNCE_MS = 600
let volumePrefsDebounceTimer: ReturnType<typeof setTimeout> | null = null
let volumePrefsDebouncePayload: PlayerPreferences | null = null
let prefsAuthFailureSilenced = false

const REMOTE_LIMITS = {
  userId: 64,
  trackId: 64,
  title: 200,
  artist: 200,
  album: 200,
  releaseDate: 32,
  coverUrl: 500,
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
  /** Presentes quando o documento/local já tem as colunas de controles. */
  shuffle?: boolean
  repeatMode?: PlayerRepeatPreference
  volume?: number
  isMuted?: boolean
}

/** Evita upserts concorrentes duplicados para o mesmo usuário. */
const upsertInFlight = new Map<string, Promise<void>>()

let remoteMissingSilenced = false
let authFailureSilenced = false
let networkFailureSilenced = false
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let debouncePayload: {
  userId: string
  track: PlayerTrack | null
  progressSeconds: number
  controls?: Partial<UserLastPlayedControls>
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

/** CORS / offline / Failed to fetch — nunca deve derrubar a UI. */
function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) {
    const message = String(error.message ?? '').toLowerCase()
    return (
      message.includes('failed to fetch') ||
      message.includes('networkerror') ||
      message.includes('network request failed') ||
      message.includes('load failed') ||
      message.includes('fetch')
    )
  }
  if (!error || typeof error !== 'object') return false
  const message = String(
    (error as { message?: unknown }).message ?? '',
  ).toLowerCase()
  return (
    message.includes('failed to fetch') ||
    message.includes('networkerror') ||
    message.includes('cors') ||
    message.includes('load failed')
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
  if (isNetworkError(error)) {
    if (!networkFailureSilenced) {
      networkFailureSilenced = true
      console.info(
        `[Azuri] user_last_played remoto indisponível (rede/CORS) em ${action} — usando localStorage`,
      )
    }
    return
  }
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

function normalizeRepeatMode(value: unknown): PlayerRepeatPreference {
  if (value === 'all' || value === 'one') return value
  return 'off'
}

function controlsFromUnknown(
  source: Record<string, unknown> | null | undefined,
): Partial<UserLastPlayedControls> {
  if (!source) return {}
  const out: Partial<UserLastPlayedControls> = {}

  if ('shuffle' in source && source.shuffle != null) {
    out.shuffle = Boolean(source.shuffle)
  }
  if ('repeatMode' in source && source.repeatMode != null) {
    out.repeatMode = normalizeRepeatMode(source.repeatMode)
  } else if ('repeat' in source && source.repeat != null) {
    out.repeatMode = normalizeRepeatMode(source.repeat)
  }
  if ('volume' in source && source.volume != null) {
    const n = Number(source.volume)
    if (Number.isFinite(n)) out.volume = clampPrefVolume(n)
  }
  if ('isMuted' in source && source.isMuted != null) {
    out.isMuted = Boolean(source.isMuted)
  }
  return out
}

function resolveTrackForSave(
  track: PlayerTrack | null | undefined,
  fallback?: PlayerTrack | null,
): PlayerTrack {
  if (track?.id) return track
  if (fallback?.id && fallback.id !== 'none') return fallback
  return EMPTY_LAST_PLAYED_TRACK
}

function stateFromParts(
  userId: string,
  track: PlayerTrack,
  progressSeconds: number,
  updatedAt = new Date().toISOString(),
  remoteRowId?: string,
  controls?: Partial<UserLastPlayedControls>,
): UserLastPlayedState {
  const safeTrack = track?.id ? track : EMPTY_LAST_PLAYED_TRACK
  const duration = trackDurationSeconds(safeTrack)
  const safeProgress = Math.max(
    0,
    Math.min(
      Number.isFinite(progressSeconds) ? progressSeconds : 0,
      duration > 0 ? duration : Number.POSITIVE_INFINITY,
    ),
  )

  const isPlaceholder = safeTrack.id === 'none'
  const artistLabel = isPlaceholder
    ? (safeTrack.artists?.[0]?.name ?? '')
    : buildArtistLabel(safeTrack)

  return {
    userId,
    trackId: safeTrack.id || 'none',
    title: safeTrack.name?.trim() || 'Nenhuma música',
    artist: artistLabel,
    album: safeTrack.album?.name?.trim() || null,
    releaseDate: safeTrack.album?.release_date?.trim() || null,
    coverUrl: safeTrack.album?.images?.[0]?.url ?? '',
    duration,
    progressSeconds: Number.isFinite(safeProgress) ? safeProgress : 0,
    track: safeTrack,
    updatedAt,
    remoteRowId,
    ...(controls?.shuffle !== undefined ? { shuffle: controls.shuffle } : {}),
    ...(controls?.repeatMode !== undefined
      ? { repeatMode: controls.repeatMode }
      : {}),
    ...(controls?.volume !== undefined ? { volume: controls.volume } : {}),
    ...(controls?.isMuted !== undefined ? { isMuted: controls.isMuted } : {}),
  }
}

function rowToState(
  userId: string,
  row: UserLastPlayedRow,
): UserLastPlayedState | null {
  let track: PlayerTrack | null = null
  const legacyPayload = row.track_payload?.trim()
  if (legacyPayload) {
    try {
      const parsed = JSON.parse(legacyPayload) as unknown
      if (isValidPlayerTrack(parsed)) track = parsed
    } catch {
      // fallback abaixo
    }
  }

  const trackId =
    row.trackId?.trim() || row.track_id?.trim() || track?.id
  if (!trackId) return null

  const cover = row.coverUrl?.trim() || row.cover_url?.trim() || ''
  const rowAlbum = row.album?.trim() || undefined
  const rowRelease =
    row.releaseDate?.trim() || row.release_date?.trim() || undefined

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
    // Mescla colunas album/releaseDate do row quando o payload veio incompleto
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

  const controls = controlsFromUnknown(
    row as unknown as Record<string, unknown>,
  )

  const progress =
    typeof row.progressSeconds === 'number' &&
    Number.isFinite(row.progressSeconds)
      ? row.progressSeconds
      : typeof row.progress_seconds === 'number' &&
          Number.isFinite(row.progress_seconds)
        ? row.progress_seconds
        : 0

  return stateFromParts(
    userId,
    track,
    progress,
    parseUpdatedAt(row.updatedAt ?? row.updated_at),
    row.$id,
    controls,
  )
}

function readLocal(userId: string): UserLastPlayedState | null {
  try {
    const raw = localStorage.getItem(storageKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<UserLastPlayedState>
    if (!parsed || typeof parsed !== 'object') return null
    if (!isValidPlayerTrack(parsed.track)) return null
    const controls = controlsFromUnknown(
      parsed as unknown as Record<string, unknown>,
    )
    return stateFromParts(
      userId,
      parsed.track,
      typeof parsed.progressSeconds === 'number' ? parsed.progressSeconds : 0,
      typeof parsed.updatedAt === 'string'
        ? parsed.updatedAt
        : new Date().toISOString(),
      parsed.remoteRowId,
      controls,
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

/**
 * Payload camelCase estrito para user_last_played.
 * Sempre inclui os 4 obrigatórios (userId, trackId, title, artist) —
 * inclusive em updates só de volume/shuffle/repeatMode.
 */
function buildRemoteData(state: UserLastPlayedState) {
  const trackId =
    clampField(state.trackId, REMOTE_LIMITS.trackId) || 'none'
  const title =
    clampField(state.title, REMOTE_LIMITS.title) || 'Nenhuma música'
  const artist = clampField(state.artist, REMOTE_LIMITS.artist)

  const data: Record<string, unknown> = {
    userId: clampField(state.userId, REMOTE_LIMITS.userId),
    trackId,
    title,
    artist,
    album: state.album
      ? clampField(state.album, REMOTE_LIMITS.album)
      : null,
    releaseDate: state.releaseDate
      ? clampField(state.releaseDate, REMOTE_LIMITS.releaseDate)
      : null,
    coverUrl: clampField(state.coverUrl, REMOTE_LIMITS.coverUrl),
    duration: Number.isFinite(state.duration) ? state.duration : 0,
    progressSeconds: Number.isFinite(state.progressSeconds)
      ? state.progressSeconds
      : 0,
    shuffle: Boolean(state.shuffle ?? false),
    repeatMode: normalizeRepeatMode(state.repeatMode ?? 'off'),
    volume: clampPrefVolume(
      state.volume !== undefined ? state.volume : DEFAULT_PLAYER_PREFERENCES.volume,
    ),
    isMuted: Boolean(state.isMuted ?? false),
  }

  return data
}

async function findRowByUserId(
  userId: string,
): Promise<UserLastPlayedRow | null> {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: USER_LAST_PLAYED_TABLE_ID,
    queries: [Query.equal('userId', userId), Query.limit(1)],
  })
  const row = result.rows[0] as unknown as UserLastPlayedRow | undefined
  return row ?? null
}

function prefsToControls(prefs: PlayerPreferences): UserLastPlayedControls {
  return {
    shuffle: Boolean(prefs.shuffle),
    repeatMode: normalizeRepeatMode(prefs.repeat),
    volume: clampPrefVolume(prefs.volume),
    isMuted: Boolean(prefs.isMuted),
  }
}

/**
 * Upsert remoto + espelho local. Preferir `saveUserLastPlayedDebounced` na UI.
 * `track` pode ser null — usa última faixa local ou fallbacks obrigatórios
 * (`none` / `Nenhuma música` / `''`) para não quebrar validação do Appwrite.
 */
export async function saveUserLastPlayed(
  userId: string,
  track: PlayerTrack | null | undefined,
  progressSeconds: number,
  controls?: Partial<UserLastPlayedControls>,
): Promise<void> {
  const id = userId?.trim()
  if (!id) return

  try {
    try {
      const profile = getUserProfile()
      if (!profile.isAuthenticated) return
    } catch {
      return
    }

    const previousLocal = readLocal(id)
    const resolvedTrack = resolveTrackForSave(track, previousLocal?.track)
    // Não sobrescreve faixa real com placeholder se já houver histórico
    const trackForSave =
      resolvedTrack.id === 'none' &&
      previousLocal?.track?.id &&
      previousLocal.track.id !== 'none'
        ? previousLocal.track
        : resolvedTrack
    const progressForSave =
      trackForSave.id === previousLocal?.track?.id
        ? Number.isFinite(progressSeconds)
          ? progressSeconds
          : (previousLocal?.progressSeconds ?? 0)
        : track?.id
          ? progressSeconds
          : (previousLocal?.progressSeconds ?? 0)

    const mergedControls: Partial<UserLastPlayedControls> = {
      ...(previousLocal?.shuffle !== undefined
        ? { shuffle: previousLocal.shuffle }
        : {}),
      ...(previousLocal?.repeatMode !== undefined
        ? { repeatMode: previousLocal.repeatMode }
        : {}),
      ...(previousLocal?.volume !== undefined
        ? { volume: previousLocal.volume }
        : {}),
      ...(previousLocal?.isMuted !== undefined
        ? { isMuted: previousLocal.isMuted }
        : {}),
      ...controlsFromUnknown(
        prefsToControls(loadPlayerPreferences(id)) as unknown as Record<
          string,
          unknown
        >,
      ),
      ...controls,
    }

    const state = stateFromParts(
      id,
      trackForSave,
      progressForSave,
      new Date().toISOString(),
      previousLocal?.remoteRowId,
      mergedControls,
    )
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
      networkFailureSilenced = false
      remoteMissingSilenced = false
    } catch (error) {
      warnRemoteUnavailable(error, 'save')
    } finally {
      if (upsertInFlight.get(id) === run) upsertInFlight.delete(id)
    }
  } catch (error) {
    // Nunca propaga TypeError: Failed to fetch / CORS para a UI.
    warnRemoteUnavailable(error, 'save')
  }
}

/** Espelho local imediato + upsert remoto com debounce (não trava a UI). */
export function saveUserLastPlayedDebounced(
  userId: string,
  track: PlayerTrack | null | undefined,
  progressSeconds: number,
  controls?: Partial<UserLastPlayedControls>,
): void {
  const id = userId?.trim()
  if (!id) return

  const previousLocal = readLocal(id)
  const trackForSave = resolveTrackForSave(track, previousLocal?.track)
  const state = stateFromParts(
    id,
    trackForSave.id === 'none' &&
      previousLocal?.track?.id &&
      previousLocal.track.id !== 'none'
      ? previousLocal.track
      : trackForSave,
    progressSeconds,
    new Date().toISOString(),
    previousLocal?.remoteRowId,
    controls,
  )
  writeLocal(state)

  debouncePayload = {
    userId: id,
    track: track ?? null,
    progressSeconds,
    controls,
  }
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
      pending.controls,
    ).catch((error) => {
      warnRemoteUnavailable(error, 'save-debounced')
    })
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
    pending.controls,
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
  return normalizeRepeatMode(value)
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

/** Extrai preferências de um estado user_last_played (?? preserva 0/false). */
export function playerPreferencesFromLastPlayed(
  state: UserLastPlayedState | null | undefined,
  fallback?: PlayerPreferences | null,
): PlayerPreferences {
  const base = fallback ?? DEFAULT_PLAYER_PREFERENCES
  return {
    volume: state?.volume ?? base.volume,
    isMuted: state?.isMuted ?? base.isMuted,
    shuffle: state?.shuffle ?? base.shuffle,
    repeat: state?.repeatMode ?? base.repeat,
  }
}

/**
 * Indica se o documento/local já trouxe alguma coluna de controle.
 * Evita sobrescrever prefs locais com defaults ao hidratar rows antigos.
 */
export function lastPlayedHasPlayerControls(
  state: UserLastPlayedState | null | undefined,
): boolean {
  if (!state) return false
  return (
    state.volume !== undefined ||
    state.isMuted !== undefined ||
    state.shuffle !== undefined ||
    state.repeatMode !== undefined
  )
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
 * Persiste controles do player nas colunas de user_last_played
 * (shuffle / repeatMode / volume / isMuted), com fallbacks de faixa se necessário.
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

  const userId = resolveListeningUserId()
  if (!userId) return

  try {
    const local = readLocal(userId)
    await saveUserLastPlayed(
      userId,
      local?.track?.id && local.track.id !== 'none' ? local.track : null,
      local?.progressSeconds ?? 0,
      prefsToControls(prefs),
    )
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
 * Debounce de 600ms só para arraste contínuo do volume.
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
