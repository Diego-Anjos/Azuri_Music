import type { PlayerTrack } from '../store/usePlayerStore'
import {
  matchesUserGenres,
  normalizeGenreToken,
  shelfTitleForGenre,
  textMatchesUserGenres,
} from '../utils/genreMatch'
import {
  buildBasedOnBadge,
  normalizeArtistKey,
  sanitizeArtistDisplayName,
} from './artistAffinity'
import {
  getReleaseArtistNick,
  userTrackToPlayerTrack,
  type UserRelease,
} from './creatorService'
import { getFollowingArtists } from './libraryStorage'
import {
  rememberTrackGenres,
  type TasteArtist,
  type TasteProfile,
} from './listeningHistoryService'
import { getPublicReleasesCached } from './releasesService'
import {
  isSpotifyInCooldown,
  searchTracksByQuery,
  type SpotifyArtist,
  type SpotifyTrack,
} from './spotify'
import {
  fetchRelatedSuggestedArtists,
  getWeightedTasteProfile,
  invalidateTasteProfileCache,
  type WeightedTasteProfile,
} from './tasteProfile'

export const HOME_RECS_CACHE_KEY = 'azuri_home_recs_cache'
/** Alinhado ao Taste Profile (15 min) — troca de aba não refaz buscas. */
export const HOME_RECS_CACHE_TTL_MS = 15 * 60 * 1000
/** Cache local de faixas reais por gênero (`azuri_genre_recs_${genre}`). */
export const GENRE_RECS_CACHE_PREFIX = 'azuri_genre_recs_'
export const GENRE_RECS_CACHE_TTL_MS = 30 * 60 * 1000
const ARTIST_RECS_CACHE_PREFIX = 'azuri_artist_recs_'

const DEFAULT_GENRES = ['Pop', 'Hip-Hop / Rap']
/** Buscas de gênero sem cache por carga da Home — reserva cota para a pesquisa. */
const MAX_GENRE_FETCHES = 4
const MAX_SEED_ARTISTS = 2
const QUERY_GAP_MS = 120

const HERO_BADGE_PREFIX = 'FEITO PARA VOCÊ'
const SHELF_LIMIT = 8
const MIX_LIMIT = 8
const MIX_MIN = 4
const SHELF_MIN = 3
const COMMUNITY_LIMIT = 8
const COMMUNITY_PER_CREATOR = 2
const SUGGESTED_ARTISTS_LIMIT = 18
const NEW_TRACKS_LIMIT = 8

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

export type CommunityPick = {
  /** Já com audioUrl do Appwrite — toca sem o resolvedor de stream. */
  track: PlayerTrack
  releaseId: string
  releaseTitle: string
  genre: string
  coverUrl: string
  /** @nick público do criador (nunca nome civil). */
  artistNick: string
  reason: string
}

export type CommunityShelf = {
  id: string
  title: string
  subtitle: string
  picks: CommunityPick[]
}

export type PersonalizedHomeData = {
  featuredRelease: FeaturedRelease | null
  personalizedMixes: PersonalizedMix[]
  /** Título da seção de mixes: "Na sua Vibe (G1 & G2)". */
  mixesTitle: string
  becauseYouShelves: BecauseYouListened[]
  suggestedArtists: SuggestedArtist[]
  newTracks: SpotifyTrack[]
  seedGenres: string[]
  /** Chips "Feito para você": estilos + artistas reais mais ouvidos. */
  styleChips: string[]
  /** Prateleiras por estilo favorito do perfil. */
  genreShelves: GenreShelf[]
  communityShelf: CommunityShelf | null
  isColdStart: boolean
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

function expandGenre(genre: string): string[] {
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

function slug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/gi, '-')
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

function uniqueGenres(genres: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const genre of genres) {
    const label = genre?.trim()
    const key = normalizeGenreToken(label ?? '')
    if (!label || !key || seen.has(key)) continue
    seen.add(key)
    result.push(label)
  }
  return result
}

// ── Dedupe global (id + título/artista) ─────────────────────────────────────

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

// ── Pools de candidatos (Spotify + cache local) ─────────────────────────────

function readPoolCache(storageKey: string): SpotifyTrack[] | null {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { savedAt?: number; tracks?: SpotifyTrack[] }
    if (!parsed?.savedAt || !Array.isArray(parsed.tracks)) return null
    if (Date.now() - parsed.savedAt > GENRE_RECS_CACHE_TTL_MS) return null
    return dedupeTracks(parsed.tracks.filter((t) => t?.id && t?.name))
  } catch {
    return null
  }
}

function writePoolCache(storageKey: string, tracks: SpotifyTrack[]): void {
  if (tracks.length === 0) return
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({ savedAt: Date.now(), tracks: dedupeTracks(tracks).slice(0, 24) }),
    )
  } catch {
    // ignore quota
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

type PoolResult = { tracks: SpotifyTrack[]; fromNetwork: boolean }

/** Faixas reais do estilo: dois termos de busca, cache de 30 min. */
async function fetchGenrePool(genre: string, allowNetwork: boolean): Promise<PoolResult> {
  const storageKey = `${GENRE_RECS_CACHE_PREFIX}${slug(genre)}`
  const cached = readPoolCache(storageKey)
  if (cached && cached.length > 0) return { tracks: cached, fromNetwork: false }
  if (!allowNetwork || isSpotifyInCooldown()) return { tracks: [], fromNetwork: false }

  const primary = await searchTracksSafe(pickSearchTerm(genre), 10)
  await delay(QUERY_GAP_MS)
  const alt = pickSearchTerm(genre, 1)
  const secondary =
    alt !== pickSearchTerm(genre) ? await searchTracksSafe(alt, 10) : []
  const merged = dedupeTracks([...primary, ...secondary])
  writePoolCache(storageKey, merged)
  return { tracks: merged, fromNetwork: true }
}

/**
 * Catálogo do artista: busca filtrada `artist:"Nome"` (faixas dele) e,
 * se vier pouco, a busca aberta pelo nome (parcerias e vizinhos de som).
 */
async function fetchArtistPool(artistName: string): Promise<SpotifyTrack[]> {
  const key = normalizeArtistKey(artistName)
  if (!key) return []
  const storageKey = `${ARTIST_RECS_CACHE_PREFIX}${slug(key)}`
  const cached = readPoolCache(storageKey)
  if (cached && cached.length > 0) return cached
  if (isSpotifyInCooldown()) return []

  const quoted = artistName.replace(/"/g, '')
  let merged = dedupeTracks(await searchTracksSafe(`artist:"${quoted}"`, 10))
  if (merged.length < 6) {
    await delay(QUERY_GAP_MS)
    merged = dedupeTracks([...merged, ...(await searchTracksSafe(quoted, 10))])
  }
  writePoolCache(storageKey, merged)
  return merged
}

// ── Ranking ─────────────────────────────────────────────────────────────────

type RankContext = {
  taste: TasteProfile
  /** Afinidade 0–1 por artista (normalizada pelo top 1). */
  artistAffinity: Map<string, number>
  salt: string
}

function trackArtistKeys(track: SpotifyTrack): string[] {
  const names =
    track.artists.length > 0 ? track.artists.map((a) => a.name) : [track.artistName]
  return names.map((name) => normalizeArtistKey(name)).filter(Boolean)
}

function stableNoise(salt: string, id: string): number {
  let hash = 0
  for (const ch of `${salt}|${id}`) hash = (hash * 31 + ch.charCodeAt(0)) | 0
  return ((hash >>> 0) % 1000) / 1000
}

/**
 * Nota de uma faixa candidata:
 * relevância da busca (até +2) + faixa do artista-semente (+6, feat +3)
 * + afinidade do usuário com o artista (até +4) − já ouvida há pouco (−8)
 * − repetição (−1,5 por play, máx −6) + ruído estável por usuário/rotação (até +1,5).
 */
function scoreTrack(
  track: SpotifyTrack,
  index: number,
  total: number,
  ctx: RankContext,
  seedArtistKey?: string,
): number {
  let score = (1 - index / Math.max(total, 1)) * 2
  const keys = trackArtistKeys(track)
  if (seedArtistKey) {
    if (keys[0] === seedArtistKey) score += 6
    else if (keys.includes(seedArtistKey)) score += 3
  }
  let affinity = 0
  for (const key of keys) affinity = Math.max(affinity, ctx.artistAffinity.get(key) ?? 0)
  score += affinity * 4
  if (ctx.taste.recentTrackIds.has(track.id)) score -= 8
  score -= Math.min(6, (ctx.taste.playCounts.get(track.id) ?? 0) * 1.5)
  score += stableNoise(ctx.salt, track.id) * 1.5
  return score
}

/** Seleciona faixas inéditas na Home, limitando repetição do mesmo artista. */
function pickTracks(
  pool: SpotifyTrack[],
  used: Set<string>,
  limit: number,
  ctx: RankContext,
  options: { seedArtistKey?: string; maxPerArtist?: number } = {},
): SpotifyTrack[] {
  const maxPerArtist = options.maxPerArtist ?? 2
  const candidates = dedupeTracks(pool).filter((t) => !isTrackUsed(t, used))
  const ranked = candidates
    .map((track, index) => ({
      track,
      score: scoreTrack(track, index, candidates.length, ctx, options.seedArtistKey),
    }))
    .sort((a, b) => b.score - a.score)

  const perArtist = new Map<string, number>()
  const selected: SpotifyTrack[] = []
  for (const { track } of ranked) {
    if (selected.length >= limit) break
    const lead = trackArtistKeys(track)[0] ?? track.id
    const count = perArtist.get(lead) ?? 0
    if (lead !== options.seedArtistKey && count >= maxPerArtist) continue
    if (isTrackUsed(track, used)) continue
    claimTrackKeys(track, used)
    perArtist.set(lead, count + 1)
    selected.push(track)
  }
  return selected
}

function interleave<T>(lists: T[][]): T[] {
  const result: T[] = []
  const max = Math.max(0, ...lists.map((list) => list.length))
  for (let i = 0; i < max; i++) {
    for (const list of lists) {
      if (list[i] !== undefined) result.push(list[i])
    }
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
      // Avatar oficial vem de resolveArtistAvatar — nunca capa de álbum aqui
      artists.push({ id: artist.id, name: artist.name, imageUrl: '' })
    }
  }
  return artists
}

function becauseTitle(artist: TasteArtist): string {
  if (artist.primarySource === 'follow') return `Porque você segue ${artist.name}`
  if (artist.primarySource === 'like') return `Porque você curtiu ${artist.name}`
  return `Porque você ouviu ${artist.name}`
}

// ── Azuri Studio (comunidade) ───────────────────────────────────────────────

function releaseTimestamp(release: UserRelease): number {
  const time = Date.parse(release.releaseDate)
  return Number.isFinite(time) ? time : 0
}

/**
 * Nota do lançamento: gênero do lançamento no ranking de gostos do usuário
 * (10/7/5/3 pelos 4 primeiros, +4 se é favorito declarado, +2 por tag que casa),
 * frescor (+4 até 7 dias, +2 até 30), popularidade log2(plays) e
 * +5 quando o @nick do criador está entre os artistas de afinidade.
 */
function buildCommunityShelf(
  releases: UserRelease[],
  taste: TasteProfile,
  favoriteGenres: string[],
  userId: string | null,
  used: Set<string>,
  now: number,
): CommunityShelf | null {
  const genreRankPoints = [10, 7, 5, 3]
  const topGenres = taste.topGenres.slice(0, 4).map((g) => g.genre)
  const topArtistKeys = new Set(taste.topArtists.map((a) => a.key))

  const scored: Array<{ release: UserRelease; score: number; reason: string }> = []
  for (const release of releases) {
    if (userId && release.userId === userId) continue
    if (!release.tracks.some((track) => track.audioUrl?.trim())) continue

    let score = 0
    let reason = ''
    const rank = topGenres.findIndex((genre) =>
      matchesUserGenres(release.genre, [genre]),
    )
    if (rank >= 0) {
      score += genreRankPoints[rank] ?? 2
      reason = `Na sua vibe de ${topGenres[rank]}`
    }
    if (favoriteGenres.some((genre) => matchesUserGenres(release.genre, [genre]))) {
      score += 4
      reason ||= `Porque você curte ${release.genre}`
    }
    for (const tag of release.tags ?? []) {
      if (textMatchesUserGenres(tag, [...topGenres, ...favoriteGenres])) score += 2
    }

    const ageDays = (now - releaseTimestamp(release)) / 86_400_000
    if (ageDays <= 7) score += 4
    else if (ageDays <= 30) score += 2

    const plays = release.tracks.reduce((sum, track) => sum + (track.plays || 0), 0)
    score += Math.log2(1 + plays)

    const nick = getReleaseArtistNick(release)
    if (topArtistKeys.has(normalizeArtistKey(nick))) {
      score += 5
      reason = `Do @${nick}, que você escuta`
    }

    scored.push({
      release,
      score,
      reason: reason || (plays > 0 ? 'Em alta na comunidade' : 'Novo no Azuri Studio'),
    })
  }

  scored.sort(
    (a, b) => b.score - a.score || releaseTimestamp(b.release) - releaseTimestamp(a.release),
  )

  const picks: CommunityPick[] = []
  const perCreator = new Map<string, number>()
  for (const { release, reason } of scored) {
    if (picks.length >= COMMUNITY_LIMIT) break
    const creator = release.userId || normalizeArtistKey(getReleaseArtistNick(release))
    if ((perCreator.get(creator) ?? 0) >= COMMUNITY_PER_CREATOR) continue

    const playable = release.tracks
      .filter((track) => track.audioUrl?.trim())
      .sort((a, b) => (b.plays || 0) - (a.plays || 0))
    const choice = playable.find((track) => !taste.recentTrackIds.has(track.id)) ?? playable[0]
    if (!choice) continue

    const track = userTrackToPlayerTrack(choice, release) as PlayerTrack
    const identity = { id: track.id, name: track.name, artistName: track.artists[0]?.name }
    if (isTrackUsed(identity, used)) continue
    claimTrackKeys(identity, used)
    perCreator.set(creator, (perCreator.get(creator) ?? 0) + 1)

    picks.push({
      track,
      releaseId: release.id,
      releaseTitle: release.title,
      genre: release.genre,
      coverUrl: release.coverUrl,
      artistNick: getReleaseArtistNick(release),
      reason,
    })
    rememberTrackGenres([track], release.genre)
  }

  if (picks.length === 0) return null
  const genresLabel = uniqueGenres([...topGenres, ...favoriteGenres]).slice(0, 2)
  return {
    id: 'azuri-studio-discoveries',
    title: 'Descobertas no Azuri Studio para você',
    subtitle: taste.isColdStart || genresLabel.length === 0
      ? 'Lançamentos em alta na comunidade'
      : `Lançamentos da comunidade em ${genresLabel.join(' e ')}`,
    picks,
  }
}

// ── Cache de sessão da Home ─────────────────────────────────────────────────

type HomeCachePayload = {
  savedAt: number
  userKey: string
  cacheKey: string
  data: PersonalizedHomeData
}

function readHomeCache(
  userKey: string,
  cacheKey: string | null,
): PersonalizedHomeData | null {
  try {
    const raw = sessionStorage.getItem(HOME_RECS_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as HomeCachePayload
    if (!parsed?.data || parsed.userKey !== userKey) return null
    // cacheKey null = fallback durante cooldown do Spotify (aceita qualquer versão)
    if (cacheKey === null) return parsed.data
    if (parsed.cacheKey !== cacheKey) return null
    if (Date.now() - parsed.savedAt > HOME_RECS_CACHE_TTL_MS) return null
    return parsed.data
  } catch {
    return null
  }
}

function writeHomeCache(userKey: string, cacheKey: string, data: PersonalizedHomeData) {
  try {
    const payload: HomeCachePayload = { savedAt: Date.now(), userKey, cacheKey, data }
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
  invalidateTasteProfileCache()
}

// ── Montagem da Home ────────────────────────────────────────────────────────

export type HomeRecommendationsOptions = {
  userId: string | null
  favoriteGenres: string[]
  /** Incrementado pelo botão Atualizar para variar a ordem dos candidatos. */
  rotationSeed?: number
  forceRefresh?: boolean
}

/**
 * Monta a Home a partir do perfil de gosto (escutas ≥15s, curtidas, seguidos,
 * gêneros favoritos). Ordem de reserva das faixas (nenhuma se repete):
 * destaque → "Porque você ouviu" → mixes "Na sua Vibe" → prateleiras por estilo
 * → descobertas do Azuri Studio → novidades.
 */
export async function getHomeRecommendations({
  userId,
  favoriteGenres: rawFavorites,
  rotationSeed = 0,
  forceRefresh = false,
}: HomeRecommendationsOptions): Promise<PersonalizedHomeData> {
  const now = Date.now()
  const favoriteGenres = uniqueGenres(rawFavorites)
  if (forceRefresh) invalidateTasteProfileCache(userId)
  const taste: WeightedTasteProfile = getWeightedTasteProfile({
    userId,
    favoriteGenres,
    now,
    forceRefresh,
  })
  const userKey = userId ?? 'guest'
  const cacheKey = `${taste.signature}|${rotationSeed}`

  if (!forceRefresh) {
    const cached = readHomeCache(userKey, cacheKey)
    if (cached) return cached
  }
  if (isSpotifyInCooldown()) {
    const stale = readHomeCache(userKey, null)
    if (stale) return stale
  }

  const ctx: RankContext = {
    taste,
    artistAffinity: new Map(
      taste.topArtists.map((artist) => [
        artist.key,
        artist.score / Math.max(taste.topArtists[0]?.score ?? 1, 1e-6),
      ]),
    ),
    salt: `${userKey}|${rotationSeed}`,
  }

  const seedArtists = taste.isColdStart
    ? []
    : taste.topArtists.slice(0, MAX_SEED_ARTISTS)
  // Cold-start decay: com histórico real, prioriza gêneros/artistas ouvidos (≤15% amplos)
  const vibeGenres = uniqueGenres(
    taste.suppressBroadOnboarding
      ? [
          ...taste.topGenres.map((g) => g.genre),
          ...taste.styleChips.filter((c) => !favoriteGenres.includes(c)),
          ...favoriteGenres,
        ]
      : [...taste.topGenres.map((g) => g.genre), ...favoriteGenres],
  ).slice(0, 2)
  if (vibeGenres.length === 0) vibeGenres.push(...DEFAULT_GENRES)
  const shelfGenres = uniqueGenres(
    taste.suppressBroadOnboarding
      ? [...taste.topGenres.map((g) => g.genre), ...favoriteGenres]
      : favoriteGenres.length > 0
        ? favoriteGenres
        : vibeGenres,
  ).slice(0, 4)

  // Lançamentos da comunidade em paralelo às buscas do Spotify
  const releasesPromise = getPublicReleasesCached(60).catch(() => [] as UserRelease[])

  const artistPools = new Map<string, SpotifyTrack[]>()
  for (const artist of seedArtists) {
    const pool = await fetchArtistPool(artist.name)
    artistPools.set(artist.key, pool)
    if (artist.genre) rememberTrackGenres(pool, artist.genre)
  }

  const genrePools = new Map<string, SpotifyTrack[]>()
  let networkFetches = 0
  for (const genre of uniqueGenres([...vibeGenres, ...shelfGenres])) {
    const result = await fetchGenrePool(genre, networkFetches < MAX_GENRE_FETCHES)
    if (result.fromNetwork) {
      networkFetches += 1
      await delay(QUERY_GAP_MS)
    }
    genrePools.set(normalizeGenreToken(genre), result.tracks)
    rememberTrackGenres(result.tracks, genre)
  }
  const genrePool = (genre: string) => genrePools.get(normalizeGenreToken(genre)) ?? []

  const used = new Set<string>()

  // 1) Destaque — evita faixas das últimas 24h / skipPenalty; rotaciona candidatos
  let featuredRelease: FeaturedRelease | null = null
  const heroBlocked = new Set<string>([
    ...taste.recent24hTrackIds,
    ...taste.skipPenalizedTrackIds,
  ])
  const heroSeed =
    seedArtists[rotationSeed % Math.max(seedArtists.length, 1)] ?? null

  const pickHeroTrack = (
    pool: SpotifyTrack[],
    opts?: { seedArtistKey?: string },
  ): SpotifyTrack | null => {
    const freshPool = pool.filter((track) => {
      const keys = trackIdentityKeys({
        id: track.id,
        name: track.name,
        artistName: track.artistName,
      })
      if (keys.some((k) => heroBlocked.has(k) || used.has(k))) return false
      if (taste.recent24hTrackIds.has(track.id)) return false
      if (taste.skipPenalizedTrackIds.has(track.id)) return false
      return true
    })
    // Rotaciona entre top candidatos sem repetir o mesmo resultado
    const ranked = pickTracks(freshPool, new Set(used), 6, ctx, {
      seedArtistKey: opts?.seedArtistKey,
      maxPerArtist: 2,
    })
    if (ranked.length === 0) return null
    return ranked[rotationSeed % ranked.length] ?? ranked[0]
  }

  if (heroSeed) {
    const similarPools = seedArtists
      .filter((a) => a.key !== heroSeed.key)
      .flatMap((a) => artistPools.get(a.key) ?? [])
    const seedPool = [
      ...(artistPools.get(heroSeed.key) ?? []),
      ...similarPools,
    ]
    const track = pickHeroTrack(seedPool, { seedArtistKey: heroSeed.key })
    if (track) {
      claimTrackKeys(
        { id: track.id, name: track.name, artistName: track.artistName },
        used,
      )
      featuredRelease = {
        track,
        badgeReason: buildBasedOnBadge(heroSeed.name),
        seedArtistName: heroSeed.name,
      }
    }
  }
  if (!featuredRelease) {
    const track = pickHeroTrack(genrePool(vibeGenres[0]))
    if (track) {
      claimTrackKeys(
        { id: track.id, name: track.name, artistName: track.artistName },
        used,
      )
      featuredRelease = {
        track,
        badgeReason: `${HERO_BADGE_PREFIX} • ${vibeGenres[0].toUpperCase()}`,
      }
    }
  }

  // 2) Porque você ouviu/segue/curtiu [Top artista 1 e 2]
  const becauseYouShelves: BecauseYouListened[] = []
  for (const artist of seedArtists) {
    const pool = artistPools.get(artist.key) ?? []
    const tracks = pickTracks(pool, used, SHELF_LIMIT, ctx, { seedArtistKey: artist.key })
    if (tracks.length < SHELF_MIN) continue
    becauseYouShelves.push({
      seedArtistName: artist.name,
      title: becauseTitle(artist),
      tracks,
      similarArtists: artistsFromTracks(pool).filter(
        (a) => normalizeArtistKey(a.name) !== artist.key,
      ),
    })
  }

  // 3) Mixes "Na sua Vibe": um por estilo, uma fusão e um no estilo do artista nº 1
  const personalizedMixes: PersonalizedMix[] = []
  const pushMix = (mix: Omit<PersonalizedMix, 'imageUrl'>) => {
    if (mix.tracks.length < MIX_MIN) return
    rememberTrackGenres(mix.tracks, mix.seedLabel)
    personalizedMixes.push({
      ...mix,
      imageUrl: mix.tracks[0]?.albumCoverUrl || '',
    })
  }
  for (const genre of vibeGenres) {
    pushMix({
      id: `vibe-mix-${slug(genre)}`,
      name: `Mix • ${genre}`,
      description: `Seleção dinâmica de ${genre}`,
      tracks: pickTracks(genrePool(genre), used, MIX_LIMIT, ctx),
      seedLabel: genre,
    })
  }
  if (vibeGenres.length > 1) {
    const fusionPool = interleave([
      genrePool(vibeGenres[0]),
      genrePool(vibeGenres[1]),
      ...[...artistPools.values()],
    ])
    pushMix({
      id: `vibe-mix-fusion-${slug(vibeGenres.join('-'))}`,
      name: `Mix • ${vibeGenres[0]} + ${vibeGenres[1]}`,
      description: 'O encontro dos seus dois estilos mais ouvidos',
      tracks: pickTracks(fusionPool, used, MIX_LIMIT, ctx),
      seedLabel: vibeGenres[0],
    })
  }
  if (seedArtists[0]) {
    const top = seedArtists[0]
    const stylePool = [
      ...(artistPools.get(top.key) ?? []),
      ...(top.genre ? genrePool(top.genre) : []),
    ]
    pushMix({
      id: `vibe-mix-artist-${slug(top.key)}`,
      name: `Mix • Estilo ${top.name}`,
      description: `Faixas no clima de ${top.name}`,
      tracks: pickTracks(stylePool, used, MIX_LIMIT, ctx, { maxPerArtist: 3 }),
      seedLabel: top.genre || vibeGenres[0],
    })
  }
  const mixesTitle = `Na sua Vibe (${vibeGenres.join(' & ')})`

  // 4) Prateleiras por estilo favorito
  const genreShelves: GenreShelf[] = []
  for (const genre of shelfGenres) {
    const tracks = pickTracks(genrePool(genre), used, SHELF_LIMIT, ctx)
    if (tracks.length < SHELF_MIN) continue
    genreShelves.push({
      id: `genre-shelf-${slug(genre)}`,
      genre,
      title: shelfTitleForGenre(genre),
      tracks,
    })
  }

  // 5) Descobertas no Azuri Studio
  const releases = await releasesPromise
  const communityShelf = buildCommunityShelf(
    releases,
    taste,
    favoriteGenres,
    userId,
    used,
    now,
  )

  // 6) Novidades — sobras de todos os pools
  const leftovers = interleave([
    ...[...genrePools.values()],
    ...[...artistPools.values()],
  ])
  const newTracks = pickTracks(leftovers, used, NEW_TRACKS_LIMIT, ctx)

  const broadFallbacks = buildSuggestedArtists(
    taste,
    seedArtists,
    artistPools,
    genrePools,
    vibeGenres,
  ).map((artist) => ({
    id: artist.id,
    name: artist.name,
    imageUrl: artist.imageUrl || '',
    genreTag: 'Descoberta ampla',
    score: 0.2,
  }))

  const relatedSuggestions = taste.isColdStart
    ? []
    : await fetchRelatedSuggestedArtists({
        taste,
        limit: SUGGESTED_ARTISTS_LIMIT,
        broadFallbacks,
      })

  const suggestedArtists: SuggestedArtist[] =
    relatedSuggestions.length > 0
      ? relatedSuggestions.map((artist) => ({
          id: artist.id,
          name: artist.name,
          imageUrl: artist.imageUrl,
          genreTag: artist.genreTag,
        }))
      : buildSuggestedArtists(
          taste,
          seedArtists,
          artistPools,
          genrePools,
          vibeGenres,
        )

  const styleChips = uniqueGenres([
    ...taste.styleChips,
    ...favoriteGenres,
    ...vibeGenres,
  ]).slice(0, 10)

  const data: PersonalizedHomeData = {
    featuredRelease,
    personalizedMixes,
    mixesTitle,
    becauseYouShelves,
    suggestedArtists,
    newTracks:
      newTracks.length > 0 ? newTracks : featuredRelease ? [featuredRelease.track] : [],
    seedGenres: vibeGenres,
    styleChips,
    genreShelves,
    communityShelf,
    isColdStart: taste.isColdStart,
  }

  const hasContent =
    Boolean(featuredRelease) ||
    personalizedMixes.length > 0 ||
    genreShelves.length > 0 ||
    Boolean(communityShelf)
  if (hasContent) writeHomeCache(userKey, cacheKey, data)
  return data
}

/**
 * Artistas que aparecem junto dos favoritos (parcerias e vizinhos de busca)
 * primeiro, depois os dos estilos — sem seguidos nem o próprio top do usuário.
 */
function buildSuggestedArtists(
  taste: TasteProfile,
  seedArtists: TasteArtist[],
  artistPools: Map<string, SpotifyTrack[]>,
  genrePools: Map<string, SpotifyTrack[]>,
  vibeGenres: string[],
): SuggestedArtist[] {
  const excluded = new Set<string>()
  for (const artist of getFollowingArtists()) {
    if (artist.id) excluded.add(artist.id)
    const key = normalizeArtistKey(artist.name)
    if (key) excluded.add(key)
  }
  for (const artist of taste.topArtists.slice(0, 5)) excluded.add(artist.key)

  const result: SuggestedArtist[] = []
  const seen = new Set<string>()
  const push = (artist: SpotifyArtist, genreTag: string) => {
    const name = sanitizeArtistDisplayName(artist.name) || artist.name
    const key = normalizeArtistKey(name)
    if (!artist.id || !key || seen.has(key) || seen.has(artist.id)) return
    if (excluded.has(artist.id) || excluded.has(key)) return
    seen.add(key)
    seen.add(artist.id)
    result.push({ ...artist, name, imageUrl: '', genreTag })
  }

  const buckets: Array<{ tag: string; artists: SpotifyArtist[] }> = [
    ...seedArtists.map((seed) => ({
      tag: `Semelhante a ${seed.name}`,
      artists: artistsFromTracks(artistPools.get(seed.key) ?? []),
    })),
    ...vibeGenres.map((genre) => ({
      tag: `No estilo de ${genre}`,
      artists: artistsFromTracks(genrePools.get(normalizeGenreToken(genre)) ?? []),
    })),
  ]
  for (const [genreKey, tracks] of genrePools) {
    if (vibeGenres.some((g) => normalizeGenreToken(g) === genreKey)) continue
    buckets.push({ tag: 'Descoberta nos seus estilos', artists: artistsFromTracks(tracks) })
  }

  const max = Math.max(0, ...buckets.map((b) => b.artists.length))
  for (let i = 0; i < max && result.length < SUGGESTED_ARTISTS_LIMIT; i++) {
    for (const bucket of buckets) {
      const artist = bucket.artists[i]
      if (artist) push(artist, bucket.tag)
      if (result.length >= SUGGESTED_ARTISTS_LIMIT) break
    }
  }
  return result
}
