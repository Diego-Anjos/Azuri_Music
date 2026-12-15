import type { PlayerTrack } from '../store/usePlayerStore'
import { matchesUserGenres, normalizeGenreToken } from '../utils/genreMatch'
import {
  clearSessionArtistHits,
  noteSessionArtistPlay,
  normalizeArtistKey,
  parseArtistCredits,
  sanitizeArtistDisplayName,
} from './artistAffinity'
import {
  LIBRARY_UPDATED_EVENT,
  getFollowingArtists,
  getLikedTracks,
} from './libraryStorage'
import {
  LISTENING_HISTORY_UPDATED_EVENT,
  getListeningHistoryForUser,
  recordListeningPlay,
  resolveListeningUserId,
} from './listeningHistory'

/** Import dinâmico evita ciclo tasteProfile ↔ listeningHistoryService. */
function bumpTasteProfileCache(userId?: string | null) {
  void import('./tasteProfile').then((mod) => {
    mod.invalidateTasteProfileCache(userId)
  })
}

function reportTrackEngagementEnd(input: {
  trackId: string
  listenedSeconds: number
  durationSec: number
  completed?: boolean
  userId?: string | null
}) {
  void import('./tasteProfile').then((mod) => {
    mod.noteTrackEngagementEnd(input)
  })
}

export const LISTENING_ENTRIES_KEY_PREFIX = 'azuri_listening_entries_'
export const TASTE_UPDATED_EVENT = 'azuri-taste-updated'
const TRACK_GENRE_HINTS_KEY = 'azuri_track_genre_hints'

/** Tempo mínimo de escuta real para contar como reprodução. */
export const QUALIFIED_LISTEN_SECONDS = 15
/** Fração da faixa que dá o bônus de "ouviu quase inteira". */
export const COMPLETION_RATIO = 0.7

const ENTRIES_MAX = 250
const GENRE_HINTS_MAX = 600
const RECENT_WINDOW_MS = 14 * 86_400_000

const BASE_LISTEN_WEIGHT = 1
const COMPLETION_BONUS = 0.75
const REPEAT_BONUS = 0.5

/** Pesos do ranking de afinidade (ver computeTasteProfile). */
const SCORE = {
  listenArtist: 3,
  listenFeature: 0.4,
  listenGenre: 2,
  likedArtist: 4,
  followedArtist: 8,
  followedGenre: 2,
  favoriteGenreTop: 6,
  favoriteGenreStep: 0.75,
  favoriteGenreMin: 2,
  listenHalfLifeDays: 21,
  likeHalfLifeDays: 90,
  likeDecayFloor: 0.35,
  listenDecayFloor: 0.15,
} as const

export type ListeningEntry = {
  trackId: string
  title: string
  /** Artista principal (exibição). */
  artist: string
  /** ID Spotify do artista principal ou `name:<chave>`. */
  artistId: string
  artists: Array<{ id?: string; name: string }>
  genre: string
  coverUrl: string
  durationMs?: number
  album?: PlayerTrack['album']
  /** Faixas do Azuri Studio tocam por URL direta. */
  audioUrl?: string
  playedAt: number
  firstPlayedAt: number
  playCount: number
  completedCount: number
  /** Peso acumulado: 1 por escuta + bônus de conclusão e repetição. */
  weight: number
}

export type TasteArtist = {
  key: string
  artistId: string
  name: string
  score: number
  coverUrl: string
  genre: string
  listenCount: number
  lastPlayedAt: number
  /** Fonte mais forte do sinal — define o título da prateleira. */
  primarySource: 'listen' | 'like' | 'follow'
}

export type TasteGenre = {
  key: string
  genre: string
  score: number
}

export type TasteProfile = {
  userId: string | null
  topArtists: TasteArtist[]
  topGenres: TasteGenre[]
  hasListeningHistory: boolean
  /** Sem escutas, curtidas nem artistas seguidos. */
  isColdStart: boolean
  /** Faixas tocadas nos últimos 14 dias (para priorizar novidade). */
  recentTrackIds: Set<string>
  playCounts: Map<string, number>
  /** Muda só quando o ranking relevante muda — chave do cache da Home. */
  signature: string
}

type ListenSession = {
  key: string
  trackId: string
  seconds: number
  durationSec: number
  qualified: boolean
  completed: boolean
}

let activeSession: ListenSession | null = null

function finalizeActiveSession(userId: string | null) {
  if (!activeSession) return
  reportTrackEngagementEnd({
    trackId: activeSession.trackId,
    listenedSeconds: activeSession.seconds,
    durationSec: activeSession.durationSec,
    completed: activeSession.completed,
    userId,
  })
}

function entriesKey(userId: string): string {
  return `${LISTENING_ENTRIES_KEY_PREFIX}${userId}`
}

function emitTasteUpdated(userId: string) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent(TASTE_UPDATED_EVENT, { detail: { userId } }),
  )
}

function isEntry(value: unknown): value is ListeningEntry {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ListeningEntry>
  return (
    typeof item.trackId === 'string' &&
    typeof item.title === 'string' &&
    typeof item.playedAt === 'number' &&
    typeof item.weight === 'number'
  )
}

function readEntries(userId: string): ListeningEntry[] {
  try {
    const raw = localStorage.getItem(entriesKey(userId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isEntry)
  } catch {
    return []
  }
}

function writeEntries(userId: string, entries: ListeningEntry[]) {
  const sorted = [...entries]
    .sort((a, b) => b.playedAt - a.playedAt)
    .slice(0, ENTRIES_MAX)
  try {
    localStorage.setItem(entriesKey(userId), JSON.stringify(sorted))
  } catch {
    // quota — mantém o resto do app funcionando
  }
}

function readGenreHints(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(TRACK_GENRE_HINTS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, string>)
      : {}
  } catch {
    return {}
  }
}

/**
 * Faixas do Spotify não trazem gênero: guarda o gênero da prateleira/mix/
 * lançamento de onde a faixa veio para atribuí-lo quando ela for ouvida.
 */
export function rememberTrackGenres(
  tracks: Array<{ id?: string }>,
  genre: string,
): void {
  const label = genre?.trim()
  if (!label || tracks.length === 0) return
  const hints = readGenreHints()
  for (const track of tracks) {
    if (track?.id && !hints[track.id]) hints[track.id] = label
  }
  const keys = Object.keys(hints)
  const trimmed =
    keys.length > GENRE_HINTS_MAX
      ? Object.fromEntries(
          keys.slice(keys.length - GENRE_HINTS_MAX).map((k) => [k, hints[k]]),
        )
      : hints
  try {
    sessionStorage.setItem(TRACK_GENRE_HINTS_KEY, JSON.stringify(trimmed))
  } catch {
    // ignore
  }
}

function primaryArtistOf(track: PlayerTrack): { id: string; name: string } {
  const first = track.artists?.[0]
  const parsed = parseArtistCredits(first?.name ?? '')
  const name =
    sanitizeArtistDisplayName(parsed.primary || first?.name || '') ||
    'Artista desconhecido'
  const id = first?.id?.trim() || `name:${normalizeArtistKey(name)}`
  return { id, name }
}

function recordQualifiedListen(userId: string, track: PlayerTrack, genre: string) {
  const now = Date.now()
  const entries = readEntries(userId)
  const index = entries.findIndex((entry) => entry.trackId === track.id)
  const artist = primaryArtistOf(track)
  const coverUrl = track.album?.images?.[0]?.url ?? ''

  if (index >= 0) {
    const existing = entries[index]
    entries[index] = {
      ...existing,
      title: track.name || existing.title,
      artist: artist.name,
      artistId: artist.id.startsWith('name:') ? existing.artistId : artist.id,
      artists: track.artists?.length ? track.artists : existing.artists,
      genre: genre || existing.genre,
      coverUrl: coverUrl || existing.coverUrl,
      durationMs: track.duration_ms ?? existing.durationMs,
      album: track.album ?? existing.album,
      audioUrl: track.audioUrl ?? existing.audioUrl,
      playedAt: now,
      playCount: existing.playCount + 1,
      weight: existing.weight + BASE_LISTEN_WEIGHT + REPEAT_BONUS,
    }
  } else {
    entries.push({
      trackId: track.id,
      title: track.name,
      artist: artist.name,
      artistId: artist.id,
      artists: track.artists ?? [{ name: artist.name }],
      genre,
      coverUrl,
      durationMs: track.duration_ms,
      album: track.album ?? null,
      audioUrl: track.audioUrl,
      playedAt: now,
      firstPlayedAt: now,
      playCount: 1,
      completedCount: 0,
      weight: BASE_LISTEN_WEIGHT,
    })
  }
  writeEntries(userId, entries)

  // Espelho remoto (Appwrite listening_history) + bônus de sessão do ranking
  const artistNames =
    track.artists?.map((a) => a.name).filter(Boolean).join(', ') || artist.name
  try {
    recordListeningPlay({
      id: track.id,
      type: 'track',
      title: track.name,
      subtitle: artistNames,
      coverUrl,
      genre,
      artists: track.artists,
      album: track.album,
      duration_ms: track.duration_ms,
    })
  } catch {
    // remoto é best-effort
  }
  noteSessionArtistPlay(artistNames)
  bumpTasteProfileCache(userId)
  emitTasteUpdated(userId)
}

function recordCompletion(userId: string, trackId: string) {
  const entries = readEntries(userId)
  const index = entries.findIndex((entry) => entry.trackId === trackId)
  if (index < 0) return
  entries[index] = {
    ...entries[index],
    completedCount: entries[index].completedCount + 1,
    weight: entries[index].weight + COMPLETION_BONUS,
  }
  writeEntries(userId, entries)
  bumpTasteProfileCache(userId)
  emitTasteUpdated(userId)
}

/**
 * Chamado a cada segundo de reprodução real. `sessionKey` muda a cada nova
 * reprodução (playRequestId), então repetir a faixa conta como nova escuta.
 */
export function noteListeningTick(
  track: PlayerTrack,
  sessionKey: string | number,
  seconds: number,
  durationSec: number,
  genreOverride?: string,
): void {
  if (!track?.id || !(seconds > 0)) return
  const userId = resolveListeningUserId()
  if (!userId) return

  const key = `${track.id}:${sessionKey}`
  const totalSec =
    Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : (track.duration_ms ?? 0) / 1000

  if (!activeSession || activeSession.key !== key) {
    finalizeActiveSession(userId)
    activeSession = {
      key,
      trackId: track.id,
      seconds: 0,
      durationSec: totalSec,
      qualified: false,
      completed: false,
    }
  }
  const session = activeSession
  session.seconds += seconds
  if (totalSec > 0) session.durationSec = totalSec

  if (!session.qualified && session.seconds >= QUALIFIED_LISTEN_SECONDS) {
    session.qualified = true
    const genre = genreOverride?.trim() || readGenreHints()[track.id] || ''
    recordQualifiedListen(userId, track, genre)
  }

  if (
    session.qualified &&
    !session.completed &&
    session.durationSec > 0 &&
    session.seconds >= session.durationSec * COMPLETION_RATIO
  ) {
    session.completed = true
    recordCompletion(userId, track.id)
  }
}

/**
 * Escutas locais + histórico remoto (Appwrite) ainda não presente localmente,
 * para que outro dispositivo já chegue com o gosto do usuário.
 */
export function getListeningEntries(userId?: string | null): ListeningEntry[] {
  const id = userId ?? resolveListeningUserId()
  if (!id) return []
  const local = readEntries(id)
  const known = new Set(local.map((entry) => entry.trackId))
  const remote: ListeningEntry[] = []
  for (const item of getListeningHistoryForUser(id)) {
    if (item.type !== 'track' || known.has(item.id)) continue
    const artists =
      item.artists && item.artists.length > 0
        ? item.artists
        : [{ name: item.subtitle || 'Artista' }]
    const primary = parseArtistCredits(artists[0]?.name ?? '').primary
    const name = sanitizeArtistDisplayName(primary || artists[0]?.name || '')
    remote.push({
      trackId: item.id,
      title: item.title,
      artist: name || 'Artista',
      artistId: artists[0]?.id || `name:${normalizeArtistKey(name)}`,
      artists,
      genre: item.genre,
      coverUrl: item.coverUrl,
      durationMs: item.duration_ms,
      album: item.album,
      playedAt: item.lastPlayedAt,
      firstPlayedAt: item.lastPlayedAt,
      playCount: item.playCount,
      completedCount: 0,
      weight: item.playCount,
    })
  }
  return [...local, ...remote].sort((a, b) => b.playedAt - a.playedAt)
}

function decay(ageMs: number, halfLifeDays: number, floor: number): number {
  const days = Math.max(0, ageMs) / 86_400_000
  return Math.max(floor, Math.pow(0.5, days / halfLifeDays))
}

/**
 * Ranking dinâmico de afinidade:
 * - escutas: peso × decaimento (meia-vida 21 dias) → artista principal e gênero;
 * - curtidas: +4 ao artista (meia-vida 90 dias, piso 35%);
 * - artistas seguidos: +8 ao artista e +2 a cada gênero dele;
 * - gêneros favoritos (perfil/cadastro): 6 para o 1º, −0,75 por posição (mín. 2).
 */
export function computeTasteProfile({
  userId,
  favoriteGenres = [],
  now = Date.now(),
}: {
  userId: string | null
  favoriteGenres?: string[]
  now?: number
}): TasteProfile {
  const entries = userId ? getListeningEntries(userId) : []
  const liked = userId ? getLikedTracks() : []
  const followed = userId ? getFollowingArtists() : []
  const favorites = favoriteGenres.map((g) => g.trim()).filter(Boolean)

  type ArtistAcc = TasteArtist & { listenScore: number; likeScore: number; followScore: number }
  const artists = new Map<string, ArtistAcc>()
  const genres = new Map<string, TasteGenre>()

  const touchArtist = (
    rawName: string,
    artistId: string | undefined,
    meta: { coverUrl?: string; genre?: string; playedAt?: number },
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
        listenScore: 0,
        likeScore: 0,
        followScore: 0,
      }
      artists.set(key, acc)
    }
    if (artistId && !artistId.startsWith('name:') && acc.artistId.startsWith('name:')) {
      acc.artistId = artistId
    }
    if (meta.coverUrl && !acc.coverUrl) acc.coverUrl = meta.coverUrl
    if (meta.genre && !acc.genre) acc.genre = meta.genre
    if (meta.playedAt) acc.lastPlayedAt = Math.max(acc.lastPlayedAt, meta.playedAt)
    return acc
  }

  /** Funde rótulos equivalentes no gênero favorito correspondente. */
  const canonicalGenre = (raw: string): { key: string; label: string } | null => {
    const label = raw?.trim()
    if (!label) return null
    const favorite = favorites.find((fav) => matchesUserGenres(label, [fav]))
    const display = favorite ?? label
    const key = normalizeGenreToken(display)
    return key ? { key, label: display } : null
  }

  const addGenre = (raw: string, points: number) => {
    const canonical = canonicalGenre(raw)
    if (!canonical || !(points > 0)) return
    const current = genres.get(canonical.key)
    if (current) current.score += points
    else genres.set(canonical.key, { key: canonical.key, genre: canonical.label, score: points })
  }

  const recentTrackIds = new Set<string>()
  const playCounts = new Map<string, number>()

  for (const entry of entries) {
    const age = now - entry.playedAt
    const factor = entry.weight * decay(age, SCORE.listenHalfLifeDays, SCORE.listenDecayFloor)
    playCounts.set(entry.trackId, entry.playCount)
    if (age <= RECENT_WINDOW_MS) recentTrackIds.add(entry.trackId)

    const primary = touchArtist(entry.artist, entry.artistId, {
      coverUrl: entry.coverUrl,
      genre: entry.genre,
      playedAt: entry.playedAt,
    })
    if (primary) {
      primary.listenScore += SCORE.listenArtist * factor
      primary.listenCount += entry.playCount
    }
    for (const feature of entry.artists.slice(1)) {
      const feat = touchArtist(feature.name, feature.id, { playedAt: entry.playedAt })
      if (feat) feat.listenScore += SCORE.listenFeature * factor
    }
    addGenre(entry.genre, SCORE.listenGenre * factor)
  }

  for (const track of liked) {
    const first = track.artists?.[0]
    if (!first?.name) continue
    const primaryName = parseArtistCredits(first.name).primary || first.name
    const acc = touchArtist(primaryName, first.id, {
      coverUrl: track.album?.images?.[0]?.url,
    })
    if (acc) {
      acc.likeScore +=
        SCORE.likedArtist *
        decay(now - (track.likedAt || now), SCORE.likeHalfLifeDays, SCORE.likeDecayFloor)
    }
  }

  for (const artist of followed) {
    const acc = touchArtist(artist.name, artist.id, {
      coverUrl: artist.imageUrl,
      genre: artist.genres?.[0],
    })
    if (acc) acc.followScore += SCORE.followedArtist
    for (const genre of artist.genres ?? []) addGenre(genre, SCORE.followedGenre)
  }

  favorites.forEach((genre, index) => {
    addGenre(
      genre,
      Math.max(
        SCORE.favoriteGenreMin,
        SCORE.favoriteGenreTop - index * SCORE.favoriteGenreStep,
      ),
    )
  })

  const topArtists: TasteArtist[] = [...artists.values()]
    .map((acc) => {
      const score = acc.listenScore + acc.likeScore + acc.followScore
      const primarySource: TasteArtist['primarySource'] =
        acc.listenScore >= acc.likeScore && acc.listenScore >= acc.followScore
          ? 'listen'
          : acc.followScore >= acc.likeScore
            ? 'follow'
            : 'like'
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
      }
    })
    .filter((artist) => artist.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.lastPlayedAt - a.lastPlayedAt ||
        b.listenCount - a.listenCount,
    )
    .slice(0, 12)

  const topGenres = [...genres.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)

  const hasListeningHistory = entries.length > 0
  const isColdStart = !hasListeningHistory && liked.length === 0 && followed.length === 0
  const signature = [
    userId ?? 'guest',
    topArtists.slice(0, 3).map((a) => a.key).join(','),
    topGenres.slice(0, 3).map((g) => g.key).join(','),
    favorites.map((g) => normalizeGenreToken(g)).join(','),
    isColdStart ? 'cold' : 'warm',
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
  }
}

/** Escuta, curtida, follow ou sync remoto — qualquer sinal que mexe no gosto. */
export function subscribeTasteSignals(
  listener: () => void,
  userId?: string | null,
): () => void {
  const onUserEvent = (event: Event) => {
    const detail = (event as CustomEvent<{ userId?: string }>).detail
    if (!userId || !detail?.userId || detail.userId === userId) listener()
  }
  window.addEventListener(TASTE_UPDATED_EVENT, onUserEvent)
  window.addEventListener(LISTENING_HISTORY_UPDATED_EVENT, onUserEvent)
  window.addEventListener(LIBRARY_UPDATED_EVENT, listener)
  return () => {
    window.removeEventListener(TASTE_UPDATED_EVENT, onUserEvent)
    window.removeEventListener(LISTENING_HISTORY_UPDATED_EVENT, onUserEvent)
    window.removeEventListener(LIBRARY_UPDATED_EVENT, listener)
  }
}

/** Logout: zera a sessão de escuta e os sinais voláteis do usuário anterior. */
export function resetListeningSession(): void {
  finalizeActiveSession(resolveListeningUserId())
  activeSession = null
  clearSessionArtistHits()
  bumpTasteProfileCache()
  try {
    sessionStorage.removeItem(TRACK_GENRE_HINTS_KEY)
  } catch {
    // ignore
  }
}
