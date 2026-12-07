import { matchesUserGenres, textMatchesUserGenres } from '../utils/genreMatch'
import {
  getListeningHistoryForUser,
  resolveListeningUserId,
  type ListeningHistoryItem,
} from './listeningHistory'
import { getLikedTracks } from './libraryStorage'
import type { SpotifyArtist, SpotifyTrack } from './spotify'
import { getUserProfile } from './userProfileService'

export type AffinitySuggestedArtist = SpotifyArtist & {
  genreTag: string
}

const PLAY_PRIMARY_POINTS = 3
const PLAY_FEATURE_POINTS = 1.5
const LIKE_PRIMARY_POINTS = 5
const SESSION_BONUS_PER_PLAY = 2
const SESSION_BONUS_CAP = 10

/** Artistas tocados nesta sessão do browser (bônus de recência). */
const sessionArtistHits = new Map<string, number>()

export type AffinityArtist = {
  artistId: string
  artistName: string
  score: number
  playCount: number
  lastPlayedAt: number
  coverUrl: string
  genre: string
}

export type ParsedArtistCredits = {
  primary: string
  features: string[]
}

export type SimilarRecommendations = {
  seedArtist: AffinityArtist | null
  tracks: SpotifyTrack[]
  artists: AffinitySuggestedArtist[]
}

export function normalizeArtistKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Remove sufixos automáticos de plataformas (- Topic, Official, #tags)
 * e espaços duplicados, preservando o restante do nome.
 */
export function sanitizeArtistDisplayName(name: string): string {
  return (name ?? '')
    .replace(/\s*-\s*Topic\s*$/i, '')
    .replace(/\bvevo\b/gi, '')
    .replace(/\bofficial\b/gi, '')
    .replace(/#\S+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function formatGenreLabel(genre: string): string {
  const trimmed = genre.trim()
  if (!trimmed) return ''
  return trimmed
    .split(/[\s/_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ')
}

function relationTagPriority(tag: string): number {
  if (tag.startsWith('Colaborou')) return 3
  if (tag.startsWith('Semelhante')) return 2
  if (tag.startsWith('No estilo')) return 1
  return 0
}

function artistIdFromName(name: string): string {
  return `name:${normalizeArtistKey(name)}`
}

/**
 * Separa créditos compostos:
 * "Eminem, Nate Dogg" | "X feat. P. Diddy" | "Y ft. A & B"
 */
export function parseArtistCredits(raw: string): ParsedArtistCredits {
  const cleaned = raw?.trim() ?? ''
  if (!cleaned) return { primary: '', features: [] }

  const featSplit = cleaned.split(
    /\s+(?:feat\.?|ft\.?|featuring|with|c\/)\s+/i,
  )
  const head = featSplit[0]?.trim() ?? cleaned
  const featTail = featSplit.slice(1).join(' ')

  const splitNames = (value: string): string[] =>
    value
      .split(/\s*(?:,|&| x | X |\+|\/)\s*/)
      .map((part) => part.trim())
      .filter(Boolean)

  const headParts = splitNames(head)
  const primary = headParts[0] ?? cleaned
  const features = [
    ...headParts.slice(1),
    ...splitNames(featTail),
  ].filter(
    (name, index, arr) =>
      normalizeArtistKey(name) !== normalizeArtistKey(primary) &&
      arr.findIndex((n) => normalizeArtistKey(n) === normalizeArtistKey(name)) ===
        index,
  )

  return { primary, features }
}

/** Registra hit de sessão (chamado no play). */
export function noteSessionArtistPlay(artistName: string): void {
  const { primary, features } = parseArtistCredits(artistName)
  const bump = (name: string, weight = 1) => {
    if (!name) return
    const key = normalizeArtistKey(name)
    if (!key) return
    sessionArtistHits.set(key, (sessionArtistHits.get(key) ?? 0) + weight)
  }
  bump(primary, 1)
  for (const feature of features) bump(feature, 0.5)
}

export function clearSessionArtistHits(): void {
  sessionArtistHits.clear()
}

function sessionBonusFor(artistName: string): number {
  const hits = sessionArtistHits.get(normalizeArtistKey(artistName)) ?? 0
  if (hits <= 0) return 0
  return Math.min(SESSION_BONUS_CAP, hits * SESSION_BONUS_PER_PLAY)
}

function creditFromHistoryItem(item: ListeningHistoryItem): {
  primary: string
  features: string[]
  primaryId?: string
  coverUrl: string
  genre: string
  playCount: number
  lastPlayedAt: number
} {
  if (item.artists && item.artists.length > 0) {
    const primary = item.artists[0]?.name?.trim() || item.subtitle
    const features = item.artists
      .slice(1)
      .map((a) => a.name.trim())
      .filter(Boolean)
    // Também parseia o nome do principal caso venha "A, B"
    const parsed = parseArtistCredits(primary)
    return {
      primary: parsed.primary || primary,
      features: [...parsed.features, ...features].filter(
        (name, index, arr) =>
          arr.findIndex((n) => normalizeArtistKey(n) === normalizeArtistKey(name)) ===
          index,
      ),
      primaryId: item.artists[0]?.id,
      coverUrl: item.coverUrl,
      genre: item.genre,
      playCount: item.playCount,
      lastPlayedAt: item.lastPlayedAt,
    }
  }

  const parsed = parseArtistCredits(item.subtitle || '')
  return {
    primary: parsed.primary,
    features: parsed.features,
    coverUrl: item.coverUrl,
    genre: item.genre,
    playCount: item.playCount,
    lastPlayedAt: item.lastPlayedAt,
  }
}

/**
 * Ranking dinâmico de afinidade por artista a partir do histórico
 * `azuri_listening_history_${userId}` + curtidas + bônus de sessão.
 */
export function getTopListenedArtists(
  userId?: string | null,
  limit = 10,
): AffinityArtist[] {
  const resolved = userId ?? resolveListeningUserId()
  const history = getListeningHistoryForUser(resolved).filter(
    (item) => item.type === 'track',
  )
  const liked = getLikedTracks()

  type Acc = {
    artistId: string
    artistName: string
    score: number
    playCount: number
    lastPlayedAt: number
    coverUrl: string
    genre: string
  }

  const map = new Map<string, Acc>()

  const ensure = (
    name: string,
    artistId: string | undefined,
    meta: { coverUrl?: string; genre?: string; lastPlayedAt?: number },
  ): Acc | null => {
    const trimmed = name.trim()
    if (!trimmed) return null
    const key = normalizeArtistKey(trimmed)
    const existing = map.get(key)
    if (existing) {
      if (meta.coverUrl && !existing.coverUrl) existing.coverUrl = meta.coverUrl
      if (meta.genre && !existing.genre) existing.genre = meta.genre
      if (meta.lastPlayedAt) {
        existing.lastPlayedAt = Math.max(
          existing.lastPlayedAt,
          meta.lastPlayedAt,
        )
      }
      if (artistId && existing.artistId.startsWith('name:')) {
        existing.artistId = artistId
      }
      return existing
    }
    const created: Acc = {
      artistId: artistId?.trim() || artistIdFromName(trimmed),
      artistName: trimmed,
      score: 0,
      playCount: 0,
      lastPlayedAt: meta.lastPlayedAt ?? 0,
      coverUrl: meta.coverUrl ?? '',
      genre: meta.genre ?? '',
    }
    map.set(key, created)
    return created
  }

  for (const item of history) {
    const credit = creditFromHistoryItem(item)
    if (!credit.primary) continue

    const primary = ensure(credit.primary, credit.primaryId, {
      coverUrl: credit.coverUrl,
      genre: credit.genre,
      lastPlayedAt: credit.lastPlayedAt,
    })
    if (primary) {
      primary.score += PLAY_PRIMARY_POINTS * credit.playCount
      primary.playCount += credit.playCount
      primary.lastPlayedAt = Math.max(primary.lastPlayedAt, credit.lastPlayedAt)
    }

    for (const feature of credit.features) {
      const feat = ensure(feature, undefined, {
        coverUrl: credit.coverUrl,
        genre: credit.genre,
        lastPlayedAt: credit.lastPlayedAt,
      })
      if (feat) {
        feat.score += PLAY_FEATURE_POINTS * credit.playCount
        feat.playCount += credit.playCount
        feat.lastPlayedAt = Math.max(feat.lastPlayedAt, credit.lastPlayedAt)
      }
    }
  }

  for (const track of liked) {
    const names =
      track.artists?.map((a) => a.name).filter(Boolean).join(', ') || ''
    const parsed = parseArtistCredits(names)
    const primaryName = parsed.primary || track.artists?.[0]?.name
    if (!primaryName) continue
    const primary = ensure(primaryName, track.artists?.[0]?.id, {
      coverUrl: track.album?.images?.[0]?.url,
      lastPlayedAt: track.likedAt,
    })
    if (primary) {
      primary.score += LIKE_PRIMARY_POINTS
      if (track.likedAt) {
        primary.lastPlayedAt = Math.max(primary.lastPlayedAt, track.likedAt)
      }
    }
    for (const feature of parsed.features) {
      const feat = ensure(feature, undefined, {
        coverUrl: track.album?.images?.[0]?.url,
        lastPlayedAt: track.likedAt,
      })
      if (feat) feat.score += LIKE_PRIMARY_POINTS * 0.3
    }
  }

  for (const artist of map.values()) {
    artist.score += sessionBonusFor(artist.artistName)
  }

  return [...map.values()]
    .filter((a) => a.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.lastPlayedAt - a.lastPlayedAt ||
        b.playCount - a.playCount,
    )
    .slice(0, Math.max(0, limit))
}

function trackMentionsArtist(track: SpotifyTrack, artistName: string): boolean {
  const key = normalizeArtistKey(artistName)
  if (!key) return false
  if (normalizeArtistKey(track.artistName).includes(key)) return true
  return track.artists.some((a) => normalizeArtistKey(a.name).includes(key))
}

function trackRepeatCount(
  trackId: string,
  history: ListeningHistoryItem[],
): number {
  const hit = history.find((item) => item.type === 'track' && item.id === trackId)
  return hit?.playCount ?? 0
}

function collaborationScore(
  track: SpotifyTrack,
  seedName: string,
  catalogTracks: SpotifyTrack[],
): number {
  const seedKey = normalizeArtistKey(seedName)
  // Co-ocorrência: artistas que aparecem com o seed em outras faixas
  const collaborators = new Set<string>()
  for (const item of catalogTracks) {
    if (!trackMentionsArtist(item, seedName)) continue
    for (const artist of item.artists) {
      const key = normalizeArtistKey(artist.name)
      if (key && key !== seedKey) collaborators.add(key)
    }
    for (const name of parseArtistCredits(item.artistName).features) {
      const key = normalizeArtistKey(name)
      if (key && key !== seedKey) collaborators.add(key)
    }
  }

  let score = 0
  for (const artist of track.artists) {
    if (collaborators.has(normalizeArtistKey(artist.name))) score += 3
  }
  const parsed = parseArtistCredits(track.artistName)
  for (const feature of parsed.features) {
    if (collaborators.has(normalizeArtistKey(feature))) score += 2
  }
  return score
}

function genreProximityScore(
  track: SpotifyTrack,
  seedGenre: string,
  favoriteGenres: string[],
): number {
  const haystack = `${track.name} ${track.artistName} ${track.albumName ?? ''}`
  let score = 0
  if (seedGenre) {
    if (
      textMatchesUserGenres(haystack, [seedGenre]) ||
      matchesUserGenres(haystack, [seedGenre])
    ) {
      score += 5
    }
  }
  for (const genre of favoriteGenres) {
    if (
      textMatchesUserGenres(haystack, [genre]) ||
      matchesUserGenres(haystack, [genre])
    ) {
      score += 2
    }
  }
  return score
}

/**
 * Recomenda faixas/artistas semelhantes ao seed com base em gênero,
 * colaborações no catálogo e descoberta (evita a mesma faixa repetida).
 */
export function getSimilarRecommendations({
  seedArtist,
  catalogTracks,
  catalogArtists = [],
  history = [],
  favoriteGenres = [],
  excludeTrackIds = [],
  trackLimit = 8,
  artistLimit = 5,
}: {
  seedArtist: AffinityArtist | { artistName: string; artistId?: string; genre?: string } | null
  catalogTracks: SpotifyTrack[]
  catalogArtists?: SpotifyArtist[]
  history?: ListeningHistoryItem[]
  favoriteGenres?: string[]
  excludeTrackIds?: string[]
  trackLimit?: number
  artistLimit?: number
}): SimilarRecommendations {
  if (!seedArtist?.artistName) {
    return { seedArtist: null, tracks: [], artists: [] }
  }

  const seedName = seedArtist.artistName
  const seedGenre =
    ('genre' in seedArtist && seedArtist.genre) ||
    favoriteGenres[0] ||
    getUserProfile().favoriteGenres[0] ||
    ''
  const exclude = new Set(excludeTrackIds)
  const seedKey = normalizeArtistKey(seedName)

  const rankedTracks = catalogTracks
    .filter((track) => {
      if (!track?.id || exclude.has(track.id)) return false
      // Evita recomendar exatamente a mesma vibe do seed como "é o próprio artista só"
      // mas permite tracks de outros / collabs. Penaliza o próprio nome puro depois.
      return true
    })
    .map((track) => {
      const repeats = trackRepeatCount(track.id, history)
      const isSameArtist = trackMentionsArtist(track, seedName)
      const genreScore = genreProximityScore(track, seedGenre, favoriteGenres)
      const collabScore = collaborationScore(track, seedName, catalogTracks)
      // Descoberta: penaliza faixas muito ouvidas; prioriza não-repetidas
      const discoveryScore =
        repeats >= 3 ? -8 : repeats === 2 ? -3 : repeats === 1 ? -1 : 4
      // Prefere similares (mesmo gênero/collab) a simplesmente "mais do mesmo artista"
      const sameArtistPenalty =
        isSameArtist && collabScore === 0 && genreScore < 3 ? -2 : 0
      const vibePool =
        favoriteGenres.length > 0
          ? favoriteGenres
          : [seedGenre].filter(Boolean)
      const vibeScore =
        vibePool.length > 0 &&
        textMatchesUserGenres(
          `${track.name} ${track.albumName ?? ''}`,
          vibePool,
        )
          ? 1
          : 0

      const score =
        genreScore +
        collabScore +
        discoveryScore +
        sameArtistPenalty +
        vibeScore +
        (isSameArtist ? 1 : 0)

      return { track, score, repeats, isSameArtist }
    })
    .filter((row) => row.score > -4)
    .sort((a, b) => b.score - a.score || a.repeats - b.repeats)

  // Preferir não-seed-artist primeiro; se faltar, completa com o restante
  const preferred = rankedTracks.filter((row) => !row.isSameArtist)
  const fallback = rankedTracks.filter((row) => row.isSameArtist)
  const orderedTracks = [...preferred, ...fallback]
    .map((row) => row.track)
    .filter((track, index, arr) => arr.findIndex((t) => t.id === track.id) === index)
    .slice(0, trackLimit)

  const artistScores = new Map<
    string,
    { artist: SpotifyArtist; score: number; tag: string }
  >()

  const genreLabel = formatGenreLabel(seedGenre)
  const similarTag = `Semelhante a ${sanitizeArtistDisplayName(seedName) || seedName}`
  const collabTag = `Colaborou com ${sanitizeArtistDisplayName(seedName) || seedName}`
  const genreTag = genreLabel ? `No estilo de ${genreLabel}` : similarTag

  const bumpArtist = (
    artist: SpotifyArtist,
    score: number,
    tag: string,
  ) => {
    const key = artist.id || normalizeArtistKey(artist.name)
    if (!key || normalizeArtistKey(artist.name) === seedKey) return
    const cleaned: SpotifyArtist = {
      id: artist.id,
      name: sanitizeArtistDisplayName(artist.name) || artist.name,
      // Nunca reutilizar capa de álbum/faixa como avatar
      imageUrl: '',
    }
    const existing = artistScores.get(key)
    if (existing) {
      existing.score += score
      if (relationTagPriority(tag) > relationTagPriority(existing.tag)) {
        existing.tag = tag
      }
      if (!existing.artist.name && cleaned.name) {
        existing.artist = cleaned
      }
    } else {
      artistScores.set(key, { artist: cleaned, score, tag })
    }
  }

  for (const artist of catalogArtists) {
    const haystack = artist.name
    let score = 0
    let tag = similarTag
    if (seedGenre && textMatchesUserGenres(haystack, [seedGenre])) {
      score += 2
      tag = genreTag
    }
    for (const genre of favoriteGenres) {
      if (
        matchesUserGenres(genre, [seedGenre]) ||
        textMatchesUserGenres(haystack, [genre])
      ) {
        score += 1
        // Prefere "No estilo de" ao default "Semelhante"; não sobrescreve collab
        if (
          tag === similarTag ||
          relationTagPriority(genreTag) > relationTagPriority(tag)
        ) {
          const label = formatGenreLabel(genre) || genreLabel
          tag = label ? `No estilo de ${label}` : genreTag
        }
      }
    }
    // Co-ocorrência / feat com o artista-base
    for (const track of catalogTracks) {
      if (
        trackMentionsArtist(track, seedName) &&
        track.artists.some(
          (a) => normalizeArtistKey(a.name) === normalizeArtistKey(artist.name),
        )
      ) {
        score += 4
        tag = collabTag
      }
    }
    if (score > 0) {
      bumpArtist(artist, score, tag)
    }
  }

  for (const track of orderedTracks) {
    const isCollabTrack = trackMentionsArtist(track, seedName)
    for (const artist of track.artists) {
      if (normalizeArtistKey(artist.name) === seedKey) continue
      const genreScore = genreProximityScore(track, seedGenre, favoriteGenres)
      bumpArtist(
        {
          id: artist.id || artistIdFromName(artist.name),
          name: artist.name,
          imageUrl: '',
        },
        2 + genreScore * 0.2,
        isCollabTrack
          ? collabTag
          : genreScore > 0
            ? genreTag
            : similarTag,
      )
    }
  }

  const artists: AffinitySuggestedArtist[] = [...artistScores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, artistLimit)
    .map(({ artist, tag }) => ({
      ...artist,
      genreTag: tag,
    }))

  const affinitySeed: AffinityArtist =
    'score' in seedArtist
      ? seedArtist
      : {
          artistId: seedArtist.artistId || artistIdFromName(seedName),
          artistName: seedName,
          score: 0,
          playCount: 0,
          lastPlayedAt: 0,
          coverUrl: '',
          genre: seedGenre,
        }

  return {
    seedArtist: affinitySeed,
    tracks: orderedTracks,
    artists,
  }
}

/** Rotaciona o seed entre os top artistas (botão Atualizar). */
export function pickAffinitySeed(
  topArtists: AffinityArtist[],
  rotationIndex = 0,
): AffinityArtist | null {
  if (topArtists.length === 0) return null
  const index =
    ((rotationIndex % topArtists.length) + topArtists.length) %
    topArtists.length
  return topArtists[index] ?? null
}

export function buildBasedOnBadge(artistName: string): string {
  return `RECOMENDADO • BASEADO EM ${artistName.trim().toUpperCase()}`
}
