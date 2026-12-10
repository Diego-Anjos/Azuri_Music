import {
  isSpotifyCoolingDown,
  searchCatalog,
  type SpotifyArtist,
  type SpotifyCatalogSearchResult,
  type SpotifyPlaylist,
  type SpotifyTrack,
} from './spotify'
import { STREAM_API_URL } from '../lib/apiConfig'

const BACKEND_SEARCH_URL = `${STREAM_API_URL}/api/search`

export const EMPTY_CATALOG_RESULTS: SpotifyCatalogSearchResult = {
  tracks: [],
  artists: [],
  playlists: [],
}

type BackendSearchPayload = {
  tracks?: Array<{
    id?: string
    name?: string
    artistName?: string
    artists?: Array<{ id?: string; name?: string }>
    albumCoverUrl?: string
    albumName?: string
    durationMs?: number
    previewUrl?: string | null
  } | null>
  artists?: Array<{
    id?: string
    name?: string
    imageUrl?: string
  } | null>
  playlists?: Array<{
    id?: string
    name?: string
    description?: string
    imageUrl?: string
  } | null>
}

function mapBackendSearch(
  data: BackendSearchPayload,
): SpotifyCatalogSearchResult {
  const tracks: SpotifyTrack[] = (data.tracks ?? [])
    .filter(
      (item): item is NonNullable<typeof item> =>
        item != null && Boolean(item.id) && Boolean(item.name),
    )
    .map((item) => {
      const artists =
        item.artists && item.artists.length > 0
          ? item.artists
              .filter((a) => Boolean(a.name))
              .map((a, index) => ({
                id: a.id || `be-artist-${item.id}-${index}`,
                name: a.name!,
              }))
          : [
              {
                id: `be-artist-${item.id}`,
                name: item.artistName || 'Artista desconhecido',
              },
            ]

      return {
        id: String(item.id),
        name: item.name!,
        artistName: artists[0]?.name ?? 'Artista desconhecido',
        artists,
        albumCoverUrl: item.albumCoverUrl ?? '',
        albumName: item.albumName,
        durationMs: item.durationMs ?? 0,
        previewUrl: item.previewUrl || undefined,
      }
    })

  const artists: SpotifyArtist[] = (data.artists ?? [])
    .filter(
      (item): item is NonNullable<typeof item> =>
        item != null && Boolean(item.id) && Boolean(item.name),
    )
    .map((item) => ({
      id: String(item.id),
      name: item.name!,
      imageUrl: item.imageUrl ?? '',
    }))

  const playlists: SpotifyPlaylist[] = (data.playlists ?? [])
    .filter(
      (item): item is NonNullable<typeof item> =>
        item != null && Boolean(item.id) && Boolean(item.name),
    )
    .map((item) => ({
      id: String(item.id),
      name: item.name!,
      description: item.description ?? '',
      imageUrl: item.imageUrl ?? '',
    }))

  return { tracks, artists, playlists }
}

/** Fallback do backend :3001 (/api/search) quando o Spotify falha ou limita. */
export async function fetchBackendSearch(
  query: string,
  signal: AbortSignal,
): Promise<SpotifyCatalogSearchResult> {
  try {
    const response = await fetch(
      `${BACKEND_SEARCH_URL}?q=${encodeURIComponent(query)}`,
      { signal },
    )
    if (!response.ok) return EMPTY_CATALOG_RESULTS
    const data = (await response.json()) as BackendSearchPayload
    return mapBackendSearch(data)
  } catch (error) {
    if (signal.aborted) throw error
    console.warn('Fallback /api/search indisponível:', error)
    return EMPTY_CATALOG_RESULTS
  }
}

export function mergeSearchResults(
  ...sources: SpotifyCatalogSearchResult[]
): SpotifyCatalogSearchResult {
  const tracks: SpotifyTrack[] = []
  const artists: SpotifyArtist[] = []
  const playlists: SpotifyPlaylist[] = []
  const seenTracks = new Set<string>()
  const seenArtists = new Set<string>()
  const seenPlaylists = new Set<string>()

  for (const source of sources) {
    for (const track of source.tracks) {
      if (!track.id || seenTracks.has(track.id)) continue
      seenTracks.add(track.id)
      tracks.push(track)
    }
    for (const artist of source.artists) {
      if (!artist.id || seenArtists.has(artist.id)) continue
      seenArtists.add(artist.id)
      artists.push(artist)
    }
    for (const playlist of source.playlists) {
      if (!playlist.id || seenPlaylists.has(playlist.id)) continue
      seenPlaylists.add(playlist.id)
      playlists.push(playlist)
    }
  }

  return {
    tracks: tracks.slice(0, 30),
    artists: artists.slice(0, 16),
    playlists: playlists.slice(0, 10),
  }
}

/** Spotify + /api/search em paralelo; nenhuma falha isolada derruba a busca. */
export async function searchGlobalCatalog(
  query: string,
  signal: AbortSignal,
): Promise<SpotifyCatalogSearchResult> {
  const [spotifySettled, backendSettled] = await Promise.allSettled([
    isSpotifyCoolingDown() ? Promise.resolve(EMPTY_CATALOG_RESULTS) : searchCatalog(query),
    fetchBackendSearch(query, signal),
  ])
  if (signal.aborted) throw new DOMException('Busca cancelada', 'AbortError')

  return mergeSearchResults(
    spotifySettled.status === 'fulfilled' ? spotifySettled.value : EMPTY_CATALOG_RESULTS,
    backendSettled.status === 'fulfilled' ? backendSettled.value : EMPTY_CATALOG_RESULTS,
  )
}
