import {
  APPWRITE_DATABASE_ID,
  LIKED_TRACKS_TABLE_ID,
  ID,
  Query,
  ownerPermissions,
  tablesDB,
  type LikedTrackRow,
} from '../lib/appwrite'
import {
  getLikedTracks,
  replaceLikedTracks,
  toggleLikedTrack,
  type LikedTrackEntry,
  type LibraryTrack,
} from './libraryStorage'
import { inferListeningGenre, resolveListeningUserId } from './listeningHistory'
import { getUserProfile } from './userProfileService'

export const LIKED_TRACKS_REMOTE_LIMIT = 100

const REMOTE_LIMITS = {
  title: 200,
  artist: 200,
  cover_url: 500,
  genre: 60,
  album: 200,
  release_date: 32,
} as const

/** Evita create/delete concorrentes duplicados para o mesmo user+track. */
const syncInFlight = new Map<string, Promise<void>>()

/** Evita spam de warn 401 enquanto a sessão/banco sincroniza. */
let likedAuthFailureSilenced = false

/**
 * Schema liked_tracks: false após o Appwrite rejeitar album/release_date.
 * Persistido em localStorage para não repetir POST 400 em novas sessões.
 */
const LIKED_SCHEMA_EXTENDED_KEY = 'azuri_liked_tracks_schema_extended_v1'

function readSupportsExtendedMetadata(): boolean {
  try {
    if (localStorage.getItem(LIKED_SCHEMA_EXTENDED_KEY) === '0') return false
  } catch {
    /* ignore */
  }
  return true
}

let supportsExtendedMetadata = readSupportsExtendedMetadata()

function markExtendedMetadataUnsupported(): void {
  supportsExtendedMetadata = false
  try {
    localStorage.setItem(LIKED_SCHEMA_EXTENDED_KEY, '0')
  } catch {
    /* ignore */
  }
}

function isUnknownExtendedAttributeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const message = String((error as { message?: string }).message ?? '')
  return /unknown attribute:?\s*"?(album|release_date)"?/i.test(message)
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

function clampField(value: string | undefined, max: number): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed.length <= max) return trimmed
  return trimmed.slice(0, max)
}

function parseLikedAt(value: string | number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return Date.now()
}

function rowToLikedEntry(row: LikedTrackRow): LikedTrackEntry | null {
  const trackId = row.track_id?.trim()
  if (!trackId) return null

  const coverUrl = row.cover_url?.trim() || ''
  const title = row.title?.trim() || 'Faixa curtida'
  const artist = row.artist?.trim() || 'Artista'
  const albumName = row.album?.trim() || undefined
  const releaseDate = row.release_date?.trim() || undefined
  const duration =
    typeof row.duration === 'number' && Number.isFinite(row.duration)
      ? row.duration
      : undefined

  const hasAlbumMeta = Boolean(albumName || releaseDate || coverUrl)

  return {
    id: trackId,
    name: title,
    artists: [{ name: artist }],
    album: hasAlbumMeta
      ? {
          name: albumName,
          release_date: releaseDate,
          images: coverUrl ? [{ url: coverUrl }] : null,
        }
      : null,
    duration_ms: duration,
    likedAt: parseLikedAt(row.liked_at),
  }
}

function buildRemotePayload(track: LibraryTrack | LikedTrackEntry) {
  const artist =
    track.artists?.map((a) => a.name).filter(Boolean).join(', ') || 'Artista'
  const coverUrl = track.album?.images?.[0]?.url ?? ''
  const genre = inferListeningGenre(track.name, artist)
  const albumName = track.album?.name?.trim() || ''
  const releaseDate = track.album?.release_date?.trim() || ''

  return {
    title: clampField(track.name, REMOTE_LIMITS.title),
    artist: clampField(artist, REMOTE_LIMITS.artist),
    cover_url: clampField(coverUrl, REMOTE_LIMITS.cover_url),
    genre: clampField(genre, REMOTE_LIMITS.genre),
    album: clampField(albumName, REMOTE_LIMITS.album) || null,
    release_date: clampField(releaseDate, REMOTE_LIMITS.release_date) || null,
    duration:
      typeof track.duration_ms === 'number' && Number.isFinite(track.duration_ms)
        ? Math.max(0, Math.round(track.duration_ms))
        : 0,
  }
}

async function findLikedRow(
  userId: string,
  trackId: string,
): Promise<LikedTrackRow | null> {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: LIKED_TRACKS_TABLE_ID,
    queries: [
      Query.equal('user_id', userId),
      Query.equal('track_id', trackId),
      Query.limit(1),
    ],
  })
  const row = result.rows[0] as unknown as LikedTrackRow | undefined
  return row ?? null
}

/**
 * Busca TODAS as curtidas remotas (Appwrite default = 25 sem Query.limit).
 * Usa Query.limit(100) + cursorAfter até esgotar o resultado.
 */
async function fetchAllLikedRows(userId: string): Promise<LikedTrackRow[]> {
  const all: LikedTrackRow[] = []
  let cursor: string | undefined
  const pageSize = LIKED_TRACKS_REMOTE_LIMIT
  const maxRows = 5000

  while (all.length < maxRows) {
    const queries = [
      Query.equal('user_id', userId),
      Query.orderDesc('liked_at'),
      Query.limit(pageSize),
    ]
    if (cursor) queries.push(Query.cursorAfter(cursor))

    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: LIKED_TRACKS_TABLE_ID,
      queries,
    })

    const rows = result.rows as unknown as LikedTrackRow[]
    if (rows.length === 0) break

    all.push(...rows)
    if (rows.length < pageSize) break

    const lastId = rows[rows.length - 1]?.$id
    if (!lastId || lastId === cursor) break
    cursor = lastId
  }

  return all
}

/**
 * Busca curtidas remotas e sincroniza localStorage + UI (perfil / biblioteca).
 */
export async function syncLikedTracksFromRemote(
  userId?: string | null,
): Promise<LikedTrackEntry[]> {
  const id = userId?.trim() || resolveListeningUserId()
  if (!id) return getLikedTracks()

  try {
    const rows = await fetchAllLikedRows(id)
    const remote = rows
      .map(rowToLikedEntry)
      .filter((item): item is LikedTrackEntry => item != null)

    likedAuthFailureSilenced = false
    replaceLikedTracks(remote)
    return getLikedTracks()
  } catch (error) {
    // 401: fallback silencioso para localStorage (sessão ainda hidratando)
    if (isUnauthorizedError(error)) {
      if (!likedAuthFailureSilenced) {
        likedAuthFailureSilenced = true
        console.info(
          '[Azuri] liked_tracks remoto indisponível (401) — usando localStorage',
        )
      }
      return getLikedTracks()
    }
    console.warn('[Azuri] Falha ao sincronizar liked_tracks:', error)
    return getLikedTracks()
  }
}

async function createLikedTrackRemote(
  userId: string,
  track: LibraryTrack | LikedTrackEntry,
  likedAtIso: string,
): Promise<void> {
  const existing = await findLikedRow(userId, track.id)
  if (existing) return

  const meta = buildRemotePayload(track)
  const { album: _a, release_date: _r, ...core } = meta
  void _a
  void _r
  const permissions = ownerPermissions(userId)

  const insert = (fields: typeof core | typeof meta) =>
    tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: LIKED_TRACKS_TABLE_ID,
      rowId: ID.unique(),
      data: {
        user_id: userId,
        track_id: track.id,
        ...fields,
        liked_at: likedAtIso,
      },
      permissions,
    })

  if (!supportsExtendedMetadata) {
    await insert(core)
    return
  }

  try {
    await insert(meta)
  } catch (error) {
    if (!isUnknownExtendedAttributeError(error)) throw error
    markExtendedMetadataUnsupported()
    await insert(core)
  }
}

async function deleteLikedTrackRemote(
  userId: string,
  trackId: string,
): Promise<void> {
  const existing = await findLikedRow(userId, trackId)
  if (!existing?.$id) return

  await tablesDB.deleteRow({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: LIKED_TRACKS_TABLE_ID,
    rowId: existing.$id,
  })
}

/**
 * Persistência remota em background após toggle local otimista.
 */
export async function persistLikedTrackChange(
  track: LibraryTrack | LikedTrackEntry,
  liked: boolean,
): Promise<void> {
  const userId = resolveListeningUserId()
  if (!userId || !track?.id) return

  // Visitante / sessão inválida — só local.
  try {
    const profile = getUserProfile()
    if (!profile.isAuthenticated) return
  } catch {
    return
  }

  const key = `${userId}:${track.id}`
  const previous = syncInFlight.get(key)
  const run = (async () => {
    if (previous) {
      try {
        await previous
      } catch {
        // continua com a ação mais recente
      }
    }

    if (liked) {
      const likedAt =
        'likedAt' in track && typeof track.likedAt === 'number'
          ? new Date(track.likedAt).toISOString()
          : new Date().toISOString()
      await createLikedTrackRemote(userId, track, likedAt)
    } else {
      await deleteLikedTrackRemote(userId, track.id)
    }
  })()

  syncInFlight.set(key, run)
  try {
    await run
    likedAuthFailureSilenced = false
  } catch (error) {
    if (isUnauthorizedError(error)) {
      if (!likedAuthFailureSilenced) {
        likedAuthFailureSilenced = true
        console.info(
          '[Azuri] Persistência remota de curtida ignorada (401) — mantido no localStorage',
        )
      }
      return
    }
    console.warn('[Azuri] Falha ao persistir curtida remota:', error)
  } finally {
    if (syncInFlight.get(key) === run) syncInFlight.delete(key)
  }
}

/** Alias explícito — toggle local otimista + sync Appwrite em background. */
export function toggleLike(
  trackOrId: string | LibraryTrack | Record<string, unknown>,
): boolean {
  return toggleLikedTrack(trackOrId)
}
