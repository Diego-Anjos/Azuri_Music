import { Play, Search as SearchIcon, User } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { AddToPlaylistButton } from '../components/AddToPlaylistButton'
import { CoverImage } from '../components/CoverImage'
import { PlaylistCard } from '../components/PlaylistCard'
import {
  getReleaseArtistNick,
  getUserReleases,
  userTrackToPlayerTrack,
  type UserRelease,
  type UserTrack,
} from '../services/creatorService'
import { getPublicReleasesCached } from '../services/releasesService'
import {
  getLikedTracks,
  getPlaylists,
  getRecentPlays,
  type FollowingArtist,
  getFollowingArtists,
} from '../services/libraryStorage'
import { getListeningEntries } from '../services/listeningHistoryService'
import { createPageLoadSignal } from '../lib/pageData'
import {
  EMPTY_CATALOG_RESULTS,
  mergeSearchResults,
  searchGlobalCatalog,
} from '../services/catalogSearch'
import {
  type SpotifyArtist,
  type SpotifyCatalogSearchResult,
  type SpotifyPlaylist,
  type SpotifyTrack,
} from '../services/spotify'
import {
  usePlayerStore,
  type PlayerTrack,
} from '../store/usePlayerStore'

const ICON_STROKE = 1.5
const DEBOUNCE_MS = 350
const emptyResults = EMPTY_CATALOG_RESULTS

function matchesQuery(haystack: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return false
  return haystack.toLowerCase().includes(q)
}

type CommunityTrackResult = {
  track: UserTrack
  release: UserRelease
}

const PUBLIC_RELEASES_LIMIT = 100

function loadPublicReleases(): Promise<UserRelease[]> {
  return getPublicReleasesCached(PUBLIC_RELEASES_LIMIT)
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
}

/** Faixas públicas do Azuri Studio por título, lançamento ou nick do artista. */
async function searchCommunityReleases(
  query: string,
): Promise<CommunityTrackResult[]> {
  const q = normalizeSearchText(query)
  if (!q) return []
  const releases = await loadPublicReleases()
  const results: CommunityTrackResult[] = []

  for (const release of releases) {
    const releaseBlob = normalizeSearchText(
      [
        release.title,
        release.artistName,
        release.artistHandle,
        getReleaseArtistNick(release),
      ].join(' '),
    )
    const releaseMatches = releaseBlob.includes(q)
    for (const track of release.tracks) {
      if (!track.audioUrl) continue
      if (releaseMatches || normalizeSearchText(track.title).includes(q)) {
        results.push({ track, release })
      }
    }
  }

  return results.slice(0, 30)
}

/** Catálogo local: curtidas, histórico, recentes, playlists e artistas seguidos. */
function searchLocalCatalog(query: string): SpotifyCatalogSearchResult {
  const tracks: SpotifyTrack[] = []
  const artists: SpotifyArtist[] = []
  const playlists: SpotifyPlaylist[] = []
  const seenTracks = new Set<string>()
  const seenArtists = new Set<string>()

  const pushTrack = (track: {
    id: string
    name: string
    artists?: Array<{ id?: string; name?: string }>
    artistName?: string
    albumCoverUrl?: string
    albumName?: string
    albumReleaseDate?: string
    durationMs?: number
    duration_ms?: number
    album?: {
      name?: string
      release_date?: string
      images?: Array<{ url: string }> | null
    } | null
  }) => {
    if (!track.id || !track.name || seenTracks.has(track.id)) return
    const artistList =
      track.artists && track.artists.length > 0
        ? track.artists
            .filter((a) => Boolean(a.name))
            .map((a, index) => ({
              id: a.id || `local-artist-${track.id}-${index}`,
              name: a.name!,
            }))
        : [
            {
              id: `local-artist-${track.id}`,
              name: track.artistName || 'Artista desconhecido',
            },
          ]

    const blob = `${track.name} ${artistList.map((a) => a.name).join(' ')}`
    if (!matchesQuery(blob, query)) return

    seenTracks.add(track.id)
    tracks.push({
      id: track.id,
      name: track.name,
      artistName: artistList[0]?.name ?? 'Artista desconhecido',
      artists: artistList,
      albumCoverUrl:
        track.albumCoverUrl || track.album?.images?.[0]?.url || '',
      albumName: track.albumName || track.album?.name,
      albumReleaseDate: track.albumReleaseDate || track.album?.release_date,
      durationMs: track.durationMs ?? track.duration_ms ?? 0,
    })

    for (const artist of artistList) {
      if (!artist.id || seenArtists.has(artist.id)) continue
      if (!matchesQuery(artist.name, query) && !matchesQuery(blob, query)) {
        continue
      }
      seenArtists.add(artist.id)
      artists.push({
        id: artist.id,
        name: artist.name,
        imageUrl: track.albumCoverUrl || track.album?.images?.[0]?.url || '',
      })
    }
  }

  for (const liked of getLikedTracks()) {
    pushTrack(liked)
  }

  for (const entry of getListeningEntries()) {
    if (entry.audioUrl) continue
    pushTrack({
      id: entry.trackId,
      name: entry.title,
      artistName: entry.artist,
      artists: entry.artists,
      albumCoverUrl: entry.coverUrl,
      duration_ms: entry.durationMs,
    })
  }

  for (const recent of getRecentPlays(40)) {
    if (recent.kind !== 'track') {
      if (
        recent.kind === 'artist' &&
        matchesQuery(recent.name, query) &&
        !seenArtists.has(recent.id)
      ) {
        seenArtists.add(recent.id)
        artists.push({
          id: recent.id,
          name: recent.name,
          imageUrl: recent.imageUrl,
        })
      }
      continue
    }
    pushTrack({
      id: recent.id,
      name: recent.name,
      artists: recent.artists,
      albumCoverUrl: recent.imageUrl,
      album: recent.album,
      duration_ms: recent.duration_ms,
    })
  }

  for (const playlist of getPlaylists()) {
    if (matchesQuery(playlist.name, query)) {
      playlists.push({
        id: playlist.id,
        name: playlist.name,
        description: 'Playlist local',
        imageUrl: playlist.coverUrl,
      })
    }
    for (const track of playlist.tracks) {
      pushTrack(track)
    }
  }

  try {
    for (const release of getUserReleases()) {
      const artistNick = getReleaseArtistNick(release)
      if (
        matchesQuery(release.title, query) ||
        matchesQuery(artistNick, query) ||
        matchesQuery(release.artistHandle, query)
      ) {
        playlists.push({
          id: release.id,
          name: release.title,
          description: `Estúdio • ${artistNick}`,
          imageUrl: release.coverUrl || '',
        })
      }
      for (const track of release.tracks) {
        const feats = track.featArtists
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean)
        pushTrack({
          id: track.id,
          name: track.title,
          artistName: artistNick,
          artists: [
            { id: `studio-${artistNick}`, name: artistNick },
            ...feats.map((name, index) => ({
              id: `studio-feat-${track.id}-${index}`,
              name,
            })),
          ],
          albumCoverUrl: release.coverUrl || '',
          albumName: release.title,
          durationMs: track.durationMs,
        })
      }
    }
  } catch {
    // ignore studio storage failures
  }

  let following: FollowingArtist[] = []
  try {
    following = getFollowingArtists()
  } catch {
    following = []
  }

  for (const artist of following) {
    if (!matchesQuery(artist.name, query) || seenArtists.has(artist.id)) continue
    seenArtists.add(artist.id)
    artists.push({
      id: artist.id,
      name: artist.name,
      imageUrl: artist.imageUrl ?? '',
    })
  }

  return {
    tracks: tracks.slice(0, 20),
    artists: artists.slice(0, 12),
    playlists: playlists.slice(0, 8),
  }
}

export function Search() {
  const playTrack = usePlayerStore((state) => state.playTrack)
  const [searchParams] = useSearchParams()
  const initialQuery = searchParams.get('q')?.trim() ?? ''
  const [query, setQuery] = useState(initialQuery)
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery)
  const [results, setResults] =
    useState<SpotifyCatalogSearchResult>(emptyResults)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [communityResults, setCommunityResults] = useState<
    CommunityTrackResult[]
  >([])
  const [isCommunityLoading, setIsCommunityLoading] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const fromUrl = searchParams.get('q')?.trim() ?? ''
    setQuery(fromUrl)
    setDebouncedQuery(fromUrl)
  }, [searchParams])

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query.trim())
    }, DEBOUNCE_MS)

    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    if (!debouncedQuery) {
      setResults(emptyResults)
      setError(null)
      setIsLoading(false)
      return
    }

    const controller = new AbortController()
    const pageLoad = createPageLoadSignal(controller.signal)

    async function runSearch() {
      try {
        setIsLoading(true)
        setError(null)

        // Sempre substitui: resultados da consulta anterior nunca ficam na tela
        const local = searchLocalCatalog(debouncedQuery)
        setResults(local)

        const global = await searchGlobalCatalog(
          debouncedQuery,
          pageLoad.signal,
        )
        if (controller.signal.aborted) return

        setResults(mergeSearchResults(local, global))
      } catch (err) {
        if (controller.signal.aborted) return
        const local = searchLocalCatalog(debouncedQuery)
        setResults(local)
        if (
          local.tracks.length === 0 &&
          local.artists.length === 0 &&
          local.playlists.length === 0
        ) {
          setError(err instanceof Error ? err.message : 'Erro na pesquisa')
        }
      } finally {
        pageLoad.dispose()
        if (!controller.signal.aborted) setIsLoading(false)
      }
    }

    void runSearch()

    return () => {
      pageLoad.dispose()
      controller.abort()
    }
  }, [debouncedQuery])

  useEffect(() => {
    if (!debouncedQuery) {
      setCommunityResults([])
      setIsCommunityLoading(false)
      return
    }

    const controller = new AbortController()
    setCommunityResults([])
    setIsCommunityLoading(true)
    searchCommunityReleases(debouncedQuery)
      .then((found) => {
        if (!controller.signal.aborted) setCommunityResults(found)
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        console.warn('[search] Lançamentos da comunidade indisponíveis:', err)
        setCommunityResults([])
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsCommunityLoading(false)
      })

    return () => {
      controller.abort()
    }
  }, [debouncedQuery])

  const anyLoading = isLoading || isCommunityLoading
  const hasResults =
    results.tracks.length > 0 ||
    results.artists.length > 0 ||
    results.playlists.length > 0 ||
    communityResults.length > 0

  return (
    <div className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col bg-gradient-to-b from-[#1E293B] to-[#0B0F19] pb-[calc(10rem+env(safe-area-inset-bottom))] md:pb-28">
      <header className="px-3 pb-2 pt-2 sm:px-6 md:px-8 md:pt-4">
        <h2 className="mb-4 text-2xl font-bold text-[#F8FAFC] sm:text-3xl">Pesquisar</h2>
        <label className="relative block w-full max-w-xl">
          <span className="sr-only">Buscar músicas, artistas e playlists</span>
          <SearchIcon
            className="pointer-events-none absolute left-4 top-1/2 z-10 size-5 -translate-y-1/2 text-[#94A3B8]"
            strokeWidth={ICON_STROKE}
          />
          <input
            ref={inputRef}
            type="search"
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                setDebouncedQuery(query.trim())
              }
            }}
            placeholder="O que você quer ouvir?"
            className="relative w-full min-w-0 appearance-none rounded-full border border-white/10 bg-[#111827] py-3 pl-12 pr-4 text-sm max-lg:text-base text-[#F8FAFC] placeholder:text-[#94A3B8] outline-none transition-colors focus:border-[#00E5FF]/60 focus:ring-2 focus:ring-[#00E5FF]/30"
          />
        </label>
      </header>

      <div className="min-w-0 space-y-8 px-3 py-6 sm:px-6 md:px-8">
        {!debouncedQuery && (
          <p className="text-sm text-[#94A3B8]">
            Digite um artista, música ou playlist para começar.
          </p>
        )}

        {debouncedQuery && anyLoading && !hasResults && (
          <p className="text-sm text-[#94A3B8]">A pesquisar...</p>
        )}

        {debouncedQuery && !anyLoading && error && !hasResults && (
          <p className="text-sm text-red-400">{error}</p>
        )}

        {debouncedQuery && !anyLoading && !error && !hasResults && (
          <p className="text-sm text-[#94A3B8]">
            Nenhum resultado para &ldquo;{debouncedQuery}&rdquo;.
          </p>
        )}

        {debouncedQuery && hasResults && (
          <>
            {anyLoading && (
              <p className="text-sm text-[#94A3B8]">
                A complementar resultados...
              </p>
            )}
            <TracksSection
              tracks={results.tracks}
              onPlay={(track) => {
                const queue = withStudioAudio(results.tracks.map(toPlayerTrack))
                const selected =
                  queue.find((item) => item.id === track.id) ?? track
                return playTrack(selected, queue)
              }}
            />
            <ArtistsSection artists={results.artists} />
            <CommunityReleasesSection
              results={communityResults}
              onPlay={(index) => {
                const queue = communityResults.map(({ track, release }) =>
                  userTrackToPlayerTrack(track, release),
                )
                const selected = queue[index]
                if (selected) void playTrack(selected, queue)
              }}
            />
            <PlaylistsSection playlists={results.playlists} />
          </>
        )}
      </div>
    </div>
  )
}

const ARTIST_LINK_CLASS =
  'cursor-pointer text-sm text-gray-400 transition-colors hover:text-cyan-400 hover:underline'

/** Faixas do Studio no catálogo local tocam pelo arquivo do Appwrite, não pelo resolver. */
function withStudioAudio(queue: PlayerTrack[]): PlayerTrack[] {
  const studio = new Map<string, PlayerTrack>()
  try {
    for (const release of getUserReleases()) {
      for (const track of release.tracks) {
        if (track.audioUrl) studio.set(track.id, userTrackToPlayerTrack(track, release))
      }
    }
  } catch {
    return queue
  }
  if (studio.size === 0) return queue
  return queue.map((item) => studio.get(item.id) ?? item)
}

function toPlayerTrack(track: SpotifyTrack): PlayerTrack {
  return {
    id: track.id,
    name: track.name,
    artists:
      track.artists.length > 0
        ? track.artists.map((artist) => ({
            id: artist.id,
            name: artist.name,
          }))
        : [{ name: track.artistName }],
    album: {
      name: track.albumName,
      release_date: track.albumReleaseDate,
      images: track.albumCoverUrl ? [{ url: track.albumCoverUrl }] : [],
    },
    duration_ms: track.durationMs,
  }
}

function TracksSection({
  tracks,
  onPlay,
}: {
  tracks: SpotifyTrack[]
  onPlay: (track: PlayerTrack) => Promise<void>
}) {
  if (tracks.length === 0) return null

  return (
    <section>
      <h3 className="mb-3 text-xl font-bold text-[#F8FAFC]">Músicas</h3>
      <ul className="space-y-1">
        {tracks.map((track, index) => (
          <li key={track.id}>
            <div className="group flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-2 transition-colors hover:bg-white/5 sm:gap-3 sm:px-2">
              <button
                type="button"
                onClick={() => void onPlay(toPlayerTrack(track))}
                className="flex shrink-0 items-center gap-2 text-left sm:gap-3"
                aria-label={`Reproduzir ${track.name}`}
              >
                <span className="relative flex w-8 shrink-0 items-center justify-center sm:w-9">
                  <span className="text-center text-sm text-[#94A3B8] max-sm:hidden sm:group-hover:hidden">
                    {index + 1}
                  </span>
                  <span className="absolute flex items-center justify-center text-[#F8FAFC] sm:hidden sm:group-hover:flex">
                    <Play
                      className="size-4 translate-x-px"
                      strokeWidth={ICON_STROKE}
                      fill="currentColor"
                    />
                  </span>
                </span>

                <CoverImage
                  src={track.albumCoverUrl}
                  alt={track.name}
                  className="size-10 shrink-0 rounded"
                  iconClassName="size-4"
                />
              </button>

              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => void onPlay(toPlayerTrack(track))}
                  className="block w-full truncate text-left text-sm font-medium text-[#F8FAFC]"
                >
                  {track.name}
                </button>
                <p className="truncate">
                  {(track.artists.length > 0
                    ? track.artists
                    : [{ id: '', name: track.artistName }]
                  ).map((artist, artistIndex) => (
                    <span key={`${artist.id}-${artist.name}-${artistIndex}`}>
                      {artistIndex > 0 && (
                        <span className="text-sm text-gray-400">, </span>
                      )}
                      {artist.id ? (
                        <Link
                          to={`/artist/${artist.id}`}
                          state={{ artistName: artist.name }}
                          className={ARTIST_LINK_CLASS}
                        >
                          {artist.name}
                        </Link>
                      ) : (
                        <span className="text-sm text-gray-400">
                          {artist.name}
                        </span>
                      )}
                    </span>
                  ))}
                </p>
              </div>

              <AddToPlaylistButton
                track={toPlayerTrack(track)}
                hoverReveal
                className="shrink-0"
              />

              <span className="shrink-0 tabular-nums font-mono text-xs text-[#94A3B8]">
                {Math.floor((track.durationMs ?? 0) / 60000)}:
                {String(
                  Math.floor(((track.durationMs ?? 0) % 60000) / 1000),
                ).padStart(2, '0')}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function CommunityReleasesSection({
  results,
  onPlay,
}: {
  results: CommunityTrackResult[]
  onPlay: (index: number) => void
}) {
  if (results.length === 0) return null

  return (
    <section>
      <h3 className="mb-1 text-xl font-bold text-[#F8FAFC]">
        Lançamentos da Comunidade
      </h3>
      <p className="mb-3 text-xs uppercase tracking-wide text-[#00E5FF]">
        Azuri Studio
      </p>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
        {results.map(({ track, release }, index) => {
          const nick = getReleaseArtistNick(release)
          return (
            <li key={`${release.id}-${track.id}`}>
              <button
                type="button"
                onClick={() => onPlay(index)}
                aria-label={`Reproduzir ${track.title} de ${nick}`}
                className="group flex w-full min-w-0 items-center gap-3 rounded-lg border border-white/5 bg-[#111827]/70 p-2 text-left transition-colors hover:border-[#00E5FF]/40 hover:bg-[#1E293B]/90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00E5FF]"
              >
                <span className="relative size-14 shrink-0 overflow-hidden rounded-md bg-[#0B0F19]">
                  <CoverImage
                    src={release.coverUrl}
                    alt={release.title}
                    className="size-full"
                    iconClassName="size-6"
                  />
                  <span className="absolute inset-0 hidden items-center justify-center bg-black/50 text-[#00E5FF] group-hover:flex">
                    <Play
                      className="size-5 translate-x-px"
                      strokeWidth={ICON_STROKE}
                      fill="currentColor"
                    />
                  </span>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-[#F8FAFC] group-hover:text-[#00E5FF]">
                    {track.title}
                  </span>
                  <span className="block truncate text-sm text-[#94A3B8]">
                    {nick}
                  </span>
                  <span className="block truncate text-xs text-[#94A3B8]/70">
                    {release.title}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function ArtistsSection({ artists }: { artists: SpotifyArtist[] }) {
  const navigate = useNavigate()

  if (artists.length === 0) return null

  return (
    <section>
      <h3 className="mb-4 text-xl font-bold text-[#F8FAFC]">Artistas</h3>
      <div className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 md:gap-4 md:max-lg:grid-cols-3 xl:grid-cols-5">
        {artists.map((artist) => (
          <button
            key={artist.id}
            type="button"
            onClick={() =>
              navigate(`/artist/${artist.id}`, {
                state: { artistName: artist.name },
              })
            }
            className="group flex min-w-0 cursor-pointer flex-col items-center rounded-2xl border border-white/5 bg-[#111827]/70 p-3 text-center sm:p-4 transition-all hover:border-cyan-400/40 hover:bg-[#1E293B]/90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00E5FF]"
          >
            {artist.imageUrl ? (
              <img
                src={artist.imageUrl}
                alt={artist.name}
                className="mb-3 aspect-square w-full max-w-28 shrink-0 rounded-full bg-[#0B0F19] object-cover shadow-xl transition-transform group-hover:scale-105"
              />
            ) : (
              <div className="mb-3 flex aspect-square w-full max-w-28 shrink-0 items-center justify-center rounded-full bg-[#0B0F19] shadow-xl transition-transform group-hover:scale-105">
                <User
                  className="size-10 text-[#94A3B8]"
                  strokeWidth={ICON_STROKE}
                />
              </div>
            )}
            <h4 className="w-full truncate font-bold text-white group-hover:text-cyan-400">
              {artist.name}
            </h4>
            <span className="mt-1 inline-flex items-center rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-cyan-400">
              Artista
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

function PlaylistsSection({ playlists }: { playlists: SpotifyPlaylist[] }) {
  if (playlists.length === 0) return null

  return (
    <section>
      <h3 className="mb-3 text-xl font-bold text-[#F8FAFC]">Playlists</h3>
      <div className="-mx-2 flex snap-x max-lg:snap-mandatory max-lg:scroll-px-2 gap-3 overflow-x-auto px-2 py-3 sm:gap-4">
        {playlists.map((playlist) => (
          <Link
            key={playlist.id}
            to={`/playlist/${playlist.id}`}
            className="w-36 shrink-0 snap-start rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00E5FF] sm:w-44"
          >
            <PlaylistCard
              name={playlist.name}
              description={playlist.description}
              imageUrl={playlist.imageUrl}
            />
          </Link>
        ))}
      </div>
    </section>
  )
}
