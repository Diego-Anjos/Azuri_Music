import { buildStreamProxyUrl, type StreamProxyParams } from './audioSettingsService'
import type { ExploreTrack } from './exploreCatalog'
import { resolveAudioStream, type ResolveYoutubeOptions } from './youtubeResolveService'

export type GuestStreamSources = {
  /** URLs em ordem de tentativa: a próxima entra se o <audio> der erro. */
  urls: string[]
}

type RecoveryOptions = Pick<
  ResolveYoutubeOptions,
  'preferSource' | 'excludeSource' | 'bypassCache' | 'forceTranscode'
>

const YOUTUBE_RECOVERY: RecoveryOptions = {
  preferSource: 'youtube',
  excludeSource: 'soundcloud',
  bypassCache: true,
}
const SOUNDCLOUD_RECOVERY: RecoveryOptions = {
  preferSource: 'soundcloud',
  excludeSource: 'youtube',
  bypassCache: true,
}
const SOUNDCLOUD_TRANSCODE: RecoveryOptions = {
  preferSource: 'soundcloud',
  bypassCache: true,
  forceTranscode: true,
}

/**
 * Mesmo pipeline do player principal (usePlayerStore.startPlayback +
 * handleStreamLoadFailure): resolve no :3001 e toca pelo proxy /api/stream.
 * Studio/vitrine tocam o audioUrl direto; o preview_url do Spotify (quase
 * sempre null) só entra quando o :3001 não encontra nenhuma fonte.
 */
export async function resolveGuestStream(
  track: ExploreTrack,
  signal: AbortSignal,
): Promise<GuestStreamSources | null> {
  if (track.audioUrl) return { urls: [track.audioUrl] }
  if (!track.isGlobal) return null

  const artist = track.artistNames?.[0] ?? track.artistNick
  const resolveTrack = {
    id: track.externalId,
    name: track.title,
    artists: (track.artistNames ?? [artist]).map((name) => ({ name })),
    duration_ms: track.durationSec > 0 ? track.durationSec * 1000 : undefined,
  }
  const baseParams: StreamProxyParams = {
    query: `${track.title} ${artist}`.trim(),
    title: track.title,
    artist,
    duration: track.durationSec > 0 ? track.durationSec : undefined,
    mode: 'audio',
  }
  const proxyUrl = (options: RecoveryOptions = {}) =>
    buildStreamProxyUrl({ ...baseParams, ...options })

  const urls: string[] = []

  // Prévia usa só <audio> — youtube-embed (anti-bot) não tem URL de /api/stream
  const isProxyable = (match: Awaited<ReturnType<typeof resolveAudioStream>>) =>
    Boolean(match?.videoId) && match?.mode !== 'youtube-embed'

  const primary = await resolveAudioStream(resolveTrack, { signal }).catch(() => null)
  if (signal.aborted) return null

  if (primary?.mode === 'youtube-embed') {
    // Sem /api/stream nem recovery SoundCloud — só a prévia do Spotify
  } else if (isProxyable(primary)) {
    urls.push(proxyUrl())
    if (primary?.source === 'soundcloud') {
      urls.push(proxyUrl(SOUNDCLOUD_TRANSCODE), proxyUrl(YOUTUBE_RECOVERY))
    } else {
      urls.push(proxyUrl(SOUNDCLOUD_RECOVERY))
    }
  } else {
    // Validação local rígida rejeitou (ou 404): recovery do backend aceita match frouxo.
    const recovery = await resolveAudioStream(resolveTrack, {
      signal,
      ...YOUTUBE_RECOVERY,
    }).catch(() => null)
    if (signal.aborted) return null
    if (isProxyable(recovery)) {
      urls.push(proxyUrl(YOUTUBE_RECOVERY), proxyUrl(SOUNDCLOUD_RECOVERY))
    }
  }

  if (track.previewUrl) urls.push(track.previewUrl)
  return urls.length > 0 ? { urls } : null
}
