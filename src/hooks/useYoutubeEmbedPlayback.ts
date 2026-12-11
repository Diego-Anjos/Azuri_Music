import { useEffect, useRef } from 'react'
import {
  YT_STATE,
  getYoutubeEmbedProgress,
  loadYoutubeEmbedVideo,
  pauseYoutubeEmbed,
  playYoutubeEmbed,
  setYoutubeEmbedHandlers,
  setYoutubeEmbedVolume,
  stopYoutubeEmbed,
} from '../services/youtubeEmbedPlayer'
import { usePlayerStore } from '../store/usePlayerStore'

const PROGRESS_POLL_MS = 250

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
        if (ytState === YT_STATE.PLAYING && !storePlaying) {
          usePlayerStore.setState({ isPlaying: true })
        } else if (ytState === YT_STATE.PAUSED && storePlaying) {
          // Pause vindo do próprio YouTube (ex.: autoplay bloqueado) → botão reflete
          usePlayerStore.setState({ isPlaying: false })
        } else if (ytState === YT_STATE.ENDED) {
          onEndedRef.current()
        }
      },
      onError: () => {
        // 101/150 (embed desativado), 100 (removido), 5 (HTML5) → próxima alternativa
        if (!isEmbedCurrent()) return
        void usePlayerStore.getState().handleYoutubeEmbedError()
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
    if (!active) return
    const id = window.setInterval(() => {
      const { currentTime, duration } = getYoutubeEmbedProgress()
      if (duration <= 0) return
      const store = usePlayerStore.getState()
      if (Math.abs(store.duration - duration) > 0.5) store.setDuration(duration)
      const next = Math.min(1, Math.max(0, currentTime / duration))
      if (Math.abs(store.progress - next) >= 0.0005) store.setProgress(next)
    }, PROGRESS_POLL_MS)
    return () => window.clearInterval(id)
  }, [active])
}
