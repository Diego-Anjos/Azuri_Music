import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  applySettingsToGraph,
  audioContextRef,
  ensureMasterGain,
  getExistingGraph,
  unlockAudioContext,
  type AudioGraph,
} from '../services/audioEngine'
import {
  getAudioSettings,
  subscribeAudioSettings,
} from '../services/audioSettingsService'
import type { VideoKind } from '../services/videoService'
import {
  usePlayerStore,
  clampVolume,
  type VideoDisplayMode,
} from '../store/usePlayerStore'
import {
  beginPlayRequest,
  getPlayRequestId,
  isPlayRequestCurrent,
  registerPlaybackAudioElement,
  resetNativeAudioElement,
} from '../services/playbackGuard'
import {
  resolveListeningUserId,
  syncListeningHistoryFromRemote,
} from '../services/listeningHistory'
import { appendListeningSeconds } from '../services/listeningStats'

type PlayerContextValue = {
  /** true quando MediaElementSource conectou sem bloqueio CORS. */
  isEqActive: boolean
  /** Garante audioCtx.resume() na interação de play (cria grafo se preciso). */
  resumeAudioContext: () => Promise<void>
  /** Marca faixa atual como fallback externo (iframe / CORS). */
  markExternalFallback: () => void
  /** Elemento <audio> ativo do player (para sync 60fps das letras). */
  getAudioElement: () => HTMLAudioElement | null
  /**
   * Inicia play request: incrementa id, aborta stream anterior e reseta <audio>.
   * Usado para impedir troca cruzada de áudio entre cliques rápidos.
   */
  preparePlayRequest: () => { requestId: number; signal: AbortSignal }
  /** true se o requestId ainda é o play ativo. */
  isPlayRequestCurrent: (requestId: number) => boolean
  /** Modo Vídeo — estado espelhado do store + handoff Áudio↔Vídeo. */
  isVideoMode: boolean
  videoDisplayMode: VideoDisplayMode
  currentVideoId: string | null
  isLoadingVideo: boolean
  isOfficialClip: boolean
  videoKind: VideoKind
  toggleVideoMode: () => Promise<void>
  setVideoMode: (enabled: boolean) => Promise<void>
  setVideoDisplayMode: (mode: VideoDisplayMode) => void
}

const PlayerContext = createContext<PlayerContextValue | null>(null)

/** Ponte global — LyricsView fica fora do Provider no App.tsx. */
let sharedAudioElement: HTMLAudioElement | null = null

export function getPlayerAudioElement(): HTMLAudioElement | null {
  return sharedAudioElement
}

export function registerPlayerAudioElement(el: HTMLAudioElement | null) {
  sharedAudioElement = el
  registerPlaybackAudioElement(el)
}

type PlayerProviderProps = {
  children: ReactNode
  audioRef: RefObject<HTMLAudioElement | null>
  /** URL atual do <audio> (proxy / local). Null = modo externo. */
  streamUrl: string | null
}

/**
 * Grafo Web Audio + status isEqActive.
 * Envolve o player que possui o elemento <audio>.
 * AudioContext só é criado sob gesto do usuário (lazy).
 */
export function PlayerProvider({
  children,
  audioRef,
  streamUrl,
}: PlayerProviderProps) {
  const [isEqActive, setIsEqActive] = useState(false)
  const graphRef = useRef<AudioGraph | null>(null)
  /** Espelha o contador global — evita áudio stale ao trocar de faixa. */
  const playRequestIdRef = useRef(0)
  const setStoreEqActive = usePlayerStore((s) => s.setEqActive)
  const storePlayRequestId = usePlayerStore((s) => s.playRequestId)
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)
  const videoDisplayMode = usePlayerStore((s) => s.videoDisplayMode)
  const currentVideoId = usePlayerStore((s) => s.currentVideoId)
  const isLoadingVideo = usePlayerStore((s) => s.isLoadingVideo)
  const isOfficialClip = usePlayerStore((s) => s.isOfficialClip)
  const videoKind = usePlayerStore((s) => s.videoKind)
  const toggleVideoMode = usePlayerStore((s) => s.toggleVideoMode)
  const setVideoMode = usePlayerStore((s) => s.setVideoMode)
  const setVideoDisplayMode = usePlayerStore((s) => s.setVideoDisplayMode)
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const isPlaying = usePlayerStore((s) => s.isPlaying)
  const progress = usePlayerStore((s) => s.progress)
  const duration = usePlayerStore((s) => s.duration)
  const volume = usePlayerStore((s) => s.volume)
  const togglePlay = usePlayerStore((s) => s.togglePlay)
  const seekTo = usePlayerStore((s) => s.seekTo)
  const handleNextTrack = usePlayerStore((s) => s.handleNextTrack)
  const playPrevious = usePlayerStore((s) => s.playPrevious)

  useEffect(() => {
    playRequestIdRef.current = storePlayRequestId || getPlayRequestId()
  }, [storePlayRequestId])

  // Garante sync do listening_history quando o player monta com sessão ativa
  useEffect(() => {
    const userId = resolveListeningUserId()
    if (!userId) return
    void syncListeningHistoryFromRemote(userId)
  }, [])

  const syncEqFlag = useCallback(
    (active: boolean) => {
      setIsEqActive(active)
      setStoreEqActive(active)
    },
    [setStoreEqActive],
  )

  const markExternalFallback = useCallback(() => {
    syncEqFlag(false)
  }, [syncEqFlag])

  const resumeAudioContext = useCallback(async () => {
    const audio = audioRef.current
    try {
      // Lazy create + resume síncrono no stack do gesto (sem await antes do resume)
      const created = unlockAudioContext(audio)
      graphRef.current = created
      syncEqFlag(Boolean(created))

      const active = graphRef.current
      if (!active) return

      ensureMasterGain(active)
      if (!active.gain || !Number.isFinite(active.gain.gain.value)) {
        if (active.gain) active.gain.gain.value = 1
      }

      // Se ainda suspenso, aguarda o resume já disparado de forma sync
      if (active.context.state === 'suspended') {
        await active.context.resume()
      }
    } catch (error) {
      console.warn('[Azuri] AudioContext.resume() falhou:', error)
      syncEqFlag(false)
    }
  }, [audioRef, syncEqFlag])

  // Primeira interação da página: resume se o ctx já existir e estiver suspenso
  useEffect(() => {
    const onFirstGesture = () => {
      if (audioContextRef.current?.state === 'suspended') {
        void audioContextRef.current.resume()
      }
    }

    window.addEventListener('pointerdown', onFirstGesture, { once: true })
    window.addEventListener('keydown', onFirstGesture, { once: true })
    return () => {
      window.removeEventListener('pointerdown', onFirstGesture)
      window.removeEventListener('keydown', onFirstGesture)
    }
  }, [])

  // Media Session — controles do SO / teclas multimídia com o browser minimizado
  useEffect(() => {
    if (!('mediaSession' in navigator)) return

    if (!currentTrack) {
      navigator.mediaSession.metadata = null
      return
    }

    const artworkUrl = currentTrack.album?.images?.[0]?.url
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentTrack.name,
      artist: currentTrack.artists?.map((a) => a.name).join(', ') ?? '',
      album: currentTrack.album?.name ?? '',
      artwork: artworkUrl
        ? [
            { src: artworkUrl, sizes: '512x512', type: 'image/jpeg' },
            { src: artworkUrl, sizes: '256x256', type: 'image/jpeg' },
          ]
        : [],
    })

    navigator.mediaSession.setActionHandler('play', () => {
      void resumeAudioContext()
      if (!usePlayerStore.getState().isPlaying) togglePlay()
    })
    navigator.mediaSession.setActionHandler('pause', () => {
      if (usePlayerStore.getState().isPlaying) togglePlay()
    })
    navigator.mediaSession.setActionHandler('previoustrack', () => {
      void playPrevious()
    })
    navigator.mediaSession.setActionHandler('nexttrack', () => {
      void handleNextTrack()
    })
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      const dur = usePlayerStore.getState().duration
      if (
        details.seekTime != null &&
        Number.isFinite(details.seekTime) &&
        dur > 0
      ) {
        seekTo(Math.min(1, Math.max(0, details.seekTime / dur)))
      }
    })

    return () => {
      try {
        navigator.mediaSession.setActionHandler('play', null)
        navigator.mediaSession.setActionHandler('pause', null)
        navigator.mediaSession.setActionHandler('previoustrack', null)
        navigator.mediaSession.setActionHandler('nexttrack', null)
        navigator.mediaSession.setActionHandler('seekto', null)
      } catch {
        // ignore
      }
    }
  }, [
    currentTrack,
    togglePlay,
    handleNextTrack,
    playPrevious,
    seekTo,
    resumeAudioContext,
  ])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'
    if (duration > 0 && Number.isFinite(progress)) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          position: Math.min(duration, Math.max(0, progress * duration)),
          playbackRate: 1,
        })
      } catch {
        // setPositionState pode falhar se duration=0
      }
    }
  }, [isPlaying, progress, duration])

  // Meu Pulso — contabiliza segundos reais (áudio, vídeo e mini-player externo)
  const listeningAccRef = useRef(0)
  const listeningTrackRef = useRef(currentTrack)

  useEffect(() => {
    listeningTrackRef.current = currentTrack
  }, [currentTrack])

  useEffect(() => {
    if (!isPlaying || !currentTrack) {
      const pending = listeningAccRef.current
      const track = listeningTrackRef.current
      if (pending > 0 && track) {
        appendListeningSeconds(track, pending)
        listeningAccRef.current = 0
      }
      return
    }

    const trackId = currentTrack.id
    const intervalId = window.setInterval(() => {
      const track = listeningTrackRef.current
      if (!track || track.id !== trackId) return
      listeningAccRef.current += 1
      if (listeningAccRef.current >= 5) {
        appendListeningSeconds(track, listeningAccRef.current)
        listeningAccRef.current = 0
      }
    }, 1000)

    return () => {
      window.clearInterval(intervalId)
      const pending = listeningAccRef.current
      const track = listeningTrackRef.current
      if (pending > 0 && track) {
        appendListeningSeconds(track, pending)
        listeningAccRef.current = 0
      }
    }
  }, [isPlaying, currentTrack?.id])

  // Handoff Áudio ↔ Vídeo: silencia <audio> no clipe e restaura sync ao fechar
  const wasVideoModeRef = useRef(isVideoMode)
  useEffect(() => {
    const audio = audioRef.current
    const wasVideo = wasVideoModeRef.current
    wasVideoModeRef.current = isVideoMode

    if (!audio) return

    if (isVideoMode) {
      audio.muted = true
      if (!audio.paused) audio.pause()
      return
    }

    // Só realinha ao sair do modo vídeo (não a cada tick de progress)
    if (wasVideo && !isVideoMode) {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const target = Math.min(
          audio.duration,
          Math.max(0, progress * audio.duration),
        )
        try {
          audio.currentTime = target
        } catch {
          // ignore seek race
        }
      }

      const safeVol = clampVolume(volume)
      audio.volume = safeVol
      // Força saída limpa do mute residual do clipe
      audio.muted = false
      if (safeVol <= 0) audio.muted = true

      if (isPlaying) {
        const requestId = playRequestIdRef.current
        const resume = async () => {
          if (requestId !== playRequestIdRef.current) return
          if (audio.readyState < 2) {
            await new Promise<void>((resolve) => {
              audio.addEventListener('canplay', () => resolve(), { once: true })
            })
          }
          if (requestId !== playRequestIdRef.current) return
          if (!usePlayerStore.getState().isPlaying) return
          if (usePlayerStore.getState().isVideoMode) return

          const vol = clampVolume(usePlayerStore.getState().volume)
          audio.volume = vol
          audio.muted = false
          if (vol <= 0) audio.muted = true

          try {
            await unlockAudioContext(audio)
            await audio.play()
          } catch (error) {
            const name =
              error && typeof error === 'object' && 'name' in error
                ? String((error as { name: unknown }).name)
                : ''
            // AbortError: deixa o MusicPlayer recuperar via canplay/retry
            if (name === 'AbortError') return
          }
        }
        void resume()
      }
    }
  }, [audioRef, isVideoMode, isPlaying, progress, volume])

  // Nunca pausar ao minimizar — só retoma o AudioContext se o browser suspender
  useEffect(() => {
    const keepAlive = () => {
      if (document.visibilityState !== 'visible') {
        void resumeAudioContext()
        return
      }
      void resumeAudioContext()
      const audio = audioRef.current
      const state = usePlayerStore.getState()
      if (
        audio &&
        state.isPlaying &&
        !state.isVideoMode &&
        state.localAudioUrl &&
        audio.paused &&
        audio.readyState >= 2
      ) {
        const requestId = playRequestIdRef.current
        const vol = clampVolume(state.volume)
        audio.volume = vol
        audio.muted = false
        if (vol <= 0) audio.muted = true
        void audio.play().catch((error) => {
          if (requestId !== playRequestIdRef.current) return
          const name =
            error && typeof error === 'object' && 'name' in error
              ? String((error as { name: unknown }).name)
              : ''
          if (name === 'AbortError') return
        })
      }
    }

    document.addEventListener('visibilitychange', keepAlive)
    window.addEventListener('focus', keepAlive)
    // Intencionalmente sem listener de blur que pause a reprodução
    return () => {
      document.removeEventListener('visibilitychange', keepAlive)
      window.removeEventListener('focus', keepAlive)
    }
  }, [audioRef, resumeAudioContext])

  const preparePlayRequest = useCallback(() => {
    const { requestId, signal } = beginPlayRequest()
    playRequestIdRef.current = requestId
    resetNativeAudioElement(audioRef.current)
    return { requestId, signal }
  }, [audioRef])

  const checkPlayRequestCurrent = useCallback((requestId: number) => {
    return (
      requestId === playRequestIdRef.current && isPlayRequestCurrent(requestId)
    )
  }, [])

  // Stream URL: NÃO cria AudioContext aqui (evita suspended no load).
  // Só reaplica EQ se o grafo já existir de uma interação anterior.
  useEffect(() => {
    registerPlayerAudioElement(audioRef.current)
    if (!streamUrl) {
      resetNativeAudioElement(audioRef.current)
      graphRef.current = null
      syncEqFlag(false)
      return
    }

    let cancelled = false
    let raf = 0

    const syncExisting = (): boolean => {
      if (cancelled) return false
      const audio = audioRef.current
      if (!audio) return false

      registerPlayerAudioElement(audio)

      try {
        if (audio.crossOrigin !== 'anonymous') {
          if (/^https?:\/\//i.test(streamUrl)) {
            audio.crossOrigin = 'anonymous'
          }
        }

        // Lazy: só usa grafo se já foi criado sob gesto do usuário
        const graph = getExistingGraph(audio)
        graphRef.current = graph

        if (!graph) {
          if (!cancelled) syncEqFlag(false)
          return true
        }

        applySettingsToGraph(graph, getAudioSettings())
        if (graph.context.state === 'suspended') {
          // Não cria — só tenta resume se já existir (pode falhar sem gesto)
          void graph.context.resume().catch(() => undefined)
        }
        if (!cancelled) syncEqFlag(true)
      } catch (error) {
        console.warn('[Azuri EQ] falha ao sincronizar grafo:', error)
        if (!cancelled) syncEqFlag(false)
      }

      return true
    }

    if (!syncExisting()) {
      raf = window.requestAnimationFrame(() => {
        syncExisting()
      })
    }

    const unsubscribe = subscribeAudioSettings(() => {
      const graph = graphRef.current ?? getExistingGraph(audioRef.current)
      if (!graph) return
      try {
        applySettingsToGraph(graph, getAudioSettings())
      } catch {
        // ignore
      }
    })

    return () => {
      cancelled = true
      if (raf) window.cancelAnimationFrame(raf)
      unsubscribe()
      // Não fecha o AudioContext aqui — StrictMode remonta e o elemento
      // só aceita createMediaElementSource uma única vez.
    }
  }, [audioRef, streamUrl, syncEqFlag])

  useEffect(() => {
    return () => {
      setStoreEqActive(false)
      if (sharedAudioElement === audioRef.current) {
        registerPlayerAudioElement(null)
      }
    }
  }, [audioRef, setStoreEqActive])

  const getAudioElement = useCallback(
    () => audioRef.current ?? sharedAudioElement,
    [audioRef],
  )

  const value = useMemo<PlayerContextValue>(
    () => ({
      isEqActive,
      resumeAudioContext,
      markExternalFallback,
      getAudioElement,
      preparePlayRequest,
      isPlayRequestCurrent: checkPlayRequestCurrent,
      isVideoMode,
      videoDisplayMode,
      currentVideoId,
      isLoadingVideo,
      isOfficialClip,
      videoKind,
      toggleVideoMode,
      setVideoMode,
      setVideoDisplayMode,
    }),
    [
      isEqActive,
      resumeAudioContext,
      markExternalFallback,
      getAudioElement,
      preparePlayRequest,
      checkPlayRequestCurrent,
      isVideoMode,
      videoDisplayMode,
      currentVideoId,
      isLoadingVideo,
      isOfficialClip,
      videoKind,
      toggleVideoMode,
      setVideoMode,
      setVideoDisplayMode,
    ],
  )

  return (
    <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>
  )
}

export function usePlayerAudio(): PlayerContextValue {
  const ctx = useContext(PlayerContext)
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)
  const videoDisplayMode = usePlayerStore((s) => s.videoDisplayMode)
  const currentVideoId = usePlayerStore((s) => s.currentVideoId)
  const isLoadingVideo = usePlayerStore((s) => s.isLoadingVideo)
  const isOfficialClip = usePlayerStore((s) => s.isOfficialClip)
  const videoKind = usePlayerStore((s) => s.videoKind)
  const toggleVideoMode = usePlayerStore((s) => s.toggleVideoMode)
  const setVideoMode = usePlayerStore((s) => s.setVideoMode)
  const setVideoDisplayMode = usePlayerStore((s) => s.setVideoDisplayMode)

  if (!ctx) {
    return {
      isEqActive: false,
      resumeAudioContext: async () => undefined,
      markExternalFallback: () => undefined,
      getAudioElement: () => sharedAudioElement,
      preparePlayRequest: () => beginPlayRequest(),
      isPlayRequestCurrent,
      isVideoMode,
      videoDisplayMode,
      currentVideoId,
      isLoadingVideo,
      isOfficialClip,
      videoKind,
      toggleVideoMode,
      setVideoMode,
      setVideoDisplayMode,
    }
  }
  return ctx
}
