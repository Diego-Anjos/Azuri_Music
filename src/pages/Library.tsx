import {
  ArrowUpDown,
  Check,
  Heart,
  ListMusic,
  Play,
  Plus,
  Search,
  User,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { AddToPlaylistButton } from '../components/AddToPlaylistButton'
import { showToast } from '../components/AzuriToast'
import { CoverImage } from '../components/CoverImage'
import { CreatePlaylistModal } from '../components/CreatePlaylistModal'
import { Pagination, getPageSlice } from '../components/Pagination'
import { PlaylistCover } from '../components/PlaylistCover'
import { useAuth } from '../contexts/AuthContext'
import { syncFollowedArtistsFromRemote } from '../services/followedArtistsService'
import { syncLikedTracksFromRemote } from '../services/likedTracksService'
import {
  LIBRARY_UPDATED_EVENT,
  getFollowingArtists,
  getLikedTracks,
  getPlaylists,
  subscribeLibraryUpdates,
  type FollowingArtist,
  type LikedTrackEntry,
  type UserPlaylist,
} from '../services/libraryStorage'
import { usePlayerStore } from '../store/usePlayerStore'

const ICON_STROKE = 1.5

type SectionFilter = 'all' | 'liked' | 'artists' | 'playlists'

type SortOption =
  | 'recent'
  | 'name-asc'
  | 'name-desc'
  | 'artist-asc'
  | 'duration-desc'

const SORT_OPTIONS: { id: SortOption; label: string }[] = [
  { id: 'recent', label: 'Mais recentes' },
  { id: 'name-asc', label: 'Nome (A–Z)' },
  { id: 'name-desc', label: 'Nome (Z–A)' },
  { id: 'artist-asc', label: 'Artista (A–Z)' },
  { id: 'duration-desc', label: 'Maior duração' },
]

const LIKED_PAGE_ALL = 8
const LIKED_PAGE_FOCUSED = 15
const ARTISTS_PAGE_ALL = 6
const ARTISTS_PAGE_FOCUSED = 12
const PLAYLISTS_PAGE_ALL = 4
const PLAYLISTS_PAGE_FOCUSED = 12

function normalizeQuery(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function artistLabel(track: LikedTrackEntry): string {
  return track.artists.map((a) => a.name).join(', ') || 'Artista'
}

function formatDuration(ms: number | undefined): string {
  const total = Math.max(0, ms ?? 0)
  const minutes = Math.floor(total / 60000)
  const seconds = Math.floor((total % 60000) / 1000)
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function sortLikedTracks(
  tracks: LikedTrackEntry[],
  sortBy: SortOption,
): LikedTrackEntry[] {
  const next = [...tracks]
  switch (sortBy) {
    case 'name-asc':
      return next.sort((a, b) =>
        a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }),
      )
    case 'name-desc':
      return next.sort((a, b) =>
        b.name.localeCompare(a.name, 'pt-BR', { sensitivity: 'base' }),
      )
    case 'artist-asc':
      return next.sort((a, b) =>
        artistLabel(a).localeCompare(artistLabel(b), 'pt-BR', {
          sensitivity: 'base',
        }),
      )
    case 'duration-desc':
      return next.sort((a, b) => (b.duration_ms ?? 0) - (a.duration_ms ?? 0))
    case 'recent':
    default:
      return next.sort((a, b) => (b.likedAt ?? 0) - (a.likedAt ?? 0))
  }
}

function sortArtists(
  artists: FollowingArtist[],
  sortBy: SortOption,
): FollowingArtist[] {
  const next = [...artists]
  if (sortBy === 'name-asc') {
    return next.sort((a, b) =>
      a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }),
    )
  }
  if (sortBy === 'name-desc') {
    return next.sort((a, b) =>
      b.name.localeCompare(a.name, 'pt-BR', { sensitivity: 'base' }),
    )
  }
  // recent / artist / duration → ordem salva (mais recentes)
  return next.sort((a, b) => (b.followedAt ?? 0) - (a.followedAt ?? 0))
}

function sortPlaylists(
  playlists: UserPlaylist[],
  sortBy: SortOption,
): UserPlaylist[] {
  const next = [...playlists]
  if (sortBy === 'name-asc') {
    return next.sort((a, b) =>
      a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }),
    )
  }
  if (sortBy === 'name-desc') {
    return next.sort((a, b) =>
      b.name.localeCompare(a.name, 'pt-BR', { sensitivity: 'base' }),
    )
  }
  // recent / artist / duration → ordem do banco (mais recentes primeiro)
  return next
}

export function Library() {
  const navigate = useNavigate()
  const { profile, isAuthenticated } = useAuth()
  const userId = isAuthenticated && profile.userId ? profile.userId : null
  const playTrack = usePlayerStore((state) => state.playTrack)

  const [playlists, setPlaylists] = useState<UserPlaylist[]>(() => getPlaylists())
  const [likedTracks, setLikedTracks] = useState<LikedTrackEntry[]>(() =>
    getLikedTracks(),
  )
  const [following, setFollowing] = useState<FollowingArtist[]>(() =>
    getFollowingArtists(),
  )
  const [isCreating, setIsCreating] = useState(false)

  const [searchQuery, setSearchQuery] = useState('')
  const [sectionFilter, setSectionFilter] = useState<SectionFilter>('all')
  const [sortBy, setSortBy] = useState<SortOption>('recent')
  const [sortOpen, setSortOpen] = useState(false)
  const sortMenuRef = useRef<HTMLDivElement | null>(null)

  const [likedPage, setLikedPage] = useState(1)
  const [artistsPage, setArtistsPage] = useState(1)
  const [playlistsPage, setPlaylistsPage] = useState(1)

  useEffect(() => {
    function reloadLibrary() {
      setPlaylists(getPlaylists())
      setLikedTracks(getLikedTracks())
      setFollowing(getFollowingArtists())
    }

    reloadLibrary()

    window.addEventListener(LIBRARY_UPDATED_EVENT, reloadLibrary)
    window.addEventListener('storage', reloadLibrary)
    const unsubscribe = subscribeLibraryUpdates(reloadLibrary)

    return () => {
      window.removeEventListener(LIBRARY_UPDATED_EVENT, reloadLibrary)
      window.removeEventListener('storage', reloadLibrary)
      unsubscribe()
    }
  }, [userId])

  /** Garante 100% da biblioteca remota (Query.limit + cursor), não só os 25 default. */
  useEffect(() => {
    if (!userId) return
    const controller = new AbortController()

    void (async () => {
      await Promise.all([
        syncLikedTracksFromRemote(userId),
        syncFollowedArtistsFromRemote(userId),
      ])
      if (controller.signal.aborted) return
      setLikedTracks(getLikedTracks())
      setFollowing(getFollowingArtists())
      setPlaylists(getPlaylists())
    })()

    return () => {
      controller.abort()
    }
  }, [userId])

  useEffect(() => {
    function handlePointerDown(event: MouseEvent) {
      if (!sortMenuRef.current?.contains(event.target as Node)) {
        setSortOpen(false)
      }
    }
    if (!sortOpen) return
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [sortOpen])

  /** Reset inteligente: busca / filtro / ordenação → página 1. */
  useEffect(() => {
    setLikedPage(1)
    setArtistsPage(1)
    setPlaylistsPage(1)
  }, [searchQuery, sectionFilter, sortBy])

  const normalizedSearch = normalizeQuery(searchQuery)
  const hasSearch = normalizedSearch.length > 0

  const filteredLiked = useMemo(() => {
    const base = !normalizedSearch
      ? likedTracks
      : likedTracks.filter((track) => {
          const haystack = normalizeQuery(
            `${track.name} ${artistLabel(track)}`,
          )
          return haystack.includes(normalizedSearch)
        })
    return sortLikedTracks(base, sortBy)
  }, [likedTracks, normalizedSearch, sortBy])

  const filteredArtists = useMemo(() => {
    const base = !normalizedSearch
      ? following
      : following.filter((artist) =>
          normalizeQuery(artist.name).includes(normalizedSearch),
        )
    return sortArtists(base, sortBy)
  }, [following, normalizedSearch, sortBy])

  const filteredPlaylists = useMemo(() => {
    const base = !normalizedSearch
      ? playlists
      : playlists.filter((playlist) =>
          normalizeQuery(playlist.name).includes(normalizedSearch),
        )
    return sortPlaylists(base, sortBy)
  }, [playlists, normalizedSearch, sortBy])

  const likedPageSize =
    sectionFilter === 'liked' ? LIKED_PAGE_FOCUSED : LIKED_PAGE_ALL
  const artistsPageSize =
    sectionFilter === 'artists' ? ARTISTS_PAGE_FOCUSED : ARTISTS_PAGE_ALL
  const playlistsPageSize =
    sectionFilter === 'playlists' ? PLAYLISTS_PAGE_FOCUSED : PLAYLISTS_PAGE_ALL

  /** Se a última página esvaziar (descurtir / unfollow), recua. */
  useEffect(() => {
    const likedPages = Math.max(
      1,
      Math.ceil(filteredLiked.length / likedPageSize),
    )
    if (likedPage > likedPages) setLikedPage(likedPages)
  }, [filteredLiked.length, likedPage, likedPageSize])

  useEffect(() => {
    const artistPages = Math.max(
      1,
      Math.ceil(filteredArtists.length / artistsPageSize),
    )
    if (artistsPage > artistPages) setArtistsPage(artistPages)
  }, [filteredArtists.length, artistsPage, artistsPageSize])

  useEffect(() => {
    const playlistPages = Math.max(
      1,
      Math.ceil(filteredPlaylists.length / playlistsPageSize),
    )
    if (playlistsPage > playlistPages) setPlaylistsPage(playlistPages)
  }, [filteredPlaylists.length, playlistsPage, playlistsPageSize])

  const likedSlice = getPageSlice(filteredLiked, likedPage, likedPageSize)
  const artistsSlice = getPageSlice(
    filteredArtists,
    artistsPage,
    artistsPageSize,
  )
  const playlistsSlice = getPageSlice(
    filteredPlaylists,
    playlistsPage,
    playlistsPageSize,
  )

  const showLiked =
    (sectionFilter === 'all' || sectionFilter === 'liked') &&
    (!hasSearch || filteredLiked.length > 0 || sectionFilter === 'liked')
  const showArtists =
    (sectionFilter === 'all' || sectionFilter === 'artists') &&
    (!hasSearch || filteredArtists.length > 0 || sectionFilter === 'artists')
  const showPlaylists =
    (sectionFilter === 'all' || sectionFilter === 'playlists') &&
    (!hasSearch ||
      filteredPlaylists.length > 0 ||
      sectionFilter === 'playlists')

  const noSearchResults =
    hasSearch &&
    filteredLiked.length === 0 &&
    filteredArtists.length === 0 &&
    filteredPlaylists.length === 0

  const filterPills: {
    id: SectionFilter
    label: string
    count?: number
  }[] = [
    { id: 'all', label: 'Tudo' },
    { id: 'liked', label: 'Curtidas', count: likedTracks.length },
    { id: 'artists', label: 'Artistas Seguidos', count: following.length },
    { id: 'playlists', label: 'Playlists', count: playlists.length },
  ]

  const activeSortLabel =
    SORT_OPTIONS.find((opt) => opt.id === sortBy)?.label ?? 'Mais recentes'

  return (
    <div className="min-h-0 min-w-0 flex-1 bg-gradient-to-b from-[#1E293B] to-[#0B0F19] pb-[calc(10rem+env(safe-area-inset-bottom))] md:pb-28">
      <header className="px-3 pb-2 pt-2 sm:px-6 md:px-8 md:pt-4">
        <div className="flex items-center justify-between gap-3 sm:gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-[#F8FAFC] sm:text-3xl">Sua Biblioteca</h1>
            <p className="mt-2 text-sm text-[#94A3B8]">
              Playlists, curtidas e artistas que você segue.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setIsCreating(true)}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-cyan-400 px-3 py-2 text-xs font-bold sm:gap-2 sm:px-4 sm:text-sm text-[#080B12] shadow-[0_0_20px_rgba(34,211,238,0.3)] transition-all hover:bg-cyan-300"
          >
            <Plus className="h-4 w-4 shrink-0" strokeWidth={ICON_STROKE} />
            Nova Playlist
          </button>
        </div>
      </header>

      {/* Barra de pesquisa + filtros + ordenação */}
      <div className="px-3 pt-2 sm:px-6 md:px-8">
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3 shadow-[0_0_40px_rgba(0,212,255,0.04)] backdrop-blur-xl sm:p-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <label className="relative min-w-0 flex-1">
              <span className="sr-only">Pesquisar na biblioteca</span>
              <Search
                className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[#00d4ff]"
                strokeWidth={ICON_STROKE}
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Pesquisar músicas, artistas ou playlists..."
                className="w-full rounded-xl border border-white/10 bg-[#0B0F19]/60 py-2.5 pr-10 pl-10 text-sm text-[#F8FAFC] placeholder:text-[#94A3B8]/80 outline-none transition-colors focus:border-[#00d4ff]/50 focus:ring-1 focus:ring-[#00d4ff]/30"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute top-1/2 right-2.5 flex h-7 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-[#94A3B8] transition-colors hover:bg-white/10 hover:text-white"
                  aria-label="Limpar pesquisa"
                >
                  <X className="h-4 w-4" strokeWidth={ICON_STROKE} />
                </button>
              ) : null}
            </label>

            <div className="relative shrink-0" ref={sortMenuRef}>
              <button
                type="button"
                onClick={() => setSortOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#0B0F19]/55 px-3.5 py-2.5 text-sm text-slate-200 transition-colors hover:border-[#00d4ff]/35 hover:text-white sm:w-auto sm:min-w-[11.5rem]"
                aria-haspopup="listbox"
                aria-expanded={sortOpen}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ArrowUpDown
                    className="h-4 w-4 shrink-0 text-[#00d4ff]"
                    strokeWidth={ICON_STROKE}
                  />
                  <span className="shrink-0 text-[#94A3B8]">Ordenar por:</span>
                  <span className="truncate font-medium text-white">
                    {activeSortLabel}
                  </span>
                </span>
              </button>

              {sortOpen ? (
                <ul
                  role="listbox"
                  className="absolute right-0 z-50 mt-2 w-56 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-white/10 bg-[#0b1326]/95 py-1 shadow-2xl backdrop-blur-xl"
                >
                  {SORT_OPTIONS.map((option) => {
                    const active = option.id === sortBy
                    return (
                      <li key={option.id}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => {
                            setSortBy(option.id)
                            setSortOpen(false)
                          }}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left text-sm transition-colors ${
                            active
                              ? 'bg-[#00d4ff]/15 text-[#00d4ff]'
                              : 'text-slate-300 hover:bg-white/5 hover:text-white'
                          }`}
                        >
                          {option.label}
                          {active ? (
                            <Check
                              className="h-4 w-4 shrink-0"
                              strokeWidth={ICON_STROKE}
                            />
                          ) : null}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              ) : null}
            </div>
          </div>

          <div className="no-scrollbar mt-3 flex flex-wrap gap-2 max-lg:-mx-1 max-lg:flex-nowrap max-lg:overflow-x-auto max-lg:px-1 max-lg:pb-1">
            {filterPills.map((pill) => {
              const active = sectionFilter === pill.id
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setSectionFilter(pill.id)}
                  className={`cursor-pointer rounded-full border px-3.5 py-1.5 text-sm font-medium transition-all max-lg:shrink-0 max-lg:whitespace-nowrap ${
                    active
                      ? 'border-[#00d4ff]/50 bg-[#00d4ff] text-slate-950 shadow-[0_0_18px_rgba(0,212,255,0.35)]'
                      : 'border-white/10 bg-white/[0.03] text-slate-300 hover:border-[#00d4ff]/30 hover:bg-white/[0.06] hover:text-white'
                  }`}
                >
                  {pill.label}
                  {typeof pill.count === 'number' ? (
                    <span
                      className={`ml-1.5 tabular-nums ${
                        active ? 'text-slate-800/70' : 'text-slate-500'
                      }`}
                    >
                      {pill.count}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      <div className="min-w-0 space-y-10 px-3 py-6 sm:px-6 md:px-8">
        {noSearchResults ? (
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] px-5 py-10 text-center backdrop-blur-md">
            <Search
              className="mx-auto mb-3 h-8 w-8 text-[#00d4ff]/70"
              strokeWidth={ICON_STROKE}
            />
            <p className="text-base font-semibold text-[#F8FAFC]">
              Nenhum resultado para “{searchQuery.trim()}”
            </p>
            <p className="mt-2 text-sm text-[#94A3B8]">
              Tente outro termo ou limpe a busca para ver toda a biblioteca.
            </p>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="mt-4 cursor-pointer text-sm font-medium text-[#00d4ff] transition-colors hover:text-cyan-300"
            >
              Limpar pesquisa
            </button>
          </div>
        ) : (
          <>
            {showLiked ? (
              <section>
                <div className="mb-4 flex items-center gap-2">
                  <Heart
                    className="h-5 w-5 text-[#00d4ff]"
                    strokeWidth={ICON_STROKE}
                  />
                  <h2 className="text-xl font-bold text-white">
                    ♡ Curtidas
                  </h2>
                  {filteredLiked.length > 0 ? (
                    <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-xs tabular-nums text-[#94A3B8]">
                      {filteredLiked.length}
                    </span>
                  ) : null}
                </div>

                {filteredLiked.length === 0 ? (
                  <p className="text-sm text-[#94A3B8]">
                    {hasSearch
                      ? 'Nenhuma música curtida corresponde à busca.'
                      : 'Nenhuma música curtida.'}
                  </p>
                ) : (
                  <>
                    <ul className="space-y-1">
                      {likedSlice.pageItems.map((track, index) => {
                        const cover = track.album?.images?.[0]?.url
                        const displayNumber =
                          likedSlice.startIndex + index + 1
                        const label = artistLabel(track)

                        return (
                          <li key={track.id}>
                            <div className="group flex w-full min-w-0 items-center gap-2 rounded-lg px-1.5 py-2 transition-colors hover:bg-white/5 sm:gap-3 sm:px-2">
                              <button
                                type="button"
                                onClick={() =>
                                  void playTrack(track, filteredLiked)
                                }
                                className="flex min-w-0 flex-1 items-center gap-2 text-left sm:gap-3"
                              >
                                <span className="relative flex w-8 shrink-0 items-center justify-center sm:w-9">
                                  <span className="text-center text-sm tabular-nums text-[#94A3B8] max-sm:hidden sm:group-hover:hidden">
                                    {displayNumber}
                                  </span>
                                  <span className="absolute flex items-center justify-center text-[#00d4ff] sm:hidden sm:group-hover:flex">
                                    <Play
                                      className="h-4 w-4 translate-x-px"
                                      strokeWidth={ICON_STROKE}
                                      fill="currentColor"
                                    />
                                  </span>
                                </span>
                                <CoverImage
                                  src={cover}
                                  className="h-10 w-10 shrink-0 rounded-md"
                                  iconClassName="h-4 w-4"
                                />
                                <div className="min-w-0 flex-1">
                                  <p className="truncate text-sm font-medium text-white">
                                    {track.name}
                                  </p>
                                  <p className="truncate text-xs text-[#94A3B8]">
                                    {label}
                                  </p>
                                </div>
                              </button>
                              <AddToPlaylistButton
                                track={track}
                                hoverReveal
                                className="shrink-0"
                              />
                              <span className="shrink-0 tabular-nums font-mono text-xs text-[#94A3B8]">
                                {formatDuration(track.duration_ms)}
                              </span>
                            </div>
                          </li>
                        )
                      })}
                    </ul>

                    <Pagination
                      currentPage={likedSlice.safePage}
                      totalItems={filteredLiked.length}
                      pageSize={likedPageSize}
                      onPageChange={setLikedPage}
                      itemLabel="músicas"
                    />
                  </>
                )}
              </section>
            ) : null}

            {showArtists ? (
              <section>
                <div className="mb-4 flex items-center gap-2">
                  <User
                    className="h-5 w-5 text-[#00d4ff]"
                    strokeWidth={ICON_STROKE}
                  />
                  <h2 className="text-xl font-bold text-white">
                    Artistas seguidos
                  </h2>
                  {filteredArtists.length > 0 ? (
                    <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-xs tabular-nums text-[#94A3B8]">
                      {filteredArtists.length}
                    </span>
                  ) : null}
                </div>

                {filteredArtists.length === 0 ? (
                  <p className="text-sm text-[#94A3B8]">
                    {hasSearch
                      ? 'Nenhum artista seguido corresponde à busca.'
                      : 'Nenhum artista seguido.'}
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 md:max-lg:grid-cols-3 xl:grid-cols-6">
                      {artistsSlice.pageItems.map((artist) => (
                        <button
                          key={artist.id}
                          type="button"
                          onClick={() =>
                            navigate(`/artist/${artist.id}`, {
                              state: { artistName: artist.name },
                            })
                          }
                          className="group flex min-w-0 flex-col items-center rounded-2xl border border-white/5 bg-[#111827]/70 p-3 text-center transition-all hover:border-[#00d4ff]/40 sm:p-4"
                          aria-label={`Abrir perfil de ${artist.name}`}
                        >
                          {artist.imageUrl ? (
                            <img
                              src={artist.imageUrl}
                              alt=""
                              className="mb-3 aspect-square w-full max-w-24 shrink-0 rounded-full bg-[#0B0F19] object-cover ring-2 ring-transparent transition group-hover:ring-[#00d4ff]/50"
                            />
                          ) : (
                            <div className="mb-3 flex aspect-square w-full max-w-24 shrink-0 items-center justify-center rounded-full bg-[#0B0F19] ring-2 ring-transparent transition group-hover:ring-[#00d4ff]/50">
                              <User
                                className="h-8 w-8 text-[#94A3B8]"
                                strokeWidth={ICON_STROKE}
                              />
                            </div>
                          )}
                          <h3 className="w-full truncate text-sm font-bold text-white group-hover:text-[#00d4ff]">
                            {artist.name}
                          </h3>
                        </button>
                      ))}
                    </div>

                    <Pagination
                      currentPage={artistsSlice.safePage}
                      totalItems={filteredArtists.length}
                      pageSize={artistsPageSize}
                      onPageChange={setArtistsPage}
                      itemLabel="artistas"
                    />
                  </>
                )}
              </section>
            ) : null}

            {showPlaylists ? (
              <section>
                <div className="mb-4 flex items-center gap-2">
                  <ListMusic
                    className="h-5 w-5 text-[#00d4ff]"
                    strokeWidth={ICON_STROKE}
                  />
                  <h2 className="text-xl font-bold text-white">Playlists</h2>
                  {filteredPlaylists.length > 0 ? (
                    <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-xs tabular-nums text-[#94A3B8]">
                      {filteredPlaylists.length}
                    </span>
                  ) : null}
                </div>

                {filteredPlaylists.length === 0 && !hasSearch ? (
                  <div className="mr-auto max-w-xs rounded-xl border border-white/10 bg-white/[0.03] p-4 text-left sm:p-5">
                    <ListMusic
                      className="mb-2 size-6 text-[#00d4ff]/80"
                      strokeWidth={ICON_STROKE}
                    />
                    <p className="text-sm font-semibold text-[#F8FAFC]">
                      Você ainda não criou playlists
                    </p>
                    <p className="mt-1.5 text-xs leading-relaxed text-[#94A3B8]">
                      Organize suas faixas em uma playlist — ela fica salva
                      aqui.
                    </p>
                    <button
                      type="button"
                      onClick={() => setIsCreating(true)}
                      className="mt-3 cursor-pointer text-xs font-medium text-[#00d4ff] transition-colors hover:text-cyan-300"
                    >
                      + Criar playlist
                    </button>
                  </div>
                ) : filteredPlaylists.length === 0 && hasSearch ? (
                  <p className="text-sm text-[#94A3B8]">
                    Nenhuma playlist corresponde à busca.
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 md:max-lg:grid-cols-3 xl:grid-cols-5">
                      {playlistsSlice.pageItems.map((playlist) => (
                        <Link
                          key={playlist.id}
                          to={`/playlist/${playlist.id}`}
                          className="group min-w-0 rounded-xl border border-white/5 bg-white/5 p-3 transition-colors hover:border-[#00d4ff]/30 hover:bg-white/10"
                        >
                          <PlaylistCover
                            coverUrl={playlist.coverUrl}
                            alt={playlist.name}
                            className="relative mb-3 aspect-square rounded-xl"
                            imgClassName="aspect-square h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                          />
                          <h3 className="truncate text-sm font-semibold text-white">
                            {playlist.name}
                          </h3>
                          <p className="mt-1 text-xs text-[#94A3B8]">
                            {playlist.tracks.length}{' '}
                            {playlist.tracks.length === 1 ? 'faixa' : 'faixas'}
                          </p>
                        </Link>
                      ))}

                      {!hasSearch ? (
                        <button
                          type="button"
                          onClick={() => setIsCreating(true)}
                          className="flex aspect-square cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-white/15 bg-white/[0.02] text-gray-400 transition-all hover:border-[#00d4ff]/60 hover:bg-cyan-500/5 hover:text-cyan-300"
                        >
                          <Plus className="h-8 w-8" strokeWidth={ICON_STROKE} />
                          <span className="px-2 text-center text-sm font-medium">
                            Criar nova playlist
                          </span>
                        </button>
                      ) : null}
                    </div>

                    <Pagination
                      currentPage={playlistsSlice.safePage}
                      totalItems={filteredPlaylists.length}
                      pageSize={playlistsPageSize}
                      onPageChange={setPlaylistsPage}
                      itemLabel="playlists"
                    />
                  </>
                )}
              </section>
            ) : null}
          </>
        )}
      </div>

      <CreatePlaylistModal
        open={isCreating}
        onClose={() => setIsCreating(false)}
        onCreated={(playlist) => {
          setPlaylists(getPlaylists())
          showToast({
            title: 'Playlist criada e salva na sua biblioteca!',
            subtitle: `"${playlist.name}" • 0 faixas`,
            variant: 'success',
          })
        }}
      />
    </div>
  )
}
