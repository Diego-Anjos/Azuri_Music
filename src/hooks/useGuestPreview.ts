import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExploreTrack } from '../services/exploreCatalog'
import { resolveGuestStream } from '../services/guestStreamResolver'

export const GUEST_PREVIEW_LIMIT_SEC = 30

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
  /** Faixa cujo stream está no <audio> — o src anterior fica até haver URL válida. */
  const loadedTrackIdRef = useRef<string | null>(null)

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

  const hitLimit = useCallback((audio: HTMLAudioElement) => {
    if (limitHitRef.current) return
    limitHitRef.current = true
    audio.pause()
    // Stream progressivo do :3001 não é seekable: só trava o tempo exibido em 0:30.
    setCurrentTime(GUEST_PREVIEW_LIMIT_SEC)
    setStatus('limit')
    const current = trackRef.current
    if (current) onLimitRef.current?.(current)
  }, [])

  /** Corta em 0:30; devolve true se a prévia acabou de ser encerrada. */
  const enforceLimit = useCallback((): boolean => {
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
      hitLimit(audio)
      return true
    }
    setCurrentTime(t)
    return false
  }, [hitLimit])

  const stopLoop = useCallback(() => {
    if (rafRef.current != null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const startLoop = useCallback(() => {
    stopLoop()
    const tick = () => {
      if (enforceLimit()) {
        rafRef.current = null
        return
      }
      rafRef.current = window.requestAnimationFrame(tick)
    }
    rafRef.current = window.requestAnimationFrame(tick)
  }, [enforceLimit, stopLoop])

  const getAudio = useCallback((): HTMLAudioElement => {
    if (audioRef.current) return audioRef.current
    const audio = new Audio()
    audio.preload = 'metadata'

    audio.addEventListener('playing', () => {
      setStatus('playing')
      startLoop()
    })
    audio.addEventListener('waiting', () => setStatus('loading'))
    audio.addEventListener('pause', () => {
      stopLoop()
      if (resolveAbortRef.current) return
      if (!limitHitRef.current && !audio.ended) setStatus('paused')
    })
    // rAF é estrangulado em abas em segundo plano; timeupdate garante o corte.
    audio.addEventListener('timeupdate', () => {
      enforceLimit()
    })
    audio.addEventListener('ended', () => {
      stopLoop()
      if (limitHitRef.current) return
      if (
        isLimitedDuration(
          audio.duration,
          trackRef.current?.durationSec ?? 0,
          unlimitedRef.current,
        )
      ) {
        hitLimit(audio)
        return
      }
      setStatus('finished')
    })
    audio.addEventListener('durationchange', () => {
      setMediaDuration(Number.isFinite(audio.duration) ? audio.duration : 0)
    })
    audio.addEventListener('error', () => {
      stopLoop()
      // Erros do src anterior enquanto a próxima faixa resolve não contam.
      if (resolveAbortRef.current || loadedTrackIdRef.current !== trackRef.current?.id) return
      if (!audio.getAttribute('src')) return
      const next = pendingUrlsRef.current.shift()
      if (next) {
        setStatus('loading')
        audio.src = next
        playAudio(audio, setStatus)
        return
      }
      setStatus('error')
    })

    audioRef.current = audio
    return audio
  }, [enforceLimit, hitLimit, startLoop, stopLoop])

  const startPlayback = useCallback((audio: HTMLAudioElement) => {
    playAudio(audio, setStatus)
  }, [])

  const toggle = useCallback(() => {
    const audio = audioRef.current
    const current = trackRef.current
    if (!audio || !current || resolveAbortRef.current) return
    if (loadedTrackIdRef.current !== current.id) return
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
    setStatus('loading')
    startPlayback(audio)
  }, [startPlayback])

  const playTrack = useCallback(
    (next: ExploreTrack) => {
      if (trackRef.current?.id === next.id) {
        if (resolveAbortRef.current) return
        if (loadedTrackIdRef.current === next.id) {
          toggle()
          return
        }
      }
      const audio = getAudio()
      audio.pause()
      resolveAbortRef.current?.abort()
      resolveAbortRef.current = null
      pendingUrlsRef.current = []
      limitHitRef.current = false
      trackRef.current = next
      setTrack(next)
      setCurrentTime(0)
      setMediaDuration(0)
      setStatus('loading')

      const load = (urls: string[]) => {
        const [first, ...rest] = urls
        pendingUrlsRef.current = rest
        loadedTrackIdRef.current = next.id
        audio.src = first
        startPlayback(audio)
      }

      if (next.audioUrl) {
        load([next.audioUrl])
        return
      }

      // Sem tocar no src até ter uma URL válida: evita onError falso durante o resolve.
      const controller = new AbortController()
      resolveAbortRef.current = controller
      void resolveGuestStream(next, controller.signal)
        .catch(() => null)
        .then((sources) => {
          if (controller.signal.aborted || trackRef.current?.id !== next.id) return
          resolveAbortRef.current = null
          const urls = sources?.urls.filter((url) => /^https?:\/\//i.test(url)) ?? []
          if (urls.length === 0) {
            setStatus('error')
            return
          }
          load(urls)
        })
    },
    [getAudio, startPlayback, toggle],
  )

  const pause = useCallback(() => {
    audioRef.current?.pause()
  }, [])

  const seek = useCallback((seconds: number): boolean => {
    const audio = audioRef.current
    const current = trackRef.current
    if (!audio || !current) return false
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
      stopLoop()
      resolveAbortRef.current?.abort()
      const audio = audioRef.current
      if (audio) {
        audio.pause()
        audio.removeAttribute('src')
        audio.load()
      }
      audioRef.current = null
    }
  }, [stopLoop])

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
