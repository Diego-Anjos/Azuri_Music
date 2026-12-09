import { useCallback, useEffect, useMemo, useState } from 'react'

export type LandingDemoLyric = { time: number; text: string }

export type LandingDemoTrack = {
  id: string
  title: string
  handle: string
  durationSec: number
  badge: 'STUDIO' | 'NOVO'
  /** Classes Tailwind de gradiente da capa estilizada. */
  cover: string
  lyrics: LandingDemoLyric[]
}

export const LANDING_DEMO_TRACKS: LandingDemoTrack[] = [
  {
    id: 'neon-skyline',
    title: 'Neon Skyline',
    handle: '@kairo.beats',
    durationSec: 190,
    badge: 'STUDIO',
    cover: 'from-fuchsia-500 via-violet-600 to-cyan-400',
    lyrics: [
      { time: 0, text: 'Towers glowing on the horizon' },
      { time: 6, text: 'The bass is pulsing like a fountain' },
      { time: 12, text: 'Neon skyline on my mind' },
      { time: 18, text: 'Electric blue, rising higher' },
      { time: 24, text: 'City burning, heavy beat' },
      { time: 30, text: 'The sound takes me, I won\u2019t back down' },
    ],
  },
  {
    id: 'midnight-echoes',
    title: 'Midnight Echoes',
    handle: '@luna.wave',
    durationSec: 162,
    badge: 'NOVO',
    cover: 'from-indigo-600 via-blue-700 to-slate-900',
    lyrics: [
      { time: 0, text: 'Midnight echoes calling out' },
      { time: 7, text: 'Slow waves that never fade' },
      { time: 14, text: 'The moon is dancing to my sound' },
      { time: 21, text: 'Silence turns into a tone' },
    ],
  },
  {
    id: 'cyan-horizon',
    title: 'Cyan Horizon',
    handle: '@nova.pulse',
    durationSec: 174,
    badge: 'STUDIO',
    cover: 'from-cyan-400 via-sky-600 to-blue-900',
    lyrics: [
      { time: 0, text: 'Cold lights on the asphalt' },
      { time: 7, text: 'Cyan cutting through the night' },
      { time: 14, text: 'Chasing the horizon line' },
      { time: 21, text: 'No limits, just the beat' },
    ],
  },
  {
    id: 'velvet-pulse',
    title: 'Velvet Pulse',
    handle: '@mira.synth',
    durationSec: 138,
    badge: 'NOVO',
    cover: 'from-rose-500 via-purple-700 to-indigo-950',
    lyrics: [
      { time: 0, text: 'Velvet pulse, the floor is ours' },
      { time: 7, text: 'Smooth synths that never end' },
      { time: 14, text: 'Low lights, heart on loop' },
      { time: 21, text: 'Lost inside the same groove' },
    ],
  },
]

export function formatDemoTime(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Estado local da prévia da landing — independente do player global e do login. */
export function useLandingDemo() {
  const [activeDemoIndex, setActiveDemoIndex] = useState(0)
  const [isDemoPlaying, setIsDemoPlaying] = useState(true)
  const [elapsedSec, setElapsedSec] = useState(0)

  const tracks = LANDING_DEMO_TRACKS
  const activeTrack = tracks[activeDemoIndex]

  useEffect(() => {
    if (!isDemoPlaying) return
    const id = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1)
    }, 1000)
    return () => window.clearInterval(id)
  }, [isDemoPlaying])

  useEffect(() => {
    if (elapsedSec < activeTrack.durationSec) return
    setActiveDemoIndex((i) => (i + 1) % tracks.length)
    setElapsedSec(0)
  }, [elapsedSec, activeTrack.durationSec, tracks.length])

  const selectTrack = useCallback(
    (index: number) => {
      if (index === activeDemoIndex) {
        setIsDemoPlaying((p) => !p)
        return
      }
      setActiveDemoIndex(index)
      setElapsedSec(0)
      setIsDemoPlaying(true)
    },
    [activeDemoIndex],
  )

  const togglePlay = useCallback(() => setIsDemoPlaying((p) => !p), [])

  const next = useCallback(() => {
    setActiveDemoIndex((i) => (i + 1) % tracks.length)
    setElapsedSec(0)
    setIsDemoPlaying(true)
  }, [tracks.length])

  const prev = useCallback(() => {
    setActiveDemoIndex((i) => (i - 1 + tracks.length) % tracks.length)
    setElapsedSec(0)
    setIsDemoPlaying(true)
  }, [tracks.length])

  const activeLyricIndex = useMemo(() => {
    const { lyrics } = activeTrack
    const loopSec = elapsedSec % (lyrics[lyrics.length - 1].time + 6)
    let idx = 0
    lyrics.forEach((line, i) => {
      if (line.time <= loopSec) idx = i
    })
    return idx
  }, [activeTrack, elapsedSec])

  return {
    tracks,
    activeTrack,
    activeDemoIndex,
    isDemoPlaying,
    elapsedSec,
    progress: Math.min(1, elapsedSec / activeTrack.durationSec),
    activeLyricIndex,
    selectTrack,
    togglePlay,
    next,
    prev,
  }
}

export type LandingDemoState = ReturnType<typeof useLandingDemo>
