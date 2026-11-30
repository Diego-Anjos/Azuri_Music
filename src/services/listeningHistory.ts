import {
  APPWRITE_DATABASE_ID,
  LISTENING_HISTORY_TABLE_ID,
  ID,
  Permission,
  Query,
  Role,
  tablesDB,
  type ListeningHistoryRow,
} from '../lib/appwrite'
import { matchesUserGenres, textMatchesUserGenres } from '../utils/genreMatch'
import { hydrateRecentPlaysFromTracks } from './libraryStorage'
import { getUserProfile } from './userProfileService'

export const LISTENING_HISTORY_UPDATED_EVENT = 'azuri-listening-history-updated'
export const LISTENING_HISTORY_KEY_PREFIX = 'azuri_listening_history_'
export const LISTENING_HISTORY_REMOTE_LIMIT = 30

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

/** Evita upserts concorrentes duplicados para o mesmo user+track. */
const upsertInFlight = new Map<string, Promise<void>>()

function historyKey(userId: string): string {
  return `${LISTENING_HISTORY_KEY_PREFIX}${userId}`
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

function isValidItem(value: unknown): value is ListeningHistoryItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ListeningHistoryItem>
  return (
    typeof item.id === 'string' &&
    (item.type === 'track' || item.type === 'playlist') &&
    typeof item.title === 'string' &&
    typeof item.playCount === 'number' &&
    typeof item.lastPlayedAt === 'number'
  )
}

/** Resolve o userId autenticado; null = visitante (não persiste histórico). */
export function resolveListeningUserId(): string | null {
  try {
    const profile = getUserProfile()
    if (profile.isAuthenticated && profile.userId.trim()) {
      return profile.userId.trim()
    }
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
  try {
    const raw = localStorage.getItem(historyKey(userId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidItem).slice(0, HISTORY_MAX)
  } catch {
    return []
  }
}

function writeHistory(userId: string, entries: ListeningHistoryItem[]) {
  localStorage.setItem(
    historyKey(userId),
    JSON.stringify(entries.slice(0, HISTORY_MAX)),
  )
  emitUpdated(userId)
}

function parseLastPlayedAt(value: string | number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Appwrite às vezes grava segundos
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

function rowToListeningItem(row: ListeningHistoryRow): ListeningHistoryItem | null {
  const trackId = row.track_id?.trim()
  if (!trackId) return null

  const coverUrl = row.cover_url?.trim() || ''
  const title = row.title?.trim() || 'Faixa'
  const artist = row.artist?.trim() || ''

  return {
    id: trackId,
    type: 'track',
    title,
    subtitle: artist,
    coverUrl,
    genre: row.genre?.trim() || '',
    playCount: Math.max(1, Number(row.play_count) || 1),
    lastPlayedAt: parseLastPlayedAt(row.last_played_at),
    artists: artist ? [{ name: artist }] : undefined,
    album: coverUrl ? { images: [{ url: coverUrl }] } : null,
    remoteRowId: row.$id,
  }
}

function mergeHistories(
  local: ListeningHistoryItem[],
  remote: ListeningHistoryItem[],
): ListeningHistoryItem[] {
  const map = new Map<string, ListeningHistoryItem>()

  const keyOf = (item: ListeningHistoryItem) => `${item.type}:${item.id}`

  for (const item of remote) {
    map.set(keyOf(item), item)
  }

  for (const item of local) {
    const key = keyOf(item)
    const existing = map.get(key)
    if (!existing) {
      map.set(key, item)
      continue
    }
    // Otimista local vence se for mais recente ou tiver mais plays
    if (
      item.lastPlayedAt > existing.lastPlayedAt ||
      item.playCount > existing.playCount
    ) {
      map.set(key, {
        ...existing,
        ...item,
        remoteRowId: item.remoteRowId || existing.remoteRowId,
        playCount: Math.max(item.playCount, existing.playCount),
        lastPlayedAt: Math.max(item.lastPlayedAt, existing.lastPlayedAt),
      })
    } else {
      map.set(key, {
        ...item,
        ...existing,
        remoteRowId: existing.remoteRowId || item.remoteRowId,
      })
    }
  }

  return [...map.values()]
    .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
    .slice(0, HISTORY_MAX)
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
  return readHistory(id).map((item) => ({ ...item }))
}

/**
 * Busca as últimas 30 faixas no Appwrite (last_played_at desc)
 * e sincroniza o cache local + Recém reproduzido.
 */
export async function syncListeningHistoryFromRemote(
  userId?: string | null,
): Promise<ListeningHistoryItem[]> {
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

    const merged = mergeHistories(readHistory(id), remoteItems)
    writeHistory(id, merged)
    mirrorRecentPlays(id, merged)
    return merged.map((item) => ({ ...item }))
  } catch (error) {
    console.warn('[Azuri] Falha ao sincronizar listening_history:', error)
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

function buildTrackMetadata(item: ListeningHistoryItem) {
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

/**
 * Upsert no Appwrite por user_id + track_id.
 * Se existir: play_count + 1 e last_played_at ISO.
 * Se não: cria com play_count: 1 e RLS do próprio usuário.
 */
export async function upsertListeningHistoryRemote(
  userId: string,
  item: ListeningHistoryItem,
): Promise<void> {
  if (!userId || !item?.id || item.type !== 'track') return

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
      await tablesDB.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: LISTENING_HISTORY_TABLE_ID,
        rowId: existing.$id,
        data: {
          ...meta,
          play_count: nextCount,
          last_played_at: lastPlayedAt,
        },
      })

      const history = readHistory(userId)
      const index = history.findIndex(
        (entry) => entry.id === item.id && entry.type === 'track',
      )
      if (index >= 0) {
        history[index] = {
          ...history[index],
          remoteRowId: existing.$id,
          playCount: Math.max(history[index].playCount, nextCount),
          lastPlayedAt: Math.max(
            history[index].lastPlayedAt,
            Date.parse(lastPlayedAt) || Date.now(),
          ),
        }
        writeHistory(userId, history)
      }
      return
    }

    const created = await tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: LISTENING_HISTORY_TABLE_ID,
      rowId: ID.unique(),
      data: {
        user_id: userId,
        track_id: item.id,
        ...meta,
        play_count: 1,
        last_played_at: lastPlayedAt,
      },
      permissions,
    })

    const history = readHistory(userId)
    const index = history.findIndex(
      (entry) => entry.id === item.id && entry.type === 'track',
    )
    if (index >= 0) {
      history[index] = {
        ...history[index],
        remoteRowId: created.$id,
      }
      writeHistory(userId, history)
    }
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
 * Registra play no cache local imediatamente (otimista)
 * e dispara upsert assíncrono no Appwrite para faixas.
 */
export function recordListeningPlay(input: RecordListeningInput): void {
  const userId = resolveListeningUserId()
  if (!userId || !input?.id || !input.title) return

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
      artists: input.artists,
      album: input.album,
      duration_ms: input.duration_ms,
    }
    history.unshift(nextItem)
  }

  writeHistory(userId, history)

  // Faixas: upsert remoto em background (UI já atualizou)
  if (input.type === 'track') {
    void upsertListeningHistoryRemote(userId, nextItem).catch((error) => {
      console.warn('[Azuri] Upsert listening_history falhou:', error)
    })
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

  const onStorage = (event: StorageEvent) => {
    if (!event.key?.startsWith(LISTENING_HISTORY_KEY_PREFIX)) return
    if (userId && event.key !== historyKey(userId)) return
    listener()
  }

  window.addEventListener(LISTENING_HISTORY_UPDATED_EVENT, onCustom)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(LISTENING_HISTORY_UPDATED_EVENT, onCustom)
    window.removeEventListener('storage', onStorage)
  }
}
