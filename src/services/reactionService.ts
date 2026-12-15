import {
  APPWRITE_DATABASE_ID,
  findProfileByUserId,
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

/** Cache em memória: userId → @handle (null = perfil sem username / falha). */
const handleByUserIdCache = new Map<string, string | null>()

/**
 * Normaliza handle com um único prefixo @ (ex.: think._mind → @think._mind).
 * Retorna '' se vazio ou se parecer nome completo (contém espaços).
 */
export function formatReactionHandle(value: string | null | undefined): string {
  const cleaned = String(value ?? '')
    .replace(/^@+/, '')
    .trim()
  if (!cleaned || /\s/.test(cleaned)) return ''
  return `@${cleaned}`
}

/**
 * Rótulo para tooltip: @handle quando possível; senão o userName salvo.
 */
export function displayReactionUserLabel(
  userName: string | null | undefined,
): string {
  const trimmed = String(userName ?? '').trim()
  if (!trimmed) return 'Ouvinte'
  return formatReactionHandle(trimmed) || trimmed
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

/**
 * Busca @handle atual do perfil (tabela profiles) com cache em memória.
 */
export async function resolveUserReactionHandle(
  userId: string,
): Promise<string | null> {
  const id = userId.trim()
  if (!id) return null

  if (handleByUserIdCache.has(id)) {
    return handleByUserIdCache.get(id) ?? null
  }

  try {
    const profile = await findProfileByUserId(id)
    const handle = formatReactionHandle(profile?.username)
    const value = handle || null
    handleByUserIdCache.set(id, value)
    return value
  } catch {
    handleByUserIdCache.set(id, null)
    return null
  }
}

async function enrichReactionsWithHandles(
  reactions: TrackReaction[],
): Promise<TrackReaction[]> {
  const uniqueIds = [
    ...new Set(
      reactions
        .map((item) => item.userId.trim())
        .filter(Boolean),
    ),
  ]

  await Promise.all(uniqueIds.map((id) => resolveUserReactionHandle(id)))

  return reactions.map((reaction) => {
    const cached = reaction.userId
      ? handleByUserIdCache.get(reaction.userId.trim())
      : undefined
    if (cached) {
      return { ...reaction, userName: cached }
    }
    return {
      ...reaction,
      userName: displayReactionUserLabel(reaction.userName),
    }
  })
}

export function loadLocalTrackReactions(trackKey: string): TrackReaction[] {
  const store = readLocalStore()
  const rows = store[trackKey]
  if (!Array.isArray(rows)) return []
  return rows
    .map((row) => normalizeReaction(row, trackKey))
    .filter((row): row is TrackReaction => row != null)
    .map((row) => ({
      ...row,
      userName: displayReactionUserLabel(row.userName),
    }))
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
 * Enriquece userName com @handles atuais da tabela profiles.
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

    const enriched = await enrichReactionsWithHandles(remote)
    saveLocalTrackReactions(key, enriched)
    return enriched
  } catch {
    return enrichReactionsWithHandles(local)
  }
}

/**
 * Persiste uma reação. Com sessão: createRow no Appwrite + cache local.
 * userName deve preferencialmente ser o @handle do perfil.
 * Sem userId / falha remota: só localStorage (silencioso).
 */
export async function addTrackReaction(
  input: AddTrackReactionInput,
): Promise<TrackReaction> {
  const trackId = input.trackId.trim()
  const emoji = input.emoji.trim()
  const userId = input.userId.trim()

  // Prioriza @handle; nome de exibição só como fallback.
  const rawName = input.userName.trim()
  const asHandle = formatReactionHandle(rawName)
  const userName = asHandle || rawName || 'Ouvinte'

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

  if (userId && asHandle) {
    handleByUserIdCache.set(userId, asHandle)
  }

  if (!userId) {
    upsertLocalReaction(base)
    void import('./tasteProfile').then((mod) => {
      mod.invalidateTasteProfileCache()
    })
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
    void import('./tasteProfile').then((mod) => {
      mod.invalidateTasteProfileCache(userId)
    })
    return saved
  } catch {
    upsertLocalReaction(base)
    void import('./tasteProfile').then((mod) => {
      mod.invalidateTasteProfileCache(userId)
    })
    return base
  }
}
