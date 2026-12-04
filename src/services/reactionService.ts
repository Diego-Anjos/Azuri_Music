import {
  APPWRITE_DATABASE_ID,
  ID,
  Permission,
  Query,
  Role,
  TRACK_REACTIONS_TABLE_ID,
  tablesDB,
} from '../lib/appwrite'

const LOCAL_REACTIONS_KEY = 'azuri-music-reaction-pins'

export type TrackReaction = {
  id: string
  trackId: string
  userId: string
  userName: string
  emoji: string
  timestampSeconds: number
  progressPercent: number
}

export type AddTrackReactionInput = {
  trackId: string
  userId: string
  userName: string
  emoji: string
  timestampSeconds: number
  progressPercent: number
}

type LocalReactionsStore = Record<string, TrackReaction[]>

type TrackKeySource = {
  id?: string | null
  name?: string | null
  artists?: Array<{ name?: string | null }> | null
}

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
}

/** Chave estável para o mural da faixa (id Spotify/local ou slug artista-título). */
export function resolveTrackReactionKey(track: TrackKeySource): string {
  const id = typeof track.id === 'string' ? track.id.trim() : ''
  if (id) return id

  const artist =
    track.artists
      ?.map((item) => item.name?.trim())
      .filter(Boolean)
      .join(' ') ?? ''
  const title = track.name?.trim() ?? ''
  const slug = slugify(`${artist}-${title}`)
  return slug || 'unknown-track'
}

function readLocalStore(): LocalReactionsStore {
  try {
    const raw = localStorage.getItem(LOCAL_REACTIONS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as LocalReactionsStore
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeLocalStore(store: LocalReactionsStore) {
  try {
    localStorage.setItem(LOCAL_REACTIONS_KEY, JSON.stringify(store))
  } catch {
    // quota / private mode
  }
}

function normalizeReaction(
  row: Partial<TrackReaction> & { $id?: string },
  fallbackTrackId: string,
): TrackReaction | null {
  const id = String(row.id ?? row.$id ?? '').trim()
  const emoji = String(row.emoji ?? '').trim()
  if (!id || !emoji) return null

  const timestampSeconds = Number(row.timestampSeconds)
  const progressPercent = Number(row.progressPercent)

  return {
    id,
    trackId: String(row.trackId ?? fallbackTrackId),
    userId: String(row.userId ?? ''),
    userName: String(row.userName ?? 'Ouvinte').trim() || 'Ouvinte',
    emoji,
    timestampSeconds: Number.isFinite(timestampSeconds)
      ? Math.max(0, timestampSeconds)
      : 0,
    progressPercent: Number.isFinite(progressPercent)
      ? Math.min(100, Math.max(0, progressPercent))
      : 0,
  }
}

export function loadLocalTrackReactions(trackKey: string): TrackReaction[] {
  const store = readLocalStore()
  const rows = store[trackKey]
  if (!Array.isArray(rows)) return []
  return rows
    .map((row) => normalizeReaction(row, trackKey))
    .filter((row): row is TrackReaction => row != null)
    .sort((a, b) => a.timestampSeconds - b.timestampSeconds)
}

export function saveLocalTrackReactions(
  trackKey: string,
  reactions: TrackReaction[],
) {
  const store = readLocalStore()
  store[trackKey] = reactions
  writeLocalStore(store)
}

function upsertLocalReaction(reaction: TrackReaction) {
  const current = loadLocalTrackReactions(reaction.trackId)
  const without = current.filter((item) => item.id !== reaction.id)
  without.push(reaction)
  without.sort((a, b) => a.timestampSeconds - b.timestampSeconds)
  saveLocalTrackReactions(reaction.trackId, without)
}

/**
 * Lista reações remotas da faixa (ordenadas por timestamp).
 * Fallback silencioso para localStorage se a tabela estiver indisponível.
 */
export async function getTrackReactions(
  trackKey: string,
): Promise<TrackReaction[]> {
  const key = trackKey.trim()
  if (!key) return []

  const local = loadLocalTrackReactions(key)

  try {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: TRACK_REACTIONS_TABLE_ID,
      queries: [
        Query.equal('trackId', key),
        Query.orderAsc('timestampSeconds'),
        Query.limit(100),
      ],
    })

    const remote = result.rows
      .map((row) =>
        normalizeReaction(
          row as unknown as Partial<TrackReaction> & { $id?: string },
          key,
        ),
      )
      .filter((row): row is TrackReaction => row != null)

    saveLocalTrackReactions(key, remote)
    return remote
  } catch {
    return local
  }
}

/**
 * Persiste uma reação. Com sessão: createRow no Appwrite + cache local.
 * Sem userId / falha remota: só localStorage (silencioso).
 */
export async function addTrackReaction(
  input: AddTrackReactionInput,
): Promise<TrackReaction> {
  const trackId = input.trackId.trim()
  const emoji = input.emoji.trim()
  const userName = input.userName.trim() || 'Ouvinte'
  const userId = input.userId.trim()

  const base: TrackReaction = {
    id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    trackId,
    userId,
    userName,
    emoji,
    timestampSeconds: Math.max(0, Number(input.timestampSeconds) || 0),
    progressPercent: Math.min(
      100,
      Math.max(0, Number(input.progressPercent) || 0),
    ),
  }

  if (!trackId || !emoji) {
    return base
  }

  if (!userId) {
    upsertLocalReaction(base)
    return base
  }

  try {
    const created = await tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: TRACK_REACTIONS_TABLE_ID,
      rowId: ID.unique(),
      data: {
        trackId,
        userId,
        userName,
        emoji,
        timestampSeconds: base.timestampSeconds,
        progressPercent: base.progressPercent,
      },
      permissions: [
        Permission.read(Role.any()),
        Permission.update(Role.user(userId)),
        Permission.delete(Role.user(userId)),
      ],
    })

    const saved: TrackReaction = {
      ...base,
      id: created.$id,
    }
    upsertLocalReaction(saved)
    return saved
  } catch {
    upsertLocalReaction(base)
    return base
  }
}
