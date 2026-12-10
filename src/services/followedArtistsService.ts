import {
  APPWRITE_DATABASE_ID,
  FOLLOWED_ARTISTS_TABLE_ID,
  ID,
  Permission,
  Query,
  Role,
  isValidAppwriteTableId,
  tablesDB,
  type FollowedArtistRow,
} from '../lib/appwrite'
import {
  getFollowingArtists,
  replaceFollowingArtists,
  toggleFollowArtist,
  type FollowingArtist,
} from './libraryStorage'
import { resolveListeningUserId } from './listeningHistory'
import { getUserProfile } from './userProfileService'

export const FOLLOWED_ARTISTS_REMOTE_LIMIT = 100

const REMOTE_LIMITS = {
  artist_name: 200,
  avatar_url: 500,
  genres: 250,
} as const

/** Evita create/delete concorrentes duplicados para o mesmo user+artist. */
const syncInFlight = new Map<string, Promise<void>>()

/** Deduplica syncFollowedArtistsFromRemote concorrentes por userId. */
const inFlightSyncByUserId = new Map<string, Promise<FollowingArtist[]>>()

/** Cooldown após falha de rede — evita storm de retries automáticos. */
const syncFailureCooldownUntilByUserId = new Map<string, number>()
const SYNC_FAILURE_COOLDOWN_MS = 15_000

/** Evita spam de warn 401 enquanto a sessão/banco sincroniza. */
let followedAuthFailureSilenced = false

/** Evita 400 do Appwrite quando o Table ID ainda é placeholder. */
let followedInvalidTableIdWarned = false

function isNetworkFetchError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof TypeError) return true
  const message = String(
    error instanceof Error
      ? error.message
      : ((error as { message?: string }).message ?? error),
  )
  return /failed to fetch|networkerror|load failed|network request failed|err_insufficient_resources/i.test(
    message,
  )
}

function canUseRemoteFollowedArtists(): boolean {
  if (isValidAppwriteTableId(FOLLOWED_ARTISTS_TABLE_ID)) return true
  if (!followedInvalidTableIdWarned) {
    followedInvalidTableIdWarned = true
    console.warn(
      '[Azuri] FOLLOWED_ARTISTS_TABLE_ID inválido/placeholder — sync remoto desativado',
    )
  }
  return false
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

/**
 * Normaliza artist_id: Spotify, SoundCloud (`sc-user-...`) ou slug do nome.
 */
export function normalizeArtistId(
  artistId: string | undefined,
  artistName?: string,
): string {
  const raw = artistId?.trim() ?? ''
  if (raw) {
    if (raw.startsWith('sc-user-') || raw.startsWith('sc-')) return raw
    if (/^[0-9A-Za-z]{22}$/.test(raw)) return raw // Spotify ID típico
    if (/^[0-9a-zA-Z:_-]+$/.test(raw)) return raw
  }

  const slugSource = (artistName?.trim() || raw || 'artist')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)

  return slugSource || 'artist'
}

function parseFollowedAt(value: string | number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return Date.now()
}

function parseGenresField(value: string | undefined): string[] | undefined {
  if (!value?.trim()) return undefined
  const genres = value
    .split(/[,|;]/)
    .map((part) => part.trim())
    .filter(Boolean)
  return genres.length > 0 ? genres : undefined
}

function genresToField(genres: string[] | undefined): string {
  if (!genres || genres.length === 0) return ''
  return clampField(genres.join(', '), REMOTE_LIMITS.genres)
}

function rowToFollowingArtist(row: FollowedArtistRow): FollowingArtist | null {
  const artistId = normalizeArtistId(row.artist_id, row.artist_name)
  if (!artistId) return null

  return {
    id: artistId,
    name: row.artist_name?.trim() || 'Artista',
    imageUrl: row.avatar_url?.trim() || undefined,
    genres: parseGenresField(row.genres),
    followedAt: parseFollowedAt(row.followed_at),
  }
}

function mergeFollowedArtists(
  remote: FollowingArtist[],
  local: FollowingArtist[],
): FollowingArtist[] {
  const byId = new Map<string, FollowingArtist>()

  for (const artist of remote) {
    byId.set(artist.id, { ...artist })
  }

  for (const artist of local) {
    const existing = byId.get(artist.id)
    if (!existing) {
      byId.set(artist.id, { ...artist })
      continue
    }

    byId.set(artist.id, {
      id: existing.id,
      name: existing.name || artist.name,
      imageUrl: existing.imageUrl || artist.imageUrl,
      genres:
        existing.genres && existing.genres.length > 0
          ? existing.genres
          : artist.genres,
      followedAt: Math.max(
        existing.followedAt ?? 0,
        artist.followedAt ?? 0,
      ),
    })
  }

  return [...byId.values()].sort(
    (a, b) => (b.followedAt ?? 0) - (a.followedAt ?? 0),
  )
}

async function findFollowedRow(
  userId: string,
  artistId: string,
): Promise<FollowedArtistRow | null> {
  if (!canUseRemoteFollowedArtists()) return null

  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: FOLLOWED_ARTISTS_TABLE_ID,
    queries: [
      Query.equal('user_id', userId),
      Query.equal('artist_id', artistId),
      Query.limit(1),
    ],
  })
  const row = result.rows[0] as unknown as FollowedArtistRow | undefined
  return row ?? null
}

/**
 * Busca TODOS os followed_artists remotos (Appwrite default = 25 sem Query.limit).
 * Usa Query.limit(100) + cursorAfter até esgotar o resultado.
 * Trava: maxPages=20 + aborta se rows vazias ou cursor não avança.
 */
async function fetchAllFollowedRows(userId: string): Promise<FollowedArtistRow[]> {
  const all: FollowedArtistRow[] = []
  let cursor: string | undefined
  const pageSize = FOLLOWED_ARTISTS_REMOTE_LIMIT
  const maxPages = 20

  for (let page = 0; page < maxPages; page++) {
    const queries = [
      Query.equal('user_id', userId),
      Query.orderDesc('followed_at'),
      Query.limit(pageSize),
    ]
    if (cursor) queries.push(Query.cursorAfter(cursor))

    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: FOLLOWED_ARTISTS_TABLE_ID,
      queries,
    })

    const rows = result.rows as unknown as FollowedArtistRow[]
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
 * Busca followed_artists remotos, mescla com cache local e atualiza a UI.
 * Deduplica chamadas concorrentes por userId e aplica cooldown de 15s em falha de rede.
 */
export async function syncFollowedArtistsFromRemote(
  userId?: string | null,
): Promise<FollowingArtist[]> {
  const id = userId?.trim() || resolveListeningUserId()
  if (!id) return getFollowingArtists()

  const local = getFollowingArtists(id)
  if (!canUseRemoteFollowedArtists()) return local

  const cooldownUntil = syncFailureCooldownUntilByUserId.get(id) ?? 0
  if (Date.now() < cooldownUntil) {
    return local
  }

  const inFlight = inFlightSyncByUserId.get(id)
  if (inFlight) return inFlight

  const run = (async (): Promise<FollowingArtist[]> => {
    try {
      const rows = await fetchAllFollowedRows(id)
      const remote = rows
        .map(rowToFollowingArtist)
        .filter((item): item is FollowingArtist => item != null)

      followedAuthFailureSilenced = false
      syncFailureCooldownUntilByUserId.delete(id)
      const merged = mergeFollowedArtists(remote, local)
      replaceFollowingArtists(merged, id)
      return getFollowingArtists(id)
    } catch (error) {
      if (isNetworkFetchError(error)) {
        syncFailureCooldownUntilByUserId.set(
          id,
          Date.now() + SYNC_FAILURE_COOLDOWN_MS,
        )
      }

      // 401 / rede: fallback silencioso para cache local
      if (isUnauthorizedError(error)) {
        if (!followedAuthFailureSilenced) {
          followedAuthFailureSilenced = true
          console.info(
            '[Azuri] followed_artists remoto indisponível (401) — usando localStorage',
          )
        }
        return local
      }
      console.warn('[Azuri] Falha ao sincronizar followed_artists:', error)
      return local
    }
  })()

  inFlightSyncByUserId.set(id, run)
  void run.finally(() => {
    if (inFlightSyncByUserId.get(id) === run) {
      inFlightSyncByUserId.delete(id)
    }
  })
  return run
}

async function createFollowedArtistRemote(
  userId: string,
  artist: FollowingArtist,
  followedAtIso: string,
): Promise<void> {
  if (!canUseRemoteFollowedArtists()) return

  const artistId = normalizeArtistId(artist.id, artist.name)
  const existing = await findFollowedRow(userId, artistId)
  if (existing) return

  await tablesDB.createRow({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: FOLLOWED_ARTISTS_TABLE_ID,
    rowId: ID.unique(),
    data: {
      user_id: userId,
      artist_id: artistId,
      artist_name: clampField(artist.name, REMOTE_LIMITS.artist_name),
      avatar_url: clampField(artist.imageUrl, REMOTE_LIMITS.avatar_url),
      genres: genresToField(artist.genres),
      followed_at: followedAtIso,
    },
    permissions: [
      Permission.read(Role.user(userId)),
      Permission.update(Role.user(userId)),
      Permission.delete(Role.user(userId)),
    ],
  })
}

async function deleteFollowedArtistRemote(
  userId: string,
  artistId: string,
): Promise<void> {
  if (!canUseRemoteFollowedArtists()) return

  const normalizedId = normalizeArtistId(artistId)
  const existing = await findFollowedRow(userId, normalizedId)
  if (!existing?.$id) return

  await tablesDB.deleteRow({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: FOLLOWED_ARTISTS_TABLE_ID,
    rowId: existing.$id,
  })
}

/**
 * Persistência remota em background após toggle local otimista.
 */
export async function persistFollowedArtistChange(
  artist: FollowingArtist,
  following: boolean,
): Promise<void> {
  const userId = resolveListeningUserId()
  if (!userId || !artist?.id) return

  try {
    const profile = getUserProfile()
    if (!profile.isAuthenticated) return
  } catch {
    return
  }

  const artistId = normalizeArtistId(artist.id, artist.name)
  const key = `${userId}:${artistId}`
  const previous = syncInFlight.get(key)
  const run = (async () => {
    if (previous) {
      try {
        await previous
      } catch {
        // continua com a ação mais recente
      }
    }

    if (following) {
      const followedAt =
        typeof artist.followedAt === 'number' && Number.isFinite(artist.followedAt)
          ? new Date(artist.followedAt).toISOString()
          : new Date().toISOString()
      await createFollowedArtistRemote(
        userId,
        { ...artist, id: artistId },
        followedAt,
      )
    } else {
      await deleteFollowedArtistRemote(userId, artistId)
    }
  })()

  syncInFlight.set(key, run)
  try {
    await run
    followedAuthFailureSilenced = false
  } catch (error) {
    if (isUnauthorizedError(error)) {
      if (!followedAuthFailureSilenced) {
        followedAuthFailureSilenced = true
        console.info(
          '[Azuri] Persistência remota de follow ignorada (401) — mantido no localStorage',
        )
      }
      return
    }
    console.warn('[Azuri] Falha ao persistir follow remoto:', error)
  } finally {
    if (syncInFlight.get(key) === run) syncInFlight.delete(key)
  }
}

/** Alias explícito — toggle local otimista + sync Appwrite em background. */
export function toggleFollow(artist: FollowingArtist): boolean {
  return toggleFollowArtist(artist)
}
