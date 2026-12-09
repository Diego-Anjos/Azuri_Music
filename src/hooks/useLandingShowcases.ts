import { useCallback, useEffect, useState } from 'react'

export type ShowcaseTrack = {
  id: string
  title: string
  handle: string
  badge: 'STUDIO' | 'NOVO'
  durationSec: number
  cover: string
}

export const CATALOG_SHOWCASE_TRACKS: ShowcaseTrack[] = [
  {
    id: 'neon-skyline',
    title: 'Neon Skyline',
    handle: '@kairo.beats',
    badge: 'STUDIO',
    durationSec: 190,
    cover: 'from-fuchsia-500 via-violet-600 to-cyan-400',
  },
  {
    id: 'midnight-echoes',
    title: 'Midnight Echoes',
    handle: '@luna.wave',
    badge: 'NOVO',
    durationSec: 162,
    cover: 'from-indigo-600 via-blue-700 to-slate-900',
  },
  {
    id: 'cyan-horizon',
    title: 'Cyan Horizon',
    handle: '@nova.pulse',
    badge: 'STUDIO',
    durationSec: 174,
    cover: 'from-cyan-400 via-sky-600 to-blue-900',
  },
  {
    id: 'velvet-pulse',
    title: 'Velvet Pulse',
    handle: '@mira.synth',
    badge: 'NOVO',
    durationSec: 138,
    cover: 'from-rose-500 via-purple-700 to-indigo-950',
  },
]

export const LYRICS_SHOWCASE_TRACK = {
  title: 'Cyan Horizon',
  handle: '@nova.pulse',
  cover: 'from-cyan-400 via-sky-600 to-indigo-900',
  durationSec: 72,
  verses: [
    { time: 0, text: 'Cold lights on the asphalt' },
    { time: 12, text: 'Bass echoes in my chest' },
    { time: 24, text: 'Cyan cutting through the night' },
    { time: 36, text: 'No limits, just the beat' },
    { time: 48, text: 'The city pulses in neon' },
    { time: 60, text: 'And every verse ignites' },
  ],
} as const

const INITIAL_VERSE_INDEX = 3

function useSecondTicker(running: boolean, onTick: () => void) {
  useEffect(() => {
    if (!running) return
    const id = window.setInterval(onTick, 1000)
    return () => window.clearInterval(id)
  }, [running, onTick])
}

/** Painel "Em Alta": faixa selecionada sincronizada com o mini-player do card. */
export function useCatalogShowcase() {
  const tracks = CATALOG_SHOWCASE_TRACKS
  const [activeIndex, setActiveIndex] = useState(0)
  const [isPlaying, setIsPlaying] = useState(true)
  const [elapsedSec, setElapsedSec] = useState(0)
  const activeTrack = tracks[activeIndex]

  const tick = useCallback(() => setElapsedSec((s) => s + 1), [])
  useSecondTicker(isPlaying, tick)

  useEffect(() => {
    if (elapsedSec < activeTrack.durationSec) return
    setActiveIndex((i) => (i + 1) % tracks.length)
    setElapsedSec(0)
  }, [elapsedSec, activeTrack.durationSec, tracks.length])

  const selectTrack = useCallback(
    (index: number) => {
      if (index === activeIndex) {
        setIsPlaying((p) => !p)
        return
      }
      setActiveIndex(index)
      setElapsedSec(0)
      setIsPlaying(true)
    },
    [activeIndex],
  )

  const togglePlay = useCallback(() => setIsPlaying((p) => !p), [])

  return {
    tracks,
    activeTrack,
    activeIndex,
    isPlaying,
    elapsedSec,
    progress: Math.min(1, elapsedSec / activeTrack.durationSec),
    selectTrack,
    togglePlay,
  }
}

/** Painel "Letras ao Vivo": verso ativo segue o tempo, e clicar num verso faz seek. */
export function useLyricsShowcase() {
  const track = LYRICS_SHOWCASE_TRACK
  const [elapsedSec, setElapsedSec] = useState<number>(
    track.verses[INITIAL_VERSE_INDEX].time,
  )
  const [isPlaying, setIsPlaying] = useState(true)

  const tick = useCallback(
    () => setElapsedSec((s) => (s + 1) % track.durationSec),
    [track.durationSec],
  )
  useSecondTicker(isPlaying, tick)

  let activeVerseIndex = 0
  track.verses.forEach((verse, i) => {
    if (verse.time <= elapsedSec) activeVerseIndex = i
  })

  const selectVerse = useCallback(
    (index: number) => setElapsedSec(track.verses[index].time),
    [track.verses],
  )

  const togglePlay = useCallback(() => setIsPlaying((p) => !p), [])

  return {
    track,
    elapsedSec,
    isPlaying,
    activeVerseIndex,
    progress: elapsedSec / track.durationSec,
    selectVerse,
    togglePlay,
  }
}
