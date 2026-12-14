import { useEffect, useRef } from 'react'
import {
  YOUTUBE_EMBED_METADATA_EVENT,
  YT_STATE,
  type YoutubeEmbedMetadataDetail,
  getYoutubeEmbedProgress,
  isYoutubeEmbedPlaying,
  loadYoutubeEmbedVideo,
  pauseYoutubeEmbed,
  playYoutubeEmbed,
  setYoutubeEmbedHandlers,
  setYoutubeEmbedVolume,
  stopYoutubeEmbed,
} from '../services/youtubeEmbedPlayer'
import { prefetchTrackLyrics } from '../services/lyricsService'
import { completeTrackLoad, usePlayerStore } from '../store/usePlayerStore'

/** state === PLAYING: destaque da letra acompanha a voz. */
const PLAYING_POLL_MS = 100
const IDLE_POLL_MS = 500
const PROGRESS_MIN_DELTA_SEC = 0.03

type Options = {
  /** Embed é a fonte de áudio atual (sem <audio> local e sem clipe no Modo Vídeo). */
  active: boolean
  videoId: string | null
  isPlaying: boolean
  volume: number
  muted: boolean
  onEnded: () => void
}

/** Sincroniza o store do player com o YT.Player do fallback youtube-embed. */
export function useYoutubeEmbedPlayback({
  active,
  videoId,
  isPlaying,
  volume,
  muted,
  onEnded,
}: Options) {
  const onEndedRef = useRef(onEnded)
  onEndedRef.current = onEnded

  useEffect(() => {
    const isEmbedCurrent = () => {
      const state = usePlayerStore.getState()
      return Boolean(state.youtubeVideoId) && !state.localAudioUrl
    }
    setYoutubeEmbedHandlers({
      onStateChange: (ytState) => {
        if (!isEmbedCurrent()) return
        const storePlaying = usePlayerStore.getState().isPlaying
        if (ytState === YT_STATE.PLAYING) {
          completeTrackLoad()
          if (!storePlaying) {
            usePlayerStore.setState({ isPlaying: true })
          }
          const track = usePlayerStore.getState().currentTrack
          if (track) {
            prefetchTrackLyrics({
              trackId: track.id,
              trackName: track.name,
              artistName:
                track.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
                '',
              albumName: track.album?.name,
              durationMs: track.duration_ms,
            })
          }
        } else if (ytState === YT_STATE.PAUSED && storePlaying) {
          // Pause vindo do próprio YouTube (ex.: autoplay bloqueado) → botão reflete
          usePlayerStore.setState({ isPlaying: false })
        } else if (ytState === YT_STATE.ENDED) {
          onEndedRef.current()
        }
      },
      onError: (code) => {
        // 100/101/150 (removido / embed bloqueado) → novo resolve; 2/5 → próxima alternativa
        if (!isEmbedCurrent()) return
        void usePlayerStore.getState().handleYoutubeEmbedError(code)
      },
    })
    return () => setYoutubeEmbedHandlers({})
  }, [])

  useEffect(() => {
    if (!active || !videoId) {
      stopYoutubeEmbed()
      return
    }
    loadYoutubeEmbedVideo(videoId, {
      autoplay: usePlayerStore.getState().isPlaying,
    })
  }, [active, videoId])

  useEffect(() => {
    if (!active) return
    if (isPlaying) playYoutubeEmbed()
    else pauseYoutubeEmbed()
  }, [active, isPlaying])

  useEffect(() => {
    setYoutubeEmbedVolume(volume, muted)
  }, [volume, muted])

  useEffect(() => {
    if (!active || !videoId) return
    let timer = 0
    let metadataSent = false
    let cancelled = false
    const tick = () => {
      if (cancelled) return
      // Sempre consulta getCurrentTime() enquanto state === PLAYING (1),
      // inclusive com o painel Clipe + Letra aberto (active permanece true
      // enquanto o embed for a fonte de áudio).
      const playing = isYoutubeEmbedPlaying()
      const { currentTime, duration, loadedVideoId } = getYoutubeEmbedProgress()
      // Logo após loadVideoById o player ainda reporta a duração do vídeo anterior
      if (duration > 0 && (!loadedVideoId || loadedVideoId === videoId)) {
        const store = usePlayerStore.getState()
        if (Math.abs(store.duration - duration) > 0.5) store.setDuration(duration)
        if (!metadataSent) {
          metadataSent = true
          window.dispatchEvent(
            new CustomEvent<YoutubeEmbedMetadataDetail>(
              YOUTUBE_EMBED_METADATA_EVENT,
              { detail: { videoId, duration } },
            ),
          )
        }
        const next = Math.min(1, Math.max(0, currentTime / duration))
        if (
          playing ||
          Math.abs(store.progress - next) * duration >= PROGRESS_MIN_DELTA_SEC
        ) {
          store.setProgress(next)
        }
      }
      timer = window.setTimeout(tick, playing ? PLAYING_POLL_MS : IDLE_POLL_MS)
    }
    tick()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [active, videoId])
}
