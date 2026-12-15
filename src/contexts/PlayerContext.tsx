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
  ensureAudioCrossOrigin,
  ensureAudioGestureListeners,
  ensureInitialized,
  ensureMasterGain,
  getExistingGraph,
  hasAudioUserGesture,
  tryResumeExistingAudioContext,
  unlockAudioEngine,
  type AudioGraph,
} from '../services/audioEngine'
import {
  getAudioSettings,
  subscribeAudioSettings,
} from '../services/audioSettingsService'
import {
  applyUserSettingsLocally,
  getUserSettingsLocal,
} from '../services/userSettingsService'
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
import {
  flushPlayerPreferencesAppwriteSync,
  flushUserLastPlayedSave,
  loadPlayerPreferences,
  persistPlaybackForCurrentUser,
  savePlayerPreferences,
  saveUserLastPlayed,
  syncPlayerPreferencesToAppwrite,
  syncPlayerPreferencesToAppwriteDebounced,
  type PlayerPreferences,
} from '../services/playbackStateService'
import {
  enrichTrackMetadata,
  mergeEnrichedMetadata,
  trackNeedsMetadataEnrichment,
} from '../services/metadataEnricher'
import {
  appendListeningSeconds,
  flushListeningSecondsBuffer,
} from '../services/listeningStats'
import { noteListeningTick } from '../services/listeningHistoryService'

/** Aplica volume/mute no <audio> imediatamente (antes do play). */
function applyAudioPreferences(
  audio: HTMLAudioElement,
  volume: number,
  isMuted: boolean,
  forceMute = false,
) {
  const safeVol = clampVolume(volume)
  const muted = forceMute || isMuted || safeVol <= 0
  try {
    audio.volume = muted ? 0 : safeVol
  } catch {
    audio.volume = muted ? 0 : clampVolume(0.5)
  }
  audio.muted = muted
}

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
  const isMuted = usePlayerStore((s) => s.isMuted)
  const shuffle = usePlayerStore((s) => s.shuffle)
  const repeatMode = usePlayerStore((s) => s.repeatMode)
  const patchCurrentTrackAlbum = usePlayerStore((s) => s.patchCurrentTrackAlbum)
  const togglePlay = usePlayerStore((s) => s.togglePlay)
  const seekTo = usePlayerStore((s) => s.seekTo)
  const handleNextTrack = usePlayerStore((s) => s.handleNextTrack)
  const playPrevious = usePlayerStore((s) => s.playPrevious)

  /**
   * Hidratação síncrona no 1º render — slider/ícones na posição certa
   * sem flash (mesma fonte do Zustand via loadPlayerPreferences).
   */
  const [playerPrefs, setPlayerPrefs] = useState<PlayerPreferences>(() =>
    loadPlayerPreferences(),
  )

  useEffect(() => {
    playRequestIdRef.current = storePlayRequestId || getPlayRequestId()
  }, [storePlayRequestId])

  // Espelha o store → estado local do contexto (prefs restauradas / UI)
  useEffect(() => {
    setPlayerPrefs({
      volume,
      isMuted,
      shuffle,
      repeat: repeatMode,
    })
  }, [volume, isMuted, shuffle, repeatMode])

  // Aplica volume/mute no <audio> assim que o elemento existir / prefs mudarem
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    applyAudioPreferences(
      audio,
      playerPrefs.volume,
      playerPrefs.isMuted,
      isVideoMode,
    )
  }, [audioRef, playerPrefs.volume, playerPrefs.isMuted, isVideoMode, streamUrl])

  /**
   * Persistência autenticada → localStorage + user_last_played.
   * Shuffle / repeat / mute: upsert imediato.
   * Volume (slider): debounce 600ms.
   */
  const skipRemoteControlsSyncRef = useRef({ toggles: true, volume: true })
  useEffect(() => {
    const prefs: PlayerPreferences = {
      volume,
      isMuted,
      shuffle,
      repeat: repeatMode,
    }

    // Sempre espelha local (azuri_player_prefs_${userId} + global)
    savePlayerPreferences(prefs)

    if (skipRemoteControlsSyncRef.current.toggles) {
      skipRemoteControlsSyncRef.current.toggles = false
      return
    }

    if (!resolveListeningUserId()) return
    void syncPlayerPreferencesToAppwrite(prefs)
  }, [shuffle, repeatMode, isMuted])

  useEffect(() => {
    const prefs: PlayerPreferences = {
      volume,
      isMuted,
      shuffle,
      repeat: repeatMode,
    }
    savePlayerPreferences(prefs)

    if (skipRemoteControlsSyncRef.current.volume) {
      skipRemoteControlsSyncRef.current.volume = false
      return
    }

    if (!resolveListeningUserId()) return
    syncPlayerPreferencesToAppwriteDebounced(prefs)
  }, [volume])

  useEffect(() => {
    return () => {
      flushPlayerPreferencesAppwriteSync()
    }
  }, [])

  // Garante sync do listening_history quando o player monta com sessão ativa
  useEffect(() => {
    const userId = resolveListeningUserId()
    if (!userId) return
    void syncListeningHistoryFromRemote(userId)
  }, [])

  // Enriquecimento automático de álbum / lançamento (Spotify → iTunes)
  useEffect(() => {
    if (!currentTrack) return
    if (!trackNeedsMetadataEnrichment(currentTrack)) return

    const trackId = currentTrack.id
    let cancelled = false

    void (async () => {
      const enriched = await enrichTrackMetadata(currentTrack)
      if (cancelled || !enriched) return

      const latest = usePlayerStore.getState().currentTrack
      if (!latest || latest.id !== trackId) return
      if (!trackNeedsMetadataEnrichment(latest)) return

      const merged = mergeEnrichedMetadata(latest, enriched)
      if (
        merged.album?.name === latest.album?.name &&
        merged.album?.release_date === latest.album?.release_date
      ) {
        return
      }

      patchCurrentTrackAlbum(merged.album ?? {})

      // Persiste em user_last_played para o card não voltar a '—' no F5
      const userId = resolveListeningUserId()
      if (userId) {
        const { progress, duration } = usePlayerStore.getState()
        const progressSeconds = duration > 0 ? progress * duration : 0
        void saveUserLastPlayed(userId, merged, progressSeconds)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [currentTrack?.id, currentTrack?.album?.name, currentTrack?.album?.release_date, patchCurrentTrackAlbum])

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
      ensureAudioCrossOrigin(audio)
      const created = await ensureInitialized(audio)
      graphRef.current = created
      syncEqFlag(Boolean(created))

      const active = graphRef.current
      if (!active) return

      ensureMasterGain(active)
      if (!active.gain || !Number.isFinite(active.gain.gain.value)) {
        if (active.gain) active.gain.gain.value = 1
      }
    } catch (error) {
      console.warn('[Azuri] ensureInitialized falhou:', error)
      syncEqFlag(false)
    }
  }, [audioRef, syncEqFlag])

  // Registra listener once — NÃO cria AudioContext no boot (evita autoplay warning)
  useEffect(() => {
    ensureAudioGestureListeners()
  }, [])

  // Boot: aplica espelho local de user_settings antes da resposta do Appwrite
  useEffect(() => {
    const userId = resolveListeningUserId()
    applyUserSettingsLocally(getUserSettingsLocal(userId), userId)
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

  // Meu Pulso — acumula segundos locais; listeningStats envia ao Appwrite a cada 20s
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
      // Pausa / fim: descarrega o buffer HTTP imediatamente
      flushListeningSecondsBuffer()
      return
    }

    const trackId = currentTrack.id
    const intervalId = window.setInterval(() => {
      const track = listeningTrackRef.current
      if (!track || track.id !== trackId) return
      listeningAccRef.current += 1
      // Empurra para o buffer em memória (flush HTTP a cada 20s no service)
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
      // Troca de faixa: flush imediato da faixa anterior
      flushListeningSecondsBuffer()
    }
  }, [isPlaying, currentTrack?.id])

  // Escuta qualificada (≥15s) e bônus de conclusão (≥70%) para o motor da Home
  const playingTrackId = currentTrack?.id
  useEffect(() => {
    if (!isPlaying || !playingTrackId) return
    const intervalId = window.setInterval(() => {
      const s = usePlayerStore.getState()
      if (!s.isPlaying || s.currentTrack?.id !== playingTrackId) return
      noteListeningTick(s.currentTrack, s.playRequestId, 1, s.duration)
    }, 1000)
    return () => window.clearInterval(intervalId)
  }, [isPlaying, playingTrackId])

  // user_last_played — snapshot a cada 10s durante reprodução (debounce no service)
  useEffect(() => {
    if (!isPlaying || !currentTrack) return
    const userId = resolveListeningUserId()
    if (!userId) return

    const persistNow = () => {
      const s = usePlayerStore.getState()
      if (!s.isPlaying || !s.currentTrack) return
      const seconds = s.duration > 0 ? s.progress * s.duration : 0
      persistPlaybackForCurrentUser(s.currentTrack, seconds)
    }

    persistNow()
    const intervalId = window.setInterval(persistNow, 10_000)
    return () => window.clearInterval(intervalId)
  }, [isPlaying, currentTrack?.id])

  // Flush ao sair / minimizar a aba
  useEffect(() => {
    const flush = () => {
      const pending = listeningAccRef.current
      const listenTrack = listeningTrackRef.current
      if (pending > 0 && listenTrack) {
        appendListeningSeconds(listenTrack, pending)
        listeningAccRef.current = 0
      }
      flushListeningSecondsBuffer()

      const s = usePlayerStore.getState()
      if (!s.currentTrack) return
      const seconds = s.duration > 0 ? s.progress * s.duration : 0
      flushUserLastPlayedSave()
      persistPlaybackForCurrentUser(s.currentTrack, seconds)
    }

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush()
    }

    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Handoff Áudio ↔ Vídeo: silencia <audio> só quando há clipe ativo
  const wasVideoModeRef = useRef(isVideoMode)
  useEffect(() => {
    const audio = audioRef.current
    const wasVideo = wasVideoModeRef.current
    wasVideoModeRef.current = isVideoMode

    if (!audio) return

    // Sem videoclipe encontrado: mantém o modal aberto e o áudio tocando
    if (isVideoMode && currentVideoId) {
      audio.muted = true
      if (!audio.paused) audio.pause()
      return
    }

    if (isVideoMode && !currentVideoId) {
      applyAudioPreferences(audio, volume, isMuted, false)
      if (isPlaying && audio.paused) {
        void audio.play().catch(() => undefined)
      }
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

      const state = usePlayerStore.getState()
      applyAudioPreferences(audio, state.volume, state.isMuted, false)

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
          const latest = usePlayerStore.getState()
          if (!latest.isPlaying) return
          if (latest.isVideoMode) return

          applyAudioPreferences(audio, latest.volume, latest.isMuted, false)

          try {
            // Unlock síncrono em paralelo — não await resume() antes do play()
            if (hasAudioUserGesture()) {
              ensureAudioCrossOrigin(audio)
              unlockAudioEngine(audio)
              void ensureInitialized(audio)
            }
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
  }, [
    audioRef,
    isVideoMode,
    currentVideoId,
    isPlaying,
    progress,
    volume,
    isMuted,
  ])

  // Nunca pausar ao minimizar — só retoma AudioContext já desbloqueado (sem criar no boot)
  useEffect(() => {
    const keepAlive = () => {
      if (hasAudioUserGesture()) {
        tryResumeExistingAudioContext()
      }
      if (document.visibilityState !== 'visible') return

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
        applyAudioPreferences(audio, state.volume, state.isMuted, false)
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
  }, [audioRef])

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

  /**
   * Watchdog 7s: seleção manual travada em 0:00 (readyState < 2)
   * → recovery SoundCloud / toast — NUNCA nextTrack automático.
   */
  useEffect(() => {
    if (!streamUrl || !isPlaying || !currentTrack) return
    const trackId = currentTrack.id
    const watchedUrl = streamUrl
    const requestIdAtStart = playRequestIdRef.current

    const timerId = window.setTimeout(() => {
      const audio = audioRef.current
      const state = usePlayerStore.getState()
      if (!audio) return
      if (playRequestIdRef.current !== requestIdAtStart) return
      if (state.currentTrack?.id !== trackId) return
      if (state.localAudioUrl !== watchedUrl) return
      if (!state.isPlaying) return
      if (state.isVideoMode && state.currentVideoId) return

      const playable =
        audio.readyState >= 2 &&
        Number.isFinite(audio.duration) &&
        audio.duration > 0
      if (playable) return

      // Travado em 0:00 — handleStreamLoadFailure respeita manualSelection
      void state.handleStreamLoadFailure({ requestId: requestIdAtStart })
    }, 7000)

    return () => window.clearTimeout(timerId)
  }, [audioRef, streamUrl, isPlaying, currentTrack?.id])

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
        // Sempre anonymous para /api/stream* e Appwrite (Studio) — antes do grafo
        ensureAudioCrossOrigin(audio)

        // Lazy: só usa grafo se já foi criado sob gesto do usuário
        const graph = getExistingGraph(audio)
        graphRef.current = graph

        if (!graph) {
          if (!cancelled) syncEqFlag(false)
          return true
        }

        applySettingsToGraph(graph, getAudioSettings())
        // Nunca resume() aqui — useEffect de stream não é gesto do usuário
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
      const audio = audioRef.current
      const existing = graphRef.current ?? getExistingGraph(audio)
      if (existing) {
        graphRef.current = existing
        try {
          applySettingsToGraph(existing, getAudioSettings())
          syncEqFlag(true)
        } catch {
          // ignore
        }
        return
      }
      // Slider/toggle nas Configurações sem grafo ainda — cria sob gesto
      if (!hasAudioUserGesture() || !audio) return
      void ensureInitialized(audio).then((created) => {
        if (!created) return
        graphRef.current = created
        syncEqFlag(true)
      })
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
