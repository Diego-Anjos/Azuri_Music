/**
 * Player YouTube IFrame (fallback `mode: 'youtube-embed'`) — instância única.
 *
 * O iframe é criado no 1º gesto do usuário (antes de qualquer fetch de resolve)
 * com allow="autoplay; encrypted-media". loadVideoById / playVideo só rodam após
 * onReady e com o iframe ainda conectado ao DOM (senão o videoId fica pendente).
 */

const IFRAME_API_SRC = 'https://www.youtube.com/iframe_api'
const IFRAME_ALLOW = 'autoplay; encrypted-media'

/** window CustomEvent<{ videoId, duration }>: 1º getDuration() > 0 de cada vídeo. */
export const YOUTUBE_EMBED_METADATA_EVENT = 'azuri:youtube-embed-metadata'

export type YoutubeEmbedMetadataDetail = { videoId: string; duration: number }

export const YT_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const

interface YTPlayer {
  loadVideoById: (videoId: string) => void
  cueVideoById: (videoId: string) => void
  playVideo: () => void
  pauseVideo: () => void
  stopVideo: () => void
  mute: () => void
  unMute: () => void
  setVolume: (volume: number) => void
  seekTo: (seconds: number, allowSeekAhead: boolean) => void
  getCurrentTime: () => number
  getDuration: () => number
  getIframe?: () => HTMLElement
  getVideoLoadedFraction?: () => number
  getVideoData?: () => { video_id?: string }
}

interface YTPlayerOptions {
  playerVars?: Record<string, string | number>
  events: {
    onReady?: () => void
    onStateChange?: (event: { data: number }) => void
    onError?: (event: { data: number }) => void
  }
}

interface YTNamespace {
  Player: new (element: HTMLElement, options: YTPlayerOptions) => YTPlayer
}

type YoutubeWindow = Window & {
  YT?: Partial<YTNamespace>
  onYouTubeIframeAPIReady?: () => void
}

export type YoutubeEmbedHandlers = {
  onStateChange?: (state: number) => void
  onError?: (code: number) => void
}

let host: HTMLDivElement | null = null
let iframe: HTMLIFrameElement | null = null
let player: YTPlayer | null = null
let playerReady = false
let preinitRequested = false
let apiPromise: Promise<YTNamespace> | null = null
let currentVideoId: string | null = null
let pending: { videoId: string; autoplay: boolean } | null = null
let volumeState = { volume: 1, muted: false }
let handlers: YoutubeEmbedHandlers = {}
let playerState: number = YT_STATE.UNSTARTED

function ytWindow(): YoutubeWindow {
  return window as YoutubeWindow
}

/** Carrega a IFrame API uma vez (compatível com o loader do react-player). */
export function loadYoutubeIframeApi(): Promise<YTNamespace> {
  if (apiPromise) return apiPromise
  apiPromise = new Promise<YTNamespace>((resolve) => {
    const w = ytWindow()
    const ready = () => {
      if (typeof w.YT?.Player === 'function') {
        resolve(w.YT as YTNamespace)
        return true
      }
      return false
    }
    if (ready()) return

    const previous = w.onYouTubeIframeAPIReady
    w.onYouTubeIframeAPIReady = () => {
      previous?.()
      ready()
    }
    // Outro loader pode sobrescrever o callback global — polling de segurança
    const poll = window.setInterval(() => {
      if (ready()) window.clearInterval(poll)
    }, 250)

    if (!document.querySelector(`script[src="${IFRAME_API_SRC}"]`)) {
      const script = document.createElement('script')
      script.src = IFRAME_API_SRC
      script.async = true
      document.head.appendChild(script)
    }
  })
  return apiPromise
}

function embedSrc(): string {
  const params = new URLSearchParams({
    enablejsapi: '1',
    playsinline: '1',
    controls: '0',
    disablekb: '1',
    origin: window.location.origin,
  })
  return `https://www.youtube.com/embed/?${params.toString()}`
}

/** true quando o YT.Player está pronto e o iframe ainda está no documento. */
function isPlayerAttached(): boolean {
  if (!player || !playerReady) return false
  try {
    const frame = player.getIframe?.() ?? iframe
    return Boolean(frame?.isConnected)
  } catch {
    return false
  }
}

function resetDetachedPlayer(): void {
  iframe = null
  player = null
  playerReady = false
  playerState = YT_STATE.UNSTARTED
}

function createIframe(): void {
  if (!host) return
  if (iframe && !iframe.isConnected) resetDetachedPlayer()
  // Já há iframe (ou criação em andamento) — não duplica.
  if (iframe) return

  const el = document.createElement('iframe')
  el.setAttribute('allow', IFRAME_ALLOW)
  el.setAttribute('title', 'Azuri YouTube audio')
  el.setAttribute('aria-hidden', 'true')
  el.setAttribute('frameborder', '0')
  el.tabIndex = -1
  el.style.width = '100%'
  el.style.height = '100%'
  el.style.border = '0'
  el.src = embedSrc()
  host.appendChild(el)
  iframe = el

  void loadYoutubeIframeApi().then((YT) => {
    if (iframe !== el || player) return
    try {
      player = new YT.Player(el, {
        // Sem origin o postMessage da IFrame API mira youtube.com e o navegador bloqueia
        playerVars: { origin: window.location.origin },
        events: {
          onReady: () => {
            playerReady = true
            applyVolume()
            applyPending()
          },
          onStateChange: (event) => {
            playerState = event.data
            if (!currentVideoId) return
            handlers.onStateChange?.(event.data)
          },
          onError: (event) => {
            if (!currentVideoId) return
            handlers.onError?.(event.data)
          },
        },
      })
    } catch (error) {
      console.warn('[Azuri] YouTube embed: falha ao criar YT.Player', error)
      resetDetachedPlayer()
    }
  })
}

/** Container React onde o iframe é anexado — deve permanecer montado. */
export function registerYoutubeEmbedHost(el: HTMLDivElement | null): void {
  host = el
  if (!el) return
  if (iframe && !iframe.isConnected) resetDetachedPlayer()
  if (preinitRequested) createIframe()
}

/**
 * Chamar de forma síncrona dentro do 1º gesto (pointerdown/keydown):
 * cria o iframe já desbloqueado antes das chamadas de rede assíncronas.
 */
export function preinitYoutubeEmbedPlayer(): void {
  preinitRequested = true
  void loadYoutubeIframeApi()
  createIframe()
}

export function setYoutubeEmbedHandlers(next: YoutubeEmbedHandlers): void {
  handlers = next
}

function applyVolume(): void {
  if (!isPlayerAttached()) return
  try {
    if (volumeState.muted || volumeState.volume <= 0) {
      player!.mute()
      player!.setVolume(0)
      return
    }
    player!.unMute()
    player!.setVolume(Math.round(volumeState.volume * 100))
  } catch {
    // player ainda inicializando
  }
}

/**
 * Consome o videoId pendente só com onReady + iframe.isConnected.
 * Se ainda não estiver anexado, mantém `pending` para o próximo onReady/retry.
 */
function applyPending(): void {
  if (!pending) return
  if (!isPlayerAttached()) return
  const { videoId, autoplay } = pending
  pending = null
  try {
    if (autoplay) {
      player!.loadVideoById(videoId)
      applyVolume()
      player!.playVideo()
    } else {
      player!.cueVideoById(videoId)
      applyVolume()
    }
  } catch (error) {
    console.warn('[Azuri] YouTube embed: falha ao carregar vídeo', error)
    // Recoloca na fila se o DOM foi desconectado no meio da chamada.
    if (!isPlayerAttached()) {
      pending = { videoId, autoplay }
    }
  }
}

/** Carrega o videoId do fallback: unMute + setVolume + playVideo (se autoplay). */
export function loadYoutubeEmbedVideo(
  videoId: string,
  options: { autoplay: boolean },
): void {
  if (currentVideoId === videoId && !pending && isPlayerAttached()) {
    if (options.autoplay) playYoutubeEmbed()
    return
  }
  currentVideoId = videoId
  playerState = YT_STATE.UNSTARTED
  // Guarda o videoId até onReady + iframe conectado.
  pending = { videoId, autoplay: options.autoplay }
  if (!iframe?.isConnected) preinitYoutubeEmbedPlayer()
  applyPending()
}

export function playYoutubeEmbed(): void {
  if (pending) {
    pending.autoplay = true
    applyPending()
    return
  }
  if (!isPlayerAttached() || !currentVideoId) return
  try {
    applyVolume()
    player!.playVideo()
  } catch {
    // ignore
  }
}

export function pauseYoutubeEmbed(): void {
  if (pending) {
    pending.autoplay = false
    return
  }
  if (!isPlayerAttached() || !currentVideoId) return
  try {
    player!.pauseVideo()
  } catch {
    // ignore
  }
}

export function stopYoutubeEmbed(): void {
  pending = null
  if (!currentVideoId) return
  currentVideoId = null
  playerState = YT_STATE.UNSTARTED
  if (!isPlayerAttached()) return
  try {
    player!.stopVideo()
  } catch {
    // ignore
  }
}

/** true após onReady com iframe ainda no DOM. */
export function isYoutubeEmbedReady(): boolean {
  return isPlayerAttached()
}

export function setYoutubeEmbedVolume(volume: number, muted: boolean): void {
  volumeState = { volume, muted }
  applyVolume()
}

export function seekYoutubeEmbed(fraction: number): boolean {
  if (!isPlayerAttached() || !currentVideoId) return false
  try {
    const duration = player!.getDuration()
    if (!Number.isFinite(duration) || duration <= 0) return false
    player!.seekTo(Math.max(0, Math.min(1, fraction)) * duration, true)
    return true
  } catch {
    return false
  }
}

/** Seek absoluto em segundos (prévias 0–30s / restart). */
export function seekYoutubeEmbedSeconds(seconds: number): boolean {
  if (!isPlayerAttached() || !currentVideoId) return false
  try {
    const duration = Number(player!.getDuration()) || 0
    const max = duration > 0 ? duration : Number.POSITIVE_INFINITY
    player!.seekTo(Math.max(0, Math.min(seconds, max)), true)
    return true
  } catch {
    return false
  }
}

/** YT.Player em reprodução (state === 1) com um vídeo do fallback carregado. */
export function isYoutubeEmbedPlaying(): boolean {
  return (
    Boolean(currentVideoId) &&
    !pending &&
    isPlayerAttached() &&
    playerState === YT_STATE.PLAYING
  )
}

/** Estado bruto do YT.Player (−1…5). */
export function getYoutubeEmbedPlayerState(): number {
  return playerState
}

export function getYoutubeEmbedProgress(): {
  currentTime: number
  duration: number
  /** Vídeo que o YT.Player de fato carregou (null = API não informou). */
  loadedVideoId: string | null
} {
  if (!isPlayerAttached() || !currentVideoId || pending) {
    return { currentTime: 0, duration: 0, loadedVideoId: null }
  }
  try {
    return {
      currentTime: Number(player!.getCurrentTime()) || 0,
      duration: Number(player!.getDuration()) || 0,
      loadedVideoId: player!.getVideoData?.()?.video_id || null,
    }
  } catch {
    return { currentTime: 0, duration: 0, loadedVideoId: null }
  }
}

/** Fração 0–1 já bufferizada no YT.Player (getVideoLoadedFraction). */
export function getYoutubeEmbedLoadedFraction(): number {
  if (!isPlayerAttached() || !currentVideoId || pending) return 0
  try {
    const fraction = player!.getVideoLoadedFraction?.()
    if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return 0
    return Math.min(1, Math.max(0, fraction))
  } catch {
    return 0
  }
}
