import { buildStreamProxyUrl, type StreamProxyParams } from './audioSettingsService'
import type { ExploreTrack } from './exploreCatalog'
import {
  isStreamResolveCoolingDown,
  isStreamResolveTerminalFailure,
  resolveAudioStream,
  type ResolvedAudioMatch,
  type ResolveYoutubeOptions,
} from './youtubeResolveService'

/** Alias pedido: mesma consulta a `/api/stream/resolve`. */
export const resolveTrackStream = resolveAudioStream

export type GuestStreamSources = {
  /** URLs em ordem de tentativa: a próxima entra se o <audio> der erro. */
  urls: string[]
  /**
   * Fallback youtube-embed (anti-bot): sem URL de /api/stream — tocar via
   * YT.Player oculto quando preview_url falha ou está vazia.
   */
  youtubeEmbedVideoId?: string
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

function embedVideoId(match: ResolvedAudioMatch | null | undefined): string | null {
  const id = match?.videoId?.trim()
  if (!id) return null
  if (match?.mode === 'youtube-embed') return id
  return null
}

function isProxyable(match: ResolvedAudioMatch | null | undefined): boolean {
  return Boolean(match?.videoId) && match?.mode !== 'youtube-embed'
}

/**
 * Mesmo pipeline do player principal (usePlayerStore.startPlayback +
 * handleStreamLoadFailure): resolve no :3001 e toca pelo proxy /api/stream.
 * Studio/vitrine tocam o audioUrl direto; preview_url do Spotify entra como
 * 1ª tentativa; se o resolve vier como youtube-embed, devolve o videoId para
 * o YT.Player oculto das prévias.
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
  let youtubeEmbedVideoId: string | undefined

  // Prévia do Spotify (quando existe) tenta primeiro no <audio>
  if (track.previewUrl) urls.push(track.previewUrl)

  const primary = await resolveTrackStream(resolveTrack, { signal }).catch(() => null)
  if (signal.aborted) return null

  const primaryEmbed = embedVideoId(primary)
  if (primaryEmbed) {
    youtubeEmbedVideoId = primaryEmbed
  } else if (isProxyable(primary)) {
    urls.push(proxyUrl())
    if (primary?.source === 'soundcloud') {
      urls.push(proxyUrl(SOUNDCLOUD_TRANSCODE), proxyUrl(YOUTUBE_RECOVERY))
    } else {
      urls.push(proxyUrl(SOUNDCLOUD_RECOVERY))
    }
  } else if (
    !isStreamResolveCoolingDown() &&
    !isStreamResolveTerminalFailure()
  ) {
    // Só recovery frouxo se o resolve não foi 404/429 (sem bypassCache em cascata).
    const recovery = await resolveTrackStream(resolveTrack, {
      signal,
      ...YOUTUBE_RECOVERY,
    }).catch(() => null)
    if (signal.aborted) return null

    const recoveryEmbed = embedVideoId(recovery)
    if (recoveryEmbed) {
      youtubeEmbedVideoId = recoveryEmbed
    } else if (isProxyable(recovery)) {
      urls.push(proxyUrl(YOUTUBE_RECOVERY), proxyUrl(SOUNDCLOUD_RECOVERY))
    }
  }

  if (urls.length === 0 && !youtubeEmbedVideoId) return null
  return { urls, youtubeEmbedVideoId }
}
