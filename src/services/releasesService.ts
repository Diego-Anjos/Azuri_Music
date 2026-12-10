import {
  APPWRITE_DATABASE_ID,
  APPWRITE_ENDPOINT,
  APPWRITE_MEDIA_BUCKET_ID,
  APPWRITE_PROJECT_ID,
  ID,
  Permission,
  Query,
  RELEASE_TRACKS_TABLE_ID,
  RELEASES_TABLE_ID,
  Role,
  getAppwriteErrorMessage,
  ownerPermissions,
  storage,
  tablesDB,
  type ReleaseRow,
  type ReleaseTrackRow,
} from '../lib/appwrite'
import { sanitizeCoverUrl, sanitizeHttpUrl } from '../utils/mediaUrl'
import {
  formatHandle,
  getPublicNick,
  getRegisteredNick,
} from '../utils/userIdentity'
import {
  RELEASES_UPDATED_EVENT,
  prepareAudioFile,
  saveUserRelease,
  deleteUserRelease,
  replaceUserReleases,
  type ReleaseType,
  type ReleaseVisibility,
  type UserRelease,
  type UserTrack,
} from './creatorService'

export type PublishReleaseTrackInput = {
  title: string
  featArtists?: string
  /** Ficheiro local (mp3/wav/ogg/m4a). */
  audioFile?: File | null
  /** URL externa colada pelo utilizador (alternativa ao ficheiro). */
  audioUrlManual?: string
  /** Duração já medida no formulário (ms); recalcula se houver ficheiro. */
  durationMs?: number
  lyrics?: string
  videoUrl?: string
}

export type PublishReleaseInput = {
  userId: string
  artistName: string
  /** Nome da conta logada — fallback quando o perfil não tem nome artístico. */
  userDisplayName?: string
  artistHandle: string
  format: ReleaseType
  title: string
  genre?: string
  tags?: string[]
  description?: string
  visibility: ReleaseVisibility
  coverFile?: File | null
  coverUrlManual?: string
  tracks: PublishReleaseTrackInput[]
  onProgress?: (progress: PublishProgress) => void
}

export type PublishProgress = {
  percent: number
  message: string
}

function fileExtension(file: File, fallback: string): string {
  const fromName = file.name.includes('.')
    ? file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase()
    : ''
  if (fromName && /^[a-z0-9]{1,8}$/i.test(fromName)) return fromName
  const fromMime = file.type.split('/')[1]?.toLowerCase() ?? ''
  if (fromMime === 'jpeg') return 'jpg'
  if (fromMime && /^[a-z0-9]+$/.test(fromMime)) return fromMime
  return fallback
}

function releasePermissions(userId: string, visibility: ReleaseVisibility) {
  return ownerPermissions(userId, { publicRead: visibility === 'public' })
}

function mediaFilePermissions(userId: string) {
  return [
    Permission.read(Role.any()),
    Permission.update(Role.user(userId)),
    Permission.delete(Role.user(userId)),
  ]
}

function parseTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((tag) => String(tag).trim())
      .filter(Boolean)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return []
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((tag) => String(tag).trim()).filter(Boolean)
      }
    } catch {
      // comma-separated
    }
    return trimmed
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean)
  }
  return []
}

function parseFormat(value: unknown): ReleaseType {
  if (value === 'ep' || value === 'album' || value === 'single') return value
  return 'single'
}

function parseVisibility(value: unknown): ReleaseVisibility {
  return value === 'private' ? 'private' : 'public'
}

function createdAtToDate(value: string | undefined): string {
  if (!value) return new Date().toISOString().slice(0, 10)
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return new Date().toISOString().slice(0, 10)
  return new Date(ms).toISOString().slice(0, 10)
}

function mediaFileViewUrl(fileId: string | null | undefined): string {
  const id = fileId?.trim()
  if (!id) return ''
  return storage
    .getFileView({ bucketId: APPWRITE_MEDIA_BUCKET_ID, fileId: id })
    .toString()
}

function rowToUserTrack(row: ReleaseTrackRow): UserTrack | null {
  const audioUrl = sanitizeHttpUrl(
    mediaFileViewUrl(row.audioFileId) || row.audioUrl,
  )
  if (!audioUrl) return null
  const durationSec = Math.max(0, toInt(row.duration ?? row.durationSec))
  return {
    id: row.$id,
    trackNumber:
      typeof row.trackNumber === 'number' && row.trackNumber > 0
        ? Math.round(row.trackNumber)
        : 1,
    title: row.title?.trim() || 'Faixa',
    featArtists: (row.featuring ?? row.featArtists)?.trim() || '',
    audioUrl,
    audioFileId: row.audioFileId?.trim() || undefined,
    durationMs: durationSec * 1000,
    lyrics: row.lyrics?.trim() || '',
    plays: Math.max(0, toInt(row.playsCount ?? row.plays)),
    videoUrl: (row.youtubeUrl ?? row.videoUrl)?.trim() || undefined,
  }
}

type RowLister = <T>(tableId: string, queries: string[]) => Promise<T[]>

const listRowsWithSession: RowLister = async <T>(tableId: string, queries: string[]) => {
  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId,
    queries,
  })
  return result.rows as unknown as T[]
}

/**
 * Leitura anônima via REST: sem cookies de sessão (nem sessões antigas que o SDK
 * ainda enviaria) e sem cache HTTP — só o que `Role.any()` pode ler no Appwrite.
 */
const listRowsAsGuest: RowLister = async <T>(tableId: string, queries: string[]) => {
  const url = new URL(
    `${APPWRITE_ENDPOINT.replace(/\/+$/, '')}/tablesdb/${encodeURIComponent(
      APPWRITE_DATABASE_ID,
    )}/tables/${encodeURIComponent(tableId)}/rows`,
  )
  for (const query of queries) url.searchParams.append('queries[]', query)

  const response = await fetch(url, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    headers: { 'X-Appwrite-Project': APPWRITE_PROJECT_ID },
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null
    throw new Error(body?.message || `Appwrite respondeu ${response.status}.`)
  }
  const body = (await response.json()) as { rows?: unknown[] }
  return (body.rows ?? []) as T[]
}

async function fetchTracksForRelease(
  releaseId: string,
  listRows: RowLister = listRowsWithSession,
): Promise<UserTrack[]> {
  const all: ReleaseTrackRow[] = []
  let cursor: string | undefined
  const pageSize = 100

  while (all.length < 500) {
    const queries = [
      Query.equal('releaseId', releaseId),
      Query.orderAsc('trackNumber'),
      Query.limit(pageSize),
    ]
    if (cursor) queries.push(Query.cursorAfter(cursor))

    const rows = await listRows<ReleaseTrackRow>(RELEASE_TRACKS_TABLE_ID, queries)
    if (rows.length === 0) break
    all.push(...rows)
    if (rows.length < pageSize) break
    const lastId = rows[rows.length - 1]?.$id
    if (!lastId || lastId === cursor) break
    cursor = lastId
  }

  return all
    .map(rowToUserTrack)
    .filter((track): track is UserTrack => track != null)
}

function rowToUserRelease(
  row: ReleaseRow,
  tracks: UserTrack[],
): UserRelease {
  return {
    id: row.$id,
    userId: row.userId?.trim() || undefined,
    type: parseFormat(row.format),
    title: row.title?.trim() || 'Lançamento',
    artistName: getPublicNick(
      { handle: row.artistHandle, name: row.artistName },
      'Artista',
    ),
    artistHandle: getRegisteredNick(row.artistHandle)
      ? formatHandle(row.artistHandle)
      : '',
    coverUrl: sanitizeCoverUrl(mediaFileViewUrl(row.coverFileId) || row.coverUrl),
    coverFileId: row.coverFileId?.trim() || undefined,
    genre: row.genre?.trim() || '',
    tags: parseTags(row.tags),
    description: row.description?.trim() || '',
    releaseDate: createdAtToDate(row.$createdAt),
    visibility: parseVisibility(row.visibility),
    tracks,
  }
}

async function uploadCoverFile(
  file: File,
  userId: string,
): Promise<{ url: string; fileId: string }> {
  const ext = fileExtension(file, 'jpg')
  const named = new File(
    [file],
    `release-cover-${userId}-${Date.now()}.${ext}`,
    { type: file.type || 'image/jpeg' },
  )

  const uploadedCover = await storage.createFile({
    bucketId: APPWRITE_MEDIA_BUCKET_ID,
    fileId: ID.unique(),
    file: named,
    permissions: mediaFilePermissions(userId),
  })

  // Nunca gravar o objeto cru: JSON.stringify(new URL(...)) vira "{}".
  const url = storage
    .getFileView({
      bucketId: APPWRITE_MEDIA_BUCKET_ID,
      fileId: uploadedCover.$id,
    })
    .toString()

  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Não foi possível gerar o link da capa enviada.')
  }

  return { url, fileId: uploadedCover.$id }
}

async function uploadTrackAudioFile(
  file: File,
  userId: string,
  index: number,
): Promise<{ url: string; fileId: string; durationSec: number }> {
  const prepared = await prepareAudioFile(file)
  const durationSec = Math.max(0, Math.round(prepared.durationMs / 1000))
  URL.revokeObjectURL(prepared.objectUrl)

  const ext = fileExtension(file, 'mp3')
  const named = new File(
    [file],
    `release-track-${userId}-${Date.now()}-${index}.${ext}`,
    { type: file.type || 'audio/mpeg' },
  )

  const uploaded = await storage.createFile({
    bucketId: APPWRITE_MEDIA_BUCKET_ID,
    fileId: ID.unique(),
    file: named,
    permissions: mediaFilePermissions(userId),
  })

  const url = storage
    .getFileView({
      bucketId: APPWRITE_MEDIA_BUCKET_ID,
      fileId: uploaded.$id,
    })
    .toString()

  return {
    url,
    fileId: uploaded.$id,
    durationSec,
  }
}

async function safeDeleteStorageFile(fileId: string | undefined | null) {
  const id = fileId?.trim()
  if (!id) return
  try {
    await storage.deleteFile({
      bucketId: APPWRITE_MEDIA_BUCKET_ID,
      fileId: id,
    })
  } catch (error) {
    console.warn('[Azuri] Falha ao apagar ficheiro do bucket:', id, error)
  }
}

function toInt(value: unknown): number {
  return Math.round(Number(value) || 0)
}

async function safeDeleteRow(tableId: string, rowId: string) {
  try {
    await tablesDB.deleteRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId,
      rowId,
    })
  } catch (error) {
    console.warn('[Azuri] Falha no rollback da linha:', tableId, rowId, error)
  }
}

function isUnknownAttributeError(error: unknown, attribute: string): boolean {
  const message =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message: unknown }).message ?? '')
      : ''
  return /unknown attribute|invalid document structure/i.test(message) &&
    message.includes(attribute)
}

type TrackRowData = Record<string, string | number | null>

/** Se a tabela release_tracks não tiver `coverFileId`, regrava sem ele. */
async function withCoverFileIdFallback<T>(
  data: TrackRowData,
  write: (payload: TrackRowData) => Promise<T>,
): Promise<T> {
  try {
    return await write(data)
  } catch (error) {
    if (!('coverFileId' in data) || !isUnknownAttributeError(error, 'coverFileId')) {
      throw error
    }
    console.warn(
      '[Azuri] release_tracks sem coluna coverFileId — gravando só coverUrl.',
    )
    const { coverFileId: _omit, ...withoutCoverFileId } = data
    return write(withoutCoverFileId)
  }
}

function createTrackRow(data: TrackRowData, permissions: string[]) {
  return withCoverFileIdFallback(data, (payload) =>
    tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASE_TRACKS_TABLE_ID,
      rowId: ID.unique(),
      data: payload,
      permissions,
    }),
  )
}

function reportProgress(
  onProgress: PublishReleaseInput['onProgress'],
  step: number,
  total: number,
  message: string,
) {
  const percent = Math.min(100, Math.round((step / Math.max(1, total)) * 100))
  onProgress?.({ percent, message })
}

/**
 * Publica um lançamento: upload de capa/áudios no bucket único + rows em
 * releases / release_tracks.
 */
export async function publishRelease(
  input: PublishReleaseInput,
): Promise<UserRelease> {
  const userId = input.userId.trim()
  if (!userId) throw new Error('É preciso estar autenticado para publicar.')

  const title = input.title.trim()
  if (!title) throw new Error('Informe o título do lançamento.')

  const tracksInput = input.tracks ?? []
  if (tracksInput.length === 0) {
    throw new Error('Adicione pelo menos uma faixa válida.')
  }

  const visibility = input.visibility === 'private' ? 'private' : 'public'
  const permissions = releasePermissions(userId, visibility)
  const identity = {
    handle: input.artistHandle,
    name: input.artistName || input.userDisplayName,
  }
  const resolvedArtistName = getPublicNick(identity, 'Artista')
  const resolvedArtistHandle = getRegisteredNick(identity)
    ? formatHandle(identity)
    : ''

  // passos: capa + N faixas + create release + N track rows
  const totalSteps = 1 + tracksInput.length + 1 + tracksInput.length
  let step = 0

  const uploadedFileIds: string[] = []

  try {
    reportProgress(input.onProgress, step, totalSteps, 'A enviar capa…')

    let coverUrl = ''
    let coverFileId: string | undefined

    if (input.coverFile) {
      const cover = await uploadCoverFile(input.coverFile, userId)
      coverUrl = cover.url
      coverFileId = cover.fileId
      uploadedFileIds.push(cover.fileId)
    } else {
      coverUrl = sanitizeHttpUrl(input.coverUrlManual)
    }

    if (!coverUrl) {
      coverUrl = `https://picsum.photos/seed/${encodeURIComponent(title)}/600/600`
    }

    step += 1
    reportProgress(input.onProgress, step, totalSteps, 'Capa pronta')

    const resolvedTracks: Array<{
      title: string
      featArtists: string
      audioUrl: string
      audioFileId?: string
      durationSec: number
      lyrics: string
      videoUrl?: string
      trackNumber: number
    }> = []

    for (let index = 0; index < tracksInput.length; index++) {
      const draft = tracksInput[index]
      reportProgress(
        input.onProgress,
        step,
        totalSteps,
        `A enviar faixa ${index + 1}…`,
      )

      const trackTitle =
        draft.title.trim() ||
        `${title}${input.format === 'single' ? '' : ` — ${index + 1}`}`

      let audioUrl = draft.audioFile ? '' : sanitizeHttpUrl(draft.audioUrlManual)
      let audioFileId: string | undefined
      let durationSec =
        typeof draft.durationMs === 'number' && Number.isFinite(draft.durationMs)
          ? Math.max(0, Math.round(draft.durationMs / 1000))
          : 0

      if (draft.audioFile) {
        const uploaded = await uploadTrackAudioFile(
          draft.audioFile,
          userId,
          index,
        )
        audioUrl = uploaded.url
        audioFileId = uploaded.fileId
        durationSec = uploaded.durationSec
        uploadedFileIds.push(uploaded.fileId)
      }

      if (!audioUrl) {
        throw new Error(
          `Adicione áudio (ficheiro ou URL http/https) na faixa ${index + 1}.`,
        )
      }

      resolvedTracks.push({
        title: trackTitle,
        featArtists: draft.featArtists?.trim() || '',
        audioUrl,
        audioFileId,
        durationSec,
        lyrics: draft.lyrics?.trim() || '',
        videoUrl: draft.videoUrl?.trim() || undefined,
        trackNumber: index + 1,
      })

      step += 1
      reportProgress(
        input.onProgress,
        step,
        totalSteps,
        `Faixa ${index + 1} enviada`,
      )
    }

    reportProgress(input.onProgress, step, totalSteps, 'A gravar lançamento…')

    const tags = (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean)

    const created = await tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASES_TABLE_ID,
      rowId: ID.unique(),
      data: {
        userId,
        artistName: resolvedArtistName,
        artistHandle: resolvedArtistHandle,
        format: input.format,
        title,
        coverUrl,
        coverFileId: coverFileId || null,
        genre: input.genre?.trim() || '',
        tags: tags.length > 0 ? JSON.stringify(tags) : '',
        description: input.description?.trim() || '',
        visibility,
        tracksCount: toInt(resolvedTracks.length),
      },
      permissions,
    })

    const releaseId = created.$id
    step += 1
    reportProgress(input.onProgress, step, totalSteps, 'A gravar faixas…')

    const savedTracks: UserTrack[] = []

    try {
      for (let index = 0; index < resolvedTracks.length; index++) {
        const track = resolvedTracks[index]
        const trackNumber = Math.round(index + 1)
        const durationSec = toInt(track.durationSec)
        const plays = 0
        const trackTitle = track.title.trim() || `${title} — ${trackNumber}`
        const audioUrl = track.audioUrl.trim()
        if (!/^https?:\/\//i.test(audioUrl)) {
          throw new Error(
            `A faixa ${trackNumber} precisa de uma URL de áudio válida (http/https).`,
          )
        }

        const data: TrackRowData = {
          releaseId,
          userId,
          trackNumber,
          title: trackTitle,
          artistName: resolvedArtistName,
          audioUrl,
          visibility,
          playsCount: plays,
        }
        if (track.featArtists.trim()) data.featuring = track.featArtists.trim()
        if (track.audioFileId?.trim()) data.audioFileId = track.audioFileId.trim()
        if (/^https?:\/\//i.test(coverUrl)) data.coverUrl = coverUrl
        if (coverFileId) data.coverFileId = coverFileId
        if (durationSec > 0) data.duration = durationSec
        if (track.videoUrl?.trim()) data.youtubeUrl = track.videoUrl.trim()
        if (track.lyrics.trim()) data.lyrics = track.lyrics.trim()

        const trackRow = await createTrackRow(data, permissions)

        savedTracks.push({
          id: trackRow.$id,
          trackNumber,
          title: trackTitle,
          featArtists: track.featArtists,
          audioUrl,
          audioFileId: track.audioFileId,
          durationMs: durationSec * 1000,
          lyrics: track.lyrics,
          videoUrl: track.videoUrl,
          plays,
        })

        step += 1
        reportProgress(
          input.onProgress,
          step,
          totalSteps,
          `Faixa ${trackNumber} gravada`,
        )
      }
    } catch (trackError) {
      // Sem faixas válidas o lançamento ficaria órfão em releases
      await Promise.all(
        savedTracks.map((saved) =>
          safeDeleteRow(RELEASE_TRACKS_TABLE_ID, saved.id),
        ),
      )
      await safeDeleteRow(RELEASES_TABLE_ID, releaseId)
      throw trackError
    }

    const release: UserRelease = {
      id: releaseId,
      userId,
      type: input.format,
      title,
      artistName: resolvedArtistName,
      artistHandle: resolvedArtistHandle,
      coverUrl,
      coverFileId,
      genre: input.genre?.trim() || '',
      tags,
      description: input.description?.trim() || '',
      releaseDate: new Date().toISOString().slice(0, 10),
      visibility,
      tracks: savedTracks,
    }

    // Espelho local para Profile / pesquisa enquanto sincroniza
    saveUserRelease(release)
    reportProgress(input.onProgress, totalSteps, totalSteps, 'Publicado!')
    return release
  } catch (error) {
    // Rollback best-effort dos ficheiros já enviados
    await Promise.all(uploadedFileIds.map((id) => safeDeleteStorageFile(id)))
    throw new Error(
      getAppwriteErrorMessage(
        error,
        'Não foi possível publicar o lançamento. Tente novamente.',
      ),
    )
  }
}

/** Lista lançamentos do utilizador (TablesDB) com faixas. */
export async function getUserReleases(userId: string): Promise<UserRelease[]> {
  const id = userId.trim()
  if (!id) return []

  const all: ReleaseRow[] = []
  let cursor: string | undefined
  const pageSize = 50

  while (all.length < 500) {
    const queries = [
      Query.equal('userId', id),
      Query.orderDesc('$createdAt'),
      Query.limit(pageSize),
    ]
    if (cursor) queries.push(Query.cursorAfter(cursor))

    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASES_TABLE_ID,
      queries,
    })

    const rows = result.rows as unknown as ReleaseRow[]
    if (rows.length === 0) break
    all.push(...rows)
    if (rows.length < pageSize) break
    const lastId = rows[rows.length - 1]?.$id
    if (!lastId || lastId === cursor) break
    cursor = lastId
  }

  const releases: UserRelease[] = []
  for (const row of all) {
    const tracks = await fetchTracksForRelease(row.$id)
    releases.push(rowToUserRelease(row, tracks))
  }

  replaceUserReleases(releases)
  return releases
}

export type PublicReleasesOptions = {
  /** Consulta anônima (visitante deslogado): ignora qualquer sessão salva no navegador. */
  asGuest?: boolean
}

/**
 * Lista lançamentos públicos recentes direto do Appwrite — nunca do espelho local.
 * Só entram linhas com `visibility = 'public'` e ao menos uma faixa tocável.
 */
export async function getPublicReleases(
  limit = 20,
  { asGuest = false }: PublicReleasesOptions = {},
): Promise<UserRelease[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit)))
  const listRows = asGuest ? listRowsAsGuest : listRowsWithSession

  const rows = await listRows<ReleaseRow>(RELEASES_TABLE_ID, [
    Query.equal('visibility', 'public'),
    Query.orderDesc('$createdAt'),
    Query.limit(safeLimit),
  ])

  const releases = await Promise.all(
    rows
      .filter((row) => row.visibility === 'public')
      .map(async (row) =>
        rowToUserRelease(row, await fetchTracksForRelease(row.$id, listRows)),
      ),
  )

  return releases.filter((release) => release.tracks.length > 0)
}

const PUBLIC_RELEASES_CACHE_TTL_MS = 2 * 60 * 1000
const publicReleasesCache = new Map<
  string,
  { at: number; promise: Promise<UserRelease[]> }
>()

export function invalidatePublicReleasesCache(): void {
  publicReleasesCache.clear()
}

if (typeof window !== 'undefined') {
  window.addEventListener(RELEASES_UPDATED_EVENT, invalidatePublicReleasesCache)
}

/**
 * getPublicReleases faz uma consulta por lançamento — reutiliza o resultado
 * por 2 min entre telas; publicar/editar/excluir invalida na hora.
 */
export function getPublicReleasesCached(
  limit = 60,
  options: PublicReleasesOptions = {},
): Promise<UserRelease[]> {
  const key = `${limit}|${options.asGuest ? 'guest' : 'session'}`
  const hit = publicReleasesCache.get(key)
  if (hit && Date.now() - hit.at < PUBLIC_RELEASES_CACHE_TTL_MS) {
    return hit.promise
  }
  const promise = getPublicReleases(limit, options).catch((error) => {
    if (publicReleasesCache.get(key)?.promise === promise) {
      publicReleasesCache.delete(key)
    }
    throw error
  })
  publicReleasesCache.set(key, { at: Date.now(), promise })
  return promise
}

export type UpdateReleaseTrackInput = {
  id: string
  title: string
  featuring?: string
  youtubeUrl?: string
  lyrics?: string
}

export type UpdateReleaseInput = {
  title: string
  genre?: string
  tags?: string[]
  description?: string
  visibility: ReleaseVisibility
  newCoverFile?: File | null
  /** Handle atual do dono (perfil logado) — mantém artistName = nick público. */
  artistHandle?: string
}

function toNullable(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed || null
}

/**
 * Edita metadados do lançamento e das faixas. Com `newCoverFile`, envia a nova
 * capa, propaga coverUrl/coverFileId às faixas e remove a capa antiga do bucket.
 */
export async function updateRelease(
  releaseId: string,
  input: UpdateReleaseInput,
  tracks: UpdateReleaseTrackInput[],
): Promise<UserRelease> {
  const id = releaseId.trim()
  if (!id) throw new Error('Lançamento inválido.')

  const title = input.title.trim()
  if (!title) throw new Error('Informe o título do lançamento.')

  for (const [index, track] of tracks.entries()) {
    const youtubeUrl = track.youtubeUrl?.trim() ?? ''
    if (youtubeUrl && !/^https?:\/\//i.test(youtubeUrl)) {
      throw new Error(
        `O link do videoclipe da faixa ${index + 1} precisa começar com http:// ou https://.`,
      )
    }
  }

  let newCoverFileId: string | undefined
  let releaseRowUpdated = false

  try {
    const current = (await tablesDB.getRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASES_TABLE_ID,
      rowId: id,
    })) as unknown as ReleaseRow

    const userId = current.userId?.trim()
    if (!userId) throw new Error('Lançamento sem dono definido.')

    const visibility: ReleaseVisibility =
      input.visibility === 'private' ? 'private' : 'public'
    const permissions = releasePermissions(userId, visibility)
    const oldCoverFileId = current.coverFileId?.trim() || undefined

    let coverUrl = sanitizeCoverUrl(
      mediaFileViewUrl(oldCoverFileId) || current.coverUrl,
    )
    let coverFileId = oldCoverFileId

    if (input.newCoverFile) {
      const cover = await uploadCoverFile(input.newCoverFile, userId)
      newCoverFileId = cover.fileId
      coverUrl = cover.url
      coverFileId = cover.fileId
    }

    const identity = {
      handle: input.artistHandle || current.artistHandle,
      name: current.artistName,
    }
    const artistName = getPublicNick(identity, 'Artista')
    const artistHandle = getRegisteredNick(identity) ? formatHandle(identity) : ''
    const tags = (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean)

    const updatedRow = (await tablesDB.updateRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASES_TABLE_ID,
      rowId: id,
      data: {
        title,
        genre: input.genre?.trim() || '',
        tags: tags.length > 0 ? JSON.stringify(tags) : '',
        description: input.description?.trim() || '',
        visibility,
        artistName,
        artistHandle,
        coverUrl,
        coverFileId: coverFileId || null,
      },
      permissions,
    })) as unknown as ReleaseRow
    releaseRowUpdated = true

    for (const track of tracks) {
      const trackId = track.id.trim()
      if (!trackId) continue

      const data: TrackRowData = {
        title: track.title.trim() || title,
        featuring: toNullable(track.featuring),
        youtubeUrl: toNullable(track.youtubeUrl),
        lyrics: toNullable(track.lyrics),
        visibility,
        artistName,
      }
      if (newCoverFileId) {
        data.coverUrl = coverUrl
        data.coverFileId = newCoverFileId
      }

      await withCoverFileIdFallback(data, (payload) =>
        tablesDB.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: RELEASE_TRACKS_TABLE_ID,
          rowId: trackId,
          data: payload,
          permissions,
        }),
      )
    }

    if (newCoverFileId && oldCoverFileId && oldCoverFileId !== newCoverFileId) {
      await safeDeleteStorageFile(oldCoverFileId)
    }

    const freshTracks = await fetchTracksForRelease(id)
    const release = rowToUserRelease(updatedRow, freshTracks)
    saveUserRelease(release)
    return release
  } catch (error) {
    if (newCoverFileId && !releaseRowUpdated) {
      await safeDeleteStorageFile(newCoverFileId)
    }
    throw new Error(
      getAppwriteErrorMessage(
        error,
        'Não foi possível salvar as alterações do lançamento.',
      ),
    )
  }
}

/**
 * Apaga lançamento, faixas e ficheiros (coverFileId / audioFileId) do bucket.
 */
export async function deleteRelease(releaseId: string): Promise<void> {
  const id = releaseId.trim()
  if (!id) return

  let tracks: ReleaseTrackRow[] = []
  try {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASE_TRACKS_TABLE_ID,
      queries: [Query.equal('releaseId', id), Query.limit(100)],
    })
    tracks = result.rows as unknown as ReleaseTrackRow[]
  } catch (error) {
    console.warn('[Azuri] Falha ao listar faixas para exclusão:', error)
  }

  let coverFileId: string | undefined
  try {
    const release = (await tablesDB.getRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASES_TABLE_ID,
      rowId: id,
    })) as unknown as ReleaseRow
    coverFileId = release.coverFileId?.trim() || undefined
  } catch {
    // row já pode ter sido apagada
  }

  for (const track of tracks) {
    await safeDeleteStorageFile(track.audioFileId)
    try {
      await tablesDB.deleteRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: RELEASE_TRACKS_TABLE_ID,
        rowId: track.$id,
      })
    } catch (error) {
      console.warn('[Azuri] Falha ao apagar faixa:', track.$id, error)
    }
  }

  await safeDeleteStorageFile(coverFileId)

  try {
    await tablesDB.deleteRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASES_TABLE_ID,
      rowId: id,
    })
  } catch (error) {
    throw new Error(
      getAppwriteErrorMessage(error, 'Não foi possível excluir o lançamento.'),
    )
  }

  deleteUserRelease(id)
}
