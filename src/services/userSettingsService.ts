/**
 * Persistência das configurações de áudio por usuário (Appwrite TablesDB + localStorage).
 *
 * ## Tabela Appwrite: user_settings
 * - Database: azuri_db
 * - Table ID: 6b12d8e30036f5c935df
 * - Env: VITE_APPWRITE_USER_SETTINGS_TABLE_ID
 *
 * ### Atributos (camelCase estrito)
 * userId, audioQuality, bassBoost, eqPreset,
 * eq60Hz, eq230Hz, eq910Hz, eq3600Hz, eq14000Hz,
 * normalizeVolume, autoplay, crossfadeSeconds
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
  getAudioSettings,
  saveAudioSettings,
  type AudioQuality,
  type AudioSettings,
  type EqPreset,
} from './audioSettingsService'
import { resolveListeningUserId } from './listeningHistory'
import { getUserProfile } from './userProfileService'

export const USER_SETTINGS_STORAGE_PREFIX = 'azuri_user_settings_'
export const USER_SETTINGS_GLOBAL_KEY = 'azuri_user_settings_global'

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

function isAudioQuality(value: unknown): value is AudioQuality {
  return (
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'ultra'
  )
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

/** Converte AudioSettings (runtime) → colunas Appwrite. */
export function audioSettingsToRemotePayload(settings: AudioSettings) {
  return {
    audioQuality: settings.quality,
    bassBoost: Boolean(settings.bassBoost),
    eqPreset: settings.eqPreset,
    eq60Hz: clampDb(settings.eqBands.subBass),
    eq230Hz: clampDb(settings.eqBands.bass),
    eq910Hz: clampDb(settings.eqBands.mid),
    eq3600Hz: clampDb(settings.eqBands.presence),
    eq14000Hz: clampDb(settings.eqBands.treble),
    normalizeVolume: Boolean(settings.normalizeVolume),
    autoplay: Boolean(settings.autoplaySimilar),
    crossfadeSeconds: clampCrossfade(settings.crossfadeSeconds),
  }
}

/** Converte linha/payload Appwrite → AudioSettings. */
export function remotePayloadToAudioSettings(
  raw: Partial<UserSettingsRow> | Record<string, unknown> | null | undefined,
  fallback: AudioSettings = DEFAULT_AUDIO_SETTINGS,
): AudioSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      ...fallback,
      eqBands: { ...fallback.eqBands },
    }
  }

  const qualityRaw =
    (raw as UserSettingsRow).audioQuality ??
    (raw as { quality?: unknown }).quality
  const eqPresetRaw = (raw as UserSettingsRow).eqPreset

  return {
    quality: isAudioQuality(qualityRaw) ? qualityRaw : fallback.quality,
    eqPreset: isEqPreset(eqPresetRaw) ? eqPresetRaw : fallback.eqPreset,
    eqBands: {
      subBass: clampDb(
        Number(
          (raw as UserSettingsRow).eq60Hz ?? fallback.eqBands.subBass,
        ),
      ),
      bass: clampDb(
        Number((raw as UserSettingsRow).eq230Hz ?? fallback.eqBands.bass),
      ),
      mid: clampDb(
        Number((raw as UserSettingsRow).eq910Hz ?? fallback.eqBands.mid),
      ),
      presence: clampDb(
        Number(
          (raw as UserSettingsRow).eq3600Hz ?? fallback.eqBands.presence,
        ),
      ),
      treble: clampDb(
        Number(
          (raw as UserSettingsRow).eq14000Hz ?? fallback.eqBands.treble,
        ),
      ),
    },
    bassBoost:
      typeof (raw as UserSettingsRow).bassBoost === 'boolean'
        ? Boolean((raw as UserSettingsRow).bassBoost)
        : fallback.bassBoost,
    normalizeVolume:
      typeof (raw as UserSettingsRow).normalizeVolume === 'boolean'
        ? Boolean((raw as UserSettingsRow).normalizeVolume)
        : fallback.normalizeVolume,
    crossfadeSeconds: clampCrossfade(
      Number(
        (raw as UserSettingsRow).crossfadeSeconds ?? fallback.crossfadeSeconds,
      ),
    ),
    autoplaySimilar:
      typeof (raw as UserSettingsRow).autoplay === 'boolean'
        ? Boolean((raw as UserSettingsRow).autoplay)
        : typeof (raw as { autoplaySimilar?: unknown }).autoplaySimilar ===
            'boolean'
          ? Boolean((raw as { autoplaySimilar: boolean }).autoplaySimilar)
          : fallback.autoplaySimilar,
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
  // Aceita tanto o formato AudioSettings quanto o payload Appwrite.
  if ('eqBands' in data || 'quality' in data || 'autoplaySimilar' in data) {
    return remotePayloadToAudioSettings(
      {
        audioQuality: data.quality as string | undefined,
        bassBoost: data.bassBoost as boolean | undefined,
        eqPreset: data.eqPreset as string | undefined,
        eq60Hz: (data.eqBands as { subBass?: number } | undefined)?.subBass,
        eq230Hz: (data.eqBands as { bass?: number } | undefined)?.bass,
        eq910Hz: (data.eqBands as { mid?: number } | undefined)?.mid,
        eq3600Hz: (data.eqBands as { presence?: number } | undefined)?.presence,
        eq14000Hz: (data.eqBands as { treble?: number } | undefined)?.treble,
        normalizeVolume: data.normalizeVolume as boolean | undefined,
        autoplay: data.autoplaySimilar as boolean | undefined,
        crossfadeSeconds: data.crossfadeSeconds as number | undefined,
      },
      DEFAULT_AUDIO_SETTINGS,
    )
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
        // Espelho também no formato de colunas (útil para debug / migração).
        ...audioSettingsToRemotePayload(settings),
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

/** Aplica no runtime (audioEngine / UI via evento) e nos espelhos locais. */
export function applyUserSettingsLocally(
  settings: AudioSettings,
  userId?: string | null,
): AudioSettings {
  const applied = saveAudioSettings(settings)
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

function sanitizeAudioSettings(settings: AudioSettings): AudioSettings {
  return remotePayloadToAudioSettings(
    audioSettingsToRemotePayload(settings),
    DEFAULT_AUDIO_SETTINGS,
  )
}

/**
 * Upsert imediato pelo userId (Query.equal('userId', userId) camelCase).
 * Espelha localmente; não reemite o runtime (caller já aplicou via audioSettings).
 */
export async function saveUserSettings(
  userId: string,
  settings: AudioSettings,
): Promise<SaveUserSettingsResult> {
  const id = userId?.trim()
  const sanitized = sanitizeAudioSettings(settings)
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

  const data = {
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

    const existing = await findRowByUserId(id)
    if (existing?.$id) {
      await tablesDB.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: USER_SETTINGS_TABLE_ID,
        rowId: existing.$id,
        data,
      })
      return true
    }

    await tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: USER_SETTINGS_TABLE_ID,
      rowId: ID.unique(),
      data,
      permissions,
    })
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

/**
 * Persiste alteração da UI imediatamente (local + Appwrite) e devolve o resultado
 * para feedback de toast.
 */
export async function persistUserSettingsNow(
  settings: AudioSettings,
  userId?: string | null,
): Promise<SaveUserSettingsResult> {
  const id = userId?.trim() || resolveListeningUserId()
  return saveUserSettings(id ?? '', settings)
}

/**
 * Boot / login: aplica espelho local na hora e sincroniza com Appwrite.
 * Se não houver linha remota, cria a partir do estado local atual.
 */
export async function syncUserSettingsFromRemote(
  userId: string,
): Promise<AudioSettings> {
  const id = userId?.trim()
  if (!id) {
    return getAudioSettings()
  }

  const localInstant = getUserSettingsLocal(id)
  applyUserSettingsLocally(localInstant, id)

  const remote = await getUserSettings(id)
  if (remote) {
    return applyUserSettingsLocally(remote, id)
  }

  // Sem linha remota — sobe o estado local (cria registro).
  await saveUserSettings(id, localInstant)
  return getAudioSettings()
}

/**
 * Persiste alteração da UI: runtime + espelho local, e dispara upsert remoto.
 * Sem usuário autenticado, só espelha global + runtime.
 */
export function persistUserSettingsChange(
  settings: AudioSettings,
): AudioSettings {
  const userId = resolveListeningUserId()
  const applied = applyUserSettingsLocally(settings, userId)
  void saveUserSettings(userId ?? '', applied)
  return applied
}
