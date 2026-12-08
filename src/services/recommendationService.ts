import {
  getTopListenedArtists,
  getSimilarRecommendations,
  buildBasedOnBadge,
  normalizeArtistKey,
  sanitizeArtistDisplayName,
} from './artistAffinity'
import {
  getFollowingArtistIds,
  getFollowingArtists,
  getLikedTracks,
  type FollowingArtist,
  type LikedTrackEntry,
} from './libraryStorage'
import {
  getListeningHistoryForUser,
  type ListeningHistoryItem,
} from './listeningHistory'
import {
  isSpotifyInCooldown,
  searchCatalog,
  searchTracksByQuery,
  type SpotifyArtist,
  type SpotifyTrack,
} from './spotify'
import { getUserProfile } from './userProfileService'
import {
  matchesUserGenres,
  normalizeGenreToken,
  shelfTitleForGenre,
  textMatchesUserGenres,
} from '../utils/genreMatch'

export const LISTENING_HISTORY_KEY = 'azuri_listening_history'
export const HOME_RECS_CACHE_KEY = 'azuri_home_recs_cache'
export const HOME_RECS_CACHE_TTL_MS = 5 * 60 * 1000
/** Cache local de faixas reais por gênero (`azuri_genre_recs_${genre}`). */
export const GENRE_RECS_CACHE_PREFIX = 'azuri_genre_recs_'
export const GENRE_RECS_CACHE_TTL_MS = 30 * 60 * 1000
const GENRE_SHELF_MIN_LOCAL = 5
const GENRE_SHELF_TARGET = 8
const GENRE_FETCH_LIMIT = 16
const MAX_EXTRA_GENRE_QUERIES = 3

const HISTORY_MAX = 30

/** Chave isolada das recomendações — não colide com azuri_listening_history_${userId}. */
function listeningHistoryStorageKey(): string {
  try {
    const profile = getUserProfile()
    if (profile.isAuthenticated && profile.userId.trim()) {
      return `azuri_recs_history_${profile.userId.trim()}`
    }
  } catch {
    // ignore
  }
  return 'azuri_recs_history_guest'
}

export type ListeningHistoryEntry = {
  trackId: string
  name: string
  artistId: string
  artistName: string
  albumCoverUrl: string
  playCount: number
  lastPlayedAt: number
}

export type PersonalizedMix = {
  id: string
  name: string
  description: string
  imageUrl: string
  tracks: SpotifyTrack[]
  seedLabel: string
}

export type FeaturedRelease = {
  track: SpotifyTrack
  badgeReason: string
  seedArtistName?: string
}

export type BecauseYouListened = {
  seedArtistName: string
  tracks: SpotifyTrack[]
  similarArtists: SpotifyArtist[]
  /** Título alternativo da prateleira. */
  title?: string
}

export type SuggestedArtist = SpotifyArtist & {
  genreTag: string
}

export type GenreShelf = {
  id: string
  genre: string
  title: string
  tracks: SpotifyTrack[]
}

export type PersonalizedHomeData = {
  featuredRelease: FeaturedRelease | null
  personalizedMixes: PersonalizedMix[]
  becauseYouListened: BecauseYouListened | null
  suggestedArtists: SuggestedArtist[]
  newTracks: SpotifyTrack[]
  seedGenres: string[]
  /** Prateleiras por estilo favorito do perfil. */
  genreShelves: GenreShelf[]
}

/** Mapeia cada gênero do cadastro para termos de busca correlatos no Spotify. */
export const GENRE_EXPANSION_MAP: Record<string, string[]> = {
  Pop: ['pop', 'dance pop', 'synth pop'],
  Rock: ['rock', 'alternative rock', 'classic rock'],
  'Hip-Hop / Rap': ['hip hop', 'rap', 'boom bap', 'hip-hop'],
  Trap: ['trap', 'trap music', 'latin trap'],
  Funk: ['funk brasileiro', 'funk carioca', 'brazilian funk'],
  'R&B / Soul': ['r&b', 'rnb', 'neo soul', 'soul', 'contemporary rnb'],
  Eletrônica: ['electronic', 'edm', 'electronica'],
  'House / Techno': ['house music', 'techno', 'deep house', 'tech house'],
  'Lo-Fi': ['lofi', 'lo-fi', 'lofi beats', 'chillhop'],
  Indie: ['indie', 'indie pop', 'indie rock'],
  MPB: ['mpb', 'musica popular brasileira'],
  Sertanejo: ['sertanejo', 'sertanejo universitario'],
  'Pagode / Samba': ['pagode', 'samba', 'samba-enredo'],
  Reggaeton: ['reggaeton', 'latin urban'],
  Jazz: ['jazz', 'contemporary jazz'],
  Blues: ['blues', 'blues rock'],
  Metal: ['metal', 'heavy metal', 'metalcore'],
  'K-Pop': ['k-pop', 'kpop', 'korean pop'],
  Gospel: ['gospel', 'gospel brasileiro'],
  Clássica: ['classical', 'orchestra'],
  Afrobeats: ['afrobeats', 'afrobeat'],
  Phonk: ['phonk', 'drift phonk', 'brazilian phonk'],
  // Legado / aliases
  'Trap & Underground': [
    'underground trap',
    'pluggnb',
    'dark trap',
    'soundcloud rap',
  ],
  Synthwave: ['synthwave', 'retrowave', 'darksynth'],
  Hyperpop: ['hyperpop', 'glitchcore', 'digicore'],
  'Vocaloid / J-Core': ['vocaloid', 'j-core', 'anime electronic'],
  'Rock & Nu-Metal': ['nu metal', 'alternative metal', 'post-grunge'],
  'Lo-Fi Beats': ['lofi beats', 'chillhop', 'study beats'],
  'Eletrônica / House': ['house music', 'deep house', 'electronic dance'],
  'Indie / Alternativo': ['indie alternative', 'indie rock', 'indie pop'],
}

export { matchesUserGenres } from '../utils/genreMatch'

type TrackLike = {
  id: string
  name: string
  artists?: Array<{ id?: string; name?: string }>
  album?: {
    images?: Array<{ url: string }> | null
  } | null
  albumCoverUrl?: string
  artistName?: string
}

function expandGenre(genre: string): string[] {
  // Match map key flexibly (Hip-Hop / Rap vs Hip-Hop/Rap)
  const direct = GENRE_EXPANSION_MAP[genre]
  if (direct) return direct
  const matchedKey = Object.keys(GENRE_EXPANSION_MAP).find((key) =>
    matchesUserGenres(key, [genre]),
  )
  if (matchedKey) return GENRE_EXPANSION_MAP[matchedKey] ?? [genre.toLowerCase()]
  return [genre.toLowerCase()]
}

function pickSearchTerm(genre: string, offset = 0): string {
  const terms = expandGenre(genre)
  return terms[offset % terms.length] ?? genre
}

/** Faixa “pertence” ao gênero via nome/artista ou termos de expansão. */
function trackBelongsToGenre(track: SpotifyTrack, genre: string): boolean {
  const haystack = `${track.name} ${track.artistName} ${track.albumName ?? ''}`
  if (textMatchesUserGenres(haystack, [genre])) return true
  if (matchesUserGenres(haystack, [genre])) return true
  const expanded = expandGenre(genre).join(' / ')
  return textMatchesUserGenres(haystack, [expanded]) || matchesUserGenres(expanded, [genre])
}

function trackBelongsToAnyGenre(
  track: SpotifyTrack,
  genres: string[],
): boolean {
  return genres.some((g) => trackBelongsToGenre(track, g))
}

function prioritizeByGenres(
  tracks: SpotifyTrack[],
  genres: string[],
): SpotifyTrack[] {
  if (genres.length === 0) return tracks
  const matched: SpotifyTrack[] = []
  const rest: SpotifyTrack[] = []
  for (const track of tracks) {
    if (trackBelongsToAnyGenre(track, genres)) matched.push(track)
    else rest.push(track)
  }
  return [...matched, ...rest]
}

function readHistory(): ListeningHistoryEntry[] {
  try {
    const key = listeningHistoryStorageKey()
    const raw =
      localStorage.getItem(key) ??
      // migração one-shot da chave global legada
      localStorage.getItem(LISTENING_HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is ListeningHistoryEntry =>
          item != null &&
          typeof item === 'object' &&
          typeof (item as ListeningHistoryEntry).trackId === 'string' &&
          typeof (item as ListeningHistoryEntry).name === 'string',
      )
      .slice(0, HISTORY_MAX)
  } catch {
    return []
  }
}

function writeHistory(entries: ListeningHistoryEntry[]) {
  localStorage.setItem(
    listeningHistoryStorageKey(),
    JSON.stringify(entries.slice(0, HISTORY_MAX)),
  )
}

/** Registra uma reprodução no histórico local (até 30 faixas). */
export function recordTrackPlay(track: TrackLike): void {
  if (!track?.id || !track.name) return

  try {
    const artist = track.artists?.[0]
    const artistId = artist?.id?.trim() || `name:${(artist?.name ?? track.artistName ?? 'unknown').toLowerCase()}`
    const artistName =
      artist?.name?.trim() || track.artistName?.trim() || 'Artista desconhecido'
    const albumCoverUrl =
      track.albumCoverUrl ||
      track.album?.images?.[0]?.url ||
      ''

    const history = readHistory()
    const existingIndex = history.findIndex((item) => item.trackId === track.id)
    const now = Date.now()
    const isNewOrBump =
      existingIndex < 0 ||
      history[existingIndex]?.trackId !== track.id ||
      existingIndex > 0

    if (existingIndex >= 0) {
      const existing = history[existingIndex]
      history.splice(existingIndex, 1)
      history.unshift({
        ...existing,
        name: track.name,
        artistId,
        artistName,
        albumCoverUrl: albumCoverUrl || existing.albumCoverUrl,
        playCount: existing.playCount + 1,
        lastPlayedAt: now,
      })
    } else {
      history.unshift({
        trackId: track.id,
        name: track.name,
        artistId,
        artistName,
        albumCoverUrl,
        playCount: 1,
        lastPlayedAt: now,
      })
    }

    writeHistory(history)

    // Play de faixa nova (ou reordenação) invalida o cache da Home
    if (isNewOrBump) {
      clearHomeRecommendationsCache()
    }
  } catch {
    // ignore storage failures
  }
}

export function getListeningHistory(): ListeningHistoryEntry[] {
  return readHistory()
}

function getTopArtistsFromHistory(
  history: ListeningHistoryEntry[],
  limit = 5,
): Array<{ artistId: string; artistName: string; score: number }> {
  const scores = new Map<
    string,
    { artistId: string; artistName: string; score: number; lastPlayedAt: number }
  >()

  for (const entry of history) {
    const key = entry.artistId || entry.artistName.toLowerCase()
    const current = scores.get(key)
    const add = entry.playCount + (Date.now() - entry.lastPlayedAt < 7 * 86400000 ? 2 : 0)
    if (current) {
      current.score += add
      current.lastPlayedAt = Math.max(current.lastPlayedAt, entry.lastPlayedAt)
    } else {
      scores.set(key, {
        artistId: entry.artistId,
        artistName: entry.artistName,
        score: add,
        lastPlayedAt: entry.lastPlayedAt,
      })
    }
  }

  return [...scores.values()]
    .sort((a, b) => b.score - a.score || b.lastPlayedAt - a.lastPlayedAt)
    .slice(0, limit)
    .map(({ artistId, artistName, score }) => ({ artistId, artistName, score }))
}

function dedupeTracks(tracks: SpotifyTrack[]): SpotifyTrack[] {
  const seen = new Set<string>()
  const result: SpotifyTrack[] = []
  for (const track of tracks) {
    if (!track?.id || seen.has(track.id)) continue
    seen.add(track.id)
    result.push(track)
  }
  return result
}

/** Chaves estáveis (id + título normalizado) para dedupe global na Home. */
export function trackIdentityKeys(track: {
  id?: string
  name?: string
  artistName?: string
}): string[] {
  const keys: string[] = []
  const id = track.id?.trim()
  if (id) keys.push(`id:${id}`)
  const title = normalizeGenreToken(
    `${track.name ?? ''} ${track.artistName ?? ''}`,
  )
  if (title) keys.push(`title:${title}`)
  return keys
}

export function isTrackUsed(
  track: { id?: string; name?: string; artistName?: string },
  usedTrackKeys: Set<string>,
): boolean {
  return trackIdentityKeys(track).some((key) => usedTrackKeys.has(key))
}

export function claimTrackKeys(
  track: { id?: string; name?: string; artistName?: string },
  usedTrackKeys: Set<string>,
): void {
  for (const key of trackIdentityKeys(track)) {
    usedTrackKeys.add(key)
  }
}

function normalizeArtistNameKey(name: string): string {
  return normalizeGenreToken(name)
}

/**
 * Até `limit` artistas-base distintos: top do listening_history + seguidos,
 * intercalando as duas fontes.
 */
function pickSuggestionBaseArtists(
  listened: Array<{ artistId: string; artistName: string; genre?: string }>,
  followed: FollowingArtist[],
  limit = 3,
): Array<{ artistId: string; artistName: string; genre?: string }> {
  const result: Array<{ artistId: string; artistName: string; genre?: string }> =
    []
  const seen = new Set<string>()

  const push = (artistId: string, artistName: string, genre?: string) => {
    const name = sanitizeArtistDisplayName(artistName) || artistName.trim()
    if (!name) return
    const key = normalizeArtistKey(name) || artistId
    if (!key || seen.has(key)) return
    seen.add(key)
    if (artistId) seen.add(artistId)
    result.push({
      artistId: artistId || `name:${key}`,
      artistName: name,
      genre,
    })
  }

  const listenedList = listened.slice(0, 6)
  const followedList = followed.slice(0, 6)
  const maxLen = Math.max(listenedList.length, followedList.length)

  for (let i = 0; i < maxLen && result.length < limit; i++) {
    const heard = listenedList[i]
    if (heard) push(heard.artistId, heard.artistName, heard.genre)
    if (result.length >= limit) break
    const follow = followedList[i]
    if (follow) push(follow.id, follow.name, follow.genres?.[0])
  }

  return result
}

type PersonalizeOptions = {
  history: ListeningHistoryItem[]
  liked: LikedTrackEntry[]
  userId: string | null
  rotationSeed?: number
  /** Nomes (normalizados) e IDs de artistas seguidos — boost extra na Home. */
  followedArtistKeys?: Set<string>
}

/**
 * Ordena candidatos priorizando artistas do histórico/curtidas/seguidos do user.$id
 * e reduzindo peso de faixas com play_count alto (descoberta renovada).
 * Com rotationSeed > 0, embaralha o topo dos candidatos de forma estável.
 */
export function personalizeTracksForUser(
  tracks: SpotifyTrack[],
  options: PersonalizeOptions,
): SpotifyTrack[] {
  if (tracks.length <= 1) return tracks

  const affinityArtists = new Set<string>()
  const playCounts = new Map<string, number>()
  const followedKeys = options.followedArtistKeys ?? new Set<string>()

  for (const item of options.history) {
    if (item.type !== 'track') continue
    playCounts.set(item.id, item.playCount)
    const subtitleKey = normalizeArtistNameKey(item.subtitle || '')
    if (subtitleKey) affinityArtists.add(subtitleKey)
    for (const artist of item.artists ?? []) {
      const key = normalizeArtistNameKey(artist.name)
      if (key) affinityArtists.add(key)
    }
  }

  for (const liked of options.liked) {
    for (const artist of liked.artists ?? []) {
      const key = normalizeArtistNameKey(artist.name)
      if (key) affinityArtists.add(key)
    }
  }

  const userSalt = normalizeGenreToken(options.userId ?? 'guest')
  const rotation = options.rotationSeed ?? 0

  const scored = tracks.map((track, index) => {
    let score = 0
    const artistKey = normalizeArtistNameKey(track.artistName)
    if (artistKey && affinityArtists.has(artistKey)) score += 12
    if (artistKey && followedKeys.has(artistKey)) score += 18
    for (const artist of track.artists) {
      const key = normalizeArtistNameKey(artist.name)
      if (key && affinityArtists.has(key)) score += 8
      if (key && followedKeys.has(key)) score += 14
      if (artist.id && followedKeys.has(artist.id)) score += 16
    }

    const plays = playCounts.get(track.id) ?? 0
    if (plays >= 5) score -= 14
    else if (plays >= 3) score -= 8
    else if (plays >= 2) score -= 4
    else if (plays === 1) score -= 1
    else score += 3

    // Ruído estável por usuário + rotação (botão Atualizar)
    const hash =
      [...`${userSalt}|${track.id}|${rotation}`].reduce(
        (acc, ch) => (acc * 31 + ch.charCodeAt(0)) | 0,
        0,
      ) >>> 0
    const jitter = (hash % 1000) / 1000
    score += jitter

    // Empurra o “topo” conforme rotationSeed sem destruir o ranking
    if (rotation > 0) {
      score -= ((index + rotation) % Math.max(tracks.length, 1)) * 0.15
    }

    return { track, score }
  })

  scored.sort((a, b) => b.score - a.score)

  if (rotation <= 0) {
    return scored.map((item) => item.track)
  }

  // Rotaciona o pool ranqueado para variar a prateleira a cada Atualizar
  const ordered = scored.map((item) => item.track)
  const pivot = rotation % ordered.length
  return [...ordered.slice(pivot), ...ordered.slice(0, pivot)]
}

function genreRecsStorageKey(genre: string): string {
  const slug = genre.trim().toLowerCase().replace(/[^a-z0-9]+/gi, '-')
  return `${GENRE_RECS_CACHE_PREFIX}${slug}`
}

function readGenreRecsCache(genre: string): SpotifyTrack[] | null {
  try {
    const raw = localStorage.getItem(genreRecsStorageKey(genre))
    if (!raw) return null
    const parsed = JSON.parse(raw) as {
      savedAt?: number
      tracks?: SpotifyTrack[]
    }
    if (!parsed?.savedAt || !Array.isArray(parsed.tracks)) return null
    if (Date.now() - parsed.savedAt > GENRE_RECS_CACHE_TTL_MS) return null
    return dedupeTracks(parsed.tracks.filter((t) => t?.id && t?.name))
  } catch {
    return null
  }
}

function writeGenreRecsCache(genre: string, tracks: SpotifyTrack[]): void {
  try {
    localStorage.setItem(
      genreRecsStorageKey(genre),
      JSON.stringify({
        savedAt: Date.now(),
        tracks: dedupeTracks(tracks).slice(0, 24),
      }),
    )
  } catch {
    // ignore quota
  }
}

/** Busca faixas reais do estilo (cache `azuri_genre_recs_${genre}`). */
async function fetchRealGenreTracks(
  genre: string,
  limit = GENRE_FETCH_LIMIT,
): Promise<SpotifyTrack[]> {
  const cached = readGenreRecsCache(genre)
  if (cached && cached.length > 0) return cached.slice(0, limit)

  if (isSpotifyInCooldown()) return []

  const term = pickSearchTerm(genre)
  // Consulta direta pelo termo do gênero (mesma camada da busca / "Porque você ouviu")
  const primary = await searchTracksSafe(term, limit)
  let merged = dedupeTracks(primary)

  if (merged.length < GENRE_SHELF_MIN_LOCAL) {
    await delay(HOME_QUERY_GAP_MS)
    const alt = pickSearchTerm(genre, 1)
    if (alt !== term) {
      const secondary = await searchTracksSafe(alt, limit)
      merged = dedupeTracks([...merged, ...secondary])
    }
  }

  if (merged.length > 0) {
    writeGenreRecsCache(genre, merged)
  }
  return merged.slice(0, limit)
}

/**
 * Seleciona faixas inéditas para uma prateleira, registrando-as em usedTrackKeys.
 */
export function takeExclusiveTracks(
  candidates: SpotifyTrack[],
  usedTrackKeys: Set<string>,
  limit: number,
  personalize?: PersonalizeOptions,
): SpotifyTrack[] {
  const unused = candidates.filter(
    (track) => track?.id && !isTrackUsed(track, usedTrackKeys),
  )
  const ordered = personalize
    ? personalizeTracksForUser(unused, personalize)
    : unused
  const selected: SpotifyTrack[] = []
  for (const track of ordered) {
    if (selected.length >= limit) break
    if (isTrackUsed(track, usedTrackKeys)) continue
    claimTrackKeys(track, usedTrackKeys)
    selected.push(track)
  }
  return selected
}

function dedupeArtists(artists: SpotifyArtist[]): SpotifyArtist[] {
  const seen = new Set<string>()
  const result: SpotifyArtist[] = []
  for (const artist of artists) {
    if (!artist?.id || seen.has(artist.id)) continue
    seen.add(artist.id)
    result.push(artist)
  }
  return result
}

function artistsFromTracks(tracks: SpotifyTrack[]): SpotifyArtist[] {
  const seen = new Set<string>()
  const artists: SpotifyArtist[] = []
  for (const track of tracks) {
    for (const artist of track.artists) {
      if (!artist.id || seen.has(artist.id)) continue
      seen.add(artist.id)
      artists.push({
        id: artist.id,
        name: artist.name,
        // Avatar oficial vem de resolveArtistAvatar — nunca capa de álbum aqui
        imageUrl: '',
      })
    }
  }
  return artists
}

type HomeCachePayload = {
  savedAt: number
  genresKey: string
  userKey: string
  rotationSeed: number
  data: PersonalizedHomeData
}

function genresKey(genres: string[]): string {
  return [...genres].map((g) => g.trim().toLowerCase()).sort().join('|')
}

function userCacheKey(userId?: string | null): string {
  return userId?.trim() || 'guest'
}

function readHomeCache(
  currentGenres: string[],
  userId?: string | null,
  rotationSeed = 0,
  options?: { ignoreRotation?: boolean },
): PersonalizedHomeData | null {
  try {
    const raw = sessionStorage.getItem(HOME_RECS_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as HomeCachePayload
    if (!parsed?.data || typeof parsed.savedAt !== 'number') return null
    if (Date.now() - parsed.savedAt > HOME_RECS_CACHE_TTL_MS) return null
    if (parsed.genresKey !== genresKey(currentGenres)) return null
    if ((parsed.userKey || 'guest') !== userCacheKey(userId)) return null
    if (
      !options?.ignoreRotation &&
      (parsed.rotationSeed ?? 0) !== rotationSeed
    ) {
      return null
    }
    const data = parsed.data
    if (!Array.isArray(data.genreShelves)) {
      data.genreShelves = []
    }
    return data
  } catch {
    return null
  }
}

function writeHomeCache(
  genres: string[],
  data: PersonalizedHomeData,
  userId?: string | null,
  rotationSeed = 0,
) {
  try {
    const payload: HomeCachePayload = {
      savedAt: Date.now(),
      genresKey: genresKey(genres),
      userKey: userCacheKey(userId),
      rotationSeed,
      data,
    }
    sessionStorage.setItem(HOME_RECS_CACHE_KEY, JSON.stringify(payload))
  } catch {
    // ignore
  }
}

export function clearHomeRecommendationsCache() {
  try {
    sessionStorage.removeItem(HOME_RECS_CACHE_KEY)
  } catch {
    // ignore
  }
}

async function searchTracksSafe(query: string, limit: number): Promise<SpotifyTrack[]> {
  if (isSpotifyInCooldown()) return []
  try {
    return await searchTracksByQuery(query, limit)
  } catch {
    return []
  }
}

async function searchCatalogSafe(query: string) {
  if (isSpotifyInCooldown()) {
    return { tracks: [] as SpotifyTrack[], artists: [] as SpotifyArtist[], playlists: [] }
  }
  try {
    return await searchCatalog(query)
  } catch {
    return { tracks: [] as SpotifyTrack[], artists: [] as SpotifyArtist[], playlists: [] }
  }
}

function emptyPersonalizedHomeData(seedGenres: string[]): PersonalizedHomeData {
  return {
    featuredRelease: null,
    personalizedMixes: [],
    becauseYouListened: null,
    suggestedArtists: [],
    newTracks: [],
    seedGenres,
    genreShelves: [],
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/** Máximo de consultas Spotify na carga da Home — reserva cota para a pesquisa. */
const HOME_MAX_SPOTIFY_QUERIES = 4
const HOME_QUERY_GAP_MS = 120

/**
 * Gera prateleiras da Home a partir dos gêneros do perfil + histórico/curtidas.
 * No máximo 3–4 consultas Spotify base + buscas extras só para gêneros escassos,
 * com cache de 5 min e cache por gênero (`azuri_genre_recs_${genre}`).
 */
export async function getPersonalizedHomeData(options?: {
  forceRefresh?: boolean
  /** Preferências reativas do AuthContext (fallback: perfil local). */
  favoriteGenres?: string[]
  /** user.$id — isola cache e ranking por conta. */
  userId?: string | null
  /** Incrementado pelo botão Atualizar para rotacionar candidatos. */
  rotationSeed?: number
}): Promise<PersonalizedHomeData> {
  const profile = getUserProfile()
  const userId =
    options?.userId?.trim() ||
    (profile.isAuthenticated && profile.userId.trim()
      ? profile.userId.trim()
      : null)
  const rotationSeed = options?.rotationSeed ?? 0
  const fromAuth = (options?.favoriteGenres ?? [])
    .map((g) => g.trim())
    .filter(Boolean)
  const favoriteGenres =
    fromAuth.length > 0
      ? fromAuth
      : profile.favoriteGenres.length > 0
        ? profile.favoriteGenres
        : ['Pop', 'Hip-Hop / Rap']

  if (!options?.forceRefresh) {
    const cached = readHomeCache(favoriteGenres, userId, rotationSeed)
    if (cached) return cached
  }

  // Não dispara novas buscas Spotify enquanto o circuit breaker 429 estiver ativo
  if (isSpotifyInCooldown()) {
    const cached =
      readHomeCache(favoriteGenres, userId, rotationSeed) ??
      readHomeCache(favoriteGenres, userId, rotationSeed, {
        ignoreRotation: true,
      })
    if (cached) {
      // Reaplica rotação localmente sem nova chamada Spotify
      return {
        ...cached,
        genreShelves: cached.genreShelves.map((shelf) => ({
          ...shelf,
          tracks: personalizeTracksForUser(shelf.tracks, {
            history: getListeningHistoryForUser(userId),
            liked: getLikedTracks(),
            userId,
            rotationSeed,
          }),
        })),
      }
    }
    return emptyPersonalizedHomeData(favoriteGenres)
  }

  const history = getListeningHistory()
  const userHistory = getListeningHistoryForUser(userId)
  const liked = getLikedTracks()
  const following = getFollowingArtists()
  const followingIds = new Set(getFollowingArtistIds())
  const followedArtistKeys = new Set<string>()
  for (const artist of following) {
    if (artist.id) followedArtistKeys.add(artist.id)
    const nameKey = normalizeArtistNameKey(artist.name)
    if (nameKey) followedArtistKeys.add(nameKey)
    const affinityKey = normalizeArtistKey(artist.name)
    if (affinityKey) followedArtistKeys.add(affinityKey)
  }
  const affinityArtists = getTopListenedArtists(userId, 8)
  const personalizeOpts: PersonalizeOptions = {
    history: userHistory,
    liked,
    userId,
    rotationSeed,
    followedArtistKeys,
  }
  /** Controle global: nenhuma música se repete entre seções da mesma Home. */
  const usedTrackKeys = new Set<string>()
  const topArtists = affinityArtists.map((artist) => ({
    artistId: artist.artistId,
    artistName: artist.artistName,
    score: artist.score,
  }))

  // Seeds também a partir de curtidas (artista da faixa curtida)
  const likedArtistBoost = new Map<string, { artistId: string; artistName: string; score: number }>()
  for (const track of liked.slice(0, 20)) {
    const artist = track.artists?.[0]
    if (!artist?.name) continue
    const key = artist.id || artist.name.toLowerCase()
    const current = likedArtistBoost.get(key)
    if (current) current.score += 1
    else
      likedArtistBoost.set(key, {
        artistId: artist.id || `name:${artist.name.toLowerCase()}`,
        artistName: artist.name,
        score: 1,
      })
  }

  // Prioridade extra: artistas seguidos entram como seeds fortes
  const followedArtistBoost = new Map<
    string,
    { artistId: string; artistName: string; score: number }
  >()
  for (const artist of following.slice(0, 12)) {
    if (!artist.name?.trim()) continue
    const key = artist.id || artist.name.toLowerCase()
    followedArtistBoost.set(key, {
      artistId: artist.id || `name:${artist.name.toLowerCase()}`,
      artistName: artist.name,
      score: 40,
    })
  }

  const seedArtists = [...topArtists]
  for (const boost of likedArtistBoost.values()) {
    if (seedArtists.some((a) => a.artistName.toLowerCase() === boost.artistName.toLowerCase())) {
      continue
    }
    seedArtists.push(boost)
  }
  for (const boost of followedArtistBoost.values()) {
    const existing = seedArtists.find(
      (a) =>
        a.artistId === boost.artistId ||
        a.artistName.toLowerCase() === boost.artistName.toLowerCase(),
    )
    if (existing) {
      existing.score += boost.score
      continue
    }
    seedArtists.push(boost)
  }
  seedArtists.sort((a, b) => b.score - a.score)

  const primaryGenre = favoriteGenres[0]
  const secondaryGenre = favoriteGenres[1] ?? primaryGenre
  const lastListenedArtist =
    affinityArtists[0]?.artistName ?? history[0]?.artistName ?? null
  const becauseSeed = seedArtists[0]?.artistName ?? lastListenedArtist

  const primarySearch =
    lastListenedArtist && (affinityArtists.length > 0 || history.length > 0)
      ? `${pickSearchTerm(primaryGenre)} ${lastListenedArtist}`
      : `${pickSearchTerm(primaryGenre)} new`

  type MixSeed = { label: string; query: string; kind: 'genre' | 'artist' }

  const mixSeeds: MixSeed[] = [
    {
      label: primaryGenre,
      query: pickSearchTerm(primaryGenre),
      kind: 'genre',
    },
    {
      label: secondaryGenre,
      query: pickSearchTerm(secondaryGenre, 1),
      kind: 'genre',
    },
  ]

  if (seedArtists[0]?.artistName) {
    mixSeeds.push({
      label: seedArtists[0].artistName,
      query: seedArtists[0].artistName,
      kind: 'artist',
    })
  }

  // Até 4 consultas totais: 1 catalog featured + até 2 mixes tracks + 1 because/catalog
  const featuredCatalog = await searchCatalogSafe(primarySearch)
  await delay(HOME_QUERY_GAP_MS)

  const mixResults: Array<{ seed: MixSeed; tracks: SpotifyTrack[] }> = []
  const mixBudget = Math.min(2, HOME_MAX_SPOTIFY_QUERIES - 2)
  for (const seed of mixSeeds.slice(0, Math.max(1, mixBudget))) {
    const tracks = await searchTracksSafe(seed.query, 10)
    mixResults.push({ seed, tracks: dedupeTracks(tracks).slice(0, 10) })
    await delay(HOME_QUERY_GAP_MS)
  }

  const becauseCatalog = becauseSeed
    ? await searchCatalogSafe(becauseSeed)
    : await searchCatalogSafe(pickSearchTerm(secondaryGenre, 2))

  // Featured — afinidade do top artista + descoberta (evita a última faixa tocada)
  const recentTrackIds = userHistory
    .filter((item) => item.type === 'track')
    .slice(0, 3)
    .map((item) => item.id)
  const featuredSimilar = getSimilarRecommendations({
    seedArtist: affinityArtists[0] ?? null,
    catalogTracks: featuredCatalog.tracks,
    catalogArtists: featuredCatalog.artists,
    history: userHistory,
    favoriteGenres,
    excludeTrackIds: recentTrackIds,
    trackLimit: 6,
  })
  const rankedFeatured = prioritizeByGenres(
    featuredCatalog.tracks,
    favoriteGenres,
  )
  const featuredCandidates = personalizeTracksForUser(
    dedupeTracks([
      ...featuredSimilar.tracks,
      ...rankedFeatured,
    ]),
    personalizeOpts,
  )
  const featuredTrack = featuredCandidates[0] ?? null
  if (featuredTrack) {
    claimTrackKeys(featuredTrack, usedTrackKeys)
  }

  const badgeReason =
    lastListenedArtist && affinityArtists.length > 0
      ? buildBasedOnBadge(lastListenedArtist)
      : `FEITO PARA VOCÊ • ${primaryGenre.toUpperCase()}`

  const featuredRelease: FeaturedRelease | null = featuredTrack
    ? {
        track: featuredTrack,
        badgeReason,
        seedArtistName: lastListenedArtist ?? undefined,
      }
    : null

  // Personalized mixes (derivados das poucas buscas) — gêneros primeiro
  const personalizedMixes: PersonalizedMix[] = mixResults
    .filter((result) => result.tracks.length > 0)
    .map((result, index) => {
      const rankedTracks = prioritizeByGenres(result.tracks, favoriteGenres)
      const cover =
        rankedTracks[0]?.albumCoverUrl ||
        'https://picsum.photos/seed/azuri-mix/300/300'
      const name =
        result.seed.kind === 'artist'
          ? `Mix • Estilo ${result.seed.label}`
          : `Mix • ${result.seed.label}`

      return {
        id: `azuri-mix-${index}-${result.seed.label.toLowerCase().replace(/\s+/g, '-')}`,
        name,
        description:
          result.seed.kind === 'artist'
            ? `Faixas no clima de ${result.seed.label}`
            : `Seleção dinâmica de ${result.seed.label}`,
        imageUrl: cover,
        tracks: rankedTracks,
        seedLabel: result.seed.label,
      }
    })
    .sort((a, b) => {
      const aFav = favoriteGenres.some((g) =>
        matchesUserGenres(a.seedLabel, [g]),
      )
        ? 0
        : 1
      const bFav = favoriteGenres.some((g) =>
        matchesUserGenres(b.seedLabel, [g]),
      )
        ? 0
        : 1
      return aFav - bFav
    })
    .slice(0, 5)

  // Mix extra a partir do featured catalog (sem nova request)
  if (
    personalizedMixes.length < 3 &&
    featuredCatalog.tracks.length > 0
  ) {
    const leftover = dedupeTracks(featuredCatalog.tracks).slice(0, 10)
    if (leftover.length > 0) {
      personalizedMixes.push({
        id: `azuri-mix-featured-${primaryGenre.toLowerCase().replace(/\s+/g, '-')}`,
        name: `Mix • ${primaryGenre}`,
        description: `Seleção dinâmica de ${primaryGenre}`,
        imageUrl:
          leftover[0]?.albumCoverUrl ||
          'https://picsum.photos/seed/azuri-mix/300/300',
        tracks: leftover,
        seedLabel: primaryGenre,
      })
    }
  }

  const catalogPool = dedupeTracks([
    ...becauseCatalog.tracks,
    ...featuredCatalog.tracks,
    ...mixResults.flatMap((r) => r.tracks),
  ])
  const catalogArtistsPool = dedupeArtists([
    ...becauseCatalog.artists,
    ...featuredCatalog.artists,
    ...artistsFromTracks(catalogPool),
  ])
  const allPool = catalogPool

  // ── Prateleiras por gênero favorito (antes de "Porque você ouviu") ──
  // Sem fallback genérico: só faixas do estilo, exclusivas via usedTrackKeys.
  const genreShelves: GenreShelf[] = []
  let extraGenreQueries = 0

  for (const genre of favoriteGenres.slice(0, 6)) {
    const fromMix = mixResults.find(
      (result) =>
        result.seed.kind === 'genre' &&
        (result.seed.label === genre ||
          matchesUserGenres(result.seed.label, [genre])),
    )

    const localStrict = dedupeTracks([
      ...(fromMix?.tracks ?? []).filter((t) => trackBelongsToGenre(t, genre)),
      ...allPool.filter((t) => trackBelongsToGenre(t, genre)),
    ]).filter((t) => !isTrackUsed(t, usedTrackKeys))

    let candidates = localStrict

    if (candidates.length < GENRE_SHELF_MIN_LOCAL) {
      const cachedOrFetched =
        extraGenreQueries < MAX_EXTRA_GENRE_QUERIES ||
        (readGenreRecsCache(genre)?.length ?? 0) > 0
          ? await (async () => {
              const cached = readGenreRecsCache(genre)
              if (cached && cached.length > 0) return cached
              if (
                extraGenreQueries >= MAX_EXTRA_GENRE_QUERIES ||
                isSpotifyInCooldown()
              ) {
                return [] as SpotifyTrack[]
              }
              extraGenreQueries += 1
              await delay(HOME_QUERY_GAP_MS)
              return fetchRealGenreTracks(genre, GENRE_FETCH_LIMIT)
            })()
          : []

      // Resultados da busca por gênero são confiáveis (não exige match textual)
      const fetchedUnused = cachedOrFetched.filter(
        (t) => !isTrackUsed(t, usedTrackKeys),
      )
      candidates = dedupeTracks([...candidates, ...fetchedUnused])
    }

    const selected = takeExclusiveTracks(
      candidates,
      usedTrackKeys,
      GENRE_SHELF_TARGET,
      personalizeOpts,
    )

    // Oculta prateleira vazia; nunca preenche com catálogo genérico
    if (selected.length === 0) continue

    genreShelves.push({
      id: `genre-shelf-${genre.toLowerCase().replace(/[^a-z0-9]+/gi, '-')}`,
      genre,
      title: shelfTitleForGenre(genre),
      tracks: selected,
    })
  }

  // ── Porque você ouviu — exclusivas (não repetem hero nem prateleiras) ──
  let becauseYouListened: BecauseYouListened | null = null
  const becauseSeeds = affinityArtists.slice(0, 2)
  const usedTrackIds = [...usedTrackKeys]
    .filter((key) => key.startsWith('id:'))
    .map((key) => key.slice(3))

  if (becauseSeeds.length > 0) {
    const primaryBecause = getSimilarRecommendations({
      seedArtist: becauseSeeds[0],
      catalogTracks: catalogPool,
      catalogArtists: catalogArtistsPool,
      history: userHistory,
      favoriteGenres,
      excludeTrackIds: [...recentTrackIds, ...usedTrackIds],
      trackLimit: 12,
      artistLimit: 8,
    })
    const exclusiveTracks = takeExclusiveTracks(
      primaryBecause.tracks,
      usedTrackKeys,
      8,
      personalizeOpts,
    )
    if (exclusiveTracks.length > 0 || primaryBecause.artists.length > 0) {
      becauseYouListened = {
        seedArtistName: becauseSeeds[0].artistName,
        tracks: exclusiveTracks,
        similarArtists: primaryBecause.artists,
        title: `Porque você ouviu ${becauseSeeds[0].artistName}`,
      }
    }
  } else if (becauseSeed && (history.length > 0 || liked.length > 0)) {
    const similarFromSearch = dedupeTracks(
      becauseCatalog.tracks.filter(
        (t) =>
          t.artistName.toLowerCase() !== becauseSeed.toLowerCase() &&
          !isTrackUsed(t, usedTrackKeys),
      ),
    )
    const exclusiveTracks = takeExclusiveTracks(
      similarFromSearch,
      usedTrackKeys,
      8,
      personalizeOpts,
    )

    const similarArtists = dedupeArtists([
      ...becauseCatalog.artists.filter(
        (a) => a.name.toLowerCase() !== becauseSeed.toLowerCase(),
      ),
      ...artistsFromTracks(exclusiveTracks),
    ]).slice(0, 8)

    if (exclusiveTracks.length > 0 || similarArtists.length > 0) {
      becauseYouListened = {
        seedArtistName: becauseSeed,
        tracks: exclusiveTracks,
        similarArtists,
        title: `Porque você ouviu ${becauseSeed}`,
      }
    }
  }

  // Suggested artists — até 18 únicos (5 na sidebar + Ver mais no modal)
  const isAlreadyFollowed = (artist: {
    id?: string
    name?: string
  }): boolean => {
    if (artist.id && followingIds.has(artist.id)) return true
    if (artist.id && followedArtistKeys.has(artist.id)) return true
    const nameKey = normalizeArtistKey(artist.name ?? '')
    if (nameKey && followedArtistKeys.has(nameKey)) return true
    const tokenKey = normalizeArtistNameKey(artist.name ?? '')
    return Boolean(tokenKey && followedArtistKeys.has(tokenKey))
  }

  const suggestionSeeds = pickSuggestionBaseArtists(
    affinityArtists,
    following,
    5,
  )

  const perSeedBuckets: SuggestedArtist[][] = suggestionSeeds.map((seed) => {
    const similar = getSimilarRecommendations({
      seedArtist: seed,
      catalogTracks: catalogPool,
      catalogArtists: catalogArtistsPool,
      history: userHistory,
      favoriteGenres,
      artistLimit: 8,
    })
    const bucket: SuggestedArtist[] = []
    for (const artist of similar.artists) {
      if (isAlreadyFollowed(artist)) continue
      bucket.push({
        ...artist,
        name: sanitizeArtistDisplayName(artist.name) || artist.name,
        imageUrl: '',
        genreTag:
          artist.genreTag ||
          `Semelhante a ${sanitizeArtistDisplayName(seed.artistName) || seed.artistName}`,
      })
      if (bucket.length >= 6) break
    }
    return bucket
  })

  const suggestedArtists: SuggestedArtist[] = []
  const seenArtistIds = new Set<string>()
  const pushSuggested = (artist: SuggestedArtist) => {
    if (!artist?.id || seenArtistIds.has(artist.id)) return false
    if (isAlreadyFollowed(artist)) return false
    seenArtistIds.add(artist.id)
    suggestedArtists.push(artist)
    return true
  }

  const SUGGESTED_ARTISTS_LIMIT = 18

  for (let slot = 0; slot < 6; slot++) {
    for (const bucket of perSeedBuckets) {
      const candidate = bucket[slot]
      if (candidate) pushSuggested(candidate)
      if (suggestedArtists.length >= SUGGESTED_ARTISTS_LIMIT) break
    }
    if (suggestedArtists.length >= SUGGESTED_ARTISTS_LIMIT) break
  }

  const artistPools: Array<{
    genre: string
    artists: SpotifyArtist[]
    tracks: SpotifyTrack[]
  }> = [
    {
      genre: primaryGenre,
      artists: featuredCatalog.artists,
      tracks: featuredCatalog.tracks,
    },
    {
      genre: secondaryGenre,
      artists: becauseCatalog.artists,
      tracks: becauseCatalog.tracks,
    },
    ...mixResults.map((result) => ({
      genre: result.seed.label,
      artists: artistsFromTracks(result.tracks),
      tracks: result.tracks,
    })),
  ]

  if (suggestedArtists.length < SUGGESTED_ARTISTS_LIMIT) {
    for (const batch of artistPools) {
      const styleTag = `No estilo de ${batch.genre}`
      for (const artist of batch.artists) {
        pushSuggested({
          ...artist,
          name: sanitizeArtistDisplayName(artist.name) || artist.name,
          imageUrl: '',
          genreTag: styleTag,
        })
        if (suggestedArtists.length >= SUGGESTED_ARTISTS_LIMIT) break
      }
      if (suggestedArtists.length >= SUGGESTED_ARTISTS_LIMIT) break
    }
  }

  if (suggestedArtists.length < SUGGESTED_ARTISTS_LIMIT) {
    for (const batch of artistPools) {
      const styleTag = `No estilo de ${batch.genre}`
      for (const artist of artistsFromTracks(batch.tracks)) {
        pushSuggested({
          ...artist,
          name: sanitizeArtistDisplayName(artist.name) || artist.name,
          imageUrl: '',
          genreTag: styleTag,
        })
        if (suggestedArtists.length >= SUGGESTED_ARTISTS_LIMIT) break
      }
      if (suggestedArtists.length >= SUGGESTED_ARTISTS_LIMIT) break
    }
  }

  // Avatares resolvidos sob demanda na sidebar/modal (evita rajada + 429)
  const suggestedWithoutAvatars = suggestedArtists
    .slice(0, SUGGESTED_ARTISTS_LIMIT)
    .map((artist) => ({ ...artist, imageUrl: '' }))

  // New tracks — prioriza gêneros do perfil (sem reutilizar faixas já exibidas)
  const newTracksPool = personalizeTracksForUser(
    allPool.filter((t) => !isTrackUsed(t, usedTrackKeys)),
    personalizeOpts,
  )
  const newTracks = prioritizeByGenres(newTracksPool, favoriteGenres).slice(
    0,
    8,
  )

  const data: PersonalizedHomeData = {
    featuredRelease,
    personalizedMixes,
    becauseYouListened,
    suggestedArtists: suggestedWithoutAvatars,
    newTracks:
      newTracks.length > 0
        ? newTracks
        : featuredRelease
          ? [featuredRelease.track]
          : [],
    seedGenres: favoriteGenres,
    genreShelves,
  }

  writeHomeCache(favoriteGenres, data, userId, rotationSeed)
  return data
}
