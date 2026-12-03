import {
  ChevronUp,
  Clapperboard,
  Heart,
  Mic2,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  Shuffle,
  SkipBack,
  SkipForward,
  Smile,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import ReactPlayer from 'react-player/youtube'
import { Link, useNavigate } from 'react-router-dom'
import {
  PlayerProvider,
  usePlayerAudio,
} from '../../contexts/PlayerContext'
import { useExternalPiP } from '../../hooks/useExternalPiP'
import {
  getAudioSettings,
  getQualityBadgeLabel,
  isStreamProxyUrl,
  subscribeAudioSettings,
  type AudioSettings,
} from '../../services/audioSettingsService'
import {
  isTrackLiked,
  toggleLikedTrack,
} from '../../services/libraryStorage'
import { clampVolume, usePlayerStore } from '../../store/usePlayerStore'
import { showToast } from '../AzuriToast'
import { TrackWaveform } from '../TrackWaveform'

const ARTIST_LINK_CLASS =
  'cursor-pointer text-sm text-gray-400 transition-colors hover:text-cyan-400 hover:underline'

const ICON_STROKE = 1.5

const REACTION_EMOJIS = ['🔥', '🚀', '🎵', '💙', '🤯'] as const

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

function getCrossfadeMultiplier(
  progressRatio: number,
  durationSeconds: number,
  crossfadeSeconds: number,
): number {
  if (crossfadeSeconds <= 0 || durationSeconds <= 0) return 1
  const remaining = (1 - progressRatio) * durationSeconds
  const elapsed = progressRatio * durationSeconds
  const fadeOut =
    remaining < crossfadeSeconds
      ? Math.max(0.05, remaining / crossfadeSeconds)
      : 1
  const fadeIn =
    elapsed < Math.min(crossfadeSeconds, durationSeconds / 2)
      ? Math.max(0.05, elapsed / Math.min(crossfadeSeconds, durationSeconds / 2))
      : 1
  return Math.min(fadeOut, fadeIn)
}

function MusicPlayerInner({
  audioRef,
}: {
  audioRef: RefObject<HTMLAudioElement | null>
}) {
  const navigate = useNavigate()
  const { resumeAudioContext, markExternalFallback } = usePlayerAudio()
  const {
    isPlaying,
    volume,
    currentTrack,
    youtubeVideoId,
    localAudioUrl,
    progress,
    duration,
    seekRequest,
    togglePlay,
    setVolume,
    setProgress,
    setDuration,
    clearSeekRequest,
    handleNextTrack,
    playPrevious,
    isLyricsOpen,
    toggleLyrics,
    seekTo,
    fallbackToYoutube,
    refreshStreamQuality,
    isVideoMode,
    toggleVideoMode,
    repeatMode,
    toggleRepeat,
  } = usePlayerStore()
  const {
    isOpen: isExternalPipOpen,
    isSupported: isExternalPipSupported,
    toggle: toggleExternalPip,
  } = useExternalPiP()
  const playerRef = useRef<ReactPlayer | null>(null)
  /** Serializa play/pause entre troca de faixa e o efeito de isPlaying. */
  const playRequestIdRef = useRef(0)
  const isLoadingTrackRef = useRef(false)
  const abortRetryTimeoutRef = useRef<number | null>(null)
  const safeVolume = clampVolume(volume)
  const previousVolumeRef = useRef(safeVolume > 0 ? safeVolume : 0.7)
  const [liked, setLiked] = useState(false)
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(() =>
    getAudioSettings(),
  )

  const clearAbortRetry = useCallback(() => {
    if (abortRetryTimeoutRef.current != null) {
      window.clearTimeout(abortRetryTimeoutRef.current)
      abortRetryTimeoutRef.current = null
    }
  }, [])

  const waitForAudioCanPlay = useCallback((audio: HTMLAudioElement) => {
    if (audio.readyState >= 2) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const finish = () => {
        audio.removeEventListener('canplay', finish)
        resolve()
      }
      audio.addEventListener('canplay', finish, { once: true })
    })
  }, [])

  const prepareAudioOutput = useCallback((audio: HTMLAudioElement) => {
    const vol = clampVolume(usePlayerStore.getState().volume)
    try {
      audio.volume = vol
    } catch {
      audio.volume = clampVolume(0.5)
    }
    // Sem mute residual do clipe — volume 0 silencia via volume, não muted preso
    audio.muted = false
    if (vol <= 0) audio.muted = true
  }, [])

  const tryPlayAudio = useCallback(
    async (audio: HTMLAudioElement, requestId: number) => {
      if (requestId !== playRequestIdRef.current) return
      if (usePlayerStore.getState().isVideoMode) return

      const wantsPlay = usePlayerStore.getState().isPlaying
      if (!wantsPlay) {
        isLoadingTrackRef.current = false
        return
      }

      const src = audio.currentSrc || audio.src
      if (!src) {
        isLoadingTrackRef.current = false
        return
      }

      // Resume síncrono antes de qualquer await (mantém token de gesto quando houver)
      void resumeAudioContext()
      prepareAudioOutput(audio)

      if (requestId !== playRequestIdRef.current) return
      if (!usePlayerStore.getState().isPlaying) {
        isLoadingTrackRef.current = false
        return
      }
      if (usePlayerStore.getState().isVideoMode) return

      try {
        prepareAudioOutput(audio)
        await audio.play()
        if (requestId === playRequestIdRef.current) {
          isLoadingTrackRef.current = false
        }
      } catch (error) {
        const name =
          error && typeof error === 'object' && 'name' in error
            ? String((error as { name: unknown }).name)
            : 'Error'

        // AbortError: pause() interrompeu play() — tenta de novo se ainda devemos tocar
        if (
          name === 'AbortError' &&
          usePlayerStore.getState().isPlaying &&
          (audio.currentSrc || audio.src)
        ) {
          clearAbortRetry()
          isLoadingTrackRef.current = true
          const retry = async () => {
            if (requestId !== playRequestIdRef.current) return
            if (!usePlayerStore.getState().isPlaying) {
              isLoadingTrackRef.current = false
              return
            }
            if (usePlayerStore.getState().isVideoMode) return
            try {
              if (audio.readyState < 2) {
                await waitForAudioCanPlay(audio)
              }
              if (requestId !== playRequestIdRef.current) return
              if (!usePlayerStore.getState().isPlaying) {
                isLoadingTrackRef.current = false
                return
              }
              void resumeAudioContext()
              prepareAudioOutput(audio)
              await audio.play()
              if (requestId === playRequestIdRef.current) {
                isLoadingTrackRef.current = false
              }
            } catch (retryError) {
              const retryName =
                retryError &&
                typeof retryError === 'object' &&
                'name' in retryError
                  ? String((retryError as { name: unknown }).name)
                  : 'Error'
              if (retryName === 'AbortError') {
                // Mantém loading; outra tentativa pode ser agendada pelo efeito
                return
              }
              console.error(
                `[Azuri] audio.play() retry falhou (${retryName}):`,
                retryError,
              )
              isLoadingTrackRef.current = false
              if (usePlayerStore.getState().isPlaying) {
                usePlayerStore.setState({ isPlaying: false })
              }
            }
          }

          const onCanPlay = () => {
            audio.removeEventListener('canplay', onCanPlay)
            void retry()
          }
          audio.addEventListener('canplay', onCanPlay, { once: true })
          abortRetryTimeoutRef.current = window.setTimeout(() => {
            audio.removeEventListener('canplay', onCanPlay)
            void retry()
          }, 120)
          return
        }

        console.error(
          `[Azuri] audio.play() falhou (${name}):`,
          error,
          { src: audio.currentSrc || audio.src || localAudioUrl },
        )
        isLoadingTrackRef.current = false
        if (usePlayerStore.getState().isPlaying) {
          usePlayerStore.setState({ isPlaying: false })
        }
      }
    },
    [
      clearAbortRetry,
      localAudioUrl,
      prepareAudioOutput,
      resumeAudioContext,
      waitForAudioCanPlay,
    ],
  )

  useEffect(() => {
    setLiked(currentTrack ? isTrackLiked(currentTrack.id) : false)
  }, [currentTrack])

  useEffect(() => {
    return subscribeAudioSettings(() => {
      const next = getAudioSettings()
      setAudioSettings((prev) => {
        if (prev.quality !== next.quality) {
          refreshStreamQuality()
        }
        return next
      })
    })
  }, [refreshStreamQuality])

  const [isExpanded, setIsExpanded] = useState(false)
  const trackInfoRef = useRef<HTMLDivElement>(null)
  const expandButtonRef = useRef<HTMLButtonElement>(null)
  const [showReactions, setShowReactions] = useState(false)
  const [floatingEmojis, setFloatingEmojis] = useState<
    { id: number; emoji: string }[]
  >([])
  const [shuffle, setShuffle] = useState(false)

  useEffect(() => {
    if (!isExpanded) return

    function handlePointer(event: globalThis.MouseEvent) {
      const target = event.target as Node | null
      if (!target) return
      if (trackInfoRef.current?.contains(target)) return
      if (expandButtonRef.current?.contains(target)) return
      setIsExpanded(false)
    }

    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setIsExpanded(false)
    }

    document.addEventListener('mousedown', handlePointer)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handlePointer)
      document.removeEventListener('keydown', handleKey)
    }
  }, [isExpanded])

  useEffect(() => {
    setIsExpanded(false)
  }, [currentTrack?.id])

  const title = currentTrack?.name ?? 'Nenhuma música'
  const artists = currentTrack?.artists ?? []
  const coverUrl = currentTrack?.album?.images?.[0]?.url
  const albumName = currentTrack?.album?.name
  const releaseDate = currentTrack?.album?.release_date
  const elapsedSeconds = duration > 0 ? progress * duration : 0
  const volumePercent = Math.round(safeVolume * 100)
  const usingLocalAudio = Boolean(localAudioUrl)
  const canPlay = Boolean(youtubeVideoId || localAudioUrl)
  const qualityBadge = getQualityBadgeLabel(audioSettings)
  const needsCors =
    Boolean(localAudioUrl) &&
    (/^https?:\/\//i.test(localAudioUrl ?? '') ||
      isStreamProxyUrl(localAudioUrl))
  const crossfadeMul = getCrossfadeMultiplier(
    progress,
    duration,
    audioSettings.crossfadeSeconds,
  )
  const effectiveVolume = clampVolume(
    safeVolume * (Number.isFinite(crossfadeMul) ? crossfadeMul : 1),
    0,
  )

  useEffect(() => {
    if (seekRequest == null) return
    // No Modo Vídeo o seek é aplicado pelo VideoStageView
    if (isVideoMode) return

    if (usingLocalAudio && audioRef.current) {
      const dur = audioRef.current.duration
      if (Number.isFinite(dur) && dur > 0) {
        audioRef.current.currentTime = seekRequest * dur
      }
      clearSeekRequest()
      return
    }

    if (!playerRef.current) return
    playerRef.current.seekTo(seekRequest, 'fraction')
    clearSeekRequest()
  }, [seekRequest, clearSeekRequest, usingLocalAudio, isVideoMode])

  // Troca de faixa: pause/reset → espera canplay → play (sem corrida com isPlaying)
  useEffect(() => {
    const audio = audioRef.current
    playRequestIdRef.current += 1
    const requestId = playRequestIdRef.current
    clearAbortRetry()

    if (!audio || !localAudioUrl || !currentTrack || isVideoMode) {
      isLoadingTrackRef.current = false
      return
    }

    isLoadingTrackRef.current = true

    try {
      audio.pause()
      audio.currentTime = 0
    } catch {
      // ignore reset race
    }

    // Garante src da URL resolvida (mode: audio) se o React ainda não aplicou
    const attrSrc = audio.getAttribute('src') || ''
    if (attrSrc !== localAudioUrl && audio.currentSrc !== localAudioUrl) {
      audio.src = localAudioUrl
    }

    let cancelled = false

    void (async () => {
      try {
        await waitForAudioCanPlay(audio)
        if (cancelled || requestId !== playRequestIdRef.current) return
        if (!usePlayerStore.getState().isPlaying) {
          isLoadingTrackRef.current = false
          return
        }
        await tryPlayAudio(audio, requestId)
      } catch {
        if (requestId === playRequestIdRef.current) {
          isLoadingTrackRef.current = false
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [
    currentTrack?.id,
    localAudioUrl,
    isVideoMode,
    clearAbortRetry,
    tryPlayAudio,
    waitForAudioCanPlay,
  ])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !usingLocalAudio) return

    const clamped = clampVolume(effectiveVolume, 0)
    try {
      audio.volume = clamped
    } catch (error) {
      console.error('[Azuri] audio.volume inválido:', clamped, error)
      audio.volume = clampVolume(0.5)
    }
    // Modo Vídeo: silencia e pausa o <audio> de fundo (som vem do clipe)
    if (isVideoMode) {
      audio.muted = true
      audio.pause()
      return
    }

    // Saída limpa: sem mute residual; volume 0 silencia via volume
    audio.muted = false
    if (clamped === 0 || safeVolume === 0) audio.muted = true

    // Enquanto o stream da faixa nova carrega, não chamar play()/pause() aqui
    if (isLoadingTrackRef.current) return

    if (isPlaying) {
      void tryPlayAudio(audio, playRequestIdRef.current)
    } else {
      audio.pause()
    }
  }, [
    isPlaying,
    isVideoMode,
    effectiveVolume,
    safeVolume,
    usingLocalAudio,
    tryPlayAudio,
  ])

  useEffect(() => {
    return () => clearAbortRetry()
  }, [clearAbortRetry])

  const toggleMute = useCallback(() => {
    const current = clampVolume(usePlayerStore.getState().volume)
    if (current > 0) {
      previousVolumeRef.current = current
      setVolume(0)
      return
    }
    const restored = clampVolume(
      previousVolumeRef.current > 0 ? previousVolumeRef.current : 0.7,
    )
    setVolume(restored)
  }, [setVolume])

  const handleVolumeChange = useCallback(
    (next: number) => {
      const clamped = clampVolume(next, 0)
      if (clamped > 0) previousVolumeRef.current = clamped
      setVolume(clamped)
    },
    [setVolume],
  )

  useEffect(() => {
    function handleMuteKey(event: KeyboardEvent) {
      if (event.key !== 'm' && event.key !== 'M') return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (!target) return
      const tag = target.tagName
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target.isContentEditable
      ) {
        return
      }
      event.preventDefault()
      toggleMute()
    }

    document.addEventListener('keydown', handleMuteKey)
    return () => document.removeEventListener('keydown', handleMuteKey)
  }, [toggleMute])

  useEffect(() => {
    if (youtubeVideoId && !localAudioUrl) {
      markExternalFallback()
    }
  }, [youtubeVideoId, localAudioUrl, markExternalFallback])

  function renderArtistLinks(options?: {
    onNavigate?: () => void
    className?: string
  }) {
    if (artists.length === 0) {
      return (
        <span className={options?.className ?? 'text-sm text-gray-400'}>
          Selecione uma faixa
        </span>
      )
    }

    return artists.map((artist, index) => (
      <span key={`${artist.id ?? artist.name}-${index}`}>
        {index > 0 && (
          <span className={options?.className ?? 'text-sm text-gray-400'}>, </span>
        )}
        {artist.id ? (
          <Link
            to={`/artist/${artist.id}`}
            state={{ artistName: artist.name }}
            onClick={options?.onNavigate}
            className={options?.className ?? ARTIST_LINK_CLASS}
          >
            {artist.name}
          </Link>
        ) : (
          <span className={options?.className ?? 'text-sm text-gray-400'}>
            {artist.name}
          </span>
        )}
      </span>
    ))
  }

  function handleReaction(emoji: string) {
    showToast({
      title: 'Reação enviada',
      subtitle: `Você reagiu com ${emoji}`,
      variant: 'success',
    })
    setShowReactions(false)

    const id = Date.now()
    setFloatingEmojis((prev) => [...prev, { id, emoji }])
    window.setTimeout(() => {
      setFloatingEmojis((prev) => prev.filter((item) => item.id !== id))
    }, 1000)
  }

  function handleToggleLike() {
    if (!currentTrack) return
    const next = toggleLikedTrack(currentTrack)
    setLiked(next)
    showToast({
      title: next ? 'Adicionada aos favoritos' : 'Removida dos favoritos',
      subtitle: currentTrack.name,
      variant: 'success',
    })
  }

  function handleProgressBarClick(event: MouseEvent<HTMLDivElement>) {
    if (!currentTrack) return
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    )
    seekTo(ratio)
  }

  function handleTogglePlay() {
    // Gesture: resume síncrono (sem await) para não perder o token do browser
    void resumeAudioContext()
    togglePlay()
  }

  async function handleAudioError() {
    markExternalFallback()
    await fallbackToYoutube()
  }

  // <audio> permanece montado (estável para MediaElementSource / StrictMode).
  const mediaElements = (
    <>
      <audio
        ref={audioRef}
        crossOrigin={needsCors ? 'anonymous' : undefined}
        src={usingLocalAudio ? (localAudioUrl ?? undefined) : undefined}
        preload="auto"
        className="hidden"
        onTimeUpdate={(event) => {
          if (!usingLocalAudio || isVideoMode) return
          const el = event.currentTarget
          if (!Number.isFinite(el.duration) || el.duration <= 0) return
          setProgress(el.currentTime / el.duration)
        }}
        onLoadedMetadata={(event) => {
          if (!usingLocalAudio) return
          const el = event.currentTarget
          if (Number.isFinite(el.duration)) setDuration(el.duration)
        }}
        onPlaying={() => {
          if (!usingLocalAudio || isVideoMode) return
          isLoadingTrackRef.current = false
          if (!usePlayerStore.getState().isPlaying) {
            usePlayerStore.setState({ isPlaying: true })
          }
        }}
        onPause={() => {
          if (!usingLocalAudio || isVideoMode) return
          // Pause intencional durante carga/retry — não trava o botão em Pause
          if (isLoadingTrackRef.current) return
          if (usePlayerStore.getState().isPlaying) {
            usePlayerStore.setState({ isPlaying: false })
          }
        }}
        onEnded={() => {
          if (!usingLocalAudio || isVideoMode) return
          isLoadingTrackRef.current = false
          usePlayerStore.setState({ isPlaying: false })
          void handleNextTrack()
        }}
        onError={() => {
          if (!usingLocalAudio || isVideoMode) return
          isLoadingTrackRef.current = false
          if (usePlayerStore.getState().isPlaying) {
            usePlayerStore.setState({ isPlaying: false })
          }
          void handleAudioError()
        }}
      />
      {!usingLocalAudio && youtubeVideoId && !isVideoMode ? (
        <ReactPlayer
          ref={playerRef}
          url={`https://www.youtube.com/watch?v=${youtubeVideoId}`}
          playing={isPlaying}
          volume={effectiveVolume}
          onProgress={(state) => setProgress(state.played)}
          onDuration={(dur) => setDuration(dur)}
          onEnded={handleNextTrack}
          width="0"
          height="0"
          className="hidden"
          progressInterval={200}
        />
      ) : null}
    </>
  )

  return (
    <footer className="fixed inset-x-0 bottom-14 z-40 h-16 border-t border-white/10 bg-[#0B0F19]/95 px-3 backdrop-blur-xl md:bottom-0 md:h-20 md:px-6">
      {mediaElements}

      {/* Mobile progress bar */}
      <div
        role="slider"
        aria-label="Progresso da faixa"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        tabIndex={0}
        onClick={handleProgressBarClick}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') seekTo(Math.min(1, progress + 0.02))
          if (event.key === 'ArrowLeft') seekTo(Math.max(0, progress - 0.02))
        }}
        className="absolute top-0 right-0 left-0 h-1 cursor-pointer bg-white/10 md:hidden"
      >
        <div
          className="h-full bg-cyan-400 transition-[width] duration-150"
          style={{ width: `${Math.min(100, Math.max(0, progress * 100))}%` }}
        />
      </div>

      {/* ——— Mobile layout ——— */}
      <div className="flex h-full items-center justify-between gap-3 md:hidden">
        <div className="flex min-w-0 items-center gap-2.5">
          {coverUrl ? (
            <img
              src={coverUrl}
              alt={title}
              className="h-10 w-10 shrink-0 rounded-lg object-cover"
            />
          ) : (
            <div className="h-10 w-10 shrink-0 rounded-lg bg-white/10" />
          )}
          <div className="min-w-0 max-w-[140px] sm:max-w-[220px]">
            <p className="truncate text-sm font-medium text-[#F8FAFC]">{title}</p>
            <p className="truncate text-xs text-[#94A3B8]">
              {renderArtistLinks({
                className: 'text-xs text-[#94A3B8]',
              })}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            title="Modo Vídeo"
            aria-label="Modo Vídeo"
            aria-pressed={isVideoMode}
            onClick={() => void toggleVideoMode()}
            disabled={!currentTrack}
            className={`rounded-full p-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              isVideoMode
                ? 'text-cyan-400 drop-shadow-[0_0_8px_rgba(34,211,238,0.7)]'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Clapperboard className="size-5" strokeWidth={ICON_STROKE} />
          </button>

          <button
            type="button"
            title="Letras"
            aria-label="Letras"
            aria-pressed={isLyricsOpen}
            onClick={toggleLyrics}
            disabled={!currentTrack}
            className={`rounded-full p-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              isLyricsOpen
                ? 'text-cyan-400'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Mic2 className="size-5" strokeWidth={ICON_STROKE} />
          </button>

          {isExternalPipSupported && (
            <button
              type="button"
              title="Janela Flutuante (Fora do Navegador)"
              aria-label="Janela Flutuante (Fora do Navegador)"
              aria-pressed={isExternalPipOpen}
              onClick={() => void toggleExternalPip()}
              disabled={!currentTrack}
              className={`rounded-full p-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                isExternalPipOpen
                  ? 'text-cyan-400 drop-shadow-[0_0_8px_rgba(34,211,238,0.7)]'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <PictureInPicture2 className="size-5" strokeWidth={ICON_STROKE} />
            </button>
          )}

          <button
            type="button"
            onClick={handleToggleLike}
            disabled={!currentTrack}
            aria-label={liked ? 'Remover dos favoritos' : 'Favoritar'}
            className={`rounded-full p-2 transition-colors disabled:opacity-40 ${
              liked ? 'text-cyan-400' : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Heart
              className="size-5"
              strokeWidth={ICON_STROKE}
              fill={liked ? 'currentColor' : 'none'}
            />
          </button>

          <button
            type="button"
            onClick={handleTogglePlay}
            aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
            disabled={!canPlay}
            className="flex h-10 w-10 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
          >
            {isPlaying ? (
              <Pause
                className="size-4"
                strokeWidth={ICON_STROKE}
                fill="currentColor"
              />
            ) : (
              <Play
                className="size-4 translate-x-px"
                strokeWidth={ICON_STROKE}
                fill="currentColor"
              />
            )}
          </button>
        </div>
      </div>

      {/* ——— Desktop layout ——— */}
      <div className="hidden h-full items-center justify-between gap-4 md:flex">
        <div className="relative flex min-w-0 flex-1 items-center gap-3">
          {isExpanded &&
            createPortal(
              <div
                ref={trackInfoRef}
                role="dialog"
                aria-label="Detalhes da faixa"
                className="fixed bottom-24 left-4 z-[80] w-[320px] max-w-[calc(100vw-2rem)] max-h-[calc(100vh-8rem)] overflow-y-auto rounded-2xl border border-cyan-500/25 bg-[#0b1326]/95 p-4 shadow-[0_20px_50px_rgba(0,0,0,0.75)] backdrop-blur-2xl"
              >
                {coverUrl ? (
                  <img
                    src={coverUrl}
                    alt={title}
                    className="mb-4 aspect-square w-full rounded-xl object-cover shadow-lg"
                  />
                ) : (
                  <div className="mb-4 flex aspect-square w-full items-center justify-center rounded-xl bg-white/10 text-sm text-[#94A3B8] shadow-lg">
                    Sem capa
                  </div>
                )}
                <h3 className="break-words text-lg font-bold text-[#F8FAFC]">
                  {title}
                </h3>
                <p className="mb-4 break-words">
                  {renderArtistLinks({
                    onNavigate: () => setIsExpanded(false),
                  })}
                </p>
                <div className="space-y-2 border-t border-white/10 pt-3 text-xs">
                  <div className="flex items-start justify-between gap-3">
                    <span className="shrink-0 text-[#94A3B8]">Álbum</span>
                    <span className="min-w-0 break-words text-right text-[#F8FAFC]">
                      {albumName ?? '—'}
                    </span>
                  </div>
                  <div className="flex items-start justify-between gap-3">
                    <span className="shrink-0 text-[#94A3B8]">Lançamento</span>
                    <span className="min-w-0 break-words text-right text-[#F8FAFC]">
                      {releaseDate ?? '—'}
                    </span>
                  </div>
                </div>
              </div>,
              document.body,
            )}

          {coverUrl ? (
            <img
              src={coverUrl}
              alt={title}
              className="h-14 w-14 shrink-0 rounded-md object-cover shadow-lg shadow-black/40"
            />
          ) : (
            <div className="h-14 w-14 shrink-0 rounded-md bg-white/10" />
          )}
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-[#F8FAFC] transition-colors hover:text-cyan-400">
              {title}
            </p>
            <p className="truncate">{renderArtistLinks()}</p>
          </div>
          <button
            type="button"
            onClick={handleToggleLike}
            aria-label={liked ? 'Remover dos favoritos' : 'Favoritar'}
            className={`shrink-0 transition-colors duration-200 ${
              liked ? 'text-cyan-400' : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Heart
              className="size-5"
              strokeWidth={ICON_STROKE}
              fill={liked ? 'currentColor' : 'none'}
            />
          </button>
          <button
            ref={expandButtonRef}
            type="button"
            onClick={() => setIsExpanded((open) => !open)}
            aria-label={
              isExpanded ? 'Recolher Now Playing' : 'Expandir Now Playing'
            }
            aria-expanded={isExpanded}
            className={`cursor-pointer text-gray-400 transition-transform hover:text-white ${
              isExpanded ? 'rotate-180' : ''
            }`}
          >
            <ChevronUp className="size-5" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="flex max-w-xl flex-[1.4] flex-col items-center gap-2">
          <div className="flex items-center justify-center gap-4">
            <button
              type="button"
              aria-label="Aleatório"
              aria-pressed={shuffle}
              onClick={() => setShuffle((prev) => !prev)}
              className={`transition-colors duration-200 ${
                shuffle
                  ? 'text-cyan-400'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <Shuffle className="size-4" strokeWidth={ICON_STROKE} />
            </button>

            <button
              type="button"
              aria-label="Faixa anterior"
              onClick={() => void playPrevious()}
              className="cursor-pointer text-[#94A3B8] transition-transform transition-colors duration-200 hover:text-[#F8FAFC] active:scale-90"
            >
              <SkipBack className="size-5" strokeWidth={ICON_STROKE} />
            </button>

            <button
              type="button"
              onClick={handleTogglePlay}
              aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
              disabled={!canPlay}
              className="flex size-12 items-center justify-center rounded-full bg-cyan-400 text-gray-900 shadow-[0_0_20px_rgba(34,211,238,0.35)] transition-transform duration-200 hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
            >
              {isPlaying ? (
                <Pause
                  className="size-5"
                  strokeWidth={ICON_STROKE}
                  fill="currentColor"
                />
              ) : (
                <Play
                  className="size-5 translate-x-px"
                  strokeWidth={ICON_STROKE}
                  fill="currentColor"
                />
              )}
            </button>

            <button
              type="button"
              aria-label="Próxima faixa"
              onClick={handleNextTrack}
              className="text-[#94A3B8] transition-colors duration-200 hover:text-[#F8FAFC]"
            >
              <SkipForward className="size-5" strokeWidth={ICON_STROKE} />
            </button>

            <button
              type="button"
              aria-label="Repetir"
              aria-pressed={repeatMode === 'all'}
              onClick={toggleRepeat}
              className={`cursor-pointer transition-colors duration-200 ${
                repeatMode === 'all'
                  ? 'text-cyan-400'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <Repeat className="size-4" strokeWidth={ICON_STROKE} />
            </button>
          </div>

          <div className="flex w-full items-center gap-2.5">
            <span className="w-9 shrink-0 text-right text-[10px] tabular-nums text-[#94A3B8]">
              {formatTime(elapsedSeconds)}
            </span>
            <div className="group relative h-5 flex-1 overflow-hidden rounded-md bg-white/5 transition-transform hover:scale-y-110 sm:h-6">
              {currentTrack ? (
                <TrackWaveform
                  trackId={currentTrack.id}
                  trackName={currentTrack.name}
                  durationMs={currentTrack.duration_ms ?? duration * 1000}
                  barCount={72}
                  variant="player"
                  className="h-full"
                />
              ) : (
                <div className="h-full w-full rounded-md bg-white/10" />
              )}
            </div>
            <span className="w-9 shrink-0 text-[10px] tabular-nums text-[#94A3B8]">
              {formatTime(duration)}
            </span>

            <div className="relative ml-3 flex items-center">
              <button
                type="button"
                onClick={() => setShowReactions(!showReactions)}
                aria-label="Reagir"
                aria-expanded={showReactions}
                className="cursor-pointer text-gray-400 transition-all hover:scale-110 hover:text-cyan-400"
              >
                <Smile className="size-5" strokeWidth={ICON_STROKE} />
              </button>

              {floatingEmojis.map((item) => (
                <div
                  key={item.id}
                  className="pointer-events-none absolute right-0 bottom-6 z-50 animate-float-up select-none text-3xl drop-shadow-lg"
                >
                  {item.emoji}
                </div>
              ))}

              {showReactions && (
                <div className="absolute right-[-10px] bottom-8 flex animate-in fade-in slide-in-from-bottom-2 gap-2 rounded-full border border-gray-700 bg-[#0B0F19]/95 p-2 shadow-lg shadow-cyan-500/20 backdrop-blur-md">
                  {REACTION_EMOJIS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => handleReaction(emoji)}
                      aria-label={`Reagir com ${emoji}`}
                      className="cursor-pointer text-xl transition-all hover:-translate-y-1 hover:scale-125"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

        </div>

        <div className="flex flex-1 items-center justify-end gap-3">
          <button
            type="button"
            title="Modo Vídeo"
            aria-label="Modo Vídeo"
            aria-pressed={isVideoMode}
            onClick={() => void toggleVideoMode()}
            disabled={!currentTrack}
            className={`relative flex flex-col items-center gap-1 transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
              isVideoMode
                ? 'text-cyan-400 drop-shadow-[0_0_10px_rgba(34,211,238,0.75)]'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Clapperboard className="size-5" strokeWidth={ICON_STROKE} />
            {isVideoMode && (
              <span
                className="absolute -bottom-1 h-1 w-1 rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]"
                aria-hidden
              />
            )}
          </button>

          <button
            type="button"
            title="Letras"
            aria-label="Letras"
            aria-pressed={isLyricsOpen}
            onClick={toggleLyrics}
            disabled={!currentTrack}
            className={`relative flex flex-col items-center gap-1 transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
              isLyricsOpen
                ? 'text-cyan-400'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Mic2 className="size-5" strokeWidth={ICON_STROKE} />
            {isLyricsOpen && (
              <span
                className="absolute -bottom-1 h-1 w-1 rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]"
                aria-hidden
              />
            )}
          </button>

          {isExternalPipSupported && (
            <button
              type="button"
              title="Janela Flutuante (Fora do Navegador)"
              aria-label="Janela Flutuante (Fora do Navegador)"
              aria-pressed={isExternalPipOpen}
              onClick={() => void toggleExternalPip()}
              disabled={!currentTrack}
              className={`relative flex flex-col items-center gap-1 transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
                isExternalPipOpen
                  ? 'text-cyan-400 drop-shadow-[0_0_10px_rgba(34,211,238,0.75)]'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <PictureInPicture2 className="size-5" strokeWidth={ICON_STROKE} />
              {isExternalPipOpen && (
                <span
                  className="absolute -bottom-1 h-1 w-1 rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]"
                  aria-hidden
                />
              )}
            </button>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleMute}
              title={safeVolume === 0 ? 'Ativar som (M)' : 'Mutar (M)'}
              aria-label={safeVolume === 0 ? 'Ativar som' : 'Mutar'}
              aria-pressed={safeVolume === 0}
              className={`cursor-pointer rounded p-0.5 transition-colors ${
                safeVolume === 0
                  ? 'text-cyan-400 hover:text-cyan-300'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              {safeVolume === 0 ? (
                <VolumeX className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
              ) : safeVolume < 0.5 ? (
                <Volume1 className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
              ) : (
                <Volume2 className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={volumePercent}
              onChange={(e) => handleVolumeChange(Number(e.target.value) / 100)}
              aria-label="Volume"
              style={{
                background: `linear-gradient(to right, #22d3ee 0%, #22d3ee ${volumePercent}%, rgba(255,255,255,0.15) ${volumePercent}%, rgba(255,255,255,0.15) 100%)`,
              }}
              className="h-1.5 w-28 cursor-pointer appearance-none rounded-full outline-none [&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:appearance-none [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:shadow-[0_0_8px_rgba(34,211,238,0.6)]"
            />
          </div>

          <button
            type="button"
            title="Configurações de áudio"
            aria-label={`Qualidade: ${qualityBadge}. Abrir configurações`}
            onClick={() => {
              void resumeAudioContext()
              navigate('/settings')
            }}
            className="rounded-md border border-cyan-400/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-semibold tracking-wider text-cyan-300 transition-colors hover:border-cyan-400/60 hover:bg-cyan-500/20 hover:text-cyan-200"
          >
            {qualityBadge}
          </button>
        </div>
      </div>
    </footer>
  )
}

export function MusicPlayer() {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const localAudioUrl = usePlayerStore((s) => s.localAudioUrl)

  return (
    <PlayerProvider audioRef={audioRef} streamUrl={localAudioUrl}>
      <MusicPlayerInner audioRef={audioRef} />
    </PlayerProvider>
  )
}
