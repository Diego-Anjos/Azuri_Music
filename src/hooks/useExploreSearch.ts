import { useEffect, useState } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { searchGlobalCatalog } from '../services/catalogSearch'
import type { UserRelease } from '../services/creatorService'
import {
  globalTrackToExplore,
  mapPublicRelease,
  type ExploreTrack,
} from '../services/exploreCatalog'
import { getPublicReleases } from '../services/releasesService'
import { normalizeGenreToken } from '../utils/genreMatch'
import { getPublicNick } from '../utils/userIdentity'

export const EXPLORE_SEARCH_DEBOUNCE_MS = 400
export const EXPLORE_SEARCH_MIN_CHARS = 2

const PUBLIC_RELEASES_LIMIT = 100
const PUBLIC_RELEASES_TTL_MS = 1000 * 60 * 2
const STUDIO_RESULTS_LIMIT = 20

let publicReleasesCache: {
  at: number
  asGuest: boolean
  promise: Promise<UserRelease[]>
} | null = null

/** getPublicReleases faz uma consulta por lançamento — reutiliza entre buscas. */
function loadPublicReleases(asGuest: boolean): Promise<UserRelease[]> {
  if (
    publicReleasesCache &&
    publicReleasesCache.asGuest === asGuest &&
    Date.now() - publicReleasesCache.at < PUBLIC_RELEASES_TTL_MS
  ) {
    return publicReleasesCache.promise
  }
  const promise = getPublicReleases(PUBLIC_RELEASES_LIMIT, { asGuest }).catch((error) => {
    publicReleasesCache = null
    throw error
  })
  publicReleasesCache = { at: Date.now(), asGuest, promise }
  return promise
}

/** Faixas públicas do Azuri Studio por título (faixa/lançamento) ou @nick público. */
async function searchStudioTracks(query: string, asGuest: boolean): Promise<ExploreTrack[]> {
  const q = normalizeGenreToken(query.replace(/^@+/, ''))
  if (!q) return []
  const releases = await loadPublicReleases(asGuest)
  const results: ExploreTrack[] = []

  for (const release of releases) {
    const mapped = mapPublicRelease(release)
    if (!mapped) continue
    const releaseBlob = normalizeGenreToken(
      [
        release.title,
        getPublicNick(release.artistHandle, ''),
        getPublicNick(release.artistName, ''),
      ].join(' '),
    )
    const releaseMatches = releaseBlob.includes(q)
    for (const track of mapped.tracks) {
      if (releaseMatches || normalizeGenreToken(track.title).includes(q)) {
        results.push(track)
      }
    }
  }

  return results.slice(0, STUDIO_RESULTS_LIMIT)
}

/** Spotify e /api/search devolvem a mesma faixa com IDs diferentes. */
function dedupeGlobalTracks(tracks: ExploreTrack[]): ExploreTrack[] {
  const seen = new Set<string>()
  return tracks.filter((track) => {
    const key = `${normalizeGenreToken(track.title)}|${normalizeGenreToken(
      track.artistNames?.[0] ?? track.artistNick,
    )}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export type ExploreSearchState = {
  /** true quando há texto suficiente para buscar (substitui a vitrine padrão). */
  isActive: boolean
  isLoading: boolean
  query: string
  studio: ExploreTrack[]
  global: ExploreTrack[]
  globalFailed: boolean
}

const IDLE: Omit<ExploreSearchState, 'isActive' | 'query'> = {
  isLoading: false,
  studio: [],
  global: [],
  globalFailed: false,
}

/** Busca unificada do Explorar: Azuri Studio + catálogo global, com debounce. */
export function useExploreSearch(rawQuery: string): ExploreSearchState {
  const { isAuthenticated, isInitializing } = useAuth()
  const asGuest = !isAuthenticated
  const trimmed = rawQuery.trim()
  const [debounced, setDebounced] = useState(trimmed)
  const [state, setState] = useState(IDLE)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(trimmed), EXPLORE_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [trimmed])

  const isActive = debounced.length >= EXPLORE_SEARCH_MIN_CHARS

  useEffect(() => {
    if (!isActive || isInitializing) {
      setState(IDLE)
      return
    }

    const controller = new AbortController()
    setState((prev) => ({ ...prev, isLoading: true }))

    void Promise.allSettled([
      searchStudioTracks(debounced, asGuest),
      searchGlobalCatalog(debounced, controller.signal),
    ]).then(([studioSettled, globalSettled]) => {
      if (controller.signal.aborted) return
      if (studioSettled.status === 'rejected') {
        console.warn('[Azuri] Explorar: falha na busca do Studio:', studioSettled.reason)
      }
      setState({
        isLoading: false,
        studio: studioSettled.status === 'fulfilled' ? studioSettled.value : [],
        global:
          globalSettled.status === 'fulfilled'
            ? dedupeGlobalTracks(globalSettled.value.tracks.map(globalTrackToExplore))
            : [],
        globalFailed: globalSettled.status === 'rejected',
      })
    })

    return () => controller.abort()
  }, [debounced, isActive, asGuest, isInitializing])

  const isTyping = trimmed !== debounced && trimmed.length >= EXPLORE_SEARCH_MIN_CHARS

  return {
    ...state,
    // Limpar o campo volta à vitrine na hora, sem esperar o debounce.
    isActive: isActive && trimmed.length >= EXPLORE_SEARCH_MIN_CHARS,
    isLoading: state.isLoading || isTyping,
    query: debounced,
  }
}
