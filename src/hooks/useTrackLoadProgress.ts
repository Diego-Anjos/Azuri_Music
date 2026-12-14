import { useEffect, useRef } from 'react'
import { getPlaybackAudioElement } from '../services/playbackGuard'
import {
  getYoutubeEmbedLoadedFraction,
  isYoutubeEmbedPlaying,
} from '../services/youtubeEmbedPlayer'
import {
  bumpTrackLoadProgress,
  completeTrackLoad,
  usePlayerStore,
} from '../store/usePlayerStore'

const BUFFER_POLL_MS = 120
const BUFFER_MIN = 45
const BUFFER_MAX = 90

/** Fração buffered do <audio> (0–1) cobrindo o currentTime. */
function getAudioBufferedFraction(audio: HTMLAudioElement): number {
  try {
    if (audio.buffered.length === 0) return 0
    let bufferedEnd = 0
    const t = audio.currentTime || 0
    for (let i = 0; i < audio.buffered.length; i++) {
      const start = audio.buffered.start(i)
      const end = audio.buffered.end(i)
      if (start <= t + 0.75) bufferedEnd = Math.max(bufferedEnd, end)
    }
    if (bufferedEnd <= 0) {
      bufferedEnd = audio.buffered.end(audio.buffered.length - 1)
    }
    const duration =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : 0
    if (duration > 0) return Math.min(1, Math.max(0, bufferedEnd / duration))
    // Sem duração ainda: progresso suave baseado em segundos bufferizados
    return Math.min(0.55, Math.max(0, bufferedEnd / 24))
  } catch {
    return 0
  }
}

/**
 * Sincroniza trackLoadProgress (45%→90%) com audio.buffered /
 * YT getVideoLoadedFraction enquanto a faixa carrega, e completa em playing.
 */
export function useTrackLoadProgress() {
  const isTrackLoading = usePlayerStore((s) => s.isTrackLoading)
  const localAudioUrl = usePlayerStore((s) => s.localAudioUrl)
  const youtubeVideoId = usePlayerStore((s) => s.youtubeVideoId)
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)
  const playRequestId = usePlayerStore((s) => s.playRequestId)
  const requestIdRef = useRef(playRequestId)
  requestIdRef.current = playRequestId

  useEffect(() => {
    if (!isTrackLoading) return

    const usingLocalAudio = Boolean(localAudioUrl)
    const youtubeEmbedActive =
      !usingLocalAudio &&
      Boolean(youtubeVideoId) &&
      !(isVideoMode && Boolean(usePlayerStore.getState().currentVideoId))

    // Sem fonte ainda (resolve em andamento) — o store anima 15→45
    if (!usingLocalAudio && !youtubeEmbedActive) return

    let timer = 0
    const tick = () => {
      const state = usePlayerStore.getState()
      if (!state.isTrackLoading) return
      if (state.playRequestId !== requestIdRef.current) return

      let fraction = 0
      const audio = getPlaybackAudioElement()
      if (usingLocalAudio && audio) {
        fraction = getAudioBufferedFraction(audio)
        if (audio.readyState >= 3 && !audio.paused && state.isPlaying) {
          completeTrackLoad()
          return
        }
      } else if (youtubeEmbedActive) {
        fraction = getYoutubeEmbedLoadedFraction()
        if (isYoutubeEmbedPlaying()) {
          completeTrackLoad()
          return
        }
      }

      const mapped = BUFFER_MIN + fraction * (BUFFER_MAX - BUFFER_MIN)
      bumpTrackLoadProgress(Math.min(BUFFER_MAX, mapped))
      timer = window.setTimeout(tick, BUFFER_POLL_MS)
    }

    tick()
    return () => window.clearTimeout(timer)
  }, [
    isTrackLoading,
    localAudioUrl,
    youtubeVideoId,
    isVideoMode,
    playRequestId,
  ])
}
