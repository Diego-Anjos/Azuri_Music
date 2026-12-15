import { STREAM_API_URL } from '../lib/apiConfig'
import { fetchWithColdStartRetry } from '../lib/apiFetch'
import { registerSecondaryRequest } from '../lib/navigationPriority'
import { getAudioSettings } from './audioSettingsService'

const RESOLVE_URL = `${STREAM_API_URL}/api/stream/resolve`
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
  /** URL direta (Appwrite Storage / CDN) — não resolve YouTube/SoundCloud. */
  audioUrl?: string
}

type ResolveResponse = {
  videoId?: string
  title?: string
  duration?: number
  source?: string
  score?: number
  mode?: string
  /** Pode vir como `youtube-embed://<videoId>` no fallback embed. */
  url?: string
  /** mode === 'proxy' | 'audio': URL CORS do proxy de áudio. */
  streamUrl?: string
  /** mode === 'proxy': videoId youtubei para cair no iframe se o proxy falhar. */
  fallbackVideoId?: string
  /** mode === 'youtube-embed': outros videoIds rankeados (embed bloqueado). */
  alternatives?: string[]
}

const YOUTUBE_EMBED_SCHEME = 'youtube-embed://'
const YOUTUBE_VIDEO_ID_RE = /^[\w-]{6,20}$/

/** videoId do fallback embed (`mode` ou `url: youtube-embed://…`), senão null. */
function extractYoutubeEmbedVideoId(data: ResolveResponse): string | null {
  const url = typeof data.url === 'string' ? data.url.trim() : ''
  const fromUrl = url.toLowerCase().startsWith(YOUTUBE_EMBED_SCHEME)
    ? url.slice(YOUTUBE_EMBED_SCHEME.length).split(/[/?#&]/)[0]
    : ''
  if (!fromUrl && data.mode !== 'youtube-embed') return null
  const videoId = (fromUrl || data.videoId || '').trim()
  return YOUTUBE_VIDEO_ID_RE.test(videoId) ? videoId : null
}

type CacheEntry = {
  videoId: string
  title?: string
  duration?: number
  source?: string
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

/**
 * Título base (mesma regra do backend :3001): corta sufixos longos após " - "
 * e remove !, ?, ~ e blocos entre colchetes.
 */
function relaxTrackTitle(title: string): string {
  let base = title.trim()
  const dash = base.match(/\s[-–—]\s/)
  if (dash?.index && dash.index > 0) {
    const head = base.slice(0, dash.index).trim()
    const tail = base.slice(dash.index + dash[0].length).trim()
    if (head && (tail.split(/\s+/).length >= 2 || tail.length >= 10)) {
      base = head
    }
  }
  return base
    .replace(/[[【][^\]】]*[\]】]/g, ' ')
    .replace(/[!?！？~〜～[\]【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Candidato casa com o título original ou com o título base relaxado. */
function titleMatchesExpected(expected: string, candidate: string): boolean {
  if (titleKeywordsPresent(expected, candidate)) return true
  const relaxed = relaxTrackTitle(expected)
  return (
    Boolean(relaxed) &&
    relaxed.toLowerCase() !== expected.trim().toLowerCase() &&
    titleKeywordsPresent(relaxed, candidate)
  )
}

function titleKeywordsPresent(expected: string, candidate: string): boolean {
  const expectedTokens = normalizeMatchText(expected)
    .split(/\s+/)
    .filter((t) => t.length >= 2)
  if (expectedTokens.length === 0) return true
  // Só tokens inteiros — evita "ain"⊂"AinNunNice"
  const candidateSet = new Set(
    normalizeMatchText(candidate)
      .split(/\s+/)
      .filter((t) => t.length >= 2),
  )
  const significant = expectedTokens.filter(
    (t) => t.length >= 3 || expectedTokens.length <= 2,
  )
  if (significant.length === 0) return true
  const hits = significant.filter((t) => candidateSet.has(t))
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
  toleranceSec = DURATION_TOLERANCE_SEC,
): boolean {
  if (!(expectedSec > 0)) return true
  if (!(candidateSec && candidateSec > 0)) return true
  return Math.abs(candidateSec - expectedSec) <= toleranceSec
}

/**
 * Backend já ranqueou alto (cypher/coletivo): aceita se título + duração (±15s)
 * casam — sem exigir cada artista participante no título do upload.
 */
function isHighConfidenceBackendMatch(
  track: YoutubeResolveTrack,
  data: ResolveResponse,
): boolean {
  if (!(typeof data.score === 'number' && data.score >= 100)) return false
  if (!data.videoId) return false

  const expectedTitle = track.name ?? ''
  if (data.title && hasUnrequestedVersionContext(data.title, expectedTitle)) {
    return false
  }
  if (expectedTitle && data.title) {
    if (!titleMatchesExpected(expectedTitle, data.title)) return false
  } else if (expectedTitle && !data.title) {
    return false
  }

  const expectedSec =
    track.duration_ms && track.duration_ms > 0
      ? track.duration_ms / 1000
      : 0
  if (!durationWithinTolerance(expectedSec, data.duration, 15)) return false

  return true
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

function writeCache(
  track: YoutubeResolveTrack,
  data: {
    videoId: string
    title?: string
    duration?: number
    source?: string
  },
) {
  if (typeof localStorage === 'undefined') return
  try {
    const entry: CacheEntry = {
      videoId: data.videoId,
      title: data.title,
      duration: data.duration,
      source: data.source,
      mode: 'audio',
      at: Date.now(),
    }
    localStorage.setItem(cacheKey(track), JSON.stringify(entry))
  } catch {
    // ignore
  }
}

function readCacheEntry(track: YoutubeResolveTrack): CacheEntry | null {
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
    return parsed
  } catch {
    return null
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
    if (!titleMatchesExpected(expectedTitle, data.title)) return false
  }

  if (expectedArtist) {
    const artistInResolvedTitle = data.title
      ? artistCompatible(expectedArtist, data.title)
      : false
    // Sem canal no JSON de resolve — exige artista no título resolvido
    // (títulos curtos nunca passam só por duração/homônimo).
    const titleNorm = normalizeMatchText(expectedTitle)
    const words = titleNorm.split(/\s+/).filter(Boolean)
    const shortTitle = words.length <= 2 || titleNorm.length <= 10
    if (shortTitle && !artistInResolvedTitle) {
      return false
    }
    if (
      data.title &&
      !artistInResolvedTitle &&
      !artistCompatible(expectedArtist, expectedTitle)
    ) {
      return false
    }
  }

  if (!durationWithinTolerance(expectedSec, data.duration)) return false

  return true
}

export type ResolveYoutubeOptions = {
  signal?: AbortSignal
  /** Prioriza SoundCloud / YouTube no backend. */
  preferSource?: 'youtube' | 'soundcloud'
  /** Exclui fonte que já falhou (ex.: SoundCloud HLS sem áudio). */
  excludeSource?: 'youtube' | 'soundcloud'
  /** Ignora cache local e backend. */
  bypassCache?: boolean
  /** Força pipe yt-dlp|ffmpeg→mp3 (1ª recovery SC, sem excludeSource). */
  forceTranscode?: boolean
  /** Pré-carga da próxima faixa (&prefetch=1): backend nunca derruba o pipe tocando. */
  prefetch?: boolean
  /** videoIds que já falharam no YT.Player (100/101/150) — ignora cache local. */
  excludeVideoIds?: string[]
}

export type ResolvedAudioMatch = {
  videoId: string
  title?: string
  duration?: number
  source?: 'youtube' | 'soundcloud' | string
  /**
   * 'proxy': stream direto CORS (/api/stream/proxy) — Equalizador Web Audio.
   * 'youtube-embed': servidor sob anti-bot — tocar via YouTube IFrame API.
   * 'audio': proxy legado /api/stream.
   */
  mode?: 'audio' | 'proxy' | 'youtube-embed'
  /** URL absoluta do proxy quando mode === 'proxy' | 'audio'. */
  streamUrl?: string
  /** videoId youtubei para fallback iframe se o proxy falhar. */
  fallbackVideoId?: string
  alternatives?: string[]
}

/** Monta URL absoluta a partir de streamUrl relativo ou absoluto do /resolve. */
export function absolutizeStreamProxyUrl(
  streamUrl: string | null | undefined,
): string | null {
  const raw = typeof streamUrl === 'string' ? streamUrl.trim() : ''
  if (!raw) return null
  if (/^https?:\/\//i.test(raw)) return raw
  if (raw.startsWith('/')) return `${STREAM_API_URL}${raw}`
  return null
}

/** Cache em memória — prefetch da fila / resolve recente (troca instantânea). */
type MemoryResolveEntry = {
  match: ResolvedAudioMatch
  at: number
}
const resolveMemoryCache = new Map<string, MemoryResolveEntry>()

/** Circuit breaker global: HTTP 429 em /api/stream/resolve. */
let streamResolveCooldownUntil = 0
const RESOLVE_COOLDOWN_DEFAULT_MS = 60_000
const RESOLVE_COOLDOWN_MIN_MS = 5_000
const RESOLVE_COOLDOWN_MAX_MS = 5 * 60_000

/** Última falha terminal do resolve — bloqueia bypassCache / resolve=1 em cascata. */
export type StreamResolveTerminalFailure = '404' | '429'

let lastStreamResolveTerminalFailure: StreamResolveTerminalFailure | null = null

export function isStreamResolveCoolingDown(): boolean {
  return Date.now() < streamResolveCooldownUntil
}

export function getStreamResolveCooldownRemainingMs(): number {
  return Math.max(0, streamResolveCooldownUntil - Date.now())
}

export function getLastStreamResolveTerminalFailure(): StreamResolveTerminalFailure | null {
  return lastStreamResolveTerminalFailure
}

/** 404 ou 429: não dispare segunda tentativa automática. */
export function isStreamResolveTerminalFailure(): boolean {
  return (
    lastStreamResolveTerminalFailure === '404' ||
    lastStreamResolveTerminalFailure === '429' ||
    isStreamResolveCoolingDown()
  )
}

function clearStreamResolveTerminalFailure(): void {
  lastStreamResolveTerminalFailure = null
}

function markStreamResolveTerminalFailure(
  reason: StreamResolveTerminalFailure,
): void {
  lastStreamResolveTerminalFailure = reason
}

function tripStreamResolveCooldown(retryAfterHeader: string | null): void {
  let ms = RESOLVE_COOLDOWN_DEFAULT_MS
  if (retryAfterHeader?.trim()) {
    const seconds = Number(retryAfterHeader)
    if (Number.isFinite(seconds) && seconds > 0) {
      ms = Math.round(seconds * 1000)
    } else {
      const until = Date.parse(retryAfterHeader)
      if (Number.isFinite(until)) {
        ms = Math.max(0, until - Date.now())
      }
    }
  }
  ms = Math.min(Math.max(ms, RESOLVE_COOLDOWN_MIN_MS), RESOLVE_COOLDOWN_MAX_MS)
  streamResolveCooldownUntil = Date.now() + ms
  markStreamResolveTerminalFailure('429')
  console.warn(
    `[audio-resolve] HTTP 429 — sem retentativas até ${new Date(streamResolveCooldownUntil).toISOString()} (${Math.ceil(ms / 1000)}s)`,
  )
}

function writeMemoryCache(
  track: YoutubeResolveTrack,
  match: ResolvedAudioMatch,
) {
  if (!match?.videoId) return
  resolveMemoryCache.set(cacheKey(track), {
    match: { ...match },
    at: Date.now(),
  })
}

function readMemoryCache(
  track: YoutubeResolveTrack,
): ResolvedAudioMatch | null {
  const entry = resolveMemoryCache.get(cacheKey(track))
  if (!entry?.match?.videoId) return null
  if (Date.now() - entry.at > AUDIO_CACHE_TTL_MS) {
    resolveMemoryCache.delete(cacheKey(track))
    return null
  }
  return { ...entry.match }
}

/** Segundos a partir de duration_ms — null se ausente/0 (nunca envia duration=0). */
function resolveDurationSec(track: YoutubeResolveTrack): number | null {
  const ms = track.duration_ms
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  const sec = Math.round(ms / 1000)
  return sec > 0 ? sec : null
}

function buildResolveSearchParams(
  track: YoutubeResolveTrack,
  options?: Pick<
    ResolveYoutubeOptions,
    | 'preferSource'
    | 'excludeSource'
    | 'bypassCache'
    | 'forceTranscode'
    | 'prefetch'
    | 'excludeVideoIds'
  >,
): URLSearchParams {
  const artist = track.artists?.[0]?.name ?? ''
  const title = track.name ?? ''
  const query = `${title} ${artist}`.trim()
  const quality = getAudioSettings().quality
  const params = new URLSearchParams()
  params.set('query', query)
  if (title) params.set('title', title)
  if (artist) params.set('artist', artist)
  const durationSec = resolveDurationSec(track)
  if (durationSec != null) {
    params.set('duration', String(durationSec))
  }
  params.set('mode', 'audio')
  params.set('quality', quality)
  const prefer =
    options?.preferSource === options?.excludeSource
      ? undefined
      : options?.preferSource
  if (prefer === 'youtube' || prefer === 'soundcloud') {
    params.set('preferSource', prefer)
  }
  if (
    options?.excludeSource === 'youtube' ||
    options?.excludeSource === 'soundcloud'
  ) {
    params.set('excludeSource', options.excludeSource)
  }
  if (options?.bypassCache || options?.forceTranscode) {
    params.set('bypassCache', '1')
  }
  if (options?.forceTranscode) {
    params.set('forceTranscode', '1')
  }
  if (options?.prefetch) {
    params.set('prefetch', '1')
  }
  const excludeVideoIds = (options?.excludeVideoIds ?? []).filter((id) =>
    YOUTUBE_VIDEO_ID_RE.test(id),
  )
  if (excludeVideoIds.length > 0) {
    params.set('excludeVideoIds', excludeVideoIds.join(','))
  }
  return params
}

function invalidateCache(track: YoutubeResolveTrack) {
  resolveMemoryCache.delete(cacheKey(track))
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
 * Resolve match YouTube/SoundCloud (videoId + source) para mode=audio.
 * Cache local: azuri_stream_audio_${track.id}
 */
export async function resolveAudioStream(
  track: YoutubeResolveTrack,
  signalOrOptions?: AbortSignal | ResolveYoutubeOptions,
): Promise<ResolvedAudioMatch | null> {
  // Faixas do Studio / release_tracks já têm stream direto
  if (track.audioUrl?.trim()) {
    return null
  }

  clearLegacyYoutubeCaches()

  const options = normalizeResolveOptions(signalOrOptions)
  if (options.bypassCache) {
    invalidateCache(track)
    resolveMemoryCache.delete(cacheKey(track))
  } else if (!options.excludeVideoIds?.length) {
    const mem = readMemoryCache(track)
    if (mem?.videoId) return mem

    const cached = readCacheEntry(track)
    // Cache legado sem source: revalida no backend (priorização HTTP vs HLS)
    if (cached?.videoId && cached.source) {
      const fromDisk: ResolvedAudioMatch = {
        videoId: cached.videoId,
        title: cached.title,
        duration: cached.duration,
        source: cached.source,
        mode: 'audio',
      }
      writeMemoryCache(track, fromDisk)
      return fromDisk
    }
    if (cached?.videoId && !cached.source) {
      invalidateCache(track)
    }
  }

  // 429 recente: não dispare /resolve, nem resolve=1, nem bypassCache
  if (isStreamResolveCoolingDown()) {
    return null
  }

  // Prefetch de fila = secundário: abortável ao abrir Artista/Álbum
  let prefetchUnregister: (() => void) | null = null
  let resolveOptions = options
  if (options.prefetch) {
    const prefetchController = new AbortController()
    prefetchUnregister = registerSecondaryRequest(prefetchController, 'prefetch')
    const parent = options.signal
    if (parent) {
      const onParentAbort = () => {
        try {
          prefetchController.abort(parent.reason)
        } catch {
          // ignore
        }
      }
      if (parent.aborted) onParentAbort()
      else parent.addEventListener('abort', onParentAbort, { once: true })
    }
    resolveOptions = { ...options, signal: prefetchController.signal }
  }

  const params = buildResolveSearchParams(track, resolveOptions)
  const inFlightKey = `${cacheKey(track)}?${params.toString()}`
  let shared = resolveInFlight.get(inFlightKey)
  if (!shared) {
    shared = fetchResolvedMatch(track, resolveOptions, params).finally(() => {
      prefetchUnregister?.()
      if (resolveInFlight.get(inFlightKey) === shared) {
        resolveInFlight.delete(inFlightKey)
      }
    })
    resolveInFlight.set(inFlightKey, shared)
  } else {
    prefetchUnregister?.()
  }
  return raceWithSignal(shared, resolveOptions.signal)
}

/**
 * Resolve em voo por faixa + opções: prefetch e playTrack (ou duplo clique)
 * da mesma faixa compartilham um único fetch de /api/stream/resolve.
 */
const resolveInFlight = new Map<string, Promise<ResolvedAudioMatch | null>>()

/** O fetch compartilhado não é abortado; quem cancelou só deixa de esperar. */
function raceWithSignal(
  promise: Promise<ResolvedAudioMatch | null>,
  signal?: AbortSignal,
): Promise<ResolvedAudioMatch | null> {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    const onAbort = () => resolve(null)
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    })
  })
}

async function fetchResolvedMatch(
  track: YoutubeResolveTrack,
  options: ResolveYoutubeOptions,
  params: URLSearchParams,
): Promise<ResolvedAudioMatch | null> {
  try {
    if (options.signal?.aborted) return null
    if (isStreamResolveCoolingDown()) return null

    // Novo fetch: limpa falha terminal anterior (exceto cooldown 429 ativo)
    if (!isStreamResolveCoolingDown()) clearStreamResolveTerminalFailure()

    const response = await fetchWithColdStartRetry(
      `${RESOLVE_URL}?${params.toString()}`,
      { headers: { Accept: 'application/json' }, signal: options.signal },
    )

    let data: ResolveResponse | null = null

    if (response.status === 429) {
      // Não chamar /api/stream?resolve=1 nem bypassCache em cascata
      tripStreamResolveCooldown(response.headers.get('Retry-After'))
      return null
    }

    if (response.ok) {
      clearStreamResolveTerminalFailure()
      data = (await response.json()) as ResolveResponse
    } else if (response.status === 404) {
      // Sem fonte: encerra a faixa — sem resolve=1 / bypassCache
      markStreamResolveTerminalFailure('404')
      return null
    } else {
      // Outros erros (5xx…): sem cascata resolve=1 — evita rajada após falha
      console.warn(
        '[audio-resolve] Falha ao resolver áudio:',
        response.status,
      )
      return null
    }

    // Embed: backend já escolheu o vídeo — vai direto ao YT.Player, sem
    // validação HTTP/heurística (que geraria retries e chamadas ao proxy)
    const embedVideoId = data ? extractYoutubeEmbedVideoId(data) : null
    if (data && embedVideoId) {
      // Estado transitório — memória sim (troca rápida); localStorage não
      const embedMatch: ResolvedAudioMatch = {
        videoId: embedVideoId,
        title: data.title,
        duration: data.duration,
        source: 'youtube',
        mode: 'youtube-embed',
        alternatives: Array.isArray(data.alternatives)
          ? data.alternatives.filter(
              (id) => typeof id === 'string' && id && id !== embedVideoId,
            )
          : [],
      }
      writeMemoryCache(track, embedMatch)
      return embedMatch
    }

    if (!data?.videoId) return null

    if (!isValidResolveMatch(track, data)) {
      // Cypher/coletivo: score alto + título/duração → aceita sem todos os artistas
      if (isHighConfidenceBackendMatch(track, data)) {
        console.warn(
          '[audio-resolve] Match de confiança (score>=100, título/duração) — aceitando sem exigir todos os artistas:',
          data.title,
          data.score,
          data.source,
        )
      } else if (
        !options.preferSource &&
        !options.excludeSource &&
        !options.bypassCache &&
        !options.forceTranscode &&
        !options.excludeVideoIds?.length
      ) {
        // Recovery (preferSource/bypassCache/forceTranscode/excludeSource): backend já validou
        console.warn(
          '[audio-resolve] Candidato rejeitado por título/artista/duração:',
          data.title,
          data.duration,
        )
        return null
      } else {
        console.warn(
          '[audio-resolve] Match frouxo no recovery — aceitando:',
          data.title,
          data.source,
        )
      }
    }

    const isProxyMode = data.mode === 'proxy'
    const streamUrl = absolutizeStreamProxyUrl(data.streamUrl) ?? undefined
    const fallbackVideoId =
      typeof data.fallbackVideoId === 'string' &&
      YOUTUBE_VIDEO_ID_RE.test(data.fallbackVideoId.trim())
        ? data.fallbackVideoId.trim()
        : undefined
    const audioMatch: ResolvedAudioMatch = {
      videoId: data.videoId,
      title: data.title,
      duration: data.duration,
      source: data.source,
      mode: isProxyMode ? 'proxy' : 'audio',
      ...(streamUrl ? { streamUrl } : {}),
      ...(fallbackVideoId ? { fallbackVideoId } : {}),
    }
    // Prefetch e play: memória sempre; disco também (Next sem rede)
    writeMemoryCache(track, audioMatch)
    // Disco só para mode audio estável (proxy+fallbackVideoId é estado fresco)
    if (!isProxyMode) {
      writeCache(track, {
        videoId: data.videoId,
        title: data.title,
        duration: data.duration,
        source: data.source,
      })
    }

    return audioMatch
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') return null
    console.warn('[audio-resolve] Erro ao resolver áudio:', error)
    return null
  }
}

/**
 * Resolve videoId YouTube/SoundCloud para mode=audio (áudio oficial).
 * Cache local: azuri_stream_audio_${track.id}
 */
export async function resolveYoutubeVideoId(
  track: YoutubeResolveTrack,
  signalOrOptions?: AbortSignal | ResolveYoutubeOptions,
): Promise<string | null> {
  const match = await resolveAudioStream(track, signalOrOptions)
  return match?.videoId ?? null
}
