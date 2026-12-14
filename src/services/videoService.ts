import { STREAM_API_URL } from '../lib/apiConfig'
import { registerSecondaryRequest } from '../lib/navigationPriority'

const VIDEO_API = `${STREAM_API_URL}/api/video`
const CACHE_PREFIX = 'azuri_stream_video_'
const LEGACY_CACHE_PREFIX = 'azuri_video_v2_'
const PIN_PREFIX = 'azuri_video_pin_v2_'
const CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 3

export type VideoKind =
  | 'official_clip'
  | 'visualizer'
  | 'lyric_video'
  | 'other'

export type OfficialVideoAlternative = {
  videoId: string
  title: string
  channel?: string
  thumbnail: string
  isOfficialClip: boolean
  videoKind: VideoKind
}

export type OfficialVideoResult = {
  videoId: string
  title: string
  channel?: string
  thumbnail: string
  isOfficialClip: boolean
  videoKind: VideoKind
  alternatives: OfficialVideoAlternative[]
}

type CacheEntry = {
  result: OfficialVideoResult
  mode: 'video'
  at: number
}

let legacyVideoCacheCleared = false

function clearLegacyVideoCaches() {
  if (legacyVideoCacheCleared || typeof localStorage === 'undefined') return
  legacyVideoCacheCleared = true
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (key.startsWith(LEGACY_CACHE_PREFIX)) toRemove.push(key)
    }
    for (const key of toRemove) localStorage.removeItem(key)
  } catch {
    // ignore
  }
}

export function extractYoutubeVideoId(input: string): string | null {
  const value = input.trim()
  if (!value) return null
  if (/^[\w-]{11}$/.test(value)) return value

  try {
    const url = new URL(value)
    if (url.hostname.includes('youtu.be')) {
      const id = url.pathname.replace(/^\//, '').slice(0, 11)
      return /^[\w-]{11}$/.test(id) ? id : null
    }
    const v = url.searchParams.get('v')
    if (v && /^[\w-]{11}$/.test(v)) return v
    const embed = url.pathname.match(/\/(?:embed|shorts)\/([\w-]{11})/)
    if (embed?.[1]) return embed[1]
  } catch {
    // ignore invalid URL
  }
  return null
}

function cacheKey(trackId: string | undefined, title: string, artist: string, durationSec: number) {
  if (trackId?.trim()) {
    return `${CACHE_PREFIX}${trackId.trim()}`
  }
  return `${CACHE_PREFIX}${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}::${Math.round(durationSec || 0)}`
}

function pinKey(title: string, artist: string) {
  return `${PIN_PREFIX}${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`
}

function normalizeVideoKind(value: unknown): VideoKind {
  if (
    value === 'official_clip' ||
    value === 'visualizer' ||
    value === 'lyric_video' ||
    value === 'other'
  ) {
    return value
  }
  return 'other'
}

function normalizeAlternative(
  alt: Partial<OfficialVideoAlternative>,
): OfficialVideoAlternative | null {
  if (!alt.videoId) return null
  const videoKind = normalizeVideoKind(alt.videoKind)
  return {
    videoId: alt.videoId,
    title: alt.title ?? '',
    channel: alt.channel,
    thumbnail:
      alt.thumbnail ?? `https://i.ytimg.com/vi/${alt.videoId}/hqdefault.jpg`,
    isOfficialClip:
      alt.isOfficialClip !== false &&
      (videoKind === 'official_clip' ||
        videoKind === 'visualizer' ||
        alt.isOfficialClip === true),
    videoKind,
  }
}

function normalizeResult(
  data: Partial<OfficialVideoResult>,
  fallbackTitle: string,
): OfficialVideoResult | null {
  if (!data.videoId) return null
  const videoKind = normalizeVideoKind(data.videoKind)
  const alternatives = Array.isArray(data.alternatives)
    ? data.alternatives
        .map((alt) => normalizeAlternative(alt))
        .filter((alt): alt is OfficialVideoAlternative => Boolean(alt))
    : []

  return {
    videoId: data.videoId,
    title: data.title ?? fallbackTitle,
    channel: data.channel,
    thumbnail:
      data.thumbnail ?? `https://i.ytimg.com/vi/${data.videoId}/hqdefault.jpg`,
    isOfficialClip:
      videoKind === 'official_clip' ||
      videoKind === 'visualizer' ||
      data.isOfficialClip !== false,
    videoKind,
    alternatives,
  }
}

export function videoKindLabel(kind: VideoKind): string {
  switch (kind) {
    case 'official_clip':
      return 'Clipe Oficial'
    case 'visualizer':
      return 'Visualizer'
    case 'lyric_video':
      return 'Lyric Video'
    default:
      return 'Versão Visual'
  }
}

function readCache(key: string): OfficialVideoResult | null {
  clearLegacyVideoCaches()
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CacheEntry
    if (!parsed?.result?.videoId) return null
    if (parsed.mode && parsed.mode !== 'video') return null
    if (Date.now() - parsed.at > CACHE_TTL_MS) return null
    return normalizeResult(parsed.result, parsed.result.title)
  } catch {
    return null
  }
}

function writeCache(key: string, result: OfficialVideoResult) {
  try {
    const entry: CacheEntry = { result, mode: 'video', at: Date.now() }
    localStorage.setItem(key, JSON.stringify(entry))
  } catch {
    // ignore quota
  }
}

/** Clipe fixado manualmente pelo utilizador para a faixa. */
export function readPinnedVideoId(title: string, artist: string): string | null {
  try {
    const raw = localStorage.getItem(pinKey(title, artist))
    if (!raw) return null
    return extractYoutubeVideoId(raw)
  } catch {
    return null
  }
}

export function writePinnedVideoId(
  title: string,
  artist: string,
  videoId: string,
) {
  try {
    localStorage.setItem(pinKey(title, artist), videoId)
  } catch {
    // ignore quota
  }
}

export function clearPinnedVideoId(title: string, artist: string) {
  try {
    localStorage.removeItem(pinKey(title, artist))
  } catch {
    // ignore
  }
}

function combineAbortSignals(
  ...signals: Array<AbortSignal | null | undefined>
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const cleanups: Array<() => void> = []

  for (const signal of signals) {
    if (!signal) continue
    if (signal.aborted) {
      try {
        controller.abort(signal.reason)
      } catch {
        // ignore
      }
      continue
    }
    const onAbort = () => {
      try {
        controller.abort(signal.reason)
      } catch {
        // ignore
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => signal.removeEventListener('abort', onAbort))
  }

  return {
    signal: controller.signal,
    dispose: () => {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

export async function resolveOfficialMusicVideo(input: {
  title: string
  artist: string
  trackId?: string
  durationSec?: number
  signal?: AbortSignal
  /** Força nova busca no backend (ignora cache). */
  refresh?: boolean
}): Promise<OfficialVideoResult | null> {
  clearLegacyVideoCaches()

  const title = input.title.trim()
  const artist = input.artist.trim()
  if (!title) return null

  const pinned = readPinnedVideoId(title, artist)
  const durationSec =
    input.durationSec && input.durationSec > 0 ? input.durationSec : 0
  const key = cacheKey(input.trackId, title, artist, durationSec)
  const cached = input.refresh ? null : readCache(key)

  if (cached && !pinned) return cached

  let result: OfficialVideoResult | null = cached

  if (!result) {
    const params = new URLSearchParams()
    params.set('title', title)
    if (artist) params.set('artist', artist)
    if (durationSec > 0) params.set('duration', String(Math.round(durationSec)))
    params.set('mode', 'video')
    if (input.refresh) params.set('refresh', '1')

    // Pedido secundário: pode ser abortado ao abrir Artista/Álbum
    const localController = new AbortController()
    const unregister = registerSecondaryRequest(localController, 'video')
    const combined = combineAbortSignals(input.signal, localController.signal)

    let res: Response
    try {
      res = await fetch(`${VIDEO_API}?${params.toString()}`, {
        signal: combined.signal,
      })
    } catch (error) {
      combined.dispose()
      unregister()
      throw error
    }
    combined.dispose()
    unregister()

    if (!res.ok) {
      if (!pinned) return null
      return {
        videoId: pinned,
        title,
        thumbnail: `https://i.ytimg.com/vi/${pinned}/hqdefault.jpg`,
        isOfficialClip: true,
        videoKind: 'official_clip',
        alternatives: [],
      }
    }

    const data = (await res.json()) as Partial<OfficialVideoResult>
    result = normalizeResult(data, title)
    if (!result) {
      if (!pinned) return null
      return {
        videoId: pinned,
        title,
        thumbnail: `https://i.ytimg.com/vi/${pinned}/hqdefault.jpg`,
        isOfficialClip: true,
        videoKind: 'official_clip',
        alternatives: [],
      }
    }
    writeCache(key, result)
  }

  if (pinned) {
    const fromAlts = result.alternatives.find((alt) => alt.videoId === pinned)
    const altPool = [
      {
        videoId: result.videoId,
        title: result.title,
        channel: result.channel,
        thumbnail: result.thumbnail,
        isOfficialClip: result.isOfficialClip,
        videoKind: result.videoKind,
      },
      ...result.alternatives.filter((alt) => alt.videoId !== pinned),
    ].filter((alt) => alt.videoId !== pinned)

    return {
      videoId: pinned,
      title: fromAlts?.title ?? result.title,
      channel: fromAlts?.channel ?? result.channel,
      thumbnail:
        fromAlts?.thumbnail ??
        `https://i.ytimg.com/vi/${pinned}/hqdefault.jpg`,
      isOfficialClip: fromAlts?.isOfficialClip ?? true,
      videoKind: fromAlts?.videoKind ?? 'official_clip',
      alternatives: altPool.slice(0, 4),
    }
  }

  return result
}
