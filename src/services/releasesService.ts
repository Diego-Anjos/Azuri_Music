import {
  APPWRITE_DATABASE_ID,
  APPWRITE_MEDIA_BUCKET_ID,
  ID,
  Permission,
  Query,
  RELEASE_TRACKS_TABLE_ID,
  RELEASES_TABLE_ID,
  Role,
  getAppwriteErrorMessage,
  storage,
  tablesDB,
  type ReleaseRow,
  type ReleaseTrackRow,
} from '../lib/appwrite'
import {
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
  return [
    Permission.read(
      visibility === 'public' ? Role.any() : Role.user(userId),
    ),
    Permission.update(Role.user(userId)),
    Permission.delete(Role.user(userId)),
  ]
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

function rowToUserTrack(row: ReleaseTrackRow): UserTrack | null {
  const audioUrl = row.audioUrl?.trim() ?? ''
  if (!audioUrl) return null
  const durationSec =
    typeof row.durationSec === 'number' && Number.isFinite(row.durationSec)
      ? Math.max(0, Math.round(row.durationSec))
      : 0
  return {
    id: row.$id,
    trackNumber:
      typeof row.trackNumber === 'number' && row.trackNumber > 0
        ? Math.round(row.trackNumber)
        : 1,
    title: row.title?.trim() || 'Faixa',
    featArtists: row.featArtists?.trim() || '',
    audioUrl,
    audioFileId: row.audioFileId?.trim() || undefined,
    durationMs: durationSec * 1000,
    lyrics: row.lyrics?.trim() || '',
    plays:
      typeof row.plays === 'number' && Number.isFinite(row.plays)
        ? Math.max(0, Math.round(row.plays))
        : 0,
    videoUrl: row.videoUrl?.trim() || undefined,
  }
}

async function fetchTracksForRelease(releaseId: string): Promise<UserTrack[]> {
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

    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: RELEASE_TRACKS_TABLE_ID,
      queries,
    })

    const rows = result.rows as unknown as ReleaseTrackRow[]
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
    artistName: row.artistName?.trim() || 'Artista',
    artistHandle: row.artistHandle?.trim() || '',
    coverUrl: row.coverUrl?.trim() || '',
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

  const uploaded = await storage.createFile({
    bucketId: APPWRITE_MEDIA_BUCKET_ID,
    fileId: ID.unique(),
    file: named,
    permissions: mediaFilePermissions(userId),
  })

  const url = storage.getFileView({
    bucketId: APPWRITE_MEDIA_BUCKET_ID,
    fileId: uploaded.$id,
  })

  return { url: String(url), fileId: uploaded.$id }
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

  const url = storage.getFileView({
    bucketId: APPWRITE_MEDIA_BUCKET_ID,
    fileId: uploaded.$id,
  })

  return {
    url: String(url),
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

  // passos: capa + N faixas + create release + N track rows
  const totalSteps = 1 + tracksInput.length + 1 + tracksInput.length
  let step = 0

  const uploadedFileIds: string[] = []

  try {
    reportProgress(input.onProgress, step, totalSteps, 'A enviar capa…')

    let coverUrl = input.coverUrlManual?.trim() || ''
    let coverFileId: string | undefined

    if (input.coverFile) {
      const cover = await uploadCoverFile(input.coverFile, userId)
      coverUrl = cover.url
      coverFileId = cover.fileId
      uploadedFileIds.push(cover.fileId)
    } else if (!coverUrl) {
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

      let audioUrl = draft.audioUrlManual?.trim() || ''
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
        throw new Error(`Adicione áudio (ficheiro ou URL) na faixa ${index + 1}.`)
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
        artistName: input.artistName.trim() || 'Artista',
        artistHandle: input.artistHandle.trim() || '',
        format: input.format,
        title,
        coverUrl,
        coverFileId: coverFileId || null,
        genre: input.genre?.trim() || '',
        tags: tags.length > 0 ? JSON.stringify(tags) : '',
        description: input.description?.trim() || '',
        visibility,
        tracksCount: resolvedTracks.length,
      },
      permissions,
    })

    const releaseId = created.$id
    step += 1
    reportProgress(input.onProgress, step, totalSteps, 'A gravar faixas…')

    const savedTracks: UserTrack[] = []

    for (const track of resolvedTracks) {
      const trackRow = await tablesDB.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: RELEASE_TRACKS_TABLE_ID,
        rowId: ID.unique(),
        data: {
          releaseId,
          userId,
          trackNumber: track.trackNumber,
          title: track.title,
          featArtists: track.featArtists,
          audioUrl: track.audioUrl,
          audioFileId: track.audioFileId || null,
          durationSec: track.durationSec,
          lyrics: track.lyrics,
          videoUrl: track.videoUrl || null,
          plays: 0,
        },
        permissions,
      })

      savedTracks.push({
        id: trackRow.$id,
        trackNumber: track.trackNumber,
        title: track.title,
        featArtists: track.featArtists,
        audioUrl: track.audioUrl,
        audioFileId: track.audioFileId,
        durationMs: track.durationSec * 1000,
        lyrics: track.lyrics,
        videoUrl: track.videoUrl,
        plays: 0,
      })

      step += 1
      reportProgress(
        input.onProgress,
        step,
        totalSteps,
        `Faixa ${track.trackNumber} gravada`,
      )
    }

    const release: UserRelease = {
      id: releaseId,
      userId,
      type: input.format,
      title,
      artistName: input.artistName.trim() || 'Artista',
      artistHandle: input.artistHandle.trim() || '',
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

/** Lista lançamentos públicos recentes. */
export async function getPublicReleases(limit = 20): Promise<UserRelease[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit)))

  const result = await tablesDB.listRows({
    databaseId: APPWRITE_DATABASE_ID,
    tableId: RELEASES_TABLE_ID,
    queries: [
      Query.equal('visibility', 'public'),
      Query.orderDesc('$createdAt'),
      Query.limit(safeLimit),
    ],
  })

  const rows = result.rows as unknown as ReleaseRow[]
  const releases: UserRelease[] = []

  for (const row of rows) {
    const tracks = await fetchTracksForRelease(row.$id)
    releases.push(rowToUserRelease(row, tracks))
  }

  return releases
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
