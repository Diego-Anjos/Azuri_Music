import { getFollowingArtists } from './libraryStorage'
import {
  type ListeningPeriod,
  type ListeningStats,
  type PeakSlot,
} from './listeningStats'
import { getUserProfile } from './userProfileService'

const PULSE_AI_API = 'http://localhost:3001/api/pulse/insights'
const CACHE_TTL_MS = 6 * 60 * 60 * 1000

const PERIOD_LABELS: Record<ListeningPeriod, string> = {
  day: 'Hoje',
  week: 'Semana',
  month: 'Mês',
  year: 'Ano',
}

const PEAK_HINTS: Record<PeakSlot, string> = {
  Madrugada: '00h - 06h',
  Manhã: '06h - 12h',
  Tarde: '12h - 18h',
  Noite: '18h - 00h',
}

export type PulseAiInsight = {
  diagnostico: string
  dnaInsight: string
  proximaFrequencia: string
  source: 'gemini' | 'cache' | 'local-fallback'
}

export type PulseInsightContext = {
  userId: string
  userName: string
  favoriteGenres: string[]
  followedArtists: string[]
  period: ListeningPeriod
  periodLabel: string
  totalMinutes: number
  percentChange: number
  uniqueTracks: number
  streakDays: number
  peakSlotLabel: string
  peakActivityLabel: string
  topGenres: Array<{ genre: string; percent: number; minutes: number }>
  topArtists: Array<{ name: string; minutes: number }>
  topTracks: Array<{ title: string; artist: string; minutes: number }>
  metricsSignature: string
}

type CacheEntry = {
  signature: string
  cachedAt: number
  insight: PulseAiInsight
}

function clampList<T>(items: T[], limit: number): T[] {
  return items.slice(0, limit)
}

function minutesFromSeconds(seconds: number): number {
  return Math.max(0, Math.round(seconds / 60))
}

function hashSignature(parts: Array<string | number>): string {
  const raw = parts.join('|')
  let hash = 2166136261
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function cacheStorageKey(
  userId: string,
  period: ListeningPeriod,
  signature: string,
): string {
  const safeUser = userId.trim() || 'guest'
  return `azuri_pulse_ai_${safeUser}_${period}_${signature}`
}

function readCache(key: string): CacheEntry | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CacheEntry
    if (
      !parsed ||
      typeof parsed.cachedAt !== 'number' ||
      !parsed.insight ||
      typeof parsed.insight.diagnostico !== 'string' ||
      typeof parsed.insight.dnaInsight !== 'string' ||
      typeof parsed.insight.proximaFrequencia !== 'string'
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function writeCache(key: string, entry: CacheEntry) {
  try {
    localStorage.setItem(key, JSON.stringify(entry))
  } catch {
    // quota / private mode
  }
}

function joinNames(items: string[], fallback: string): string {
  const cleaned = items.map((item) => item.trim()).filter(Boolean)
  if (cleaned.length === 0) return fallback
  if (cleaned.length === 1) return cleaned[0]
  if (cleaned.length === 2) return `${cleaned[0]} e ${cleaned[1]}`
  return `${cleaned.slice(0, -1).join(', ')} e ${cleaned[cleaned.length - 1]}`
}

function peakActivityFromSeries(stats: ListeningStats): string {
  if (!stats.series.length) return 'sem pico definido'
  let best = stats.series[0]
  for (const point of stats.series) {
    if (point.seconds > best.seconds) best = point
  }
  if (best.seconds <= 0) return 'sem pico definido'
  return best.label
}

/**
 * Monta o contexto rico enviado ao Gemini a partir das métricas reais do período.
 */
export function buildPulseInsightContext(
  stats: ListeningStats,
  options?: { userId?: string | null },
): PulseInsightContext {
  const profile = getUserProfile()
  const userId =
    options?.userId?.trim() ||
    profile.userId?.trim() ||
    'guest'
  const userName =
    profile.firstName?.trim() ||
    profile.name?.trim().split(/\s+/)[0] ||
    'Ouvinte'

  const followed = getFollowingArtists(userId)
    .slice(0, 12)
    .map((artist) => artist.name)
    .filter(Boolean)

  const topGenres = clampList(stats.genres, 5).map((genre) => ({
    genre: genre.genre,
    percent: genre.percent,
    minutes: genre.minutes,
  }))
  const topArtists = clampList(stats.topArtists, 5).map((artist) => ({
    name: artist.artist,
    minutes: minutesFromSeconds(artist.seconds),
  }))
  const topTracks = clampList(stats.topTracks, 5).map((track) => ({
    title: track.title,
    artist: track.artist,
    minutes: minutesFromSeconds(track.seconds),
  }))

  const totalMinutes = minutesFromSeconds(stats.totalSeconds)
  const peakSlotLabel = `${stats.peakSlot} · ${PEAK_HINTS[stats.peakSlot]}`
  const metricsSignature = hashSignature([
    totalMinutes,
    stats.tracksPlayed,
    topArtists[0]?.name ?? '',
    topTracks[0]?.title ?? '',
    topGenres[0]?.genre ?? '',
  ])

  return {
    userId,
    userName,
    favoriteGenres: clampList(profile.favoriteGenres ?? [], 10),
    followedArtists: followed,
    period: stats.period,
    periodLabel: PERIOD_LABELS[stats.period],
    totalMinutes,
    percentChange: stats.percentChange,
    uniqueTracks: stats.tracksPlayed,
    streakDays: stats.streakDays,
    peakSlotLabel,
    peakActivityLabel: peakActivityFromSeries(stats),
    topGenres,
    topArtists,
    topTracks,
    metricsSignature,
  }
}

/** Template inteligente — nunca deixa o card vazio se a API falhar. */
export function buildLocalPulseInsight(
  ctx: PulseInsightContext,
): PulseAiInsight {
  const topArtist = ctx.topArtists[0]?.name
  const topTrack = ctx.topTracks[0]?.title
  const topTrackArtist = ctx.topTracks[0]?.artist
  const topGenre = ctx.topGenres[0]?.genre
  const genreMix = joinNames(
    ctx.topGenres.slice(0, 3).map((g) => g.genre),
    'estilos variados',
  )
  const favorites = joinNames(ctx.favoriteGenres.slice(0, 3), 'seu perfil aberto')
  const followedHint = ctx.followedArtists[0]
    ? `Com ${ctx.followedArtists[0]} na sua lista de seguidos`
    : 'Com base no que você já tem no radar'

  const variation =
    ctx.percentChange === 0
      ? 'manteve o mesmo volume'
      : ctx.percentChange > 0
        ? `subiu ${ctx.percentChange}%`
        : `caiu ${Math.abs(ctx.percentChange)}%`

  const timeLine =
    ctx.totalMinutes > 0
      ? `${ctx.userName}, no filtro ${ctx.periodLabel} você acumulou ${ctx.totalMinutes} min — o ritmo ${variation} vs. o ciclo anterior.`
      : `${ctx.userName}, o filtro ${ctx.periodLabel} ainda está quieto: falta volume de escuta para um pulso mais nítido.`

  const diagnostico = [
    timeLine,
    `Horário nobre em ${ctx.peakSlotLabel}, com pico de atividade em ${ctx.peakActivityLabel}.`,
    ctx.streakDays > 0
      ? `Sequência ativa: ${ctx.streakDays} ${ctx.streakDays === 1 ? 'dia' : 'dias'} e ${ctx.uniqueTracks} faixas únicas no período.`
      : `${ctx.uniqueTracks} faixas únicas registradas neste recorte.`,
  ].join(' ')

  const dnaInsight = topGenre
    ? `Seu DNA puxa ${genreMix}${
        topArtist ? `, com ${topArtist} no centro da frequência` : ''
      }. O contraste com o perfil declarado (${favorites}) mostra ${
        ctx.favoriteGenres.some((g) =>
          topGenre.toLowerCase().includes(g.toLowerCase()) ||
          g.toLowerCase().includes(topGenre.toLowerCase()),
        )
          ? 'alinhamento forte entre o que você diz gostar e o que realmente toca'
          : 'uma mistura viva — o que toca agora amplia o que está marcado no perfil'
      }.`
    : `Ainda há pouco DNA no período ${ctx.periodLabel}. Seus gêneros de perfil (${favorites}) são o ponto de partida até o histórico engrossar.`

  const proximaFrequencia = topTrack
    ? `${followedHint}, o próximo passo é sair do loop de "${topTrack}"${
        topTrackArtist ? ` (${topTrackArtist})` : ''
      }: busque um artista vizinho de ${topGenre ?? 'esse clima'} ou abra uma playlist que cruze ${genreMix} com algo fora da zona de conforto.`
    : `${followedHint}, escolha um artista próximo dos seus estilos (${favorites}) e dê play em três faixas novas neste horário nobre (${ctx.peakSlotLabel}).`

  return {
    diagnostico,
    dnaInsight,
    proximaFrequencia,
    source: 'local-fallback',
  }
}

function normalizeRemoteInsight(
  data: {
    diagnostico?: string
    dnaInsight?: string
    proximaFrequencia?: string
  },
): PulseAiInsight | null {
  const diagnostico = String(data.diagnostico ?? '').trim()
  const dnaInsight = String(data.dnaInsight ?? '').trim()
  const proximaFrequencia = String(data.proximaFrequencia ?? '').trim()
  if (!diagnostico || !dnaInsight || !proximaFrequencia) return null
  return {
    diagnostico,
    dnaInsight,
    proximaFrequencia,
    source: 'gemini',
  }
}

/** Leitura síncrona do cache válido (UI instantânea sem chamar a API). */
export function getCachedPulseAiInsight(
  ctx: PulseInsightContext,
): PulseAiInsight | null {
  const key = cacheStorageKey(ctx.userId, ctx.period, ctx.metricsSignature)
  const cached = readCache(key)
  if (
    !cached ||
    cached.signature !== ctx.metricsSignature ||
    Date.now() - cached.cachedAt >= CACHE_TTL_MS
  ) {
    return null
  }
  return {
    ...cached.insight,
    source: 'cache',
  }
}

/**
 * Busca a leitura do pulso: cache por assinatura → Gemini → fallback local.
 */
export async function fetchPulseAiInsight(
  ctx: PulseInsightContext,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<PulseAiInsight> {
  const key = cacheStorageKey(ctx.userId, ctx.period, ctx.metricsSignature)
  const force = options?.force === true

  if (!force) {
    const cached = getCachedPulseAiInsight(ctx)
    if (cached) return cached
  }

  try {
    const res = await fetch(PULSE_AI_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: options?.signal,
      body: JSON.stringify({
        userName: ctx.userName,
        favoriteGenres: ctx.favoriteGenres,
        followedArtists: ctx.followedArtists,
        periodLabel: ctx.periodLabel,
        totalMinutes: ctx.totalMinutes,
        percentChange: ctx.percentChange,
        uniqueTracks: ctx.uniqueTracks,
        streakDays: ctx.streakDays,
        peakSlotLabel: ctx.peakSlotLabel,
        peakActivityLabel: ctx.peakActivityLabel,
        topGenres: ctx.topGenres,
        topArtists: ctx.topArtists,
        topTracks: ctx.topTracks,
      }),
    })

    if (options?.signal?.aborted) {
      return buildLocalPulseInsight(ctx)
    }

    if (res.ok) {
      const data = (await res.json()) as {
        diagnostico?: string
        dnaInsight?: string
        proximaFrequencia?: string
        fallback?: boolean
      }

      if (!data.fallback) {
        const insight = normalizeRemoteInsight(data)
        if (insight) {
          writeCache(key, {
            signature: ctx.metricsSignature,
            cachedAt: Date.now(),
            insight,
          })
          return insight
        }
      }
    }
  } catch (error) {
    if (options?.signal?.aborted) {
      return buildLocalPulseInsight(ctx)
    }
    console.warn('[Azuri] Pulse AI indisponível — usando fallback local:', error)
  }

  const fallback = buildLocalPulseInsight(ctx)
  writeCache(key, {
    signature: ctx.metricsSignature,
    cachedAt: Date.now(),
    insight: fallback,
  })
  return fallback
}

export function getPulsePeriodLabel(period: ListeningPeriod): string {
  return PERIOD_LABELS[period]
}
