/**
 * Sync de playlists com Appwrite (tabelas playlists + playlist_tracks).
 * Isolamento por user_id; UI continua otimista via libraryStorage.
 */
import {
  APPWRITE_AVATARS_BUCKET_ID,
  APPWRITE_DATABASE_ID,
  APPWRITE_MEDIA_BUCKET_ID,
  ID,
  PLAYLISTS_TABLE_ID,
  PLAYLIST_TRACKS_TABLE_ID,
  Permission,
  Query,
  Role,
  isValidAppwriteTableId,
  ownerPermissions,
  storage,
  tablesDB,
  type PlaylistRow,
  type PlaylistTrackRow,
} from '../lib/appwrite'
import {
  DEFAULT_PLAYLIST_COVER_URL,
  LIBRARY_STORAGE_KEY,
  PLAYLISTS_KEY_PREFIX,
  getPlaylistById,
  getPlaylists,
  replacePlaylists,
  resolvePlaylistUserId,
  setPlaylistCoverLocal,
  type LibraryTrack,
  type UserPlaylist,
} from './libraryStorage'
import { resolveListeningUserId } from './listeningHistory'
import { getUserProfile } from './userProfileService'

export const PLAYLIST_COVER_MAX_BYTES = 5 * 1024 * 1024
export const PLAYLIST_COVER_ACCEPT = 'image/png,image/jpeg,image/webp'
const PLAYLIST_COVER_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
])

export const PLAYLISTS_REMOTE_LIMIT = 100

const REMOTE_LIMITS = {
  name: 200,
  description: 1000,
  /** Limite real do atributo `cover_url` na tabela Appwrite. */
  cover_url: 1024,
  title: 200,
  artist: 200,
  album: 200,
  track_cover_url: 500,
} as const

const syncInFlight = new Map<string, Promise<void>>()
const inFlightSyncByUserId = new Map<string, Promise<UserPlaylist[]>>()

let playlistsAuthFailureSilenced = false
let playlistsInvalidTableIdWarned = false

function canUseRemotePlaylists(): boolean {
  if (
    isValidAppwriteTableId(PLAYLISTS_TABLE_ID) &&
    isValidAppwriteTableId(PLAYLIST_TRACKS_TABLE_ID)
  ) {
    return true
  }
  if (!playlistsInvalidTableIdWarned) {
    playlistsInvalidTableIdWarned = true
    console.warn(
      '[Azuri] PLAYLISTS / PLAYLIST_TRACKS table ID inválido — sync remoto desativado',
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

function clampField(value: string | undefined | null, max: number): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed.length <= max) return trimmed
  return trimmed.slice(0, max)
}

/**
 * Normaliza `cover_url` para a tabela playlists:
 * - nunca envia Base64 / Data URI (`data:…`)
 * - nunca envia valores > 1024 chars (envia "" em vez de truncar)
 * - sem capa → ""
 */
export function sanitizePlaylistCoverUrlForRemote(
  value: string | null | undefined,
): string {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  if (raw.startsWith('data:')) return ''
  if (raw.length > REMOTE_LIMITS.cover_url) return ''
  return raw
}

function isAuthenticatedUser(userId?: string | null): boolean {
  const id = userId?.trim() || resolveListeningUserId()
  if (!id) return false
  try {
    const profile = getUserProfile()
    return Boolean(profile.isAuthenticated && profile.userId.trim() === id)
  } catch {
    return false
  }
}

function trackCoverUrl(track: LibraryTrack): string {
  return track.album?.images?.[0]?.url?.trim() ?? ''
}

function trackArtistLabel(track: LibraryTrack): string {
  return (
    track.artists?.map((a) => a.name).filter(Boolean).join(', ') || 'Artista'
  )
}

function trackAlbumLabel(track: LibraryTrack): string {
  return track.album?.name?.trim() || ''
}

function rowToTrack(row: PlaylistTrackRow): LibraryTrack | null {
  const trackId = row.track_id?.trim()
  if (!trackId) return null

  const coverUrl = row.cover_url?.trim() || ''
  const title = row.title?.trim() || 'Faixa'
  const artist = row.artist?.trim() || 'Artista'
  const albumName = row.album?.trim() || undefined
  const duration =
    typeof row.duration === 'number' && Number.isFinite(row.duration)
      ? Math.max(0, Math.round(row.duration))
      : undefined

  const hasAlbumMeta = Boolean(albumName || coverUrl)

  return {
    id: trackId,
    name: title,
    artists: [{ name: artist }],
    album: hasAlbumMeta
      ? {
          name: albumName,
          images: coverUrl ? [{ url: coverUrl }] : null,
        }
      : null,
    duration_ms: duration,
  }
}

/** Lê capa do documento remoto sem cair na arte das faixas. */
function playlistCoverFromDoc(playlist: PlaylistRow): string {
  return String(playlist.cover_url || playlist.coverUrl || '').trim()
}

function playlistFromRows(
  playlist: PlaylistRow,
  trackRows: PlaylistTrackRow[],
): UserPlaylist {
  const sorted = [...trackRows].sort(
    (a, b) => (a.position ?? 0) - (b.position ?? 0),
  )
  const tracks = sorted
    .map(rowToTrack)
    .filter((item): item is LibraryTrack => item != null)

  // Prioridade: cover_url / coverUrl da playlist. Nunca substituir pela capa da faixa.
  const coverFromDoc = playlistCoverFromDoc(playlist)
  const coverUrl = coverFromDoc || DEFAULT_PLAYLIST_COVER_URL

  return {
    id: playlist.$id,
    name: playlist.name?.trim() || 'Playlist',
    description: playlist.description?.trim() || undefined,
    coverUrl,
    tracks,
  }
}

async function fetchAllPlaylistRows(userId: string): Promise<PlaylistRow[]> {
  const all: PlaylistRow[] = []
  let cursor: string | undefined
  const pageSize = PLAYLISTS_REMOTE_LIMIT
  const maxRows = 500

  while (all.length < maxRows) {
    const queries = [
      Query.equal('user_id', userId),
      Query.orderDesc('$createdAt'),
      Query.limit(pageSize),
    ]
    if (cursor) queries.push(Query.cursorAfter(cursor))

    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: PLAYLISTS_TABLE_ID,
      queries,
    })

    const rows = result.rows as unknown as PlaylistRow[]
    if (rows.length === 0) break
    all.push(...rows)
    if (rows.length < pageSize) break

    const lastId = rows[rows.length - 1]?.$id
    if (!lastId || lastId === cursor) break
    cursor = lastId
  }

  return all
}

async function fetchTracksForPlaylistIds(
  userId: string,
  playlistIds: string[],
): Promise<PlaylistTrackRow[]> {
  if (playlistIds.length === 0) return []

  const all: PlaylistTrackRow[] = []
  const chunkSize = 40
  const pageSize = PLAYLISTS_REMOTE_LIMIT
  const maxRows = 5000

  for (let i = 0; i < playlistIds.length; i += chunkSize) {
    const chunk = playlistIds.slice(i, i + chunkSize)
    let cursor: string | undefined

    while (all.length < maxRows) {
      const queries = [
        Query.equal('user_id', userId),
        Query.equal('playlist_id', chunk),
        Query.orderAsc('position'),
        Query.limit(pageSize),
      ]
      if (cursor) queries.push(Query.cursorAfter(cursor))

      const result = await tablesDB.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: PLAYLIST_TRACKS_TABLE_ID,
        queries,
      })

      const rows = result.rows as unknown as PlaylistTrackRow[]
      if (rows.length === 0) break
      all.push(...rows)
      if (rows.length < pageSize) break

      const lastId = rows[rows.length - 1]?.$id
      if (!lastId || lastId === cursor) break
      cursor = lastId
    }
  }

  return all
}

async function findPlaylistTrackRow(
  userId: string,
  playlistId: string,
  trackId: string,
): Promise<PlaylistTrackRow | null> {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: PLAYLIST_TRACKS_TABLE_ID,
    queries: [
      Query.equal('user_id', userId),
      Query.equal('playlist_id', playlistId),
      Query.equal('track_id', trackId),
      Query.limit(1),
    ],
  })
  const row = result.rows[0] as unknown as PlaylistTrackRow | undefined
  return row ?? null
}

function isMigratablePlaylist(value: unknown): value is UserPlaylist {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<UserPlaylist>
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    Array.isArray(item.tracks)
  )
}

function readLocalPlaylistsForMigration(userId: string): UserPlaylist[] {
  const scoped = getPlaylists(userId)
  if (scoped.length > 0) return scoped

  // Chave legada global (pré-isolamento por usuário).
  try {
    const raw = localStorage.getItem(LIBRARY_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        const legacy = parsed.filter(isMigratablePlaylist).map((playlist) => ({
          id: playlist.id,
          name: playlist.name,
          description: playlist.description,
          coverUrl: playlist.coverUrl || DEFAULT_PLAYLIST_COVER_URL,
          tracks: Array.isArray(playlist.tracks) ? playlist.tracks : [],
        }))
        if (legacy.length > 0) return legacy
      }
    }
  } catch {
    // ignore
  }

  // Playlists criadas como visitante — só se a conta ainda não tem nada.
  return getPlaylists('guest')
}

function clearLegacyPlaylistCache(userId: string) {
  try {
    localStorage.removeItem(LIBRARY_STORAGE_KEY)
  } catch {
    // ignore
  }
  try {
    localStorage.removeItem(`${PLAYLISTS_KEY_PREFIX}guest`)
  } catch {
    // ignore
  }
  // Mantém só o espelho atualizado do user (replacePlaylists já reescreveu).
  void userId
}

async function createPlaylistRemote(
  userId: string,
  playlist: UserPlaylist,
): Promise<string> {
  const permissions = ownerPermissions(userId)
  const rowId =
    playlist.id && !playlist.id.startsWith('local-')
      ? playlist.id.slice(0, 36)
      : ID.unique()

  const created = await tablesDB.createRow({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: PLAYLISTS_TABLE_ID,
    rowId,
    data: {
      user_id: userId,
      name: clampField(playlist.name, REMOTE_LIMITS.name),
      description: clampField(playlist.description, REMOTE_LIMITS.description),
      cover_url: sanitizePlaylistCoverUrlForRemote(playlist.coverUrl),
    },
    permissions,
  })

  return created.$id
}

async function createPlaylistTrackRemote(
  userId: string,
  playlistId: string,
  track: LibraryTrack,
  position: number,
): Promise<void> {
  const existing = await findPlaylistTrackRow(userId, playlistId, track.id)
  if (existing) return

  const permissions = ownerPermissions(userId)
  await tablesDB.createRow({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: PLAYLIST_TRACKS_TABLE_ID,
    rowId: ID.unique(),
    data: {
      playlist_id: playlistId,
      user_id: userId,
      track_id: track.id,
      title: clampField(track.name, REMOTE_LIMITS.title),
      artist: clampField(trackArtistLabel(track), REMOTE_LIMITS.artist),
      album: clampField(trackAlbumLabel(track), REMOTE_LIMITS.album),
      cover_url: clampField(trackCoverUrl(track), REMOTE_LIMITS.track_cover_url),
      duration:
        typeof track.duration_ms === 'number' &&
        Number.isFinite(track.duration_ms)
          ? Math.max(0, Math.round(track.duration_ms))
          : 0,
      position,
    },
    permissions,
  })
}

async function updatePlaylistCoverRemote(
  userId: string,
  /** `$id` real do documento em `playlists`. */
  remoteRowId: string,
  coverUrl: string,
): Promise<void> {
  const finalUrl = sanitizePlaylistCoverUrlForRemote(String(coverUrl ?? ''))
  await tablesDB.updateRow({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: PLAYLISTS_TABLE_ID,
    rowId: remoteRowId,
    data: {
      cover_url: finalUrl,
    },
    permissions: ownerPermissions(userId),
  })
}

function mediaBucketId(): string {
  return (
    APPWRITE_AVATARS_BUCKET_ID ||
    APPWRITE_MEDIA_BUCKET_ID ||
    '6b09a94a0025a34cf773'
  )
}

function fileExtension(file: File, fallback = 'jpg'): string {
  const fromName = file.name.includes('.')
    ? file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase()
    : ''
  if (fromName && /^[a-z0-9]{1,8}$/i.test(fromName)) return fromName
  const fromMime = file.type.split('/')[1]?.toLowerCase() ?? ''
  if (fromMime === 'jpeg') return 'jpg'
  if (fromMime && /^[a-z0-9]+$/.test(fromMime)) return fromMime
  return fallback
}

/** Extrai fileId de uma URL getFileView do bucket de mídia do projeto. */
export function extractPlaylistCoverFileId(
  coverUrl: string | null | undefined,
): string | null {
  const trimmed = coverUrl?.trim() ?? ''
  if (!trimmed || trimmed.startsWith('data:')) return null

  const bucket = mediaBucketId()
  const bucketInUrl = trimmed.includes(`/buckets/${bucket}/`)
  if (!bucketInUrl) return null

  const match = trimmed.match(/\/files\/([^/?#]+)/i)
  const fileId = match?.[1]?.trim() ?? ''
  return fileId || null
}

async function safeDeleteMediaFile(fileId: string | null | undefined) {
  const id = fileId?.trim()
  if (!id) return
  try {
    await storage.deleteFile({
      bucketId: mediaBucketId(),
      fileId: id,
    })
  } catch (error) {
    console.warn('[Azuri] Falha ao apagar capa antiga da playlist:', id, error)
  }
}

export function validatePlaylistCoverFile(file: File): string | null {
  const mime = (file.type || '').toLowerCase()
  const okMime =
    !mime ||
    PLAYLIST_COVER_MIME.has(mime) ||
    mime === 'image/jpg'
  if (!okMime) {
    return 'Formato inválido. Use PNG, JPEG ou WebP.'
  }
  if (file.size > PLAYLIST_COVER_MAX_BYTES) {
    return 'A capa deve ter no máximo 5 MB.'
  }
  if (file.size <= 0) {
    return 'Arquivo de imagem inválido.'
  }
  return null
}

/**
 * Upload de capa para o bucket de avatares/mídia.
 * Sempre devolve URL HTTP via String(getFileView(...)) — nunca Data URI.
 * Leitura pública (Role.any) para a URL de getFileView carregar sem 401.
 */
export async function uploadPlaylistCoverToBucket(
  file: File,
  userId: string,
): Promise<{ url: string; fileId: string }> {
  const validationError = validatePlaylistCoverFile(file)
  if (validationError) throw new Error(validationError)

  const ext = fileExtension(file, 'jpg')
  const named = new File(
    [file],
    `playlist-cover-${userId}-${Date.now()}.${ext}`,
    { type: file.type || 'image/jpeg' },
  )

  const bucketId = mediaBucketId()
  const uploaded = await storage.createFile({
    bucketId,
    fileId: ID.unique(),
    file: named,
    permissions: [
      Permission.read(Role.any()),
      Permission.update(Role.user(userId)),
      Permission.delete(Role.user(userId)),
    ],
  })

  const fileUrl = storage.getFileView({
    bucketId,
    fileId: uploaded.$id,
  })
  const finalUrl = String(fileUrl)

  if (!/^https?:\/\//i.test(finalUrl) || finalUrl.length > REMOTE_LIMITS.cover_url) {
    throw new Error('Não foi possível gerar o link da capa enviada.')
  }

  return { url: finalUrl, fileId: uploaded.$id }
}

async function findPlaylistRowById(
  userId: string,
  playlistId: string,
): Promise<PlaylistRow | null> {
  try {
    const row = (await tablesDB.getRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: PLAYLISTS_TABLE_ID,
      rowId: playlistId,
    })) as unknown as PlaylistRow
    if (row?.user_id && row.user_id !== userId) return null
    return row
  } catch {
    return null
  }
}

/**
 * Garante `$id` remoto da playlist (cria a linha se o create otimista ainda
 * não tiver concluído) e devolve o id real do documento.
 */
async function ensureRemotePlaylistRowId(
  userId: string,
  playlistId: string,
  local: UserPlaylist,
): Promise<string> {
  const existing = await findPlaylistRowById(userId, playlistId)
  if (existing?.$id) return existing.$id

  try {
    const remoteId = await createPlaylistRemote(userId, {
      ...local,
      // Evita gravar Data URI no create; a capa HTTP vem no update em seguida.
      coverUrl: sanitizePlaylistCoverUrlForRemote(local.coverUrl),
    })

    if (remoteId !== playlistId) {
      const current = getPlaylists(userId)
      replacePlaylists(
        current.map((item) =>
          item.id === playlistId ? { ...item, id: remoteId } : item,
        ),
        userId,
      )
    }

    return remoteId
  } catch (error) {
    // Create otimista em paralelo pode ter criado a mesma rowId.
    const again = await findPlaylistRowById(userId, playlistId)
    if (again?.$id) return again.$id
    throw error
  }
}

/**
 * Grava `cover_url` na tabela playlists com o `$id` real do documento.
 * Atualiza o estado local imediatamente. Em falha: console.error + throw
 * (o caller deve mostrar toast).
 */
export async function persistPlaylistCoverUrl(
  playlistId: string,
  coverUrl: string,
): Promise<string> {
  const userId = resolveListeningUserId()
  if (!userId) {
    throw new Error('Faça login para salvar a capa da playlist.')
  }
  if (!canUseRemotePlaylists()) {
    throw new Error('Sync de playlists indisponível no momento.')
  }
  if (!isAuthenticatedUser(userId)) {
    throw new Error('Faça login para salvar a capa da playlist.')
  }

  const finalUrl = sanitizePlaylistCoverUrlForRemote(String(coverUrl ?? ''))
  const local = getPlaylistById(playlistId)
  if (!local) throw new Error('Playlist não encontrada.')

  // Estado global imediato (sidebar + cabeçalho via subscribeLibraryUpdates).
  if (finalUrl) {
    setPlaylistCoverLocal(playlistId, finalUrl, userId)
  }

  try {
    // Enfileira atrás de `persistPlaylistCreate` da mesma playlist.
    await enqueuePersist(`create:${playlistId}`, async () => {
      const fresh = getPlaylistById(playlistId) ?? local
      const remoteId = await ensureRemotePlaylistRowId(userId, playlistId, {
        ...fresh,
        coverUrl: finalUrl || fresh.coverUrl,
      })
      if (finalUrl && remoteId !== playlistId) {
        setPlaylistCoverLocal(remoteId, finalUrl, userId)
      }
      await updatePlaylistCoverRemote(userId, remoteId, finalUrl)
    })
    return finalUrl
  } catch (error) {
    console.error(
      '[Azuri] Falha ao gravar cover_url na tabela playlists:',
      { playlistId, coverUrl: finalUrl },
      error,
    )
    throw error instanceof Error
      ? error
      : new Error('Não foi possível salvar a capa da playlist.')
  }
}

/**
 * Envia capa personalizada ao Storage (bucket avatars),
 * atualiza `cover_url` em `playlists` e remove a capa anterior do bucket.
 */
export async function uploadPlaylistCover(
  playlistId: string,
  file: File,
): Promise<string> {
  const userId = resolveListeningUserId()
  if (!userId) {
    throw new Error('Faça login para enviar uma capa personalizada.')
  }
  if (!canUseRemotePlaylists()) {
    throw new Error('Sync de playlists indisponível no momento.')
  }

  const validationError = validatePlaylistCoverFile(file)
  if (validationError) throw new Error(validationError)

  const local = getPlaylistById(playlistId)
  if (!local) throw new Error('Playlist não encontrada.')

  const previousFileId = extractPlaylistCoverFileId(local.coverUrl)

  const uploaded = await uploadPlaylistCoverToBucket(file, userId)

  // UI imediata com a URL HTTP (String já aplicada no upload).
  setPlaylistCoverLocal(playlistId, uploaded.url, userId)

  try {
    await persistPlaylistCoverUrl(playlistId, uploaded.url)
  } catch (error) {
    console.error(
      '[Azuri] Upload da capa ok, mas update em playlists falhou:',
      error,
    )
    // Mantém a capa local para a UI não “voltar”; caller mostra toast.
    throw error
  }

  if (previousFileId && previousFileId !== uploaded.fileId) {
    await safeDeleteMediaFile(previousFileId)
  }

  return uploaded.url
}

async function deletePlaylistTracksRemote(
  userId: string,
  playlistId: string,
): Promise<void> {
  for (let guard = 0; guard < 50; guard += 1) {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: PLAYLIST_TRACKS_TABLE_ID,
      queries: [
        Query.equal('user_id', userId),
        Query.equal('playlist_id', playlistId),
        Query.limit(100),
      ],
    })
    const rows = result.rows as unknown as PlaylistTrackRow[]
    if (rows.length === 0) return

    await Promise.all(
      rows.map((row) =>
        tablesDB
          .deleteRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId: PLAYLIST_TRACKS_TABLE_ID,
            rowId: row.$id,
          })
          .catch(() => undefined),
      ),
    )
    if (rows.length < 100) return
  }
}

/**
 * Migra playlists do localStorage → Appwrite quando a conta ainda não tem
 * linhas em `playlists`. Reescreve o cache local com os IDs remotos.
 */
async function migrateLocalPlaylistsToRemote(
  userId: string,
): Promise<UserPlaylist[]> {
  const local = readLocalPlaylistsForMigration(userId)
  if (local.length === 0) return []

  const migrated: UserPlaylist[] = []

  for (const playlist of local) {
    try {
      const remoteId = await createPlaylistRemote(userId, playlist)
      const tracks: LibraryTrack[] = []

      for (let index = 0; index < playlist.tracks.length; index += 1) {
        const track = playlist.tracks[index]
        try {
          await createPlaylistTrackRemote(userId, remoteId, track, index)
          tracks.push(track)
        } catch (error) {
          console.warn(
            '[Azuri] Falha ao migrar faixa de playlist:',
            track.id,
            error,
          )
        }
      }

      migrated.push({
        id: remoteId,
        name: playlist.name,
        description: playlist.description,
        coverUrl: playlist.coverUrl || DEFAULT_PLAYLIST_COVER_URL,
        tracks,
      })
    } catch (error) {
      console.warn('[Azuri] Falha ao migrar playlist:', playlist.name, error)
    }
  }

  if (migrated.length > 0) {
    replacePlaylists(migrated, userId)
    clearLegacyPlaylistCache(userId)
  }

  return migrated
}

/**
 * Busca playlists remotas (+ faixas ordenadas por position) e sincroniza
 * o localStorage. Se remoto vazio e houver cache local, migra automaticamente.
 */
export async function syncPlaylistsFromRemote(
  userId?: string | null,
): Promise<UserPlaylist[]> {
  const id = userId?.trim() || resolveListeningUserId()
  if (!id) return getPlaylists()
  if (!canUseRemotePlaylists()) return getPlaylists(id)

  const existing = inFlightSyncByUserId.get(id)
  if (existing) return existing

  const run = (async () => {
    try {
      const rows = await fetchAllPlaylistRows(id)

      if (rows.length === 0) {
        const migrated = await migrateLocalPlaylistsToRemote(id)
        playlistsAuthFailureSilenced = false
        return migrated.length > 0 ? migrated : getPlaylists(id)
      }

      const playlistIds = rows.map((row) => row.$id)
      const trackRows = await fetchTracksForPlaylistIds(id, playlistIds)
      const byPlaylist = new Map<string, PlaylistTrackRow[]>()
      for (const track of trackRows) {
        const key = track.playlist_id
        const list = byPlaylist.get(key) ?? []
        list.push(track)
        byPlaylist.set(key, list)
      }

      const assembled = rows.map((row) =>
        playlistFromRows(row, byPlaylist.get(row.$id) ?? []),
      )

      playlistsAuthFailureSilenced = false
      replacePlaylists(assembled, id)
      return getPlaylists(id)
    } catch (error) {
      if (isUnauthorizedError(error)) {
        if (!playlistsAuthFailureSilenced) {
          playlistsAuthFailureSilenced = true
          console.info(
            '[Azuri] playlists remoto indisponível (401) — usando localStorage',
          )
        }
        return getPlaylists(id)
      }
      console.warn('[Azuri] Falha ao sincronizar playlists:', error)
      return getPlaylists(id)
    } finally {
      inFlightSyncByUserId.delete(id)
    }
  })()

  inFlightSyncByUserId.set(id, run)
  return run
}

function enqueuePersist(key: string, task: () => Promise<void>): Promise<void> {
  const previous = syncInFlight.get(key)
  const run = (async () => {
    if (previous) {
      try {
        await previous
      } catch {
        // segue com a ação mais recente
      }
    }
    await task()
  })()

  syncInFlight.set(key, run)
  return run.finally(() => {
    if (syncInFlight.get(key) === run) syncInFlight.delete(key)
  })
}

async function withRemoteAuthGuard(
  label: string,
  task: () => Promise<void>,
): Promise<void> {
  if (!canUseRemotePlaylists()) return
  if (!isAuthenticatedUser()) return

  try {
    await task()
    playlistsAuthFailureSilenced = false
  } catch (error) {
    if (isUnauthorizedError(error)) {
      if (!playlistsAuthFailureSilenced) {
        playlistsAuthFailureSilenced = true
        console.info(
          `[Azuri] Persistência remota de playlist ignorada (401) — ${label}`,
        )
      }
      return
    }
    console.warn(`[Azuri] Falha ao persistir playlist (${label}):`, error)
  }
}

/** Após createPlaylist local (otimista). */
export async function persistPlaylistCreate(
  playlist: UserPlaylist,
): Promise<void> {
  const userId = resolveListeningUserId()
  if (!userId || !playlist?.id) return

  await enqueuePersist(`create:${playlist.id}`, () =>
    withRemoteAuthGuard('create', async () => {
      const remoteId = await createPlaylistRemote(userId, playlist)
      if (remoteId !== playlist.id) {
        const current = getPlaylists(userId)
        const next = current.map((item) =>
          item.id === playlist.id ? { ...item, id: remoteId } : item,
        )
        replacePlaylists(next, userId)
      }
    }),
  )
}

/** Após renamePlaylist local. */
export async function persistPlaylistUpdate(
  playlistId: string,
  patch: { name?: string; description?: string; coverUrl?: string },
): Promise<void> {
  const userId = resolveListeningUserId()
  if (!userId || !playlistId) return

  await enqueuePersist(`update:${playlistId}`, () =>
    withRemoteAuthGuard('update', async () => {
      const data: Record<string, string> = {}
      if (typeof patch.name === 'string') {
        data.name = clampField(patch.name, REMOTE_LIMITS.name)
      }
      if (typeof patch.description === 'string') {
        data.description = clampField(
          patch.description,
          REMOTE_LIMITS.description,
        )
      }
      if (typeof patch.coverUrl === 'string') {
        data.cover_url = sanitizePlaylistCoverUrlForRemote(patch.coverUrl)
      }
      if (Object.keys(data).length === 0) return

      await tablesDB.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: PLAYLISTS_TABLE_ID,
        rowId: playlistId,
        data,
        permissions: ownerPermissions(userId),
      })
    }),
  )
}

/**
 * Após deletePlaylist local — remove faixas, capa no Storage e a playlist.
 */
export async function persistPlaylistDelete(
  playlistId: string,
  options?: { coverUrl?: string | null },
): Promise<void> {
  const userId = resolveListeningUserId()
  if (!userId || !playlistId) return

  await enqueuePersist(`delete:${playlistId}`, () =>
    withRemoteAuthGuard('delete', async () => {
      // a) Faixas vinculadas
      await deletePlaylistTracksRemote(userId, playlistId)

      // b) Capa personalizada no mesmo bucket (se cover_url for do Storage)
      const fileId = extractPlaylistCoverFileId(options?.coverUrl)
      await safeDeleteMediaFile(fileId)

      // c) Linha da playlist
      try {
        await tablesDB.deleteRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: PLAYLISTS_TABLE_ID,
          rowId: playlistId,
        })
      } catch (error) {
        // Já removida remotamente — ok.
        if (!isUnauthorizedError(error)) {
          const code = Number(
            (error as { code?: number | string })?.code ?? 0,
          )
          if (code !== 404) throw error
        }
      }
    }),
  )
}

/** Após addTrackToPlaylist local. Não altera cover_url da playlist. */
export async function persistPlaylistTrackAdd(
  playlistId: string,
  track: LibraryTrack,
  position: number,
): Promise<void> {
  const userId = resolveListeningUserId()
  if (!userId || !playlistId || !track?.id) return

  await enqueuePersist(`track-add:${playlistId}:${track.id}`, () =>
    withRemoteAuthGuard('track-add', async () => {
      await createPlaylistTrackRemote(userId, playlistId, track, position)
    }),
  )
}

/** Após removeTrackFromPlaylist local. */
export async function persistPlaylistTrackRemove(
  playlistId: string,
  trackId: string,
): Promise<void> {
  const userId = resolveListeningUserId()
  if (!userId || !playlistId || !trackId) return

  await enqueuePersist(`track-remove:${playlistId}:${trackId}`, () =>
    withRemoteAuthGuard('track-remove', async () => {
      const existing = await findPlaylistTrackRow(userId, playlistId, trackId)
      if (!existing?.$id) return
      await tablesDB.deleteRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: PLAYLIST_TRACKS_TABLE_ID,
        rowId: existing.$id,
      })
    }),
  )
}

/** Resolve dono atual (account.$id) ou null se visitante. */
export function resolvePlaylistsOwnerId(): string | null {
  return resolveListeningUserId() ?? null
}

/** Helper de diagnóstico — dono das chaves locais. */
export function resolvePlaylistsStorageOwner(): string {
  return resolvePlaylistUserId()
}
