/**
 * Taste Profile ponderado por usuário — histórico, curtidas, follows,
 * playlists, reações, engajamento (conclusão / skip) e co-artistas.
 * Cache local 15 min; invalidação explícita em ações do usuário.
 */
import { streamApiUrl } from '../lib/apiConfig'
import { fetchWithColdStartRetry } from '../lib/apiFetch'
import {
  normalizeArtistKey,
  parseArtistCredits,
  sanitizeArtistDisplayName,
} from './artistAffinity'
import {
  getFollowingArtists,
  getLikedTracks,
  getPlaylists,
} from './libraryStorage'
import {
  getListeningEntries,
  type ListeningEntry,
  type TasteArtist,
  type TasteGenre,
  type TasteProfile,
} from './listeningHistoryService'
import { resolveListeningUserId } from './listeningHistory'
import { normalizeGenreToken } from '../utils/genreMatch'

export const TASTE_PROFILE_CACHE_TTL_MS = 15 * 60 * 1000
export const SKIP_PENALTY_TTL_MS = 7 * 86_400_000
export const SKIP_RATIO = 0.25
export const SKIP_MAX_SECONDS = 20
export const COMPLETION_ENGAGEMENT_BONUS = 2

const BROAD_ONBOARDING_GENRES = new Set(
  ['pop', 'hip-hop / rap', 'hip hop / rap', 'hip-hop', 'hip hop', 'trap'].map(
    (g) => normalizeGenreToken(g),
  ),
)

/** Com ≥5 interações reais, gêneros amplos do onboarding ≤ 15% das sugestões. */
export const COLD_START_REAL_INTERACTIONS = 5
export const BROAD_GENRE_CAP_RATIO = 0.15

const SKIP_PENALTIES_KEY_PREFIX = 'azuri_skip_penalties_'
const TASTE_CACHE_KEY_PREFIX = 'azuri_taste_profile_cache_'

const WEIGHT = {
  listen72h: 3.0,
  listen7d: 2.0,
  listen30d: 1.0,
  listenOlder: 0.35,
  liked: 5,
  playlist: 4,
  followed: 6,
  reaction: 3,
  completion: COMPLETION_ENGAGEMENT_BONUS,
  coArtistFactor: 0.55,
} as const

export type WeightedTasteArtist = TasteArtist & {
  reasons: string[]
}

export type WeightedTasteTrack = {
  trackId: string
  title: string
  artist: string
  artistKey: string
  score: number
  coverUrl: string
  playedAt: number
  skipPenalized: boolean
}

export type WeightedTasteProfile = TasteProfile & {
  topTracks: WeightedTasteTrack[]
  realInteractionCount: number
  /** true quando há histórico real suficiente para limitar gêneros amplos. */
  suppressBroadOnboarding: boolean
  styleChips: string[]
  recent24hTrackIds: Set<string>
  skipPenalizedTrackIds: Set<string>
  computedAt: number
}

export type RelatedArtistSuggestion = {
  id: string
  name: string
  imageUrl: string
  genreTag: string
  score: number
  seedArtistName?: string
}

type SkipPenaltyStore = Record<string, number>

type TasteCachePayload = {
  savedAt: number
  userKey: string
  signature: string
  profile: SerializedTasteProfile
}

type SerializedTasteProfile = Omit<
  WeightedTasteProfile,
  'recentTrackIds' | 'playCounts' | 'recent24hTrackIds' | 'skipPenalizedTrackIds'
> & {
  recentTrackIds: string[]
  playCounts: Array<[string, number]>
  recent24hTrackIds: string[]
  skipPenalizedTrackIds: string[]
}

let memoryCache: {
  userKey: string
  signature: string
  savedAt: number
  profile: WeightedTasteProfile
} | null = null

function userKeyOf(userId: string | null): string {
  return userId ?? 'guest'
}

function skipPenaltiesKey(userId: string): string {
  return `${SKIP_PENALTIES_KEY_PREFIX}${userId}`
}

function tasteCacheStorageKey(userId: string): string {
  return `${TASTE_CACHE_KEY_PREFIX}${userId}`
}

function readSkipPenalties(userId: string, now = Date.now()): SkipPenaltyStore {
  try {
    const raw = localStorage.getItem(skipPenaltiesKey(userId))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as SkipPenaltyStore
    if (!parsed || typeof parsed !== 'object') return {}
    const fresh: SkipPenaltyStore = {}
    for (const [trackId, expiresAt] of Object.entries(parsed)) {
      if (typeof expiresAt === 'number' && expiresAt > now) {
        fresh[trackId] = expiresAt
      }
    }
    return fresh
  } catch {
    return {}
  }
}

function writeSkipPenalties(userId: string, store: SkipPenaltyStore) {
  try {
    localStorage.setItem(skipPenaltiesKey(userId), JSON.stringify(store))
  } catch {
    // ignore
  }
}

/** Penaliza faixa pulada cedo (<25% ou <20s) por 7 dias. */
export function noteSkipPenalty(
  trackId: string,
  opts?: { userId?: string | null; now?: number },
): void {
  const id = trackId?.trim()
  if (!id) return
  const userId = opts?.userId ?? resolveListeningUserId()
  if (!userId) return
  const now = opts?.now ?? Date.now()
  const store = readSkipPenalties(userId, now)
  store[id] = now + SKIP_PENALTY_TTL_MS
  writeSkipPenalties(userId, store)
  invalidateTasteProfileCache(userId)
}

export function isTrackSkipPenalized(
  trackId: string,
  userId?: string | null,
  now = Date.now(),
): boolean {
  const id = trackId?.trim()
  if (!id) return false
  const uid = userId ?? resolveListeningUserId()
  if (!uid) return false
  const expires = readSkipPenalties(uid, now)[id]
  return typeof expires === 'number' && expires > now
}

/**
 * Chamado ao trocar de faixa: se a anterior ficou abaixo do limiar de engajamento,
 * aplica skipPenalty (exceto se já concluiu ≥70%).
 */
export function noteTrackEngagementEnd(input: {
  trackId: string
  listenedSeconds: number
  durationSec: number
  completed?: boolean
  userId?: string | null
}): void {
  if (input.completed) return
  const duration = Number.isFinite(input.durationSec) ? input.durationSec : 0
  const listened = Math.max(0, input.listenedSeconds)
  const earlyByTime = listened < SKIP_MAX_SECONDS
  const earlyByRatio =
    duration > 0 ? listened / duration < SKIP_RATIO : earlyByTime
  if (earlyByTime || earlyByRatio) {
    noteSkipPenalty(input.trackId, { userId: input.userId })
  }
}

function listenTimeWeight(ageMs: number): number {
  const hours = ageMs / 3_600_000
  if (hours <= 72) return WEIGHT.listen72h
  if (hours <= 7 * 24) return WEIGHT.listen7d
  if (hours <= 30 * 24) return WEIGHT.listen30d
  return WEIGHT.listenOlder
}

/** Extrai nomes de co-artistas de créditos / títulos. */
export function extractCoArtistsFromText(
  ...texts: Array<string | null | undefined>
): string[] {
  const found = new Map<string, string>()
  for (const raw of texts) {
    if (!raw?.trim()) continue
    const parsed = parseArtistCredits(raw)
    const names = [parsed.primary, ...parsed.features].filter(Boolean)
    // Também "A, B" / "A x B" soltos no título
    for (const part of raw.split(/\s*(?:,|&| x | X |\+|\/)\s*/)) {
      const cleaned = sanitizeArtistDisplayName(part) || part.trim()
      if (cleaned.length >= 2) names.push(cleaned)
    }
    for (const name of names) {
      const display = sanitizeArtistDisplayName(name) || name.trim()
      const key = normalizeArtistKey(display)
      if (!key || key.length < 2) continue
      if (!found.has(key)) found.set(key, display)
    }
  }
  return [...found.values()]
}

function loadAllReactionTrackIds(userId: string | null): Set<string> {
  const ids = new Set<string>()
  if (!userId || typeof localStorage === 'undefined') return ids
  try {
    const raw = localStorage.getItem('azuri-music-reaction-pins')
    if (!raw) return ids
    const store = JSON.parse(raw) as Record<string, Array<{ userId?: string; trackId?: string }>>
    for (const [trackKey, list] of Object.entries(store)) {
      if (!Array.isArray(list)) continue
      const mine = list.some((r) => r?.userId === userId)
      if (mine) ids.add(trackKey)
    }
  } catch {
    // ignore
  }
  return ids
}

function serializeProfile(profile: WeightedTasteProfile): SerializedTasteProfile {
  return {
    ...profile,
    recentTrackIds: [...profile.recentTrackIds],
    playCounts: [...profile.playCounts.entries()],
    recent24hTrackIds: [...profile.recent24hTrackIds],
    skipPenalizedTrackIds: [...profile.skipPenalizedTrackIds],
  }
}

function deserializeProfile(raw: SerializedTasteProfile): WeightedTasteProfile {
  return {
    ...raw,
    recentTrackIds: new Set(raw.recentTrackIds),
    playCounts: new Map(raw.playCounts),
    recent24hTrackIds: new Set(raw.recent24hTrackIds),
    skipPenalizedTrackIds: new Set(raw.skipPenalizedTrackIds),
  }
}

export function invalidateTasteProfileCache(userId?: string | null): void {
  memoryCache = null
  const uid = userId ?? resolveListeningUserId()
  if (!uid) return
  try {
    localStorage.removeItem(tasteCacheStorageKey(uid))
  } catch {
    // ignore
  }
}

function writePersistedCache(
  userId: string,
  signature: string,
  profile: WeightedTasteProfile,
) {
  try {
    const payload: TasteCachePayload = {
      savedAt: Date.now(),
      userKey: userId,
      signature,
      profile: serializeProfile(profile),
    }
    localStorage.setItem(tasteCacheStorageKey(userId), JSON.stringify(payload))
  } catch {
    // ignore
  }
}

type ArtistAcc = WeightedTasteArtist & {
  listenScore: number
  likeScore: number
  followScore: number
  playlistScore: number
  reactionScore: number
  completionScore: number
}

function buildWeightedTasteProfile({
  userId,
  favoriteGenres = [],
  now = Date.now(),
}: {
  userId: string | null
  favoriteGenres?: string[]
  now?: number
}): WeightedTasteProfile {
  const entries = userId ? getListeningEntries(userId) : []
  const liked = userId ? getLikedTracks() : []
  const followed = userId ? getFollowingArtists() : []
  const playlists = userId ? getPlaylists(userId) : []
  const reactionTrackIds = loadAllReactionTrackIds(userId)
  const skipStore = userId ? readSkipPenalties(userId, now) : {}
  const favorites = favoriteGenres.map((g) => g.trim()).filter(Boolean)

  const artists = new Map<string, ArtistAcc>()
  const genres = new Map<string, TasteGenre>()
  const tracks = new Map<string, WeightedTasteTrack>()
  const recentTrackIds = new Set<string>()
  const recent24hTrackIds = new Set<string>()
  const playCounts = new Map<string, number>()
  const skipPenalizedTrackIds = new Set(
    Object.keys(skipStore).filter((id) => (skipStore[id] ?? 0) > now),
  )

  const touchArtist = (
    rawName: string,
    artistId: string | undefined,
    meta: {
      coverUrl?: string
      genre?: string
      playedAt?: number
      reason?: string
    },
  ): ArtistAcc | null => {
    const name = sanitizeArtistDisplayName(rawName) || rawName.trim()
    const key = normalizeArtistKey(name)
    if (!key) return null
    let acc = artists.get(key)
    if (!acc) {
      acc = {
        key,
        artistId: artistId?.trim() || `name:${key}`,
        name,
        score: 0,
        coverUrl: meta.coverUrl ?? '',
        genre: meta.genre ?? '',
        listenCount: 0,
        lastPlayedAt: meta.playedAt ?? 0,
        primarySource: 'listen',
        reasons: [],
        listenScore: 0,
        likeScore: 0,
        followScore: 0,
        playlistScore: 0,
        reactionScore: 0,
        completionScore: 0,
      }
      artists.set(key, acc)
    }
    if (artistId && !artistId.startsWith('name:') && acc.artistId.startsWith('name:')) {
      acc.artistId = artistId
    }
    if (meta.coverUrl && !acc.coverUrl) acc.coverUrl = meta.coverUrl
    if (meta.genre && !acc.genre) acc.genre = meta.genre
    if (meta.playedAt) acc.lastPlayedAt = Math.max(acc.lastPlayedAt, meta.playedAt)
    if (meta.reason && !acc.reasons.includes(meta.reason)) {
      acc.reasons.push(meta.reason)
    }
    return acc
  }

  const addGenre = (raw: string, points: number) => {
    const label = raw?.trim()
    if (!label || !(points > 0)) return
    const key = normalizeGenreToken(label)
    if (!key) return
    const current = genres.get(key)
    if (current) current.score += points
    else genres.set(key, { key, genre: label, score: points })
  }

  // ── Histórico ponderado + co-artistas ────────────────────────────────────
  for (const entry of entries) {
    const age = now - entry.playedAt
    const timeW = listenTimeWeight(age)
    const completionBoost =
      entry.completedCount > 0 ? WEIGHT.completion * Math.min(entry.completedCount, 3) : 0
    const skipMul = skipPenalizedTrackIds.has(entry.trackId) ? 0.15 : 1
    const factor = entry.weight * timeW * skipMul

    playCounts.set(entry.trackId, entry.playCount)
    if (age <= 14 * 86_400_000) recentTrackIds.add(entry.trackId)
    if (age <= 86_400_000) recent24hTrackIds.add(entry.trackId)

    const primary = touchArtist(entry.artist, entry.artistId, {
      coverUrl: entry.coverUrl,
      genre: entry.genre,
      playedAt: entry.playedAt,
      reason: 'Baseado no seu histórico recente',
    })
    if (primary) {
      primary.listenScore += factor
      primary.completionScore += completionBoost
      primary.listenCount += entry.playCount
    }

    const creditNames = extractCoArtistsFromText(
      entry.artist,
      entry.title,
      ...(entry.artists?.map((a) => a.name) ?? []),
    )
    for (const coName of creditNames) {
      const coKey = normalizeArtistKey(coName)
      if (!coKey || (primary && coKey === primary.key)) continue
      const co = touchArtist(coName, undefined, {
        playedAt: entry.playedAt,
        reason: `Colabora com ${primary?.name ?? entry.artist}`,
      })
      if (co) co.listenScore += factor * WEIGHT.coArtistFactor
    }

    if (entry.genre) addGenre(entry.genre, factor * 0.35)

    const existingTrack = tracks.get(entry.trackId)
    const trackScore = factor + completionBoost
    if (!existingTrack || trackScore > existingTrack.score) {
      tracks.set(entry.trackId, {
        trackId: entry.trackId,
        title: entry.title,
        artist: entry.artist,
        artistKey: normalizeArtistKey(entry.artist),
        score: trackScore,
        coverUrl: entry.coverUrl,
        playedAt: entry.playedAt,
        skipPenalized: skipPenalizedTrackIds.has(entry.trackId),
      })
    }
  }

  // ── Curtidas (+5) + co-artistas ──────────────────────────────────────────
  for (const track of liked) {
    const first = track.artists?.[0]
    if (!first?.name) continue
    const credits = parseArtistCredits(first.name)
    const primaryName = credits.primary || first.name
    const acc = touchArtist(primaryName, first.id, {
      coverUrl: track.album?.images?.[0]?.url,
      reason: 'Porque você curtiu',
    })
    if (acc) acc.likeScore += WEIGHT.liked

    const allNames = extractCoArtistsFromText(
      track.name,
      ...(track.artists?.map((a) => a.name) ?? []),
    )
    for (const coName of allNames) {
      const coKey = normalizeArtistKey(coName)
      if (!coKey || coKey === normalizeArtistKey(primaryName)) continue
      const co = touchArtist(coName, undefined, {
        reason: `Colabora com ${sanitizeArtistDisplayName(primaryName) || primaryName}`,
      })
      if (co) co.likeScore += WEIGHT.liked * WEIGHT.coArtistFactor
    }

    const trackId = track.id
    const prev = tracks.get(trackId)
    tracks.set(trackId, {
      trackId,
      title: track.name,
      artist: primaryName,
      artistKey: normalizeArtistKey(primaryName),
      score: (prev?.score ?? 0) + WEIGHT.liked,
      coverUrl: track.album?.images?.[0]?.url ?? prev?.coverUrl ?? '',
      playedAt: track.likedAt ?? prev?.playedAt ?? now,
      skipPenalized: skipPenalizedTrackIds.has(trackId),
    })
  }

  // ── Playlists (+4 por faixa salva) ───────────────────────────────────────
  for (const playlist of playlists) {
    for (const track of playlist.tracks ?? []) {
      const first = track.artists?.[0]
      if (!first?.name) continue
      const primaryName =
        parseArtistCredits(first.name).primary || first.name
      const acc = touchArtist(primaryName, first.id, {
        coverUrl: track.album?.images?.[0]?.url,
        reason: 'Salva nas suas playlists',
      })
      if (acc) acc.playlistScore += WEIGHT.playlist

      for (const coName of extractCoArtistsFromText(
        track.name,
        ...(track.artists?.map((a) => a.name) ?? []),
      )) {
        const coKey = normalizeArtistKey(coName)
        if (!coKey || coKey === normalizeArtistKey(primaryName)) continue
        const co = touchArtist(coName, undefined, {
          reason: `Colabora com ${sanitizeArtistDisplayName(primaryName) || primaryName}`,
        })
        if (co) co.playlistScore += WEIGHT.playlist * WEIGHT.coArtistFactor
      }
    }
  }

  // ── Seguidos (+6) ────────────────────────────────────────────────────────
  for (const artist of followed) {
    const acc = touchArtist(artist.name, artist.id, {
      coverUrl: artist.imageUrl,
      genre: artist.genres?.[0],
      reason: 'Artista que você segue',
    })
    if (acc) acc.followScore += WEIGHT.followed
    for (const genre of artist.genres ?? []) addGenre(genre, 1.2)
  }

  // ── Reações emoji (+3) ───────────────────────────────────────────────────
  for (const trackId of reactionTrackIds) {
    const entry =
      entries.find((e) => e.trackId === trackId) ||
      liked.find((t) => t.id === trackId)
    if (!entry) continue
    const artistName =
      'artist' in entry
        ? (entry as ListeningEntry).artist
        : entry.artists?.[0]?.name
    if (!artistName) continue
    const acc = touchArtist(artistName, undefined, {
      reason: 'Reação na faixa',
    })
    if (acc) acc.reactionScore += WEIGHT.reaction
  }

  // Gêneros favoritos (onboarding) — peso reduzido se já há histórico real
  const realInteractionCount =
    entries.length + liked.length + playlists.reduce((n, p) => n + (p.tracks?.length ?? 0), 0)
  const suppressBroadOnboarding =
    realInteractionCount >= COLD_START_REAL_INTERACTIONS

  favorites.forEach((genre, index) => {
    const broad = BROAD_ONBOARDING_GENRES.has(normalizeGenreToken(genre))
    const base = Math.max(1.5, 5 - index * 0.6)
    const points = suppressBroadOnboarding && broad ? base * BROAD_GENRE_CAP_RATIO : base
    addGenre(genre, points)
  })

  const topArtists: WeightedTasteArtist[] = [...artists.values()]
    .map((acc) => {
      const score =
        acc.listenScore +
        acc.likeScore +
        acc.followScore +
        acc.playlistScore +
        acc.reactionScore +
        acc.completionScore
      const primarySource: TasteArtist['primarySource'] =
        acc.listenScore >= acc.likeScore &&
        acc.listenScore >= acc.followScore &&
        acc.listenScore >= acc.playlistScore
          ? 'listen'
          : acc.followScore >= acc.likeScore &&
              acc.followScore >= acc.playlistScore
            ? 'follow'
            : acc.likeScore >= acc.playlistScore
              ? 'like'
              : 'listen'
      return {
        key: acc.key,
        artistId: acc.artistId,
        name: acc.name,
        score,
        coverUrl: acc.coverUrl,
        genre: acc.genre,
        listenCount: acc.listenCount,
        lastPlayedAt: acc.lastPlayedAt,
        primarySource,
        reasons: acc.reasons.slice(0, 3),
      }
    })
    .filter((a) => a.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.lastPlayedAt - a.lastPlayedAt ||
        b.listenCount - a.listenCount,
    )
    .slice(0, 16)

  let topGenres = [...genres.values()].sort((a, b) => b.score - a.score)

  if (suppressBroadOnboarding) {
    const total = topGenres.reduce((s, g) => s + g.score, 0) || 1
    let broadScore = 0
    topGenres = topGenres.map((g) => {
      const broad = BROAD_ONBOARDING_GENRES.has(g.key)
      if (!broad) return g
      const capped = Math.min(g.score, total * BROAD_GENRE_CAP_RATIO)
      broadScore += capped
      return { ...g, score: capped }
    })
    // Se só restaram gêneros amplos, mantém mas já capados
    void broadScore
    topGenres.sort((a, b) => b.score - a.score)
  }

  topGenres = topGenres.slice(0, 10)

  const topTracks = [...tracks.values()]
    .filter((t) => !t.skipPenalized)
    .sort((a, b) => b.score - a.score || b.playedAt - a.playedAt)
    .slice(0, 40)

  const styleChips = uniqueStyleChips([
    ...topArtists.slice(0, 5).map((a) => a.name),
    ...topGenres.slice(0, 6).map((g) => g.genre),
    ...favorites,
  ])

  const hasListeningHistory = entries.length > 0
  const isColdStart =
    !hasListeningHistory && liked.length === 0 && followed.length === 0

  const signature = [
    userId ?? 'guest',
    topArtists.slice(0, 3).map((a) => a.key).join(','),
    topGenres.slice(0, 3).map((g) => g.key).join(','),
    favorites.map((g) => normalizeGenreToken(g)).join(','),
    String(skipPenalizedTrackIds.size),
    isColdStart ? 'cold' : suppressBroadOnboarding ? 'warm+' : 'warm',
  ].join('|')

  return {
    userId,
    topArtists,
    topGenres,
    hasListeningHistory,
    isColdStart,
    recentTrackIds,
    playCounts,
    signature,
    topTracks,
    realInteractionCount,
    suppressBroadOnboarding,
    styleChips,
    recent24hTrackIds,
    skipPenalizedTrackIds,
    computedAt: now,
  }
}

function uniqueStyleChips(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const label = raw?.trim()
    if (!label) continue
    const key = normalizeGenreToken(label) || normalizeArtistKey(label)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(label)
    if (out.length >= 10) break
  }
  return out
}

/**
 * Perfil ponderado com cache 15 min (memória + localStorage).
 * Use `forceRefresh` / `invalidateTasteProfileCache` após curtir, seguir, etc.
 */
export function getWeightedTasteProfile({
  userId,
  favoriteGenres = [],
  now = Date.now(),
  forceRefresh = false,
}: {
  userId: string | null
  favoriteGenres?: string[]
  now?: number
  forceRefresh?: boolean
}): WeightedTasteProfile {
  const key = userKeyOf(userId)

  // Invalidação explícita zera o cache; TTL 15 min evita rebuild ao trocar de aba
  if (!forceRefresh) {
    if (
      memoryCache &&
      memoryCache.userKey === key &&
      now - memoryCache.savedAt <= TASTE_PROFILE_CACHE_TTL_MS
    ) {
      return memoryCache.profile
    }
    if (userId) {
      try {
        const raw = localStorage.getItem(tasteCacheStorageKey(userId))
        if (raw) {
          const parsed = JSON.parse(raw) as TasteCachePayload
          if (
            parsed?.profile &&
            parsed.userKey === userId &&
            now - parsed.savedAt <= TASTE_PROFILE_CACHE_TTL_MS
          ) {
            const profile = deserializeProfile(parsed.profile)
            memoryCache = {
              userKey: key,
              signature: profile.signature,
              savedAt: parsed.savedAt,
              profile,
            }
            return profile
          }
        }
      } catch {
        // ignore
      }
    }
  }

  const profile = buildWeightedTasteProfile({ userId, favoriteGenres, now })
  memoryCache = {
    userKey: key,
    signature: profile.signature,
    savedAt: now,
    profile,
  }
  if (userId) writePersistedCache(userId, profile.signature, profile)
  return profile
}

/** Compatível com TasteProfile legado usado pela Home. */
export function getTasteProfileAsLegacy(
  opts: Parameters<typeof getWeightedTasteProfile>[0],
): TasteProfile {
  const weighted = getWeightedTasteProfile(opts)
  return {
    userId: weighted.userId,
    topArtists: weighted.topArtists,
    topGenres: weighted.topGenres,
    hasListeningHistory: weighted.hasListeningHistory,
    isColdStart: weighted.isColdStart,
    recentTrackIds: weighted.recentTrackIds,
    playCounts: weighted.playCounts,
    signature: weighted.signature,
  }
}

type RelatedApiArtist = {
  name: string
  avatarUrl: string | null
  reason: string
  score: number
}

type RelatedApiPayload = {
  seedArtist: string
  relatedArtists: RelatedApiArtist[]
  sampleTracks: Array<{
    id: string
    title: string
    artist: string
    coverUrl: string | null
  }>
}

async function fetchRelatedForArtist(
  artist: string,
  limit = 8,
): Promise<RelatedApiPayload | null> {
  const name = artist.trim()
  if (!name) return null
  try {
    const res = await fetchWithColdStartRetry(
      streamApiUrl(
        `/api/recommendations/related?artist=${encodeURIComponent(name)}&limit=${limit}`,
      ),
    )
    if (!res.ok) return null
    return (await res.json()) as RelatedApiPayload
  } catch {
    return null
  }
}

function friendlyRelatedReason(
  raw: string,
  seedName: string,
): string {
  const lower = raw.toLowerCase()
  if (lower.includes('colabor')) return `Colabora com ${seedName}`
  if (lower.includes('deezer') || lower.includes('semelhante')) {
    return `Semelhante a ${seedName}`
  }
  if (lower.includes('gemini') || lower.includes('cena')) {
    return `Semelhante a ${seedName}`
  }
  if (lower.includes('histórico')) return 'Baseado no seu histórico recente'
  return raw.trim() || `Semelhante a ${seedName}`
}

/**
 * Até 5 sugestões para a sidebar: ≥4 dos related/colaboradores dos top-3
 * de afinidade; no máx. 1 slot de descoberta ampla (genreTag genérico).
 */
export async function fetchRelatedSuggestedArtists({
  taste,
  limit = 5,
  broadFallbacks = [],
}: {
  taste: WeightedTasteProfile
  limit?: number
  broadFallbacks?: RelatedArtistSuggestion[]
}): Promise<RelatedArtistSuggestion[]> {
  const followed = new Set<string>()
  for (const artist of getFollowingArtists()) {
    if (artist.id) followed.add(artist.id)
    const key = normalizeArtistKey(artist.name)
    if (key) followed.add(key)
  }
  for (const artist of taste.topArtists.slice(0, 5)) followed.add(artist.key)

  const seeds = taste.topArtists.slice(0, 3)
  const relatedBlocks = await Promise.all(
    seeds.map(async (seed) => ({
      seed,
      payload: await fetchRelatedForArtist(seed.name, 8),
    })),
  )

  const ranked: RelatedArtistSuggestion[] = []
  const seen = new Set<string>()

  const push = (item: RelatedArtistSuggestion, allowBroad: boolean) => {
    const key = normalizeArtistKey(item.name)
    if (!key || seen.has(key) || followed.has(key) || followed.has(item.id)) {
      return false
    }
    if (!allowBroad && item.genreTag.toLowerCase().includes('descoberta ampla')) {
      return false
    }
    seen.add(key)
    if (item.id) seen.add(item.id)
    ranked.push(item)
    return true
  }

  // Colaboradores / related ordenados por score
  const candidates: RelatedArtistSuggestion[] = []
  for (const block of relatedBlocks) {
    for (const related of block.payload?.relatedArtists ?? []) {
      const name = sanitizeArtistDisplayName(related.name) || related.name
      const key = normalizeArtistKey(name)
      if (!key) continue
      candidates.push({
        id: `name:${key}`,
        name,
        imageUrl: related.avatarUrl?.trim() || '',
        genreTag: friendlyRelatedReason(related.reason, block.seed.name),
        score: related.score + block.seed.score * 0.01,
        seedArtistName: block.seed.name,
      })
    }
  }
  candidates.sort((a, b) => b.score - a.score)

  const maxFocused = Math.max(0, limit - 1)
  for (const candidate of candidates) {
    if (ranked.length >= maxFocused) break
    push(candidate, false)
  }

  // Preenche restantes com focused antes do slot amplo
  for (const candidate of candidates) {
    if (ranked.length >= limit) break
    if (ranked.length >= maxFocused) break
    push(candidate, false)
  }

  // No máximo 1 descoberta ampla
  if (ranked.length < limit) {
    for (const broad of broadFallbacks) {
      if (ranked.length >= limit) break
      push(
        {
          ...broad,
          genreTag: broad.genreTag || 'Descoberta ampla',
        },
        true,
      )
      break
    }
  }

  // Se ainda faltam slots, libera mais related (ainda focused)
  for (const candidate of candidates) {
    if (ranked.length >= limit) break
    push(candidate, false)
  }

  return ranked.slice(0, limit)
}

/** Atalhos: no máx. `maxPerArtist` faixas do mesmo artista. */
export function artistCapKeyFromSubtitle(subtitle: string): string {
  const primary =
    parseArtistCredits(subtitle).primary || subtitle.split(',')[0] || subtitle
  return normalizeArtistKey(primary)
}
