import {
  incrementListenedSecondsRemote,
  inferListeningGenre,
  resolveListeningUserId,
  type ListeningHistoryItem,
} from './listeningHistory'

export const LISTENING_STATS_UPDATED_EVENT = 'azuri-listening-stats-updated'

/** @deprecated Removido — Meu Pulso não usa mais localStorage de sessões. */
export const LISTENING_SESSIONS_KEY = 'azuri_listening_sessions_v1'

export type ListeningPeriod = 'day' | 'week' | 'month' | 'all'

export type ListeningSession = {
  id: string
  trackId: string
  title: string
  artist: string
  artistId: string
  cover: string
  genre: string
  secondsListened: number
  timestamp: number
  plays?: number
}

export type TimeSeriesPoint = {
  key: string
  label: string
  seconds: number
}

export type GenreStat = {
  genre: string
  seconds: number
  percent: number
  minutes: number
}

export type ArtistStat = {
  artistId: string
  artist: string
  cover: string
  plays: number
  seconds: number
}

export type TrackStat = {
  trackId: string
  title: string
  artist: string
  artistId: string
  cover: string
  plays: number
  seconds: number
}

export type PeakSlot = 'Madrugada' | 'Manhã' | 'Tarde' | 'Noite'

export type ListeningStats = {
  period: ListeningPeriod
  totalSeconds: number
  formattedTime: string
  tracksPlayed: number
  percentChange: number
  series: TimeSeriesPoint[]
  genres: GenreStat[]
  topArtists: ArtistStat[]
  topTracks: TrackStat[]
  peakSlot: PeakSlot
  streakDays: number
  topArtist: ArtistStat | null
}

const WEEKDAY_LABELS = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom']
const MONTH_LABELS = [
  'Jan',
  'Fev',
  'Mar',
  'Abr',
  'Mai',
  'Jun',
  'Jul',
  'Ago',
  'Set',
  'Out',
  'Nov',
  'Dez',
]

function emitUpdated() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(LISTENING_STATS_UPDATED_EVENT))
  }
}

/** Remove cache legado de sessões do Meu Pulso. */
function clearLegacyListeningSessions() {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(LISTENING_SESSIONS_KEY)
  } catch {
    // ignore
  }
}

function startOfDay(date: Date): Date {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return d
}

function startOfWeek(date: Date): Date {
  const d = startOfDay(date)
  const day = d.getDay()
  const diff = day === 0 ? -6 : 1 - day
  d.setDate(d.getDate() + diff)
  return d
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1)
}

function addDays(date: Date, days: number): Date {
  const d = new Date(date)
  d.setDate(d.getDate() + days)
  return d
}

function formatDuration(totalSeconds: number): string {
  const secs = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(secs / 3600)
  const minutes = Math.floor((secs % 3600) / 60)
  if (hours <= 0) return `${minutes}m`
  if (minutes <= 0) return `${hours}h`
  return `${hours}h ${minutes}m`
}

function slotForHour(hour: number): PeakSlot {
  if (hour < 6) return 'Madrugada'
  if (hour < 12) return 'Manhã'
  if (hour < 18) return 'Tarde'
  return 'Noite'
}

export function historyItemsToSessions(
  items: ListeningHistoryItem[],
): ListeningSession[] {
  return items
    .filter((item) => item.type === 'track')
    .map((item) => {
      const artistName =
        item.subtitle ||
        item.artists?.[0]?.name ||
        'Artista'
      const artistId =
        item.artists?.[0]?.id?.trim() ||
        `name:${artistName.toLowerCase()}`
      const seconds = Math.max(
        0,
        Math.floor(
          item.listenedSeconds ||
            Math.max(30, (item.playCount || 1) * 30),
        ),
      )
      return {
        id: item.remoteRowId || `${item.id}:${item.lastPlayedAt}`,
        trackId: item.id,
        title: item.title,
        artist: artistName,
        artistId,
        cover: item.coverUrl || '',
        genre: item.genre || 'Outros',
        secondsListened: seconds,
        timestamp: item.lastPlayedAt,
        plays: Math.max(1, item.playCount || 1),
      }
    })
}

function periodBounds(period: ListeningPeriod, now = new Date()) {
  const end = now.getTime()
  let start: number
  let prevStart: number
  let prevEnd: number

  switch (period) {
    case 'day': {
      start = startOfDay(now).getTime()
      prevEnd = start
      prevStart = addDays(startOfDay(now), -1).getTime()
      break
    }
    case 'week': {
      start = startOfWeek(now).getTime()
      prevEnd = start
      prevStart = addDays(startOfWeek(now), -7).getTime()
      break
    }
    case 'month': {
      start = startOfMonth(now).getTime()
      const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1)
      prevStart = prevMonth.getTime()
      prevEnd = start
      break
    }
    case 'all':
    default: {
      start = 0
      prevStart = 0
      prevEnd = 0
      break
    }
  }

  return { start, end, prevStart, prevEnd }
}

function inRange(ts: number, start: number, end: number) {
  return ts >= start && ts <= end
}

function buildSeries(
  period: ListeningPeriod,
  sessions: ListeningSession[],
  now = new Date(),
): TimeSeriesPoint[] {
  if (period === 'day') {
    const points: TimeSeriesPoint[] = Array.from({ length: 24 }, (_, hour) => ({
      key: `h-${hour}`,
      label: `${String(hour).padStart(2, '0')}h`,
      seconds: 0,
    }))
    const dayStart = startOfDay(now).getTime()
    for (const s of sessions) {
      if (!inRange(s.timestamp, dayStart, now.getTime())) continue
      const hour = new Date(s.timestamp).getHours()
      points[hour].seconds += s.secondsListened
    }
    return points
  }

  if (period === 'week') {
    const weekStart = startOfWeek(now)
    const points: TimeSeriesPoint[] = WEEKDAY_LABELS.map((label, i) => ({
      key: `d-${i}`,
      label,
      seconds: 0,
    }))
    for (const s of sessions) {
      if (!inRange(s.timestamp, weekStart.getTime(), now.getTime())) continue
      const day = new Date(s.timestamp)
      const idx = (day.getDay() + 6) % 7
      points[idx].seconds += s.secondsListened
    }
    return points
  }

  if (period === 'month') {
    const monthStart = startOfMonth(now)
    const daysInMonth = new Date(
      now.getFullYear(),
      now.getMonth() + 1,
      0,
    ).getDate()
    const points: TimeSeriesPoint[] = Array.from(
      { length: daysInMonth },
      (_, i) => ({
        key: `day-${i + 1}`,
        label: String(i + 1),
        seconds: 0,
      }),
    )
    for (const s of sessions) {
      if (!inRange(s.timestamp, monthStart.getTime(), now.getTime())) continue
      const day = new Date(s.timestamp).getDate()
      points[day - 1].seconds += s.secondsListened
    }
    return points
  }

  // Tudo — últimos 12 meses por rótulo de mês
  const points: TimeSeriesPoint[] = MONTH_LABELS.map((label, i) => ({
    key: `m-${i}`,
    label,
    seconds: 0,
  }))
  for (const s of sessions) {
    const month = new Date(s.timestamp).getMonth()
    points[month].seconds += s.secondsListened
  }
  return points
}

function rankGenres(sessions: ListeningSession[]): GenreStat[] {
  const map = new Map<string, number>()
  let total = 0
  for (const s of sessions) {
    const genre = s.genre || 'Outros'
    map.set(genre, (map.get(genre) ?? 0) + s.secondsListened)
    total += s.secondsListened
  }
  return Array.from(map.entries())
    .map(([genre, seconds]) => ({
      genre,
      seconds,
      minutes: Math.round(seconds / 60),
      percent: total > 0 ? Math.round((seconds / total) * 100) : 0,
    }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 8)
}

function rankArtists(sessions: ListeningSession[]): ArtistStat[] {
  const map = new Map<string, ArtistStat>()
  for (const s of sessions) {
    const key = s.artistId || s.artist
    const existing = map.get(key)
    const plays = s.plays ?? 1
    if (existing) {
      existing.seconds += s.secondsListened
      existing.plays += plays
      if (s.cover) existing.cover = s.cover
    } else {
      map.set(key, {
        artistId: s.artistId || key,
        artist: s.artist,
        cover: s.cover,
        plays,
        seconds: s.secondsListened,
      })
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 5)
}

function rankTracks(sessions: ListeningSession[]): TrackStat[] {
  const map = new Map<string, TrackStat>()
  for (const s of sessions) {
    const existing = map.get(s.trackId)
    const plays = s.plays ?? 1
    if (existing) {
      existing.seconds += s.secondsListened
      existing.plays += plays
      if (s.cover) existing.cover = s.cover
    } else {
      map.set(s.trackId, {
        trackId: s.trackId,
        title: s.title,
        artist: s.artist,
        artistId: s.artistId,
        cover: s.cover,
        plays,
        seconds: s.secondsListened,
      })
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 5)
}

function peakSlotFromSessions(sessions: ListeningSession[]): PeakSlot {
  const buckets: Record<PeakSlot, number> = {
    Madrugada: 0,
    Manhã: 0,
    Tarde: 0,
    Noite: 0,
  }
  for (const s of sessions) {
    buckets[slotForHour(new Date(s.timestamp).getHours())] +=
      s.secondsListened
  }
  return (Object.entries(buckets) as Array<[PeakSlot, number]>).sort(
    (a, b) => b[1] - a[1],
  )[0]?.[0] ?? 'Noite'
}

function computeStreak(sessions: ListeningSession[], now = new Date()): number {
  const days = new Set(
    sessions.map((s) => startOfDay(new Date(s.timestamp)).getTime()),
  )
  let cursor = startOfDay(now)
  if (!days.has(cursor.getTime())) {
    cursor = addDays(cursor, -1)
  }
  let streak = 0
  while (days.has(cursor.getTime())) {
    streak += 1
    cursor = addDays(cursor, -1)
  }
  return streak
}

export function emptyListeningStats(period: ListeningPeriod): ListeningStats {
  return {
    period,
    totalSeconds: 0,
    formattedTime: '0m',
    tracksPlayed: 0,
    percentChange: 0,
    series: buildSeries(period, [], new Date()),
    genres: [],
    topArtists: [],
    topTracks: [],
    peakSlot: 'Noite',
    streakDays: 0,
    topArtist: null,
  }
}

/**
 * Calcula os cards do Meu Pulso a partir do histórico real (Appwrite).
 * Filtra por last_played_at no período e soma listened_seconds.
 */
export function computeListeningStatsFromHistory(
  items: ListeningHistoryItem[],
  period: ListeningPeriod,
): ListeningStats {
  clearLegacyListeningSessions()
  const sessions = historyItemsToSessions(items)
  const now = new Date()
  const { start, end, prevStart, prevEnd } = periodBounds(period, now)

  const current =
    period === 'all'
      ? sessions
      : sessions.filter((s) => inRange(s.timestamp, start, end))
  const previous =
    period === 'all'
      ? []
      : sessions.filter((s) => inRange(s.timestamp, prevStart, prevEnd))

  const totalSeconds = current.reduce((sum, s) => sum + s.secondsListened, 0)
  const prevSeconds = previous.reduce((sum, s) => sum + s.secondsListened, 0)
  const percentChange =
    period === 'all'
      ? 0
      : prevSeconds <= 0
        ? totalSeconds > 0
          ? 100
          : 0
        : Math.round(((totalSeconds - prevSeconds) / prevSeconds) * 100)

  const uniqueTracks = new Set(current.map((s) => s.trackId)).size
  const topArtists = rankArtists(current)
  const topTracks = rankTracks(current)

  return {
    period,
    totalSeconds,
    formattedTime: formatDuration(totalSeconds),
    tracksPlayed: uniqueTracks,
    percentChange,
    series: buildSeries(period, current, now),
    genres: rankGenres(current),
    topArtists,
    topTracks,
    peakSlot: peakSlotFromSessions(current),
    streakDays: computeStreak(sessions, now),
    topArtist: topArtists[0] ?? null,
  }
}

/** Snapshot síncrono vazio — use computeListeningStatsFromHistory com dados do Appwrite. */
export function getListeningStats(period: ListeningPeriod): ListeningStats {
  return emptyListeningStats(period)
}

export function formatListeningClock(seconds: number): string {
  return formatDuration(seconds)
}

export function subscribeListeningStats(
  listener: () => void,
): () => void {
  clearLegacyListeningSessions()
  window.addEventListener(LISTENING_STATS_UPDATED_EVENT, listener)
  return () => {
    window.removeEventListener(LISTENING_STATS_UPDATED_EVENT, listener)
  }
}

type TrackLikeInput = {
  id: string
  name: string
  artists?: Array<{ id?: string; name?: string }>
  album?: { images?: Array<{ url: string }> | null } | null
}

/** Agrupa segundos locais e só envia ao Appwrite a cada 20s (ou no flush). */
const LISTENED_SECONDS_FLUSH_MS = 20_000

type PendingListenedSeconds = {
  userId: string
  trackId: string
  title: string
  artist: string
  coverUrl: string
  genre: string
  seconds: number
}

const pendingListenedSeconds = new Map<string, PendingListenedSeconds>()
let listenedSecondsFlushTimer: ReturnType<typeof setTimeout> | null = null
let visibilityFlushBound = false

function pendingKey(userId: string, trackId: string): string {
  return `${userId}:${trackId}`
}

function ensureVisibilityFlushListener() {
  if (visibilityFlushBound || typeof document === 'undefined') return
  visibilityFlushBound = true
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushListeningSecondsBuffer()
    }
  })
  window.addEventListener('pagehide', () => {
    flushListeningSecondsBuffer()
  })
}

function scheduleListenedSecondsFlush() {
  if (listenedSecondsFlushTimer != null) return
  listenedSecondsFlushTimer = setTimeout(() => {
    listenedSecondsFlushTimer = null
    flushListeningSecondsBuffer()
  }, LISTENED_SECONDS_FLUSH_MS)
}

function sendPendingListenedSeconds(entry: PendingListenedSeconds): void {
  const seconds = Math.floor(entry.seconds)
  if (!entry.userId?.trim() || !(seconds > 0)) return

  void incrementListenedSecondsRemote(entry.userId, {
    trackId: entry.trackId,
    title: entry.title,
    artist: entry.artist,
    coverUrl: entry.coverUrl,
    genre: entry.genre,
    seconds,
  })
    .then(() => {
      emitUpdated()
    })
    .catch((error) => {
      console.warn('[Azuri] incrementListenedSeconds falhou:', error)
    })
}

/**
 * Envia imediatamente todos os segundos acumulados em memória ao Appwrite.
 * Chamar ao pausar, trocar de faixa ou ocultar a aba.
 */
export function flushListeningSecondsBuffer(): void {
  if (listenedSecondsFlushTimer != null) {
    clearTimeout(listenedSecondsFlushTimer)
    listenedSecondsFlushTimer = null
  }
  if (pendingListenedSeconds.size === 0) return

  const batch = Array.from(pendingListenedSeconds.values())
  pendingListenedSeconds.clear()
  for (const entry of batch) {
    sendPendingListenedSeconds(entry)
  }
}

/**
 * Acumula segundos reais ouvidos e envia ao Appwrite em lote (a cada 20s).
 * Sem usuário autenticado: no-op (sem localStorage).
 */
export function appendListeningSeconds(
  track: TrackLikeInput,
  seconds: number,
): void {
  if (!track?.id || !(seconds > 0)) return

  const userId = resolveListeningUserId()
  // Sem sessão autenticada: não acumula nem envia ao Appwrite (evita 401).
  if (!userId?.trim()) return

  ensureVisibilityFlushListener()

  const artist = track.artists?.[0]
  const artistName = artist?.name?.trim() || 'Artista'
  const cover = track.album?.images?.[0]?.url ?? ''
  const genre = inferListeningGenre(track.name, artistName)
  const key = pendingKey(userId, track.id)
  const delta = Math.floor(seconds)

  // Troca de faixa: descarrega pendências de outras faixas imediatamente
  for (const [pendingId, entry] of pendingListenedSeconds) {
    if (pendingId === key) continue
    pendingListenedSeconds.delete(pendingId)
    sendPendingListenedSeconds(entry)
  }

  const existing = pendingListenedSeconds.get(key)
  if (existing) {
    existing.seconds += delta
    existing.title = track.name || existing.title
    existing.artist = artistName || existing.artist
    existing.coverUrl = cover || existing.coverUrl
    existing.genre = genre || existing.genre
  } else {
    pendingListenedSeconds.set(key, {
      userId,
      trackId: track.id,
      title: track.name,
      artist: artistName,
      coverUrl: cover,
      genre,
      seconds: delta,
    })
  }

  scheduleListenedSecondsFlush()
}
