import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../contexts/AuthContext'
import {
  loadLiveLyrics,
  localLyricsAvailability,
  searchLiveLyricsTracks,
  type LiveLyricsData,
  type LiveLyricsTrack,
  type LyricsAvailability,
} from '../services/liveLyricsService'

export const LIVE_LYRICS_DEBOUNCE_MS = 400
export const LIVE_LYRICS_MIN_CHARS = 2

export type LiveLyricsSearchState = {
  isActive: boolean
  isLoading: boolean
  query: string
  results: LiveLyricsTrack[]
  globalFailed: boolean
  availability: Record<string, LyricsAvailability>
}

type SearchData = Pick<LiveLyricsSearchState, 'isLoading' | 'results' | 'globalFailed'>

const IDLE_SEARCH: SearchData = { isLoading: false, results: [], globalFailed: false }

export function useLiveLyricsSearch(rawQuery: string): LiveLyricsSearchState {
  const { isAuthenticated, isInitializing } = useAuth()
  const asGuest = !isAuthenticated
  const trimmed = rawQuery.trim()
  const [debounced, setDebounced] = useState(trimmed)
  const [data, setData] = useState<SearchData>(IDLE_SEARCH)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(trimmed), LIVE_LYRICS_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [trimmed])

  const isActive = debounced.length >= LIVE_LYRICS_MIN_CHARS

  useEffect(() => {
    if (!isActive || isInitializing) {
      setData(IDLE_SEARCH)
      return
    }
    const controller = new AbortController()
    setData((prev) => ({ ...prev, isLoading: true }))
    searchLiveLyricsTracks(debounced, controller.signal, asGuest)
      .then(({ tracks, globalFailed }) => {
        setData({ isLoading: false, results: tracks, globalFailed })
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setData({ isLoading: false, results: [], globalFailed: true })
      })
    return () => controller.abort()
  }, [debounced, isActive, asGuest, isInitializing])

  // Sem probe em massa no lrclib: só badge local (Studio) ou "unknown" até o clique.
  const availability = useMemo(() => {
    const next: Record<string, LyricsAvailability> = {}
    for (const track of data.results) {
      next[track.id] = localLyricsAvailability(track)
    }
    return next
  }, [data.results])

  const isTyping = trimmed !== debounced && trimmed.length >= LIVE_LYRICS_MIN_CHARS

  return {
    ...data,
    isActive: isActive && trimmed.length >= LIVE_LYRICS_MIN_CHARS,
    isLoading: data.isLoading || isTyping,
    query: debounced,
    availability,
  }
}

export type TrackLyricsState =
  | { status: 'idle'; data: null }
  | { status: 'loading'; data: null }
  | { status: 'ready'; data: LiveLyricsData }
  | { status: 'empty'; data: null }

export function useTrackLyrics(track: LiveLyricsTrack | null): TrackLyricsState {
  const [state, setState] = useState<TrackLyricsState>({ status: 'idle', data: null })

  useEffect(() => {
    if (!track) {
      setState({ status: 'idle', data: null })
      return
    }
    let cancelled = false
    setState({ status: 'loading', data: null })
    void loadLiveLyrics(track).then((data) => {
      if (cancelled) return
      setState(data ? { status: 'ready', data } : { status: 'empty', data: null })
    })
    return () => {
      cancelled = true
    }
  }, [track])

  return state
}
