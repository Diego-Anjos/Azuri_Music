/**
 * Persistência das configurações de áudio por usuário (Appwrite TablesDB + localStorage).
 *
 * ## Tabela Appwrite: user_settings
 * - Database: azuri_db (VITE_APPWRITE_DATABASE_ID)
 * - Table ID: VITE_APPWRITE_USER_SETTINGS_TABLE_ID
 *
 * ### Colunas (camelCase estrito)
 * userId, audioQuality, bassBoost, eqPreset,
 * eqBands (JSON number[]), playbackPrefs (JSON { normalizeVolume, crossfadeSeconds, autoplaySimilar })
 *
 * Colunas legadas ainda gravadas para linhas antigas / leitura de fallback:
 * eq60Hz, eq230Hz, eq910Hz, eq3600Hz, eq14000Hz, normalizeVolume, autoplay, crossfadeSeconds
 */

import {
  APPWRITE_DATABASE_ID,
  USER_SETTINGS_TABLE_ID,
  ID,
  Permission,
  Query,
  Role,
  tablesDB,
  type UserSettingsRow,
} from '../lib/appwrite'
import {
  DEFAULT_AUDIO_SETTINGS,
  EQ_BAND_META,
  getAudioSettings,
  saveAudioSettings,
  type AudioQuality,
  type AudioSettings,
  type EqBands,
  type EqPreset,
} from './audioSettingsService'
import { getUserProfile } from './userProfileService'

export const USER_SETTINGS_STORAGE_PREFIX = 'azuri_user_settings_'
export const USER_SETTINGS_GLOBAL_KEY = 'azuri_user_settings_global'

export type PlaybackPrefs = {
  normalizeVolume: boolean
  crossfadeSeconds: number
  autoplaySimilar: boolean
}

/** Formato persistido em user_settings (um registro por userId). */
export type UserSettings = {
  audioQuality: AudioQuality
  bassBoost: boolean
  eqPreset: EqPreset
  /** Ganhos em dB na ordem de EQ_BAND_META (60Hz → 14kHz). */
  eqBands: number[]
  playbackPrefs: PlaybackPrefs
}

const upsertInFlight = new Map<string, Promise<boolean>>()
let remoteMissingSilenced = false
let authFailureSilenced = false

export type SaveUserSettingsResult = {
  ok: boolean
  /** true quando só o espelho local foi gravado (guest / falha remota). */
  localOnly: boolean
}

function userStorageKey(userId: string): string {
  return `${USER_SETTINGS_STORAGE_PREFIX}${userId}`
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

function isMissingTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: number | string; message?: string }
  const code = Number(err.code)
  if (code === 404) return true
  const message = String(err.message ?? '').toLowerCase()
  return /not found|could not be found|collection|table/.test(message)
}

function isUnknownJsonColumnError(error: unknown): boolean {
  const message =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message: unknown }).message ?? '')
      : ''
  return (
    /unknown attribute|invalid document structure/i.test(message) &&
    /eqBands|playbackPrefs/.test(message)
  )
}

function warnRemoteUnavailable(error: unknown, action: string): void {
  if (isUnauthorizedError(error)) {
    if (!authFailureSilenced) {
      authFailureSilenced = true
      console.warn(
        `[user_settings] sessão inválida ao ${action} — sync remoto pausado.`,
      )
    }
    return
  }
  if (isMissingTableError(error)) {
    if (!remoteMissingSilenced) {
      remoteMissingSilenced = true
      console.warn(
        `[user_settings] tabela indisponível ao ${action} — usando espelho local.`,
      )
    }
    return
  }
  console.warn(`[user_settings] falha ao ${action}:`, error)
}

/** Aceita também 'economy' (rótulo da UI) como alias de 'low'. */
function parseAudioQuality(value: unknown): AudioQuality | null {
  if (value === 'economy') return 'low'
  if (
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'ultra'
  ) {
    return value
  }
  return null
}

function isEqPreset(value: unknown): value is EqPreset {
  return (
    value === 'flat' ||
    value === 'bass_boost' ||
    value === 'underground' ||
    value === 'vocal' ||
    value === 'electronic' ||
    value === 'custom'
  )
}

function clampDb(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(12, Math.max(-12, value))
}

function clampCrossfade(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(12, Math.max(0, Math.round(value)))
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    return JSON.parse(value) as unknown
  } catch {
    return null
  }
}

function bandsToArray(bands: EqBands): number[] {
  return EQ_BAND_META.map((meta) => clampDb(bands[meta.key]))
}

function arrayToBands(values: unknown, fallback: EqBands): EqBands {
  const list = Array.isArray(values) ? values : []
  const bands = { ...fallback }
  EQ_BAND_META.forEach((meta, index) => {
    const raw = Number(list[index])
    if (Number.isFinite(raw)) bands[meta.key] = clampDb(raw)
  })
  return bands
}

export function audioSettingsToUserSettings(
  settings: AudioSettings,
): UserSettings {
  return {
    audioQuality: settings.quality,
    bassBoost: Boolean(settings.bassBoost),
    eqPreset: settings.eqPreset,
    eqBands: bandsToArray(settings.eqBands),
    playbackPrefs: {
      normalizeVolume: Boolean(settings.normalizeVolume),
      crossfadeSeconds: clampCrossfade(settings.crossfadeSeconds),
      autoplaySimilar: Boolean(settings.autoplaySimilar),
    },
  }
}

export function userSettingsToAudioSettings(
  settings: UserSettings,
  fallback: AudioSettings = DEFAULT_AUDIO_SETTINGS,
): AudioSettings {
  const prefs: Partial<PlaybackPrefs> = settings.playbackPrefs ?? {}
  return {
    quality: parseAudioQuality(settings.audioQuality) ?? fallback.quality,
    eqPreset: isEqPreset(settings.eqPreset)
      ? settings.eqPreset
      : fallback.eqPreset,
    eqBands: arrayToBands(settings.eqBands, fallback.eqBands),
    bassBoost:
      typeof settings.bassBoost === 'boolean'
        ? settings.bassBoost
        : fallback.bassBoost,
    normalizeVolume:
      typeof prefs.normalizeVolume === 'boolean'
        ? prefs.normalizeVolume
        : fallback.normalizeVolume,
    crossfadeSeconds: clampCrossfade(
      Number(prefs.crossfadeSeconds ?? fallback.crossfadeSeconds),
    ),
    autoplaySimilar:
      typeof prefs.autoplaySimilar === 'boolean'
        ? prefs.autoplaySimilar
        : fallback.autoplaySimilar,
  }
}

/** high, sem Bass Boost, EQ flat (bandas zeradas), preferências padrão. */
export const DEFAULT_USER_SETTINGS: UserSettings = audioSettingsToUserSettings(
  DEFAULT_AUDIO_SETTINGS,
)

function isUserSettings(value: unknown): value is UserSettings {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'audioQuality' in (value as object) &&
    'playbackPrefs' in (value as object)
  )
}

function toAudioSettings(input: UserSettings | AudioSettings): AudioSettings {
  const settings = isUserSettings(input)
    ? userSettingsToAudioSettings(input)
    : input
  // Normaliza (clamp / enums) passando pelo formato persistido.
  return userSettingsToAudioSettings(audioSettingsToUserSettings(settings))
}

/** Converte AudioSettings (runtime) → colunas Appwrite (JSON + legadas). */
export function audioSettingsToRemotePayload(settings: AudioSettings) {
  const user = audioSettingsToUserSettings(settings)
  return {
    audioQuality: user.audioQuality,
    bassBoost: user.bassBoost,
    eqPreset: user.eqPreset,
    eqBands: JSON.stringify(user.eqBands),
    playbackPrefs: JSON.stringify(user.playbackPrefs),
    eq60Hz: clampDb(settings.eqBands.subBass),
    eq230Hz: clampDb(settings.eqBands.bass),
    eq910Hz: clampDb(settings.eqBands.mid),
    eq3600Hz: clampDb(settings.eqBands.presence),
    eq14000Hz: clampDb(settings.eqBands.treble),
    normalizeVolume: user.playbackPrefs.normalizeVolume,
    autoplay: user.playbackPrefs.autoplaySimilar,
    crossfadeSeconds: user.playbackPrefs.crossfadeSeconds,
  }
}

/** Converte linha Appwrite → AudioSettings (JSON primeiro, colunas legadas como fallback). */
export function remotePayloadToAudioSettings(
  raw: Partial<UserSettingsRow> | Record<string, unknown> | null | undefined,
  fallback: AudioSettings = DEFAULT_AUDIO_SETTINGS,
): AudioSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...fallback, eqBands: { ...fallback.eqBands } }
  }
  const row = raw as Partial<UserSettingsRow> & {
    quality?: unknown
    autoplaySimilar?: unknown
  }

  const legacyBands: EqBands = {
    subBass: clampDb(Number(row.eq60Hz ?? fallback.eqBands.subBass)),
    bass: clampDb(Number(row.eq230Hz ?? fallback.eqBands.bass)),
    mid: clampDb(Number(row.eq910Hz ?? fallback.eqBands.mid)),
    presence: clampDb(Number(row.eq3600Hz ?? fallback.eqBands.presence)),
    treble: clampDb(Number(row.eq14000Hz ?? fallback.eqBands.treble)),
  }
  const jsonBands = parseJson(row.eqBands)
  const eqBands = Array.isArray(jsonBands)
    ? arrayToBands(jsonBands, legacyBands)
    : legacyBands

  const jsonPrefs = parseJson(row.playbackPrefs)
  const prefs =
    jsonPrefs && typeof jsonPrefs === 'object'
      ? (jsonPrefs as Partial<PlaybackPrefs>)
      : {}

  const legacyAutoplay =
    typeof row.autoplay === 'boolean'
      ? row.autoplay
      : typeof row.autoplaySimilar === 'boolean'
        ? row.autoplaySimilar
        : fallback.autoplaySimilar

  return {
    quality:
      parseAudioQuality(row.audioQuality ?? row.quality) ?? fallback.quality,
    eqPreset: isEqPreset(row.eqPreset) ? row.eqPreset : fallback.eqPreset,
    eqBands,
    bassBoost:
      typeof row.bassBoost === 'boolean' ? row.bassBoost : fallback.bassBoost,
    normalizeVolume:
      typeof prefs.normalizeVolume === 'boolean'
        ? prefs.normalizeVolume
        : typeof row.normalizeVolume === 'boolean'
          ? row.normalizeVolume
          : fallback.normalizeVolume,
    crossfadeSeconds: clampCrossfade(
      Number(
        prefs.crossfadeSeconds ??
          row.crossfadeSeconds ??
          fallback.crossfadeSeconds,
      ),
    ),
    autoplaySimilar:
      typeof prefs.autoplaySimilar === 'boolean'
        ? prefs.autoplaySimilar
        : legacyAutoplay,
  }
}

function sanitizeLocalRaw(raw: unknown): AudioSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_AUDIO_SETTINGS,
      eqBands: { ...DEFAULT_AUDIO_SETTINGS.eqBands },
    }
  }

  const data = raw as Record<string, unknown>
  // Espelho no formato AudioSettings (eqBands objeto) tem prioridade.
  if (data.eqBands && typeof data.eqBands === 'object' && !Array.isArray(data.eqBands)) {
    const bands = data.eqBands as Partial<EqBands>
    return remotePayloadToAudioSettings({
      audioQuality: data.quality as string | undefined,
      bassBoost: data.bassBoost as boolean | undefined,
      eqPreset: data.eqPreset as string | undefined,
      eq60Hz: bands.subBass,
      eq230Hz: bands.bass,
      eq910Hz: bands.mid,
      eq3600Hz: bands.presence,
      eq14000Hz: bands.treble,
      normalizeVolume: data.normalizeVolume as boolean | undefined,
      autoplay: data.autoplaySimilar as boolean | undefined,
      crossfadeSeconds: data.crossfadeSeconds as number | undefined,
    })
  }

  return remotePayloadToAudioSettings(data as Partial<UserSettingsRow>)
}

function readLocalKey(key: string): AudioSettings | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return sanitizeLocalRaw(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

function writeLocalKey(key: string, settings: AudioSettings): void {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        ...settings,
        eqBands: { ...settings.eqBands },
      }),
    )
  } catch {
    // ignore quota / private mode
  }
}

/** Espelho local: chave do usuário (se houver) + global. */
export function writeUserSettingsLocal(
  settings: AudioSettings,
  userId?: string | null,
): void {
  writeLocalKey(USER_SETTINGS_GLOBAL_KEY, settings)
  const id = userId?.trim()
  if (id) writeLocalKey(userStorageKey(id), settings)
}

/** Lê espelho local (user → global → runtime audioSettings). */
export function getUserSettingsLocal(
  userId?: string | null,
): AudioSettings {
  const id = userId?.trim()
  if (id) {
    const fromUser = readLocalKey(userStorageKey(id))
    if (fromUser) return fromUser
  }
  const fromGlobal = readLocalKey(USER_SETTINGS_GLOBAL_KEY)
  if (fromGlobal) return fromGlobal
  return getAudioSettings()
}

/**
 * Aplica no runtime e nos espelhos locais. saveAudioSettings grava
 * azuri_audio_settings (qualidade do stream) e dispara o evento que o
 * PlayerContext usa para atualizar EQ / Bass Boost no audioEngine.
 */
export function applyUserSettingsLocally(
  settings: UserSettings | AudioSettings,
  userId?: string | null,
): AudioSettings {
  const applied = saveAudioSettings(toAudioSettings(settings))
  writeUserSettingsLocal(applied, userId)
  return applied
}

async function findRowByUserId(
  userId: string,
): Promise<UserSettingsRow | null> {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: USER_SETTINGS_TABLE_ID,
    queries: [Query.equal('userId', userId), Query.limit(1)],
  })
  const row = result.rows[0] as unknown as UserSettingsRow | undefined
  return row ?? null
}

/** Busca o registro remoto do usuário (ou null se não existir / falhar). */
export async function getUserSettings(
  userId: string,
): Promise<AudioSettings | null> {
  const id = userId?.trim()
  if (!id) return null

  try {
    const row = await findRowByUserId(id)
    if (!row) return null
    authFailureSilenced = false
    remoteMissingSilenced = false
    return remotePayloadToAudioSettings(row)
  } catch (error) {
    warnRemoteUnavailable(error, 'ler')
    return null
  }
}

/**
 * Boot / login: aplica o espelho local na hora, depois a linha de user_settings
 * (Query.equal('userId', userId)) no cache local, audioEngine e qualidade do stream.
 * Sem linha remota, cria o registro a partir do estado local.
 */
export async function loadUserSettings(userId: string): Promise<AudioSettings> {
  const id = userId?.trim()
  if (!id) return getAudioSettings()

  const localInstant = getUserSettingsLocal(id)
  applyUserSettingsLocally(localInstant, id)

  const remote = await getUserSettings(id)
  if (remote) {
    return applyUserSettingsLocally(remote, id)
  }

  await saveUserSettings(id, localInstant)
  return getAudioSettings()
}

/**
 * Upsert por userId: updateRow se já existir linha, senão createRow com
 * permissões de leitura/edição/remoção só para o dono. Espelha localmente;
 * não reemite o runtime (o caller aplica via applyUserSettingsLocally).
 */
export async function saveUserSettings(
  userId: string,
  settings: UserSettings | AudioSettings,
): Promise<SaveUserSettingsResult> {
  const id = userId?.trim()
  const sanitized = toAudioSettings(settings)
  writeUserSettingsLocal(sanitized, id || null)

  if (!id) {
    return { ok: true, localOnly: true }
  }

  try {
    const profile = getUserProfile()
    if (!profile.isAuthenticated) {
      return { ok: true, localOnly: true }
    }
  } catch {
    return { ok: true, localOnly: true }
  }

  const data: Record<string, unknown> = {
    userId: id,
    ...audioSettingsToRemotePayload(sanitized),
  }

  const previous = upsertInFlight.get(id)
  const run = (async (): Promise<boolean> => {
    if (previous) {
      try {
        await previous
      } catch {
        // continua com o payload mais recente
      }
    }

    const permissions = [
      Permission.read(Role.user(id)),
      Permission.update(Role.user(id)),
      Permission.delete(Role.user(id)),
    ]

    const write = async (payload: Record<string, unknown>) => {
      const existing = await findRowByUserId(id)
      if (existing?.$id) {
        await tablesDB.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: USER_SETTINGS_TABLE_ID,
          rowId: existing.$id,
          data: payload,
        })
        return
      }
      await tablesDB.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: USER_SETTINGS_TABLE_ID,
        rowId: ID.unique(),
        data: payload,
        permissions,
      })
    }

    try {
      await write(data)
    } catch (error) {
      if (!isUnknownJsonColumnError(error)) throw error
      // Tabela sem as colunas JSON: grava só as colunas legadas.
      const { eqBands: _bands, playbackPrefs: _prefs, ...legacy } = data
      await write(legacy)
    }
    return true
  })()

  upsertInFlight.set(id, run)
  try {
    await run
    authFailureSilenced = false
    remoteMissingSilenced = false
    return { ok: true, localOnly: false }
  } catch (error) {
    warnRemoteUnavailable(error, 'salvar')
    return { ok: false, localOnly: true }
  } finally {
    if (upsertInFlight.get(id) === run) upsertInFlight.delete(id)
  }
}
