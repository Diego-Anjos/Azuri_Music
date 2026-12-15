import type { PlayerTrack } from '../store/usePlayerStore'
import {
  DEFAULT_PLAYLIST_COVER_URL,
  PLAYLIST_COVER_THEMES,
} from '../utils/playlistCovers'

export { DEFAULT_PLAYLIST_COVER_URL, PLAYLIST_COVER_THEMES }

/** @deprecated Prefer `azuri_playlists_${userId}` — mantido só para limpeza de mocks legados. */
export const LIBRARY_STORAGE_KEY = 'azuri_user_playlists'
export const PLAYLISTS_KEY_PREFIX = 'azuri_playlists_'
export const LIBRARY_UPDATED_EVENT = 'azuri-library-updated'
/** @deprecated Chave global legada — migrada para `azuri_liked_tracks_${userId}`. */
export const LIKED_TRACKS_KEY = 'azuri_liked_tracks'
export const LIKED_TRACKS_KEY_PREFIX = 'azuri_liked_tracks_'
/** @deprecated Prefer `azuri_followed_artists_${userId}` — mantido para migração. */
export const FOLLOWING_ARTISTS_KEY = 'azuri_following_artists'
export const FOLLOWED_ARTISTS_KEY_PREFIX = 'azuri_followed_artists_'
/** @deprecated Chave global legada — migrada para `azuri_recent_plays_${userId}`. */
export const RECENT_PLAYS_KEY = 'azuri_recent_plays'
export const RECENT_PLAYS_KEY_PREFIX = 'azuri_recent_plays_'

/** Mesma chave de `userProfileService` — leitura local evita import circular. */
const USER_PROFILE_STORAGE_KEY = 'azuri_user_profile'

/** IDs das playlists fictícias antigas (Mix Neon / Focus Flow). */
const LEGACY_MOCK_PLAYLIST_IDS = new Set([
  'local-mix-neon',
  'local-focus-flow',
])

export type LibraryTrack = PlayerTrack

export type LikedTrackEntry = LibraryTrack & { likedAt: number }

export type FollowingArtist = {
  id: string
  name: string
  imageUrl?: string
  genres?: string[]
  followedAt?: number
}

export type RecentPlayItem =
  | {
      kind: 'track'
      id: string
      name: string
      imageUrl: string
      artists: LibraryTrack['artists']
      album?: LibraryTrack['album']
      duration_ms?: number
      audioUrl?: string
      at: number
    }
  | {
      kind: 'artist'
      id: string
      name: string
      imageUrl: string
      at: number
    }

export type UserPlaylist = {
  id: string
  name: string
  description?: string
  coverUrl: string
  tracks: LibraryTrack[]
}

/** ID compatível com Appwrite custom rowId (max 36 chars). */
function newPlaylistId(): string {
  return `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/** Resolve o dono das playlists (user.$id); visitante → `guest`. */
export function resolvePlaylistUserId(): string {
  try {
    const raw = localStorage.getItem(USER_PROFILE_STORAGE_KEY)
    if (!raw) return 'guest'
    const parsed = JSON.parse(raw) as {
      isAuthenticated?: boolean
      userId?: string
    }
    if (
      parsed?.isAuthenticated &&
      typeof parsed.userId === 'string' &&
      parsed.userId.trim()
    ) {
      return parsed.userId.trim()
    }
  } catch {
    // ignore
  }
  return 'guest'
}

function playlistsStorageKey(userId?: string | null): string {
  const id = (userId?.trim() || resolvePlaylistUserId()).trim() || 'guest'
  return `${PLAYLISTS_KEY_PREFIX}${id}`
}

/**
 * Chave por conta; na 1ª leitura autenticada, adota (e apaga) a chave global
 * legada para que ela nunca vaze para a próxima conta do mesmo navegador.
 */
function userScopedKey(prefix: string, legacyKey: string): string {
  const id = resolvePlaylistUserId()
  const key = `${prefix}${id}`
  if (id === 'guest') return key
  try {
    const legacy = localStorage.getItem(legacyKey)
    if (legacy != null) {
      if (localStorage.getItem(key) == null) localStorage.setItem(key, legacy)
      localStorage.removeItem(legacyKey)
    }
  } catch {
    // ignore storage failures
  }
  return key
}

function likedTracksStorageKey(): string {
  return userScopedKey(LIKED_TRACKS_KEY_PREFIX, LIKED_TRACKS_KEY)
}

function recentPlaysStorageKey(): string {
  return userScopedKey(RECENT_PLAYS_KEY_PREFIX, RECENT_PLAYS_KEY)
}

function emitLibraryUpdated() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(LIBRARY_UPDATED_EVENT))
  }
}

/** Remove Mix Neon / Focus Flow da chave legada para não serem reaproveitadas. */
function scrubLegacyMockPlaylists(): void {
  try {
    const raw = localStorage.getItem(LIBRARY_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      localStorage.removeItem(LIBRARY_STORAGE_KEY)
      return
    }
    const cleaned = parsed.filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof (item as UserPlaylist).id === 'string' &&
        !LEGACY_MOCK_PLAYLIST_IDS.has((item as UserPlaylist).id) &&
        (item as UserPlaylist).name !== 'Mix Neon' &&
        (item as UserPlaylist).name !== 'Focus Flow',
    )
    if (cleaned.length === 0) {
      localStorage.removeItem(LIBRARY_STORAGE_KEY)
    } else {
      localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(cleaned))
    }
  } catch {
    try {
      localStorage.removeItem(LIBRARY_STORAGE_KEY)
    } catch {
      // ignore
    }
  }
}

let didScrubLegacy = false
function ensureLegacyScrubbed() {
  if (didScrubLegacy) return
  didScrubLegacy = true
  scrubLegacyMockPlaylists()
}

function isValidPlaylist(value: unknown): value is UserPlaylist {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<UserPlaylist>
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    typeof item.coverUrl === 'string' &&
    Array.isArray(item.tracks)
  )
}

function normalizeTrack(track: LibraryTrack | Record<string, unknown>): LibraryTrack {
  const t = track as LibraryTrack
  const legacyDurationMs = (track as { durationMs?: unknown }).durationMs
  return {
    id: String(t.id),
    name: String(t.name ?? 'Faixa'),
    artists: Array.isArray(t.artists)
      ? t.artists.map((artist, index) => ({
          id: artist?.id,
          name: artist?.name ?? `Artista ${index + 1}`,
        }))
      : [{ name: 'Artista desconhecido' }],
    album: t.album ?? null,
    duration_ms:
      typeof t.duration_ms === 'number'
        ? t.duration_ms
        : typeof legacyDurationMs === 'number'
          ? legacyDurationMs
          : undefined,
    // Faixas do Azuri Studio tocam pela URL do Appwrite, não pelo resolvedor.
    ...(typeof t.audioUrl === 'string' && t.audioUrl.trim()
      ? { audioUrl: t.audioUrl.trim() }
      : {}),
  }
}

function readPlaylistsRaw(userId?: string | null): UserPlaylist[] {
  ensureLegacyScrubbed()
  try {
    const raw = localStorage.getItem(playlistsStorageKey(userId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(isValidPlaylist)
      .filter(
        (playlist) =>
          !LEGACY_MOCK_PLAYLIST_IDS.has(playlist.id) &&
          playlist.name !== 'Mix Neon' &&
          playlist.name !== 'Focus Flow',
      )
      .map((playlist) => ({
        ...playlist,
        tracks: playlist.tracks.map((track) => normalizeTrack(track)),
      }))
  } catch {
    return []
  }
}

function writePlaylists(playlists: UserPlaylist[], userId?: string | null) {
  const cleaned = playlists.filter(
    (playlist) =>
      !LEGACY_MOCK_PLAYLIST_IDS.has(playlist.id) &&
      playlist.name !== 'Mix Neon' &&
      playlist.name !== 'Focus Flow',
  )
  localStorage.setItem(
    playlistsStorageKey(userId),
    JSON.stringify(cleaned),
  )
  emitLibraryUpdated()
}

/** Contas novas começam com `[]` — nunca reinjeta mocks. */
function readUserPlaylists(userId?: string | null): UserPlaylist[] {
  return readPlaylistsRaw(userId)
}

export function getPlaylists(userId?: string | null): UserPlaylist[] {
  return readUserPlaylists(userId).map((playlist) => ({
    ...playlist,
    tracks: [...playlist.tracks],
  }))
}

export function getPlaylistById(playlistId: string): UserPlaylist | null {
  return getPlaylists().find((playlist) => playlist.id === playlistId) ?? null
}

export type CreatePlaylistOptions = {
  coverUrl?: string
  description?: string
}

/** Substitui a lista local (ex.: sync Appwrite) e notifica a UI. */
export function replacePlaylists(
  playlists: UserPlaylist[],
  userId?: string | null,
): void {
  const normalized = playlists
    .filter(isValidPlaylist)
    .filter(
      (playlist) =>
        !LEGACY_MOCK_PLAYLIST_IDS.has(playlist.id) &&
        playlist.name !== 'Mix Neon' &&
        playlist.name !== 'Focus Flow',
    )
    .map((playlist) => ({
      ...playlist,
      description: playlist.description?.trim() || undefined,
      coverUrl: playlist.coverUrl || DEFAULT_PLAYLIST_COVER_URL,
      tracks: playlist.tracks.map((track) => normalizeTrack(track)),
    }))
  writePlaylists(normalized, userId)
}

export function createPlaylist(
  name: string,
  options?: CreatePlaylistOptions,
): UserPlaylist {
  const trimmed = name.trim()
  if (!trimmed) {
    throw new Error('Nome da playlist é obrigatório')
  }

  const playlists = readUserPlaylists()
  const coverUrl =
    options?.coverUrl?.trim() || DEFAULT_PLAYLIST_COVER_URL
  const description = options?.description?.trim() || undefined

  const playlist: UserPlaylist = {
    id: newPlaylistId(),
    name: trimmed,
    description,
    coverUrl,
    tracks: [],
  }

  writePlaylists([playlist, ...playlists])

  void import('./playlistsService')
    .then((mod) => mod.persistPlaylistCreate(playlist))
    .catch(() => undefined)

  return { ...playlist, tracks: [] }
}

export function renamePlaylist(
  playlistId: string,
  name: string,
): UserPlaylist | null {
  const trimmed = name.trim()
  if (!trimmed) return null

  const playlists = readUserPlaylists()
  const index = playlists.findIndex((playlist) => playlist.id === playlistId)
  if (index < 0) return null

  const nextPlaylist: UserPlaylist = {
    ...playlists[index],
    name: trimmed,
  }
  const next = [...playlists]
  next[index] = nextPlaylist
  writePlaylists(next)

  void import('./playlistsService')
    .then((mod) =>
      mod.persistPlaylistUpdate(playlistId, { name: trimmed }),
    )
    .catch(() => undefined)

  return { ...nextPlaylist, tracks: [...nextPlaylist.tracks] }
}

/**
 * Atualiza só o cache local da capa (sem persist remoto).
 * Usado após upload no Storage / sync Appwrite.
 */
export function setPlaylistCoverLocal(
  playlistId: string,
  coverUrl: string,
  userId?: string | null,
): UserPlaylist | null {
  const trimmed = coverUrl.trim()
  if (!trimmed) return null

  const playlists = readUserPlaylists(userId)
  const index = playlists.findIndex((playlist) => playlist.id === playlistId)
  if (index < 0) return null

  const nextPlaylist: UserPlaylist = {
    ...playlists[index],
    coverUrl: trimmed,
  }
  const next = [...playlists]
  next[index] = nextPlaylist
  writePlaylists(next, userId)
  return { ...nextPlaylist, tracks: [...nextPlaylist.tracks] }
}

export function deletePlaylist(playlistId: string): boolean {
  const playlists = readUserPlaylists()
  const existing = playlists.find((playlist) => playlist.id === playlistId)
  const next = playlists.filter((playlist) => playlist.id !== playlistId)
  if (next.length === playlists.length) return false
  writePlaylists(next)

  const coverUrl = existing?.coverUrl
  void import('./playlistsService')
    .then((mod) => mod.persistPlaylistDelete(playlistId, { coverUrl }))
    .catch(() => undefined)

  return true
}

export function addTrackToPlaylist(
  playlistId: string,
  track: LibraryTrack | Record<string, unknown>,
): boolean {
  const playlists = readUserPlaylists()
  const index = playlists.findIndex((playlist) => playlist.id === playlistId)
  if (index < 0) return false

  const normalized = normalizeTrack(track)
  const playlist = playlists[index]
  if (playlist.tracks.some((item) => item.id === normalized.id)) {
    return false
  }

  // Nunca substituir capa da playlist (tema ou foto) pela capa da faixa.
  const nextPlaylist: UserPlaylist = {
    ...playlist,
    coverUrl: playlist.coverUrl,
    tracks: [...playlist.tracks, normalized],
  }

  const next = [...playlists]
  next[index] = nextPlaylist
  writePlaylists(next)

  void import('./tasteProfile').then((mod) => {
    mod.invalidateTasteProfileCache()
  })

  const position = nextPlaylist.tracks.length - 1
  void import('./playlistsService')
    .then((mod) =>
      mod.persistPlaylistTrackAdd(playlistId, normalized, position),
    )
    .catch(() => undefined)

  return true
}

export function removeTrackFromPlaylist(
  playlistId: string,
  trackId: string,
): boolean {
  const playlists = readUserPlaylists()
  const index = playlists.findIndex((playlist) => playlist.id === playlistId)
  if (index < 0) return false

  const playlist = playlists[index]
  const nextTracks = playlist.tracks.filter((track) => track.id !== trackId)
  if (nextTracks.length === playlist.tracks.length) return false

  const nextPlaylist: UserPlaylist = {
    ...playlist,
    tracks: nextTracks,
  }
  const next = [...playlists]
  next[index] = nextPlaylist
  writePlaylists(next)

  void import('./playlistsService')
    .then((mod) => mod.persistPlaylistTrackRemove(playlistId, trackId))
    .catch(() => undefined)

  return true
}

export function isTrackInPlaylist(
  playlistId: string,
  trackId: string,
): boolean {
  const playlist = getPlaylistById(playlistId)
  if (!playlist) return false
  return playlist.tracks.some((track) => track.id === trackId)
}

/** Adiciona se não estiver; remove se já estiver. */
export function toggleTrackInPlaylist(
  playlistId: string,
  track: LibraryTrack | Record<string, unknown>,
): 'added' | 'removed' | null {
  const normalized = normalizeTrack(track)
  if (isTrackInPlaylist(playlistId, normalized.id)) {
    return removeTrackFromPlaylist(playlistId, normalized.id)
      ? 'removed'
      : null
  }
  return addTrackToPlaylist(playlistId, normalized) ? 'added' : null
}

function isLikedTrackEntry(value: unknown): value is LikedTrackEntry {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<LikedTrackEntry>
  return typeof item.id === 'string' && typeof item.name === 'string'
}

function readLikedTracksRaw(): LikedTrackEntry[] {
  try {
    const raw = localStorage.getItem(likedTracksStorageKey())
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []

    // Compat: formato antigo era só string[]
    if (parsed.every((item) => typeof item === 'string')) {
      return (parsed as string[]).map((id, index) => ({
        id,
        name: 'Faixa curtida',
        artists: [{ name: 'Artista' }],
        album: null,
        likedAt: Date.now() - index,
      }))
    }

    return parsed
      .filter(isLikedTrackEntry)
      .map((item) => ({
        ...normalizeTrack(item),
        likedAt:
          typeof item.likedAt === 'number' ? item.likedAt : Date.now(),
      }))
  } catch {
    return []
  }
}

function writeLikedTracks(tracks: LikedTrackEntry[]) {
  localStorage.setItem(likedTracksStorageKey(), JSON.stringify(tracks))
  emitLibraryUpdated()
}

export function getLikedTracks(): LikedTrackEntry[] {
  return readLikedTracksRaw().sort((a, b) => b.likedAt - a.likedAt)
}

export function getRecentLikedTracks(limit = 4): LikedTrackEntry[] {
  return getLikedTracks().slice(0, Math.max(0, limit))
}

export function getLikedTrackIds(): string[] {
  return getLikedTracks().map((track) => track.id)
}

export function isTrackLiked(trackId: string): boolean {
  return getLikedTrackIds().includes(trackId)
}

/** Substitui a lista local (ex.: sync Appwrite) e notifica a UI. */
export function replaceLikedTracks(tracks: LikedTrackEntry[]): void {
  const normalized = tracks
    .filter((item) => item && typeof item.id === 'string')
    .map((item) => ({
      ...normalizeTrack(item),
      likedAt:
        typeof item.likedAt === 'number' && Number.isFinite(item.likedAt)
          ? item.likedAt
          : Date.now(),
    }))
    .sort((a, b) => b.likedAt - a.likedAt)
  writeLikedTracks(normalized)
  try {
    sessionStorage.removeItem('azuri_home_recs_cache')
  } catch {
    // ignore
  }
  void import('./tasteProfile').then((mod) => {
    mod.invalidateTasteProfileCache()
  })
}

/**
 * Toggle local otimista. Quando autenticado, dispara sync Appwrite em background
 * via likedTracksService (import dinâmico evita ciclo).
 */
export function toggleLikedTrack(
  trackOrId: string | LibraryTrack | Record<string, unknown>,
): boolean {
  const tracks = readLikedTracksRaw()
  const normalized =
    typeof trackOrId === 'string'
      ? ({ id: trackOrId, name: 'Faixa curtida', artists: [{ name: 'Artista' }] } as LibraryTrack)
      : normalizeTrack(trackOrId)

  const existingIndex = tracks.findIndex((item) => item.id === normalized.id)
  let liked: boolean
  let entry: LikedTrackEntry

  if (existingIndex >= 0) {
    entry = tracks[existingIndex]
    const next = [...tracks]
    next.splice(existingIndex, 1)
    writeLikedTracks(next)
    liked = false
  } else {
    entry = { ...normalized, likedAt: Date.now() }
    writeLikedTracks([entry, ...tracks])
    liked = true
  }

  try {
    sessionStorage.removeItem('azuri_home_recs_cache')
  } catch {
    // ignore
  }
  void import('./tasteProfile').then((mod) => {
    mod.invalidateTasteProfileCache()
  })

  void import('./likedTracksService')
    .then((mod) => mod.persistLikedTrackChange(entry, liked))
    .catch(() => undefined)

  return liked
}

function followedArtistsStorageKey(userId?: string | null): string {
  const id = (userId?.trim() || resolvePlaylistUserId()).trim() || 'guest'
  return `${FOLLOWED_ARTISTS_KEY_PREFIX}${id}`
}

function normalizeFollowingArtist(item: FollowingArtist): FollowingArtist {
  const genres = Array.isArray(item.genres)
    ? item.genres
        .map((genre) => (typeof genre === 'string' ? genre.trim() : ''))
        .filter(Boolean)
    : undefined

  return {
    id: String(item.id).trim(),
    name: String(item.name ?? 'Artista').trim() || 'Artista',
    imageUrl:
      typeof item.imageUrl === 'string' && item.imageUrl.trim()
        ? item.imageUrl.trim()
        : undefined,
    genres: genres && genres.length > 0 ? genres : undefined,
    followedAt:
      typeof item.followedAt === 'number' && Number.isFinite(item.followedAt)
        ? item.followedAt
        : undefined,
  }
}

function isFollowingArtistEntry(value: unknown): value is FollowingArtist {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<FollowingArtist>
  return typeof item.id === 'string' && typeof item.name === 'string'
}

function parseFollowingArtistsRaw(raw: string | null): FollowingArtist[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(isFollowingArtistEntry)
      .map((item) => normalizeFollowingArtist(item))
      .filter((item) => item.id.length > 0)
  } catch {
    return []
  }
}

function migrateLegacyFollowingArtists(userId?: string | null): FollowingArtist[] {
  const legacy = parseFollowingArtistsRaw(
    localStorage.getItem(FOLLOWING_ARTISTS_KEY),
  )
  if (legacy.length === 0) return []

  const key = followedArtistsStorageKey(userId)
  const existing = parseFollowingArtistsRaw(localStorage.getItem(key))
  if (existing.length === 0) {
    localStorage.setItem(key, JSON.stringify(legacy))
  }
  try {
    localStorage.removeItem(FOLLOWING_ARTISTS_KEY)
  } catch {
    // ignore
  }
  return existing.length > 0 ? existing : legacy
}

function readFollowingArtists(userId?: string | null): FollowingArtist[] {
  try {
    const key = followedArtistsStorageKey(userId)
    const current = parseFollowingArtistsRaw(localStorage.getItem(key))
    if (current.length > 0) return current
    return migrateLegacyFollowingArtists(userId)
  } catch {
    return []
  }
}

function writeFollowingArtists(
  artists: FollowingArtist[],
  userId?: string | null,
) {
  const normalized = artists
    .map((artist) => normalizeFollowingArtist(artist))
    .filter((artist) => artist.id.length > 0)
    .sort((a, b) => (b.followedAt ?? 0) - (a.followedAt ?? 0))
  localStorage.setItem(
    followedArtistsStorageKey(userId),
    JSON.stringify(normalized),
  )
  emitLibraryUpdated()
}

export function getFollowingArtists(userId?: string | null): FollowingArtist[] {
  return readFollowingArtists(userId).map((artist) => ({
    ...artist,
    genres: artist.genres ? [...artist.genres] : undefined,
  }))
}

export function getFollowingArtistIds(userId?: string | null): string[] {
  return getFollowingArtists(userId).map((artist) => artist.id)
}

export function isFollowingArtist(
  artistId: string,
  userId?: string | null,
): boolean {
  return getFollowingArtistIds(userId).includes(artistId)
}

function invalidateFollowedReleasesCacheSafe() {
  void import('./spotify')
    .then((mod) => mod.invalidateFollowedArtistsNewReleasesCache())
    .catch(() => undefined)
}

/** Substitui a lista local (ex.: sync Appwrite) e notifica a UI. */
export function replaceFollowingArtists(
  artists: FollowingArtist[],
  userId?: string | null,
): void {
  writeFollowingArtists(artists, userId)
  try {
    sessionStorage.removeItem('azuri_home_recs_cache')
  } catch {
    // ignore
  }
  void import('./tasteProfile').then((mod) => {
    mod.invalidateTasteProfileCache(userId)
  })
  invalidateFollowedReleasesCacheSafe()
}

/**
 * Toggle local otimista. Quando autenticado, dispara sync Appwrite em background
 * via followedArtistsService (import dinâmico evita ciclo).
 */
export function toggleFollowArtist(artist: FollowingArtist): boolean {
  const artists = readFollowingArtists()
  const index = artists.findIndex((item) => item.id === artist.id)
  let following: boolean
  let entry: FollowingArtist

  if (index >= 0) {
    entry = artists[index]
    const next = [...artists]
    next.splice(index, 1)
    writeFollowingArtists(next)
    following = false
  } else {
    entry = normalizeFollowingArtist({
      ...artist,
      followedAt: artist.followedAt ?? Date.now(),
    })
    writeFollowingArtists([entry, ...artists])
    following = true
  }

  try {
    sessionStorage.removeItem('azuri_home_recs_cache')
  } catch {
    // ignore
  }
  void import('./tasteProfile').then((mod) => {
    mod.invalidateTasteProfileCache()
  })

  invalidateFollowedReleasesCacheSafe()

  void import('./followedArtistsService')
    .then((mod) => mod.persistFollowedArtistChange(entry, following))
    .catch(() => undefined)

  return following
}

function isRecentPlayItem(value: unknown): value is RecentPlayItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<RecentPlayItem>
  return (
    (item.kind === 'track' || item.kind === 'artist') &&
    typeof item.id === 'string' &&
    typeof item.name === 'string'
  )
}

export function getRecentPlays(limit = 12): RecentPlayItem[] {
  try {
    const raw = localStorage.getItem(recentPlaysStorageKey())
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isRecentPlayItem).slice(0, Math.max(0, limit))
  } catch {
    return []
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never

export function pushRecentPlay(
  item: DistributiveOmit<RecentPlayItem, 'at'> & { at?: number },
) {
  const entry = { ...item, at: item.at ?? Date.now() } as RecentPlayItem
  const existing = getRecentPlays(40).filter(
    (play) => !(play.kind === entry.kind && play.id === entry.id),
  )
  localStorage.setItem(
    recentPlaysStorageKey(),
    JSON.stringify([entry, ...existing].slice(0, 40)),
  )
  emitLibraryUpdated()
}

/**
 * Hidrata "Recém reproduzido" a partir do histórico de listening (Appwrite → local).
 * Mantém artistas já presentes no cache local.
 */
export function hydrateRecentPlaysFromTracks(
  tracks: Array<{
    id: string
    name: string
    imageUrl?: string
    artists?: LibraryTrack['artists']
    album?: LibraryTrack['album']
    duration_ms?: number
    at?: number
  }>,
): void {
  const existingArtists = getRecentPlays(40).filter((play) => play.kind === 'artist')
  const trackItems: RecentPlayItem[] = tracks
    .filter((track) => track?.id && track.name)
    .map((track) => ({
      kind: 'track' as const,
      id: track.id,
      name: track.name,
      imageUrl: track.imageUrl ?? track.album?.images?.[0]?.url ?? '',
      artists: track.artists ?? [{ name: 'Artista' }],
      album: track.album,
      duration_ms: track.duration_ms,
      at: track.at ?? Date.now(),
    }))

  const merged: RecentPlayItem[] = []
  const seen = new Set<string>()
  for (const item of [...trackItems, ...existingArtists]) {
    const key = `${item.kind}:${item.id}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }

  localStorage.setItem(recentPlaysStorageKey(), JSON.stringify(merged.slice(0, 40)))
  emitLibraryUpdated()
}

/** Notifica a UI após troca de conta (chaves por usuário mudam de dono). */
export function notifyLibraryAccountChanged(): void {
  emitLibraryUpdated()
}

const LIBRARY_STORAGE_KEYS = new Set([
  LIBRARY_STORAGE_KEY,
  LIKED_TRACKS_KEY,
  FOLLOWING_ARTISTS_KEY,
  RECENT_PLAYS_KEY,
])

const LIBRARY_STORAGE_PREFIXES = [
  PLAYLISTS_KEY_PREFIX,
  FOLLOWED_ARTISTS_KEY_PREFIX,
  LIKED_TRACKS_KEY_PREFIX,
  RECENT_PLAYS_KEY_PREFIX,
]

function isLibraryStorageKey(key: string | null): boolean {
  if (!key) return false
  if (LIBRARY_STORAGE_KEYS.has(key)) return true
  return LIBRARY_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
}

export function subscribeLibraryUpdates(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (isLibraryStorageKey(event.key)) {
      listener()
    }
  }

  window.addEventListener(LIBRARY_UPDATED_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(LIBRARY_UPDATED_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}
