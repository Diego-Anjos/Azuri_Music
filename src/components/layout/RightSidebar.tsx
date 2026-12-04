import { Play, Search } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { showToast } from '../AzuriToast'
import { useAuth } from '../../contexts/AuthContext'
import { syncFollowedArtistsFromRemote } from '../../services/followedArtistsService'
import {
  getFollowingArtistIds,
  getFollowingArtists,
  getRecentLikedTracks,
  subscribeLibraryUpdates,
  toggleFollowArtist,
  type LikedTrackEntry,
} from '../../services/libraryStorage'
import type { SuggestedArtist } from '../../services/recommendationService'
import {
  getAlbumDetails,
  getFollowedArtistsNewReleases,
  type FollowedArtistRelease,
  type SpotifyArtist,
  type SpotifyTrack,
} from '../../services/spotify'
import {
  usePlayerStore,
  type PlayerTrack,
} from '../../store/usePlayerStore'

const ICON_STROKE = 1.5

type RightSidebarProps = {
  artists?: Array<SpotifyArtist | SuggestedArtist>
  newTracks?: SpotifyTrack[]
  /** rail = coluna direita (xl+); stack = abaixo do feed (< xl) */
  variant?: 'rail' | 'stack'
}

function getArtistGenreTag(artist: SpotifyArtist | SuggestedArtist): string {
  if ('genreTag' in artist && artist.genreTag) return artist.genreTag
  return 'Artista'
}

const FALLBACK_TRACKS: SpotifyTrack[] = [
  {
    id: 'fallback-1',
    name: 'Neon Pulse',
    artistName: 'Azuri Lab',
    artists: [{ id: 'a1', name: 'Azuri Lab' }],
    albumCoverUrl: 'https://picsum.photos/seed/azuri-new-1/80/80',
    durationMs: 180000,
  },
  {
    id: 'fallback-2',
    name: 'Cyan Drift',
    artistName: 'Orbit Lane',
    artists: [{ id: 'a2', name: 'Orbit Lane' }],
    albumCoverUrl: 'https://picsum.photos/seed/azuri-new-2/80/80',
    durationMs: 200000,
  },
  {
    id: 'fallback-3',
    name: 'Glass City',
    artistName: 'Soft Circuit',
    artists: [{ id: 'a3', name: 'Soft Circuit' }],
    albumCoverUrl: 'https://picsum.photos/seed/azuri-new-3/80/80',
    durationMs: 210000,
  },
  {
    id: 'fallback-4',
    name: 'Afterglow',
    artistName: 'Velvet Static',
    artists: [{ id: 'a4', name: 'Velvet Static' }],
    albumCoverUrl: 'https://picsum.photos/seed/azuri-new-4/80/80',
    durationMs: 195000,
  },
  {
    id: 'fallback-5',
    name: 'Signal Bloom',
    artistName: 'Nova Echo',
    artists: [{ id: 'a5', name: 'Nova Echo' }],
    albumCoverUrl: 'https://picsum.photos/seed/azuri-new-5/80/80',
    durationMs: 188000,
  },
  {
    id: 'fallback-6',
    name: 'Night Circuit',
    artistName: 'Cyan Drift',
    artists: [{ id: 'a6', name: 'Cyan Drift' }],
    albumCoverUrl: 'https://picsum.photos/seed/azuri-new-6/80/80',
    durationMs: 204000,
  },
]

const FALLBACK_ARTISTS: SpotifyArtist[] = [
  {
    id: 'suggested-1',
    name: 'Nova Echo',
    imageUrl: 'https://picsum.photos/seed/artist-1/96/96',
  },
  {
    id: 'suggested-2',
    name: 'Cyan Drift',
    imageUrl: 'https://picsum.photos/seed/artist-2/96/96',
  },
  {
    id: 'suggested-3',
    name: 'Orbit Lane',
    imageUrl: 'https://picsum.photos/seed/artist-3/96/96',
  },
  {
    id: 'suggested-4',
    name: 'Velvet Static',
    imageUrl: 'https://picsum.photos/seed/artist-4/96/96',
  },
  {
    id: 'suggested-5',
    name: 'Soft Circuit',
    imageUrl: 'https://picsum.photos/seed/artist-5/96/96',
  },
]

function toPlayerTrack(track: SpotifyTrack | LikedTrackEntry): PlayerTrack {
  if ('albumCoverUrl' in track) {
    return {
      id: track.id,
      name: track.name,
      artists:
        track.artists.length > 0
          ? track.artists
          : [{ name: track.artistName }],
      album: {
        name: track.albumName,
        release_date: track.albumReleaseDate,
        images: track.albumCoverUrl ? [{ url: track.albumCoverUrl }] : [],
      },
      duration_ms: track.durationMs,
    }
  }

  return {
    id: track.id,
    name: track.name,
    artists: track.artists,
    album: track.album,
    duration_ms: track.duration_ms,
  }
}

function albumTrackToPlayerTrack(
  track: {
    id: string
    name: string
    duration_ms?: number
    artists?: Array<{ id?: string; name: string }>
    album?: {
      id?: string
      name?: string
      images?: Array<{ url: string }> | null
      release_date?: string
    }
  },
  release: FollowedArtistRelease,
): PlayerTrack {
  return {
    id: track.id,
    name: track.name,
    artists:
      track.artists && track.artists.length > 0
        ? track.artists.map((a) => ({ id: a.id, name: a.name }))
        : [{ id: release.artistId, name: release.artistName }],
    album: {
      name: track.album?.name || release.name,
      release_date: track.album?.release_date || release.releaseDate,
      images:
        track.album?.images?.length
          ? track.album.images
          : release.albumCoverUrl
            ? [{ url: release.albumCoverUrl }]
            : [],
    },
    duration_ms: track.duration_ms,
  }
}

function releaseTooltip(release: FollowedArtistRelease): string {
  return `${release.name} · ${release.artistName} · Lançamento recente`
}

export function RightSidebar({
  artists = [],
  newTracks = [],
  variant = 'rail',
}: RightSidebarProps) {
  const { isAuthenticated } = useAuth()
  const playTrack = usePlayerStore((state) => state.playTrack)
  const [followingIds, setFollowingIds] = useState<string[]>(() =>
    getFollowingArtistIds(),
  )
  const [followingCount, setFollowingCount] = useState(
    () => getFollowingArtists().length,
  )
  const [likedTracks, setLikedTracks] = useState<LikedTrackEntry[]>(() =>
    getRecentLikedTracks(4),
  )
  const [followedReleases, setFollowedReleases] = useState<
    FollowedArtistRelease[]
  >([])
  const [releasesLoading, setReleasesLoading] = useState(false)
  const [playingReleaseId, setPlayingReleaseId] = useState<string | null>(null)
  const loadGenRef = useRef(0)

  const refreshFollowState = useCallback(() => {
    setFollowingIds(getFollowingArtistIds())
    setFollowingCount(getFollowingArtists().length)
    setLikedTracks(getRecentLikedTracks(4))
  }, [])

  const loadFollowedReleases = useCallback(async () => {
    if (!isAuthenticated) {
      setFollowedReleases([])
      setReleasesLoading(false)
      return
    }

    const gen = ++loadGenRef.current
    const local = getFollowingArtists()
    setFollowingCount(local.length)
    setFollowingIds(local.map((a) => a.id))

    if (local.length === 0) {
      setFollowedReleases([])
      setReleasesLoading(false)
      // Ainda tenta sync remoto (pode haver dados só no Appwrite)
      void syncFollowedArtistsFromRemote()
        .then((remote) => {
          if (gen !== loadGenRef.current) return
          setFollowingCount(remote.length)
          setFollowingIds(remote.map((a) => a.id))
          if (remote.length === 0) return
          setReleasesLoading(true)
          return getFollowedArtistsNewReleases(remote).then((releases) => {
            if (gen !== loadGenRef.current) return
            setFollowedReleases(releases)
          })
        })
        .catch(() => undefined)
        .finally(() => {
          if (gen === loadGenRef.current) setReleasesLoading(false)
        })
      return
    }

    setReleasesLoading(true)
    try {
      // Sync Appwrite em paralelo; usa lista local imediata (já ordenada por followedAt)
      void syncFollowedArtistsFromRemote().catch(() => undefined)
      const releases = await getFollowedArtistsNewReleases(local)
      if (gen !== loadGenRef.current) return
      setFollowedReleases(releases)
    } catch {
      if (gen !== loadGenRef.current) return
      setFollowedReleases([])
    } finally {
      if (gen === loadGenRef.current) setReleasesLoading(false)
    }
  }, [isAuthenticated])

  useEffect(() => {
    return subscribeLibraryUpdates(() => {
      refreshFollowState()
      void loadFollowedReleases()
    })
  }, [refreshFollowState, loadFollowedReleases])

  useEffect(() => {
    void loadFollowedReleases()
  }, [loadFollowedReleases])

  const guestTracks =
    newTracks.length > 0 ? newTracks.slice(0, 6) : FALLBACK_TRACKS
  const displayArtists =
    artists.length > 0 ? artists.slice(0, 5) : FALLBACK_ARTISTS
  const isStack = variant === 'stack'
  const showFollowedEmpty =
    isAuthenticated && followingCount === 0 && !releasesLoading
  const showFollowedCarousel =
    isAuthenticated && followingCount > 0

  function handleToggleFollow(artist: SpotifyArtist | SuggestedArtist) {
    const genreTag =
      'genreTag' in artist && typeof artist.genreTag === 'string'
        ? artist.genreTag.trim()
        : ''
    const next = toggleFollowArtist({
      id: artist.id,
      name: artist.name,
      imageUrl: artist.imageUrl,
      genres: genreTag ? [genreTag] : undefined,
    })
    setFollowingIds((prev) =>
      next ? [...prev, artist.id] : prev.filter((id) => id !== artist.id),
    )
    setFollowingCount(getFollowingArtists().length)
    showToast({
      title: next ? 'Seguindo' : 'Deixou de seguir',
      subtitle: artist.name,
      variant: 'success',
      durationMs: 2200,
    })
  }

  async function handlePlayRelease(release: FollowedArtistRelease) {
    setPlayingReleaseId(release.id)
    try {
      const album = await getAlbumDetails(release.id)
      const first = album?.tracks?.[0]
      if (first?.id) {
        const playerTrack = albumTrackToPlayerTrack(first, release)
        const queue = (album.tracks as Array<{
          id: string
          name: string
          duration_ms?: number
          artists?: Array<{ id?: string; name: string }>
          album?: {
            id?: string
            name?: string
            images?: Array<{ url: string }> | null
            release_date?: string
          }
        }>)
          .filter((t) => t?.id)
          .map((t) => albumTrackToPlayerTrack(t, release))
        await playTrack(playerTrack, queue.length > 0 ? queue : [playerTrack])
        return
      }

      // Fallback: toca metadados do lançamento como faixa sintética
      await playTrack(
        {
          id: release.id,
          name: release.name,
          artists: [{ id: release.artistId, name: release.artistName }],
          album: {
            name: release.name,
            release_date: release.releaseDate,
            images: release.albumCoverUrl
              ? [{ url: release.albumCoverUrl }]
              : [],
          },
        },
        [],
      )
    } catch {
      showToast({
        title: 'Não foi possível reproduzir',
        subtitle: release.name,
        variant: 'error',
        durationMs: 2400,
      })
    } finally {
      setPlayingReleaseId(null)
    }
  }

  const novasFaixasSection = (
    <section>
      <h2 className="mb-4 text-sm font-semibold text-[#F8FAFC]">Novas Faixas</h2>

      {showFollowedEmpty ? (
        <div className="rounded-xl border border-white/5 bg-white/[0.03] px-3 py-4">
          <p className="text-xs leading-relaxed text-[#94A3B8]">
            Siga artistas para acompanhar novos lançamentos aqui
          </p>
          <Link
            to="/search"
            className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-1.5 text-[11px] font-semibold text-cyan-300 transition-colors hover:border-cyan-400/50 hover:bg-cyan-400/15 hover:text-cyan-200"
          >
            <Search className="size-3" strokeWidth={ICON_STROKE} />
            Buscar artistas
          </Link>
        </div>
      ) : showFollowedCarousel ? (
        releasesLoading && followedReleases.length === 0 ? (
          <div className="no-scrollbar flex gap-3 overflow-x-auto pb-1">
            {Array.from({ length: 5 }).map((_, i) => (
              <div
                key={`skel-${i}`}
                className={`flex shrink-0 flex-col items-center gap-2 ${
                  isStack ? 'w-20' : 'w-14'
                }`}
              >
                <div
                  className={`animate-pulse rounded-full bg-white/10 ${
                    isStack ? 'size-16' : 'size-12'
                  }`}
                />
                <div className="h-2 w-full animate-pulse rounded bg-white/5" />
              </div>
            ))}
          </div>
        ) : followedReleases.length === 0 ? (
          <p className="text-xs text-[#94A3B8]">
            Nenhum lançamento recente dos artistas que você segue.
          </p>
        ) : (
          <div className="no-scrollbar flex gap-3 overflow-x-auto pb-1">
            {followedReleases.map((release) => (
              <button
                key={release.id}
                type="button"
                title={releaseTooltip(release)}
                disabled={playingReleaseId === release.id}
                onClick={() => void handlePlayRelease(release)}
                className={`group flex shrink-0 flex-col items-center gap-2 transition-transform hover:scale-105 disabled:opacity-70 ${
                  isStack ? 'w-20' : 'w-14'
                }`}
                aria-label={`Reproduzir ${release.name} de ${release.artistName}`}
              >
                <div className="relative">
                  <img
                    src={
                      release.albumCoverUrl ||
                      'https://picsum.photos/seed/azuri-fallback/80/80'
                    }
                    alt=""
                    className={`rounded-full object-cover ring-2 ring-cyan-400/70 ring-offset-2 ring-offset-[#0B0F19] ${
                      isStack ? 'size-16' : 'size-12'
                    }`}
                  />
                  <span className="pointer-events-none absolute -bottom-0.5 left-1/2 -translate-x-1/2 rounded-full bg-[#0B0F19]/90 px-1.5 py-px text-[8px] font-semibold uppercase tracking-wide text-cyan-300 ring-1 ring-cyan-400/40">
                    Novo
                  </span>
                </div>
                <span className="w-full truncate text-center text-[10px] text-[#94A3B8] group-hover:text-[#F8FAFC]">
                  {release.name}
                </span>
                <span className="w-full truncate text-center text-[9px] text-[#64748B]">
                  {release.artistName}
                </span>
              </button>
            ))}
          </div>
        )
      ) : (
        <div className="no-scrollbar flex gap-3 overflow-x-auto pb-1">
          {guestTracks.map((track) => (
            <button
              key={track.id}
              type="button"
              title={`${track.name} · ${track.artistName}`}
              onClick={() =>
                void playTrack(toPlayerTrack(track), [toPlayerTrack(track)])
              }
              className={`group flex shrink-0 flex-col items-center gap-2 transition-transform hover:scale-105 ${
                isStack ? 'w-20' : 'w-14'
              }`}
              aria-label={`Reproduzir ${track.name}`}
            >
              <img
                src={
                  track.albumCoverUrl ||
                  'https://picsum.photos/seed/azuri-fallback/80/80'
                }
                alt=""
                className={`rounded-full object-cover ring-2 ring-cyan-400/70 ring-offset-2 ring-offset-[#0B0F19] ${
                  isStack ? 'size-16' : 'size-12'
                }`}
              />
              <span className="w-full truncate text-center text-[10px] text-[#94A3B8] group-hover:text-[#F8FAFC]">
                {track.name}
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  )

  const content = (
    <>
      {novasFaixasSection}

      <section className="border-t border-white/10 pt-5">
        <h2 className="mb-4 text-sm font-semibold text-[#F8FAFC]">
          Artistas que você deveria seguir
        </h2>
        <ul className="space-y-4">
          {displayArtists.map((artist) => {
            const isFollowing = followingIds.includes(artist.id)

            return (
              <li key={artist.id} className="flex items-center gap-3">
                <Link
                  to={`/artist/${artist.id}`}
                  state={{ artistName: artist.name }}
                  className="shrink-0"
                >
                  <img
                    src={
                      artist.imageUrl ||
                      'https://picsum.photos/seed/azuri-artist/96/96'
                    }
                    alt={artist.name}
                    className="size-11 rounded-full object-cover"
                  />
                </Link>
                <div className="min-w-0 flex-1">
                  <Link
                    to={`/artist/${artist.id}`}
                    state={{ artistName: artist.name }}
                    className="block truncate text-sm font-medium text-[#F8FAFC] transition-colors hover:text-cyan-400"
                  >
                    {artist.name}
                  </Link>
                  <p className="truncate text-xs text-[#94A3B8]">
                    {getArtistGenreTag(artist)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleToggleFollow(artist)}
                  className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                    isFollowing
                      ? 'border border-cyan-400 bg-transparent text-cyan-400'
                      : 'bg-cyan-400 text-[#0B0F19] hover:bg-cyan-300'
                  }`}
                >
                  {isFollowing ? 'Seguindo' : 'Seguir'}
                </button>
              </li>
            )
          })}
        </ul>
      </section>

      <section className="border-t border-white/10 pt-5">
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#F8FAFC]">
            Curtidas recentes
          </h2>
          <Link
            to="/library"
            className="text-xs font-medium text-[#94A3B8] transition-colors hover:text-cyan-400"
          >
            Ver todas
          </Link>
        </div>

        {likedTracks.length === 0 ? (
          <p className="text-xs text-[#94A3B8]">
            Suas curtidas aparecerão aqui.
          </p>
        ) : (
          <ul className="space-y-2">
            {likedTracks.map((track) => {
              const cover = track.album?.images?.[0]?.url
              const artistLabel =
                track.artists.map((artist) => artist.name).join(', ') ||
                'Artista'

              return (
                <li key={track.id}>
                  <div className="group flex items-center gap-3 rounded-lg px-1 py-1.5 transition-colors hover:bg-white/5">
                    {cover ? (
                      <img
                        src={cover}
                        alt=""
                        className="h-10 w-10 shrink-0 rounded-md object-cover"
                      />
                    ) : (
                      <div className="h-10 w-10 shrink-0 rounded-md bg-[#0B0F19]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-[#F8FAFC]">
                        {track.name}
                      </p>
                      <p className="truncate text-xs text-[#94A3B8]">
                        {artistLabel}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`Reproduzir ${track.name}`}
                      onClick={() =>
                        void playTrack(toPlayerTrack(track), [
                          toPlayerTrack(track),
                        ])
                      }
                      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-0 shadow-[0_0_12px_rgba(34,211,238,0.45)] transition-all group-hover:opacity-100"
                    >
                      <Play
                        className="size-3.5 translate-x-px"
                        strokeWidth={ICON_STROKE}
                        fill="currentColor"
                      />
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </>
  )

  if (isStack) {
    return (
      <div className="-mx-4 space-y-6 border-t border-white/10 px-4 pt-8 md:-mx-8 md:px-8 xl:hidden">
        {content}
      </div>
    )
  }

  return (
    <aside className="hidden h-full w-72 shrink-0 flex-col gap-6 overflow-y-auto border-l border-white/10 bg-[#111827] px-5 py-6 xl:flex xl:w-80">
      {content}
    </aside>
  )
}
