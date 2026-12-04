import { getAudioSettings } from './audioSettingsService'

const RESOLVE_URL = 'http://localhost:3001/api/stream/resolve'
const STREAM_BASE = 'http://localhost:3001/api/stream'
const AUDIO_CACHE_PREFIX = 'azuri_stream_audio_'
const LEGACY_YT_CACHE_PREFIX_V2 = 'azuri_yt_cache_v2_'
const AUDIO_CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 7
/** Independentes / SoundCloud: até ±35s (prod., intros, uploads). */
const DURATION_TOLERANCE_SEC = 35

export type YoutubeResolveTrack = {
  id?: string
  name: string
  artists?: Array<{ name?: string }>
  duration_ms?: number
}

type ResolveResponse = {
  videoId?: string
  title?: string
  duration?: number
  source?: string
  score?: number
  mode?: string
}

type CacheEntry = {
  videoId: string
  title?: string
  duration?: number
  mode: 'audio'
  at: number
}

let legacyCacheCleared = false

function clearLegacyYoutubeCaches() {
  if (legacyCacheCleared || typeof localStorage === 'undefined') return
  legacyCacheCleared = true
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (
        (key.startsWith('azuri_yt_cache_') &&
          !key.startsWith(AUDIO_CACHE_PREFIX)) ||
        key.startsWith('azuri_youtube_cache_') ||
        key.startsWith(LEGACY_YT_CACHE_PREFIX_V2)
      ) {
        toRemove.push(key)
      }
    }
    for (const key of toRemove) localStorage.removeItem(key)
  } catch {
    // ignore quota / privacy mode
  }
}

function normalizeMatchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(
      /\b(official\s*(audio|video|music\s*video|lyric\s*video)?|lyrics?|audio|visuali[sz]er|topic|hd|4k|mv|prod\.?|feat\.?|ft\.?)\b/gi,
      ' ',
    )
    .replace(/[([{][^)\]}]*[)\]}]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function titleKeywordsPresent(expected: string, candidate: string): boolean {
  const expectedTokens = normalizeMatchText(expected)
    .split(/\s+/)
    .filter((t) => t.length >= 2)
  if (expectedTokens.length === 0) return true
  const candidateNorm = normalizeMatchText(candidate)
  const significant = expectedTokens.filter(
    (t) => t.length >= 3 || expectedTokens.length <= 2,
  )
  if (significant.length === 0) return true
  const hits = significant.filter((t) => candidateNorm.includes(t))
  return hits.length >= Math.ceil(significant.length * 0.7)
}

function artistCompatible(expectedArtist: string, haystack: string): boolean {
  const expected = normalizeMatchText(expectedArtist)
  const candidate = normalizeMatchText(haystack)
  if (!expected || !candidate) return false
  if (candidate.includes(expected) || expected.includes(candidate)) return true
  const tokens = expected.split(/\s+/).filter((t) => t.length >= 3)
  return tokens.some((t) => candidate.includes(t))
}

function durationWithinTolerance(
  expectedSec: number,
  candidateSec: number | undefined,
): boolean {
  if (!(expectedSec > 0)) return true
  if (!(candidateSec && candidateSec > 0)) return true
  return Math.abs(candidateSec - expectedSec) <= DURATION_TOLERANCE_SEC
}

/**
 * Termos de versão alternativa — só rejeitam o candidato se o título
 * solicitado NÃO contiver a mesma palavra (ex.: faixa "… Karaoke" pode casar).
 */
const AUDIO_VERSION_PENALTY_TERMS = [
  'karaoke',
  'karaokê',
  'instrumental',
  'off vocal',
  'off-vocal',
  'offvocal',
  'nightcore',
  'slowed',
  'cover',
  'inst.',
  'no vocals',
  'no vocal',
  'backing track',
  'bgm',
] as const

function normalizeVersionText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
}

/** true se o candidato tem termo de versão ausente no título pedido. */
function hasUnrequestedVersionContext(
  candidateTitle: string,
  expectedTitle: string,
): boolean {
  if (!candidateTitle?.trim()) return false
  const candidate = normalizeVersionText(candidateTitle)
  const expected = normalizeVersionText(expectedTitle ?? '')
  for (const phrase of AUDIO_VERSION_PENALTY_TERMS) {
    const needle = normalizeVersionText(phrase)
    if (!needle) continue
    if (candidate.includes(needle) && !expected.includes(needle)) {
      return true
    }
  }
  return false
}

function cacheKey(track: YoutubeResolveTrack): string {
  if (track.id?.trim()) {
    return `${AUDIO_CACHE_PREFIX}${track.id.trim()}`
  }
  const artist = track.artists?.[0]?.name ?? ''
  const title = track.name ?? ''
  const duration =
    track.duration_ms && track.duration_ms > 0
      ? Math.round(track.duration_ms / 1000)
      : 0
  return `${AUDIO_CACHE_PREFIX}${encodeURIComponent(
    `${artist}::${title}::${duration}`.toLowerCase(),
  )}`
}

function readCache(track: YoutubeResolveTrack): string | null {
  clearLegacyYoutubeCaches()
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(cacheKey(track))
    if (!raw) return null
    const parsed = JSON.parse(raw) as CacheEntry
    if (!parsed?.videoId) return null
    if (parsed.mode && parsed.mode !== 'audio') {
      localStorage.removeItem(cacheKey(track))
      return null
    }
    if (Date.now() - (parsed.at || 0) > AUDIO_CACHE_TTL_MS) {
      localStorage.removeItem(cacheKey(track))
      return null
    }
    const expectedSec =
      track.duration_ms && track.duration_ms > 0
        ? track.duration_ms / 1000
        : 0
    if (!durationWithinTolerance(expectedSec, parsed.duration)) {
      localStorage.removeItem(cacheKey(track))
      return null
    }
    return parsed.videoId
  } catch {
    return null
  }
}

function writeCache(
  track: YoutubeResolveTrack,
  data: { videoId: string; title?: string; duration?: number },
) {
  if (typeof localStorage === 'undefined') return
  try {
    const entry: CacheEntry = {
      videoId: data.videoId,
      title: data.title,
      duration: data.duration,
      mode: 'audio',
      at: Date.now(),
    }
    localStorage.setItem(cacheKey(track), JSON.stringify(entry))
  } catch {
    // ignore
  }
}

function isValidResolveMatch(
  track: YoutubeResolveTrack,
  data: ResolveResponse,
): boolean {
  if (!data.videoId) return false

  const expectedTitle = track.name ?? ''
  const expectedArtist = track.artists?.[0]?.name ?? ''
  const expectedSec =
    track.duration_ms && track.duration_ms > 0
      ? track.duration_ms / 1000
      : 0

  // Karaoke/instrumental/cover/etc.: só rejeita se o título pedido NÃO pede isso
  if (data.title && hasUnrequestedVersionContext(data.title, expectedTitle)) {
    return false
  }

  if (data.title && expectedTitle) {
    if (!titleKeywordsPresent(expectedTitle, data.title)) return false
  }

  if (data.title && expectedArtist) {
    if (
      !artistCompatible(expectedArtist, data.title) &&
      !artistCompatible(expectedArtist, expectedTitle)
    ) {
      if (!durationWithinTolerance(expectedSec, data.duration)) return false
    }
  }

  if (!durationWithinTolerance(expectedSec, data.duration)) return false

  return true
}

export type ResolveYoutubeOptions = {
  signal?: AbortSignal
  /** Prioriza SoundCloud / YouTube no backend. */
  preferSource?: 'youtube' | 'soundcloud'
  /** Ignora cache local e backend. */
  bypassCache?: boolean
}

function buildResolveSearchParams(
  track: YoutubeResolveTrack,
  options?: Pick<ResolveYoutubeOptions, 'preferSource' | 'bypassCache'>,
): URLSearchParams {
  const artist = track.artists?.[0]?.name ?? ''
  const title = track.name ?? ''
  const query = `${title} ${artist}`.trim()
  const quality = getAudioSettings().quality
  const params = new URLSearchParams()
  params.set('query', query)
  if (title) params.set('title', title)
  if (artist) params.set('artist', artist)
  if (track.duration_ms && track.duration_ms > 0) {
    params.set('duration', String(Math.round(track.duration_ms / 1000)))
  }
  params.set('mode', 'audio')
  params.set('quality', quality)
  if (
    options?.preferSource === 'youtube' ||
    options?.preferSource === 'soundcloud'
  ) {
    params.set('preferSource', options.preferSource)
  }
  if (options?.bypassCache) {
    params.set('bypassCache', '1')
  }
  return params
}

function invalidateCache(track: YoutubeResolveTrack) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(cacheKey(track))
  } catch {
    // ignore
  }
}

function normalizeResolveOptions(
  signalOrOptions?: AbortSignal | ResolveYoutubeOptions,
): ResolveYoutubeOptions {
  if (!signalOrOptions) return {}
  if (typeof AbortSignal !== 'undefined' && signalOrOptions instanceof AbortSignal) {
    return { signal: signalOrOptions }
  }
  return signalOrOptions as ResolveYoutubeOptions
}

/**
 * Resolve videoId YouTube/SoundCloud para mode=audio (áudio oficial).
 * Cache local: azuri_stream_audio_${track.id}
 */
export async function resolveYoutubeVideoId(
  track: YoutubeResolveTrack,
  signalOrOptions?: AbortSignal | ResolveYoutubeOptions,
): Promise<string | null> {
  clearLegacyYoutubeCaches()

  const options = normalizeResolveOptions(signalOrOptions)
  if (options.bypassCache) {
    invalidateCache(track)
  } else {
    const cached = readCache(track)
    if (cached) return cached
  }

  const params = buildResolveSearchParams(track, options)

  try {
    const response = await fetch(`${RESOLVE_URL}?${params.toString()}`, {
      headers: { Accept: 'application/json' },
      signal: options.signal,
    })

    let data: ResolveResponse | null = null

    if (response.ok) {
      data = (await response.json()) as ResolveResponse
    } else if (response.status === 404) {
      console.warn('[audio-resolve] Stream 404 — nenhuma fonte para a faixa')
      return null
    } else {
      const legacy = await fetch(
        `${STREAM_BASE}?${params.toString()}&resolve=1`,
        { headers: { Accept: 'application/json' }, signal: options.signal },
      )
      if (!legacy.ok) {
        console.error('Falha ao resolver áudio:', response.status, legacy.status)
        return null
      }
      data = (await legacy.json()) as ResolveResponse
    }

    if (!data?.videoId) {
      console.error('Resposta sem videoId')
      return null
    }

    if (!isValidResolveMatch(track, data)) {
      // Recovery (preferSource/bypassCache): backend já validou extração — não rejeitar
      if (!options.preferSource && !options.bypassCache) {
        console.warn(
          '[audio-resolve] Candidato rejeitado por título/artista/duração:',
          data.title,
          data.duration,
        )
        return null
      }
      console.warn(
        '[audio-resolve] Match frouxo no recovery — aceitando:',
        data.title,
        data.source,
      )
    }

    writeCache(track, {
      videoId: data.videoId,
      title: data.title,
      duration: data.duration,
    })

    return data.videoId
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') return null
    console.error('Erro ao resolver áudio no YouTube:', error)
    return null
  }
}
