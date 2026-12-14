import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExploreTrack } from '../services/exploreCatalog'
import { resolveGuestStream } from '../services/guestStreamResolver'
import {
  getYoutubeEmbedProgress,
  isYoutubeEmbedPlaying,
  isYoutubeEmbedReady,
  loadYoutubeEmbedVideo,
  pauseYoutubeEmbed,
  playYoutubeEmbed,
  preinitYoutubeEmbedPlayer,
  seekYoutubeEmbedSeconds,
  setYoutubeEmbedHandlers,
  stopYoutubeEmbed,
  YT_STATE,
} from '../services/youtubeEmbedPlayer'

export const GUEST_PREVIEW_LIMIT_SEC = 30
/** Tempo máximo para a prévia sair de "Carregando…" (áudio ou YT). */
const PREVIEW_LOAD_TIMEOUT_MS = 10_000

export function formatPreviewTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** Estado de reprodução de uma faixa/lançamento exibido nos cards. */
export type TrackPreviewState = {
  isCurrent: boolean
  isPlaying: boolean
  isLoading: boolean
  /** Pausado automaticamente em 0:30. */
  isEnded: boolean
  /** Nenhuma fonte de áudio encontrada / falha ao carregar. */
  isError: boolean
}

export const IDLE_PREVIEW_STATE: TrackPreviewState = {
  isCurrent: false,
  isPlaying: false,
  isLoading: false,
  isEnded: false,
  isError: false,
}

export type GuestPreviewStatus =
  | 'idle'
  | 'loading'
  | 'playing'
  | 'paused'
  /** Pausado automaticamente em 0:30 — prévia encerrada. */
  | 'limit'
  /** Faixa curta (≤ 30s) tocou até o fim. */
  | 'finished'
  | 'error'

type UseGuestPreviewOptions = {
  onLimitReached?: (track: ExploreTrack) => void
  /** Sessão autenticada: toca a faixa inteira (a trava de 30s é só para visitantes). */
  unlimited?: boolean
}

export type GuestPreview = {
  track: ExploreTrack | null
  status: GuestPreviewStatus
  isPlaying: boolean
  currentTime: number
  /** Fim da janela audível: 30s, ou a duração real se a faixa for menor. */
  previewWindow: number
  /** true quando a faixa é maior que 30s (exibe a tag PRÉVIA 30s). */
  isLimited: boolean
  playTrack: (track: ExploreTrack) => void
  toggle: () => void
  pause: () => void
  /** Devolve false quando o destino está além de 0:30 (bloqueado). */
  seek: (seconds: number) => boolean
}

type PlaybackEngine = 'audio' | 'youtube-embed'

/**
 * A duração da faixa original manda: o trecho de 30s do Spotify tem mídia
 * curta, mas a música continua sendo limitada.
 */
function isLimitedDuration(
  mediaDuration: number,
  trackDurationSec: number,
  unlimited = false,
): boolean {
  if (unlimited) return false
  const known =
    trackDurationSec > 0
      ? trackDurationSec
      : Number.isFinite(mediaDuration) && mediaDuration > 0
        ? mediaDuration
        : 0
  return !(known > 0 && known <= GUEST_PREVIEW_LIMIT_SEC)
}

/**
 * Falha de fonte (NotSupportedError) já chega pelo evento `error`, que tenta a
 * próxima URL — aqui não pode virar "indisponível". Autoplay bloqueado = pausado.
 */
function playAudio(
  audio: HTMLAudioElement,
  setStatus: (status: GuestPreviewStatus) => void,
) {
  audio.play().catch((error: unknown) => {
    const name = error instanceof DOMException ? error.name : ''
    if (name === 'AbortError' || name === 'NotSupportedError') return
    setStatus(name === 'NotAllowedError' ? 'paused' : 'error')
  })
}

export function useGuestPreview({
  onLimitReached,
  unlimited = false,
}: UseGuestPreviewOptions = {}): GuestPreview {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const unlimitedRef = useRef(unlimited)
  const trackRef = useRef<ExploreTrack | null>(null)
  const limitHitRef = useRef(false)
  const rafRef = useRef<number | null>(null)
  const onLimitRef = useRef(onLimitReached)
  const resolveAbortRef = useRef<AbortController | null>(null)
  const pendingUrlsRef = useRef<string[]>([])
  /** Fallback youtube-embed quando as URLs de <audio> esgotam. */
  const pendingYoutubeEmbedRef = useRef<string | null>(null)
  const engineRef = useRef<PlaybackEngine>('audio')
  const youtubeVideoIdRef = useRef<string | null>(null)
  /** Faixa cujo stream está no <audio>/YT — o src anterior fica até haver URL válida. */
  const loadedTrackIdRef = useRef<string | null>(null)
  /** Timeout de 10s enquanto status === 'loading'. */
  const loadTimeoutRef = useRef<number | null>(null)
  /** Gerações para ignorar callbacks/timeouts de cargas anteriores. */
  const loadGenerationRef = useRef(0)

  const [track, setTrack] = useState<ExploreTrack | null>(null)
  const [status, setStatus] = useState<GuestPreviewStatus>('idle')
  const [currentTime, setCurrentTime] = useState(0)
  const [mediaDuration, setMediaDuration] = useState(0)

  useEffect(() => {
    onLimitRef.current = onLimitReached
  }, [onLimitReached])

  useEffect(() => {
    unlimitedRef.current = unlimited
  }, [unlimited])

  const clearLoadTimeout = useCallback(() => {
    if (loadTimeoutRef.current != null) {
      window.clearTimeout(loadTimeoutRef.current)
      loadTimeoutRef.current = null
    }
  }, [])

  const stopLoop = useCallback(() => {
    if (rafRef.current != null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const hitLimitAudio = useCallback((audio: HTMLAudioElement) => {
    if (limitHitRef.current) return
    limitHitRef.current = true
    audio.pause()
    // Stream progressivo do :3001 não é seekable: só trava o tempo exibido em 0:30.
    setCurrentTime(GUEST_PREVIEW_LIMIT_SEC)
    setStatus('limit')
    const current = trackRef.current
    if (current) onLimitRef.current?.(current)
  }, [])

  const hitLimitYoutube = useCallback(() => {
    if (limitHitRef.current) return
    limitHitRef.current = true
    pauseYoutubeEmbed()
    // Reinicia a amostra para 0:00 (comportamento de prévia de 30s).
    seekYoutubeEmbedSeconds(0)
    setCurrentTime(GUEST_PREVIEW_LIMIT_SEC)
    setStatus('limit')
    const current = trackRef.current
    if (current) onLimitRef.current?.(current)
  }, [])

  /** Corta em 0:30; devolve true se a prévia acabou de ser encerrada. */
  const enforceLimitAudio = useCallback((): boolean => {
    const audio = audioRef.current
    if (!audio) return false
    // timeupdate tardio do src anterior não pode mexer no progresso da próxima faixa.
    if (resolveAbortRef.current || loadedTrackIdRef.current !== trackRef.current?.id) {
      return false
    }
    const t = audio.currentTime
    const limited = isLimitedDuration(
      audio.duration,
      trackRef.current?.durationSec ?? 0,
      unlimitedRef.current,
    )
    if (limited && t >= GUEST_PREVIEW_LIMIT_SEC) {
      hitLimitAudio(audio)
      return true
    }
    setCurrentTime(t)
    return false
  }, [hitLimitAudio])

  /** rAF: atualiza currentTime (áudio ou YT) e corta em 30s. */
  const startLoop = useCallback(() => {
    stopLoop()
    const tick = () => {
      if (loadedTrackIdRef.current !== trackRef.current?.id) {
        rafRef.current = null
        return
      }

      if (engineRef.current === 'youtube-embed') {
        if (limitHitRef.current) {
          rafRef.current = null
          return
        }
        const playing = isYoutubeEmbedPlaying()
        const { currentTime: t, duration } = getYoutubeEmbedProgress()
        if (duration > 0) setMediaDuration(duration)

        const limited = isLimitedDuration(
          duration,
          trackRef.current?.durationSec ?? 0,
          unlimitedRef.current,
        )
        if (limited && t >= GUEST_PREVIEW_LIMIT_SEC) {
          hitLimitYoutube()
          rafRef.current = null
          return
        }

        setCurrentTime(t)
        // Mantém o rAF enquanto a prévia YT está em reprodução (sync da letra).
        if (playing) {
          rafRef.current = window.requestAnimationFrame(tick)
          return
        }
        rafRef.current = null
        return
      }

      if (enforceLimitAudio()) {
        rafRef.current = null
        return
      }
      rafRef.current = window.requestAnimationFrame(tick)
    }
    rafRef.current = window.requestAnimationFrame(tick)
  }, [enforceLimitAudio, hitLimitYoutube, stopLoop])

  const armLoadTimeout = useCallback(
    (trackId: string, generation: number) => {
      clearLoadTimeout()
      loadTimeoutRef.current = window.setTimeout(() => {
        loadTimeoutRef.current = null
        if (generation !== loadGenerationRef.current) return
        if (loadedTrackIdRef.current !== trackId) return
        if (trackRef.current?.id !== trackId) return
        // Ainda em loading após 10s → falha real.
        setStatus((prev) => (prev === 'loading' ? 'error' : prev))
        stopLoop()
        if (engineRef.current === 'youtube-embed') {
          pauseYoutubeEmbed()
        }
      }, PREVIEW_LOAD_TIMEOUT_MS)
    },
    [clearLoadTimeout, stopLoop],
  )

  const markLoadSettled = useCallback(
    (next: GuestPreviewStatus) => {
      clearLoadTimeout()
      setStatus(next)
    },
    [clearLoadTimeout],
  )

  const stopYoutubeEngine = useCallback(() => {
    stopLoop()
    if (engineRef.current === 'youtube-embed') {
      stopYoutubeEmbed()
      setYoutubeEmbedHandlers({})
    }
    youtubeVideoIdRef.current = null
    engineRef.current = 'audio'
  }, [stopLoop])

  const startYoutubeEmbed = useCallback(
    (videoId: string, trackId: string) => {
      const generation = ++loadGenerationRef.current
      engineRef.current = 'youtube-embed'
      youtubeVideoIdRef.current = videoId
      pendingYoutubeEmbedRef.current = null
      loadedTrackIdRef.current = trackId
      limitHitRef.current = false
      setCurrentTime(0)
      setStatus('loading')
      armLoadTimeout(trackId, generation)

      try {
        preinitYoutubeEmbedPlayer()
        setYoutubeEmbedHandlers({
          onStateChange: (ytState) => {
            if (generation !== loadGenerationRef.current) return
            if (engineRef.current !== 'youtube-embed') return
            if (loadedTrackIdRef.current !== trackRef.current?.id) return
            if (ytState === YT_STATE.PLAYING) {
              markLoadSettled('playing')
              startLoop()
            } else if (ytState === YT_STATE.BUFFERING) {
              setStatus('loading')
            } else if (ytState === YT_STATE.PAUSED) {
              stopLoop()
              if (!limitHitRef.current) markLoadSettled('paused')
            } else if (ytState === YT_STATE.ENDED) {
              stopLoop()
              if (limitHitRef.current) return
              if (
                isLimitedDuration(
                  getYoutubeEmbedProgress().duration,
                  trackRef.current?.durationSec ?? 0,
                  unlimitedRef.current,
                )
              ) {
                hitLimitYoutube()
                return
              }
              markLoadSettled('finished')
            }
          },
          onError: () => {
            if (generation !== loadGenerationRef.current) return
            if (engineRef.current !== 'youtube-embed') return
            if (loadedTrackIdRef.current !== trackRef.current?.id) return
            stopLoop()
            markLoadSettled('error')
          },
        })

        // loadVideoById / playVideo só rodam com onReady + iframe.isConnected;
        // caso contrário o videoId fica pendente no serviço.
        loadYoutubeEmbedVideo(videoId, { autoplay: true })

        // Se já estava pronto, inicia o relógio; senão o onReady aplica o pending.
        if (isYoutubeEmbedReady()) {
          startLoop()
        }
      } catch {
        if (generation !== loadGenerationRef.current) return
        markLoadSettled('error')
      }
    },
    [armLoadTimeout, hitLimitYoutube, markLoadSettled, startLoop, stopLoop],
  )

  const tryFallbackYoutubeEmbed = useCallback(() => {
    const videoId = pendingYoutubeEmbedRef.current
    const current = trackRef.current
    if (!videoId || !current) {
      clearLoadTimeout()
      setStatus('error')
      return
    }
    startYoutubeEmbed(videoId, current.id)
  }, [clearLoadTimeout, startYoutubeEmbed])

  const getAudio = useCallback((): HTMLAudioElement => {
    if (audioRef.current) return audioRef.current
    const audio = new Audio()
    audio.preload = 'metadata'

    audio.addEventListener('playing', () => {
      clearLoadTimeout()
      setStatus('playing')
      startLoop()
    })
    audio.addEventListener('waiting', () => setStatus('loading'))
    audio.addEventListener('pause', () => {
      stopLoop()
      if (resolveAbortRef.current) return
      if (engineRef.current !== 'audio') return
      if (!limitHitRef.current && !audio.ended) setStatus('paused')
    })
    // rAF é estrangulado em abas em segundo plano; timeupdate garante o corte.
    audio.addEventListener('timeupdate', () => {
      if (engineRef.current !== 'audio') return
      enforceLimitAudio()
    })
    audio.addEventListener('ended', () => {
      stopLoop()
      if (engineRef.current !== 'audio') return
      if (limitHitRef.current) return
      if (
        isLimitedDuration(
          audio.duration,
          trackRef.current?.durationSec ?? 0,
          unlimitedRef.current,
        )
      ) {
        hitLimitAudio(audio)
        return
      }
      clearLoadTimeout()
      setStatus('finished')
    })
    audio.addEventListener('durationchange', () => {
      if (engineRef.current !== 'audio') return
      setMediaDuration(Number.isFinite(audio.duration) ? audio.duration : 0)
    })
    audio.addEventListener('error', () => {
      stopLoop()
      // Erros do src anterior enquanto a próxima faixa resolve não contam.
      if (resolveAbortRef.current || loadedTrackIdRef.current !== trackRef.current?.id) return
      if (engineRef.current !== 'audio') return
      if (!audio.getAttribute('src')) return
      const next = pendingUrlsRef.current.shift()
      if (next) {
        setStatus('loading')
        audio.src = next
        playAudio(audio, setStatus)
        return
      }
      // preview_url / proxy falharam → youtube-embed se o resolve trouxe videoId
      tryFallbackYoutubeEmbed()
    })

    audioRef.current = audio
    return audio
  }, [
    clearLoadTimeout,
    enforceLimitAudio,
    hitLimitAudio,
    startLoop,
    stopLoop,
    tryFallbackYoutubeEmbed,
  ])

  const startPlayback = useCallback((audio: HTMLAudioElement) => {
    playAudio(audio, setStatus)
  }, [])

  const toggle = useCallback(() => {
    const current = trackRef.current
    if (!current || resolveAbortRef.current) return
    if (loadedTrackIdRef.current !== current.id) return

    if (engineRef.current === 'youtube-embed') {
      const videoId = youtubeVideoIdRef.current
      if (!videoId) return
      if (isYoutubeEmbedPlaying() && !limitHitRef.current) {
        pauseYoutubeEmbed()
        return
      }
      if (
        limitHitRef.current ||
        (!unlimitedRef.current &&
          getYoutubeEmbedProgress().currentTime >= GUEST_PREVIEW_LIMIT_SEC)
      ) {
        limitHitRef.current = false
        seekYoutubeEmbedSeconds(0)
        setCurrentTime(0)
      }
      const generation = ++loadGenerationRef.current
      setStatus('loading')
      armLoadTimeout(current.id, generation)
      playYoutubeEmbed()
      startLoop()
      return
    }

    const audio = audioRef.current
    if (!audio) return
    if (!audio.paused) {
      audio.pause()
      return
    }
    if (
      limitHitRef.current ||
      audio.ended ||
      (!unlimitedRef.current && audio.currentTime >= GUEST_PREVIEW_LIMIT_SEC)
    ) {
      limitHitRef.current = false
      // Recarrega o src: streams progressivos ignoram currentTime = 0.
      audio.src = audio.currentSrc || audio.src
      setCurrentTime(0)
    }
    const generation = ++loadGenerationRef.current
    setStatus('loading')
    armLoadTimeout(current.id, generation)
    startPlayback(audio)
  }, [armLoadTimeout, startLoop, startPlayback])

  const playTrack = useCallback(
    (next: ExploreTrack) => {
      if (trackRef.current?.id === next.id) {
        if (resolveAbortRef.current) return
        if (loadedTrackIdRef.current === next.id) {
          toggle()
          return
        }
      }

      resolveAbortRef.current?.abort()
      resolveAbortRef.current = null
      pendingUrlsRef.current = []
      pendingYoutubeEmbedRef.current = null
      clearLoadTimeout()
      stopYoutubeEngine()
      limitHitRef.current = false
      trackRef.current = next
      setTrack(next)
      setCurrentTime(0)
      setMediaDuration(0)
      setStatus('loading')

      const generation = ++loadGenerationRef.current
      armLoadTimeout(next.id, generation)

      const audio = getAudio()
      audio.pause()

      const loadAudioUrls = (urls: string[]) => {
        engineRef.current = 'audio'
        const [first, ...rest] = urls
        pendingUrlsRef.current = rest
        loadedTrackIdRef.current = next.id
        audio.src = first
        startPlayback(audio)
      }

      try {
        if (next.audioUrl) {
          loadAudioUrls([next.audioUrl])
          return
        }

        // Sem tocar no src até ter uma URL válida: evita onError falso durante o resolve.
        const controller = new AbortController()
        resolveAbortRef.current = controller
        void resolveGuestStream(next, controller.signal)
          .catch(() => null)
          .then((sources) => {
            if (controller.signal.aborted || trackRef.current?.id !== next.id) return
            if (generation !== loadGenerationRef.current) return
            resolveAbortRef.current = null

            const urls =
              sources?.urls.filter((url) => /^https?:\/\//i.test(url)) ?? []
            const embedId = sources?.youtubeEmbedVideoId?.trim() || null
            pendingYoutubeEmbedRef.current = embedId

            if (urls.length > 0) {
              loadAudioUrls(urls)
              return
            }

            if (embedId) {
              startYoutubeEmbed(embedId, next.id)
              return
            }

            clearLoadTimeout()
            setStatus('error')
          })
      } catch {
        if (generation !== loadGenerationRef.current) return
        clearLoadTimeout()
        setStatus('error')
      }
    },
    [
      armLoadTimeout,
      clearLoadTimeout,
      getAudio,
      startPlayback,
      startYoutubeEmbed,
      stopYoutubeEngine,
      toggle,
    ],
  )

  const pause = useCallback(() => {
    if (engineRef.current === 'youtube-embed') {
      pauseYoutubeEmbed()
      return
    }
    audioRef.current?.pause()
  }, [])

  const seek = useCallback((seconds: number): boolean => {
    const current = trackRef.current
    if (!current) return false

    if (engineRef.current === 'youtube-embed') {
      const { duration } = getYoutubeEmbedProgress()
      const limited = isLimitedDuration(
        duration,
        current.durationSec,
        unlimitedRef.current,
      )
      if (limited && seconds >= GUEST_PREVIEW_LIMIT_SEC) return false
      const max =
        Number.isFinite(duration) && duration > 0
          ? duration
          : GUEST_PREVIEW_LIMIT_SEC
      const target = Math.max(0, Math.min(seconds, max))
      if (!seekYoutubeEmbedSeconds(target)) return false
      setCurrentTime(target)
      if (limitHitRef.current) {
        limitHitRef.current = false
        setStatus('paused')
      }
      return true
    }

    const audio = audioRef.current
    if (!audio) return false
    const limited = isLimitedDuration(
      audio.duration,
      current.durationSec,
      unlimitedRef.current,
    )
    if (limited && seconds >= GUEST_PREVIEW_LIMIT_SEC) return false
    const max =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : GUEST_PREVIEW_LIMIT_SEC
    const target = Math.max(0, Math.min(seconds, max))
    audio.currentTime = target
    setCurrentTime(target)
    if (limitHitRef.current) {
      limitHitRef.current = false
      setStatus('paused')
    }
    return true
  }, [])

  useEffect(() => {
    return () => {
      clearLoadTimeout()
      stopLoop()
      resolveAbortRef.current?.abort()
      stopYoutubeEngine()
      const audio = audioRef.current
      if (audio) {
        audio.pause()
        audio.removeAttribute('src')
        audio.load()
      }
      audioRef.current = null
    }
  }, [clearLoadTimeout, stopLoop, stopYoutubeEngine])

  const isLimited = isLimitedDuration(
    mediaDuration,
    track?.durationSec ?? 0,
    unlimited,
  )
  const previewWindow = isLimited
    ? GUEST_PREVIEW_LIMIT_SEC
    : mediaDuration || track?.durationSec || GUEST_PREVIEW_LIMIT_SEC

  return {
    track,
    status,
    isPlaying: status === 'playing' || status === 'loading',
    currentTime: Math.min(currentTime, previewWindow),
    previewWindow,
    isLimited,
    playTrack,
    toggle,
    pause,
    seek,
  }
}
