import {
  APPWRITE_DATABASE_ID,
  LISTENING_HISTORY_TABLE_ID,
  ID,
  Permission,
  Query,
  Role,
  getCachedAccountId,
  hasActiveAppwriteSession,
  tablesDB,
  type ListeningHistoryRow,
} from '../lib/appwrite'
import { matchesUserGenres, textMatchesUserGenres } from '../utils/genreMatch'
import { hydrateRecentPlaysFromTracks } from './libraryStorage'
import { getUserProfile } from './userProfileService'

export const LISTENING_HISTORY_UPDATED_EVENT = 'azuri-listening-history-updated'
/** @deprecated Mantido só para migração / limpeza de chaves legadas. */
export const LISTENING_HISTORY_KEY_PREFIX = 'azuri_listening_history_'
export const LISTENING_HISTORY_REMOTE_LIMIT = 30
/** Página padrão ao varrer listening_history completo (Meu Pulso). */
export const LISTENING_HISTORY_PAGE_SIZE = 100

const HISTORY_MAX = 80

export type ListeningHistoryItem = {
  id: string
  type: 'track' | 'playlist'
  title: string
  subtitle: string
  coverUrl: string
  genre: string
  playCount: number
  lastPlayedAt: number
  /** Segundos reais acumulados (coluna listened_seconds). */
  listenedSeconds: number
  /** Metadados opcionais para play rápido sem refetch. */
  artists?: Array<{ id?: string; name: string }>
  album?: {
    id?: string
    name?: string
    release_date?: string
    images?: Array<{ url: string }> | null
  } | null
  duration_ms?: number
  /** Id da linha no Appwrite (quando sincronizada). */
  remoteRowId?: string
}

export type RecordListeningInput = {
  id: string
  type: 'track' | 'playlist'
  title: string
  subtitle?: string
  coverUrl?: string
  genre?: string
  artists?: ListeningHistoryItem['artists']
  album?: ListeningHistoryItem['album']
  duration_ms?: number
}

/** Cache em memória — sem localStorage para usuários autenticados. */
const memoryHistory = new Map<string, ListeningHistoryItem[]>()

/** Evita upserts concorrentes duplicados para o mesmo user+track. */
const upsertInFlight = new Map<string, Promise<void>>()
const secondsInFlight = new Map<string, Promise<void>>()

/**
 * Atraso do envio remoto de listening_history: libera banda para o stream
 * atual e a página ativa antes do upsert Appwrite.
 */
export const LISTENING_HISTORY_REMOTE_DELAY_MS = 2000

/** Timers pendentes de upsert (debounce por user+track). */
const upsertDelayTimers = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * Schema Appwrite pode não ter a coluna ainda. Após o 1º 400
 * "Unknown attribute: listened_seconds", omite o campo nas próximas escritas.
 */
let supportsListenedSeconds = true

function historyKey(userId: string): string {
  return `${LISTENING_HISTORY_KEY_PREFIX}${userId}`
}

function errorText(error: unknown): string {
  if (!error) return ''
  if (typeof error === 'string') return error
  if (error instanceof Error) {
    const withCode = error as Error & { code?: number; type?: string; response?: string }
    return [error.message, withCode.type, withCode.response, String(withCode.code ?? '')]
      .filter(Boolean)
      .join(' ')
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>
    return [record.message, record.type, record.response, record.code]
      .filter((v) => v != null && String(v).trim())
      .map(String)
      .join(' ')
  }
  return String(error)
}

/** Appwrite 400: atributo listened_seconds inexistente no schema. */
export function isUnknownListenedSecondsError(error: unknown): boolean {
  const text = errorText(error)
  if (!/listened_seconds/i.test(text)) return false
  if (/unknown attribute/i.test(text)) return true
  // Algumas respostas só trazem code 400 + nome do atributo
  return /\b400\b/.test(text) && /attribute/i.test(text)
}

function withOptionalListenedSeconds<T extends Record<string, unknown>>(
  data: T,
  listenedSeconds?: number,
): T {
  if (!supportsListenedSeconds) return data
  if (listenedSeconds == null || !Number.isFinite(listenedSeconds)) return data
  return {
    ...data,
    listened_seconds: Math.max(0, Math.floor(listenedSeconds)),
  }
}

async function writeRowWithListenedSecondsFallback(
  write: (includeListenedSeconds: boolean) => Promise<unknown>,
): Promise<void> {
  try {
    await write(supportsListenedSeconds)
  } catch (error) {
    if (!supportsListenedSeconds || !isUnknownListenedSecondsError(error)) {
      throw error
    }
    supportsListenedSeconds = false
    console.warn(
      '[Azuri] listening_history sem atributo listened_seconds — fallback ativo (campo omitido)',
    )
    await write(false)
  }
}

function upsertKey(userId: string, trackId: string, type: string): string {
  return `${userId}:${type}:${trackId}`
}

function emitUpdated(userId: string) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent(LISTENING_HISTORY_UPDATED_EVENT, {
      detail: { userId },
    }),
  )
}

/** Remove espelhos legados em localStorage (histórico agora vive no Appwrite). */
function clearLegacyLocalHistory(userId: string) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(historyKey(userId))
    localStorage.removeItem('azuri_listening_history')
  } catch {
    // ignore
  }
}

/**
 * Resolve o userId autenticado; null = visitante (não persiste histórico).
 * Exige sessão Appwrite real (`account.$id`) — perfil local órfão não gera 401.
 */
export function resolveListeningUserId(): string | null {
  try {
    const accountId = getCachedAccountId()
    if (!accountId) return null

    const profile = getUserProfile()
    if (profile.isAuthenticated && profile.userId.trim()) {
      return profile.userId.trim()
    }
    return accountId
  } catch {
    // ignore
  }
  return null
}

export function inferListeningGenre(
  title: string,
  subtitle: string,
  explicitGenre?: string,
): string {
  const trimmed = explicitGenre?.trim()
  if (trimmed) return trimmed

  const favorites = getUserProfile().favoriteGenres ?? []
  const haystack = `${title} ${subtitle}`

  for (const genre of favorites) {
    if (
      textMatchesUserGenres(haystack, [genre]) ||
      matchesUserGenres(haystack, [genre])
    ) {
      return genre
    }
  }

  return favorites[0] ?? ''
}

function readHistory(userId: string): ListeningHistoryItem[] {
  const cached = memoryHistory.get(userId)
  if (cached) return cached.map((item) => ({ ...item }))
  return []
}

function writeHistory(userId: string, entries: ListeningHistoryItem[]) {
  const next = entries.slice(0, HISTORY_MAX).map((item) => ({
    ...item,
    listenedSeconds: Math.max(0, Math.floor(item.listenedSeconds || 0)),
  }))
  memoryHistory.set(userId, next)
  clearLegacyLocalHistory(userId)
  emitUpdated(userId)
}

function parseLastPlayedAt(value: string | number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? asNum * 1000 : asNum
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function clampField(value: string, max: number): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed.length <= max) return trimmed
  return trimmed.slice(0, max)
}

/** Limites da tabela listening_history no Appwrite. */
const REMOTE_LIMITS = {
  title: 200,
  artist: 200,
  cover_url: 500,
  genre: 60,
} as const

export function rowToListeningItem(
  row: ListeningHistoryRow,
): ListeningHistoryItem | null {
  const trackId = row.track_id?.trim()
  if (!trackId) return null

  const coverUrl = row.cover_url?.trim() || ''
  const title = row.title?.trim() || 'Faixa'
  const artist = row.artist?.trim() || ''
  const playCount = Math.max(1, Number(row.play_count) || 1)
  const listenedSeconds = Math.max(0, Math.floor(Number(row.listened_seconds) || 0))

  return {
    id: trackId,
    type: 'track',
    title,
    subtitle: artist,
    coverUrl,
    genre: row.genre?.trim() || '',
    playCount,
    lastPlayedAt: parseLastPlayedAt(row.last_played_at),
    listenedSeconds:
      listenedSeconds > 0 ? listenedSeconds : Math.max(30, playCount * 30),
    artists: artist ? [{ name: artist }] : undefined,
    album: coverUrl ? { images: [{ url: coverUrl }] } : null,
    remoteRowId: row.$id,
  }
}

function mirrorRecentPlays(userId: string, history: ListeningHistoryItem[]) {
  try {
    hydrateRecentPlaysFromTracks(
      history
        .filter((item) => item.type === 'track')
        .slice(0, LISTENING_HISTORY_REMOTE_LIMIT)
        .map((item) => ({
          id: item.id,
          name: item.title,
          imageUrl: item.coverUrl,
          artists: item.artists ?? [{ name: item.subtitle || 'Artista' }],
          album: item.album,
          duration_ms: item.duration_ms,
          at: item.lastPlayedAt,
        })),
    )
  } catch {
    // ignore mirror failures
  }
  void userId
}

export function getListeningHistoryForUser(
  userId?: string | null,
): ListeningHistoryItem[] {
  const id = userId ?? resolveListeningUserId()
  if (!id) return []
  return readHistory(id)
}

/**
 * Varre listening_history com paginação completa (Query.limit(100)).
 * Usado pelo Meu Pulso e pela exclusão/diagnóstico.
 */
export async function fetchAllListeningHistoryRows(
  userId: string,
): Promise<ListeningHistoryRow[]> {
  if (!hasActiveAppwriteSession()) return []
  const id = userId.trim()
  if (!id) return []

  const rows: ListeningHistoryRow[] = []
  let offset = 0

  for (let guard = 0; guard < 50; guard += 1) {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: LISTENING_HISTORY_TABLE_ID,
      queries: [
        Query.equal('user_id', id),
        Query.orderDesc('last_played_at'),
        Query.limit(LISTENING_HISTORY_PAGE_SIZE),
        Query.offset(offset),
      ],
    })

    const batch = (result.rows ?? []) as unknown as ListeningHistoryRow[]
    rows.push(...batch)

    if (batch.length < LISTENING_HISTORY_PAGE_SIZE) break
    offset += LISTENING_HISTORY_PAGE_SIZE
  }

  return rows
}

/**
 * Busca as últimas 30 faixas no Appwrite (last_played_at desc)
 * e sincroniza o cache em memória + Recém reproduzido.
 */
export async function syncListeningHistoryFromRemote(
  userId?: string | null,
): Promise<ListeningHistoryItem[]> {
  if (!hasActiveAppwriteSession()) return []
  const id = userId ?? resolveListeningUserId()
  if (!id) return []

  try {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: LISTENING_HISTORY_TABLE_ID,
      queries: [
        Query.equal('user_id', id),
        Query.orderDesc('last_played_at'),
        Query.limit(LISTENING_HISTORY_REMOTE_LIMIT),
      ],
    })

    const remoteItems = (result.rows as unknown as ListeningHistoryRow[])
      .map(rowToListeningItem)
      .filter((item): item is ListeningHistoryItem => item != null)

    writeHistory(id, remoteItems)
    mirrorRecentPlays(id, remoteItems)
    return remoteItems.map((item) => ({ ...item }))
  } catch (error) {
    console.warn('[Azuri] Falha ao sincronizar listening_history:', error)
    return getListeningHistoryForUser(id)
  }
}

/**
 * Carrega o histórico completo do Appwrite para o Meu Pulso
 * (paginação Query.limit(100)) e atualiza o cache em memória.
 */
export async function loadListeningHistoryForPulse(
  userId: string,
): Promise<ListeningHistoryItem[]> {
  const id = userId.trim()
  if (!id) return []

  try {
    const rows = await fetchAllListeningHistoryRows(id)
    const items = rows
      .map(rowToListeningItem)
      .filter((item): item is ListeningHistoryItem => item != null)
      .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)

    // Cache recente para atalhos / afinidade
    writeHistory(id, items.slice(0, HISTORY_MAX))
    mirrorRecentPlays(id, items)
    return items
  } catch (error) {
    console.warn('[Azuri] loadListeningHistoryForPulse falhou:', error)
    return getListeningHistoryForUser(id)
  }
}

async function findRemoteRow(
  userId: string,
  trackId: string,
): Promise<ListeningHistoryRow | null> {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: LISTENING_HISTORY_TABLE_ID,
    queries: [
      Query.equal('user_id', userId),
      Query.equal('track_id', trackId),
      Query.limit(1),
    ],
  })
  const row = result.rows[0] as unknown as ListeningHistoryRow | undefined
  return row ?? null
}

function buildTrackMetadata(item: Pick<
  ListeningHistoryItem,
  'title' | 'subtitle' | 'coverUrl' | 'genre' | 'artists'
>) {
  const artist =
    item.subtitle ||
    item.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
    ''

  return {
    title: clampField(item.title, REMOTE_LIMITS.title),
    artist: clampField(artist, REMOTE_LIMITS.artist),
    cover_url: clampField(item.coverUrl, REMOTE_LIMITS.cover_url),
    genre: clampField(item.genre, REMOTE_LIMITS.genre),
  }
}

function patchMemoryItem(
  userId: string,
  trackId: string,
  patch: Partial<ListeningHistoryItem>,
) {
  const history = readHistory(userId)
  const index = history.findIndex(
    (entry) => entry.id === trackId && entry.type === 'track',
  )
  if (index < 0) return
  history[index] = { ...history[index], ...patch }
  writeHistory(userId, history)
}

/**
 * Upsert no Appwrite por user_id + track_id.
 * Colunas: user_id, track_id, title, artist, cover_url, genre,
 * play_count, last_played_at (ISO), listened_seconds.
 */
export async function upsertListeningHistoryRemote(
  userId: string,
  item: ListeningHistoryItem,
): Promise<void> {
  // Sem userId / sessão: zero requests à listening_history (evita 401).
  if (!userId?.trim()) return
  if (!hasActiveAppwriteSession()) return
  if (!item?.id || item.type !== 'track') return

  const key = upsertKey(userId, item.id, item.type)
  const previous = upsertInFlight.get(key)
  const run = async () => {
    if (previous) {
      try {
        await previous
      } catch {
        // continua mesmo se o anterior falhou
      }
    }

    const permissions = [
      Permission.read(Role.user(userId)),
      Permission.update(Role.user(userId)),
      Permission.delete(Role.user(userId)),
    ]

    const existing = await findRemoteRow(userId, item.id)
    const meta = buildTrackMetadata(item)
    const lastPlayedAt = new Date().toISOString()

    if (existing?.$id) {
      const nextCount = (Number(existing.play_count) || 0) + 1
      const existingSeconds = Math.max(
        0,
        Math.floor(Number(existing.listened_seconds) || 0),
      )
      const nextSeconds = Math.max(
        existingSeconds,
        Math.floor(item.listenedSeconds || 0),
      )

      await writeRowWithListenedSecondsFallback(async (includeSeconds) => {
        await tablesDB.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: LISTENING_HISTORY_TABLE_ID,
          rowId: existing.$id,
          data: withOptionalListenedSeconds(
            {
              ...meta,
              play_count: nextCount,
              last_played_at: lastPlayedAt,
            },
            includeSeconds ? nextSeconds : undefined,
          ),
        })
      })

      patchMemoryItem(userId, item.id, {
        remoteRowId: existing.$id,
        playCount: Math.max(item.playCount, nextCount),
        lastPlayedAt: Math.max(
          item.lastPlayedAt,
          Date.parse(lastPlayedAt) || Date.now(),
        ),
        listenedSeconds: nextSeconds,
      })
      return
    }

    let createdId = ''
    const initialSeconds = Math.max(0, Math.floor(item.listenedSeconds || 0))
    await writeRowWithListenedSecondsFallback(async (includeSeconds) => {
      const created = await tablesDB.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: LISTENING_HISTORY_TABLE_ID,
        rowId: ID.unique(),
        data: withOptionalListenedSeconds(
          {
            user_id: userId,
            track_id: item.id,
            ...meta,
            play_count: 1,
            last_played_at: lastPlayedAt,
          },
          includeSeconds ? initialSeconds : undefined,
        ),
        permissions,
      })
      createdId = created.$id
    })

    patchMemoryItem(userId, item.id, {
      remoteRowId: createdId || undefined,
      listenedSeconds: initialSeconds,
    })
  }

  const promise = run().finally(() => {
    if (upsertInFlight.get(key) === promise) {
      upsertInFlight.delete(key)
    }
  })
  upsertInFlight.set(key, promise)
  await promise
}

/**
 * Incrementa listened_seconds no Appwrite com os segundos reais do PlayerContext.
 * Cria a linha se ainda não existir (play_count mínimo 1).
 */
export async function incrementListenedSecondsRemote(
  userId: string,
  input: {
    trackId: string
    title: string
    artist?: string
    coverUrl?: string
    genre?: string
    seconds: number
  },
): Promise<void> {
  // Sem userId / sessão: zero requests ao Appwrite (evita 401 em visitante).
  if (!userId?.trim()) return
  if (!hasActiveAppwriteSession()) return
  const seconds = Math.floor(input.seconds)
  if (!input.trackId || !(seconds > 0)) return

  const key = `seconds:${userId}:${input.trackId}`
  const previous = secondsInFlight.get(key)

  const run = async () => {
    if (previous) {
      try {
        await previous
      } catch {
        // ignore
      }
    }

    const permissions = [
      Permission.read(Role.user(userId)),
      Permission.update(Role.user(userId)),
      Permission.delete(Role.user(userId)),
    ]

    const meta = {
      title: clampField(input.title || 'Faixa', REMOTE_LIMITS.title),
      artist: clampField(input.artist || '', REMOTE_LIMITS.artist),
      cover_url: clampField(input.coverUrl || '', REMOTE_LIMITS.cover_url),
      genre: clampField(input.genre || '', REMOTE_LIMITS.genre),
    }

    // Sem coluna no schema: atualiza só o cache local (evita 400 em loop)
    if (!supportsListenedSeconds) {
      const history = readHistory(userId)
      const index = history.findIndex(
        (entry) => entry.id === input.trackId && entry.type === 'track',
      )
      if (index >= 0) {
        history[index] = {
          ...history[index],
          title: meta.title || history[index].title,
          subtitle: meta.artist || history[index].subtitle,
          coverUrl: meta.cover_url || history[index].coverUrl,
          genre: meta.genre || history[index].genre,
          listenedSeconds:
            Math.max(0, Math.floor(history[index].listenedSeconds || 0)) +
            seconds,
          lastPlayedAt: Date.now(),
        }
        const [updated] = history.splice(index, 1)
        history.unshift(updated)
        writeHistory(userId, history)
      }
      return
    }

    const existing = await findRemoteRow(userId, input.trackId)
    const lastPlayedAt = new Date().toISOString()

    if (existing?.$id) {
      const nextSeconds =
        Math.max(0, Math.floor(Number(existing.listened_seconds) || 0)) + seconds

      await writeRowWithListenedSecondsFallback(async (includeSeconds) => {
        await tablesDB.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: LISTENING_HISTORY_TABLE_ID,
          rowId: existing.$id,
          data: withOptionalListenedSeconds(
            {
              ...meta,
              last_played_at: lastPlayedAt,
            },
            includeSeconds ? nextSeconds : undefined,
          ),
        })
      })

      const history = readHistory(userId)
      const index = history.findIndex(
        (entry) => entry.id === input.trackId && entry.type === 'track',
      )
      if (index >= 0) {
        history[index] = {
          ...history[index],
          ...meta,
          subtitle: meta.artist || history[index].subtitle,
          coverUrl: meta.cover_url || history[index].coverUrl,
          genre: meta.genre || history[index].genre,
          remoteRowId: existing.$id,
          listenedSeconds: nextSeconds,
          lastPlayedAt: Date.parse(lastPlayedAt) || Date.now(),
        }
        // Mantém no topo
        const [updated] = history.splice(index, 1)
        history.unshift(updated)
        writeHistory(userId, history)
      }
      return
    }

    let createdId = ''
    await writeRowWithListenedSecondsFallback(async (includeSeconds) => {
      const created = await tablesDB.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: LISTENING_HISTORY_TABLE_ID,
        rowId: ID.unique(),
        data: withOptionalListenedSeconds(
          {
            user_id: userId,
            track_id: input.trackId,
            ...meta,
            play_count: 1,
            last_played_at: lastPlayedAt,
          },
          includeSeconds ? seconds : undefined,
        ),
        permissions,
      })
      createdId = created.$id
    })

    const history = readHistory(userId)
    history.unshift({
      id: input.trackId,
      type: 'track',
      title: meta.title,
      subtitle: meta.artist,
      coverUrl: meta.cover_url,
      genre: meta.genre,
      playCount: 1,
      lastPlayedAt: Date.parse(lastPlayedAt) || Date.now(),
      listenedSeconds: seconds,
      artists: meta.artist ? [{ name: meta.artist }] : undefined,
      album: meta.cover_url ? { images: [{ url: meta.cover_url }] } : null,
      remoteRowId: createdId || undefined,
    })
    writeHistory(userId, history)
  }

  const promise = run().finally(() => {
    if (secondsInFlight.get(key) === promise) {
      secondsInFlight.delete(key)
    }
  })
  secondsInFlight.set(key, promise)
  await promise
}

/** Alias: mesma trava de sessão Appwrite (visitante = no-op). */
export const incrementListenedSeconds = incrementListenedSecondsRemote

/**
 * Registra play no cache em memória (otimista)
 * e dispara upsert assíncrono no Appwrite para faixas.
 * Sem localStorage para usuários autenticados.
 */
export function recordListeningPlay(input: RecordListeningInput): void {
  const userId = resolveListeningUserId()
  // Visitante sem sessão: não grava nem agenda upsert Appwrite.
  if (!userId?.trim() || !hasActiveAppwriteSession()) return
  if (!input?.id || !input.title) return

  const subtitle = input.subtitle?.trim() || ''
  const coverUrl = input.coverUrl?.trim() || ''
  const genre = inferListeningGenre(input.title, subtitle, input.genre)
  const now = Date.now()

  const history = readHistory(userId)
  const existingIndex = history.findIndex(
    (item) => item.id === input.id && item.type === input.type,
  )

  let nextItem: ListeningHistoryItem

  if (existingIndex >= 0) {
    const existing = history[existingIndex]
    history.splice(existingIndex, 1)
    nextItem = {
      ...existing,
      title: input.title,
      subtitle: subtitle || existing.subtitle,
      coverUrl: coverUrl || existing.coverUrl,
      genre: genre || existing.genre,
      playCount: existing.playCount + 1,
      lastPlayedAt: now,
      listenedSeconds: existing.listenedSeconds || 0,
      artists: input.artists ?? existing.artists,
      album: input.album ?? existing.album,
      duration_ms: input.duration_ms ?? existing.duration_ms,
    }
    history.unshift(nextItem)
  } else {
    nextItem = {
      id: input.id,
      type: input.type,
      title: input.title,
      subtitle,
      coverUrl,
      genre,
      playCount: 1,
      lastPlayedAt: now,
      listenedSeconds: 0,
      artists: input.artists,
      album: input.album,
      duration_ms: input.duration_ms,
    }
    history.unshift(nextItem)
  }

  writeHistory(userId, history)

  if (input.type === 'track') {
    const key = upsertKey(userId, nextItem.id, nextItem.type)
    const pending = upsertDelayTimers.get(key)
    if (pending != null) clearTimeout(pending)

    // Memória já atualizada; rede só após o atraso (prioridade ao áudio/página).
    const snapshot = nextItem
    upsertDelayTimers.set(
      key,
      setTimeout(() => {
        upsertDelayTimers.delete(key)
        void upsertListeningHistoryRemote(userId, snapshot).catch((error) => {
          console.warn('[Azuri] Upsert listening_history falhou:', error)
        })
      }, LISTENING_HISTORY_REMOTE_DELAY_MS),
    )
  }
}

/** Score combinando frequência e recência (mais alto = mais relevante). */
export function listeningHistoryScore(
  item: ListeningHistoryItem,
  now = Date.now(),
): number {
  const ageMs = Math.max(0, now - item.lastPlayedAt)
  const dayMs = 86_400_000
  const recencyBoost =
    ageMs < dayMs
      ? 8
      : ageMs < 3 * dayMs
        ? 5
        : ageMs < 7 * dayMs
          ? 3
          : ageMs < 30 * dayMs
            ? 1
            : 0
  return item.playCount * 4 + recencyBoost + item.lastPlayedAt / 1e15
}

export function sortListeningHistory(
  items: ListeningHistoryItem[],
): ListeningHistoryItem[] {
  const now = Date.now()
  return [...items].sort(
    (a, b) =>
      listeningHistoryScore(b, now) - listeningHistoryScore(a, now) ||
      b.lastPlayedAt - a.lastPlayedAt,
  )
}

export function subscribeListeningHistory(
  listener: () => void,
  userId?: string | null,
): () => void {
  const onCustom = (event: Event) => {
    if (!userId) {
      listener()
      return
    }
    const detail = (event as CustomEvent<{ userId?: string }>).detail
    if (!detail?.userId || detail.userId === userId) listener()
  }

  window.addEventListener(LISTENING_HISTORY_UPDATED_EVENT, onCustom)
  return () => {
    window.removeEventListener(LISTENING_HISTORY_UPDATED_EVENT, onCustom)
  }
}
