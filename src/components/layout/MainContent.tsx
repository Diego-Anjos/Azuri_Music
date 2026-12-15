import { Play, Plus, User } from 'lucide-react'
import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { usePersonalizedShortcuts } from '../../hooks/usePersonalizedShortcuts'
import {
  getPlaylistById,
  pushRecentPlay,
  type RecentPlayItem,
  type UserPlaylist,
} from '../../services/libraryStorage'
import { AddToPlaylistModal } from '../AddToPlaylistModal'
import { recordListeningPlay } from '../../services/listeningHistory'
import type {
  BecauseYouListened,
  CommunityShelf,
  FeaturedRelease,
  GenreShelf,
  PersonalizedMix,
  SuggestedArtist,
} from '../../services/recommendationService'
import { matchesUserGenres } from '../../utils/genreMatch'
import {
  tracksToCatalogSeeds,
  type CatalogShortcutSeed,
  type PersonalizedShortcut,
} from '../../utils/personalizedShortcuts'
import type { SpotifyTrack } from '../../services/spotify'
import {
  usePlayerStore,
  type PlayerTrack,
} from '../../store/usePlayerStore'
import { PlaylistCover } from '../PlaylistCover'
import { RightSidebar } from './RightSidebar'

const ICON_STROKE = 1.5

type HomeFilter = 'tudo' | 'musicas' | 'artistas' | 'playlists'

type ShortcutItem = {
  id: string
  title: string
  imageUrl: string
  kind: 'playlist' | 'track' | 'artist'
  href?: string
  track?: PlayerTrack
  artistName?: string
  subtitle?: string
}

interface MainContentProps {
  libraryPlaylists: UserPlaylist[]
  recentPlays: RecentPlayItem[]
  featuredRelease: FeaturedRelease | null
  personalizedMixes: PersonalizedMix[]
  becauseYouListened: BecauseYouListened | null
  /** Prateleiras dinâmicas (top 1–2 artistas ouvidos). */
  becauseYouShelves?: BecauseYouListened[]
  suggestedArtists: SuggestedArtist[]
  newTracks: SpotifyTrack[]
  genreShelves?: GenreShelf[]
  favoriteGenres?: string[]
  /** Chips dinâmicos (estilos + artistas reais) além dos favoritos do onboarding. */
  styleChips?: string[]
  /** Título da seção de mixes (ex.: "Na sua Vibe (Trap & Funk)"). */
  mixesTitle?: string
  /** Lançamentos do Azuri Studio recomendados para o usuário. */
  communityShelf?: CommunityShelf | null
  isLoading: boolean
  error: string | null
  userHandle?: string
  refreshControl?: ReactNode
  onRefreshArtists?: () => void
}

const FILTERS: { id: HomeFilter; label: string }[] = [
  { id: 'tudo', label: 'Tudo' },
  { id: 'musicas', label: 'Músicas' },
  { id: 'artistas', label: 'Artistas' },
  { id: 'playlists', label: 'Playlists' },
]

const MIX_BADGES = [
  {
    label: 'MIX 01',
    className: 'bg-cyan-400 text-[#0B0F19]',
    glow: 'shadow-[0_0_18px_rgba(34,211,238,0.45)]',
  },
  {
    label: 'MIX 02',
    className: 'bg-fuchsia-500 text-white',
    glow: 'shadow-[0_0_18px_rgba(217,70,239,0.45)]',
  },
  {
    label: 'MIX 03',
    className: 'bg-blue-500 text-white',
    glow: 'shadow-[0_0_18px_rgba(59,130,246,0.45)]',
  },
  {
    label: 'MIX 04',
    className: 'bg-emerald-400 text-[#0B0F19]',
    glow: 'shadow-[0_0_18px_rgba(52,211,153,0.45)]',
  },
  {
    label: 'MIX 05',
    className: 'bg-rose-400 text-[#0B0F19]',
    glow: 'shadow-[0_0_18px_rgba(251,113,133,0.45)]',
  },
] as const

const SHELF_GRID_CLASS =
  'grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:mx-0 md:grid md:grid-cols-4 md:gap-4 md:overflow-visible md:px-0 md:py-0 md:max-lg:grid-cols-3 lg:grid-cols-5'

const SHELF_CARD_CLASS =
  'group min-w-0 rounded-xl bg-white/[0.03] p-2.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 md:min-w-0 md:rounded-none md:bg-transparent md:p-0'

const SHELF_COVER_CLASS =
  'relative mb-2 aspect-square w-full overflow-hidden rounded-lg bg-[#111827] md:mb-3 md:rounded-xl'

const SHELF_TITLE_CLASS =
  'line-clamp-1 text-xs font-semibold text-[#F8FAFC] sm:text-sm'

const SHELF_SUBTITLE_CLASS =
  'mt-0.5 truncate text-[11px] text-[#94A3B8] sm:text-xs'

function getGreeting() {
  const hour = new Date().getHours()
  if (hour < 12) return 'Bom dia'
  if (hour < 18) return 'Boa tarde'
  return 'Boa noite'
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

function MiniWaveform() {
  const bars = [32, 58, 44, 78, 50, 92, 38, 70, 55, 86, 42, 64, 80, 48, 74, 36, 88]
  return (
    <div className="flex h-8 w-full max-w-xs items-end gap-[3px]" aria-hidden>
      {bars.map((height, index) => (
        <span
          key={index}
          className="w-1 rounded-sm bg-gradient-to-t from-cyan-600 to-cyan-300"
          style={{ height: `${height}%` }}
        />
      ))}
    </div>
  )
}

function PlayPillButton({
  label,
  onClick,
}: {
  label: string
  onClick: (event: MouseEvent) => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation()
        onClick(event)
      }}
      className="flex size-10 shrink-0 translate-y-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-100 shadow-[0_0_15px_rgba(34,211,238,0.5)] transition-all sm:translate-y-1 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100"
    >
      <Play
        className="size-4 translate-x-px"
        strokeWidth={ICON_STROKE}
        fill="currentColor"
      />
    </button>
  )
}

function activateOnEnterOrSpace(
  event: KeyboardEvent<HTMLDivElement>,
  activate: () => void,
) {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  activate()
}

export function MainContent({
  libraryPlaylists,
  recentPlays,
  featuredRelease,
  personalizedMixes,
  becauseYouListened,
  becauseYouShelves,
  suggestedArtists,
  newTracks,
  genreShelves = [],
  favoriteGenres = [],
  styleChips = [],
  mixesTitle = 'Recomendados para você',
  communityShelf = null,
  isLoading,
  error,
  userHandle,
  refreshControl,
  onRefreshArtists,
}: MainContentProps) {
  const navigate = useNavigate()
  const playTrack = usePlayerStore((state) => state.playTrack)
  const [activeFilter, setActiveFilter] = useState<HomeFilter>('tudo')
  /** null = todos os estilos favoritos */
  const [activeGenre, setActiveGenre] = useState<string | null>(null)
  const [playlistTrack, setPlaylistTrack] = useState<PlayerTrack | null>(null)

  const styleFilterChips = useMemo(() => {
    const seen = new Set<string>()
    const chips: string[] = []
    for (const label of [...favoriteGenres, ...styleChips]) {
      const trimmed = label?.trim()
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      chips.push(trimmed)
    }
    return chips
  }, [favoriteGenres, styleChips])

  // Se o chip ativo sumiu, volta para "todos"
  useEffect(() => {
    if (
      activeGenre &&
      !styleFilterChips.some(
        (g) =>
          g === activeGenre || matchesUserGenres(g, [activeGenre]),
      )
    ) {
      setActiveGenre(null)
    }
  }, [styleFilterChips, activeGenre])

  const spotlightTrack = featuredRelease?.track ?? null
  const artists = suggestedArtists

  const filteredMixes = useMemo(() => {
    if (!activeGenre) return personalizedMixes
    return personalizedMixes.filter(
      (mix) =>
        matchesUserGenres(mix.seedLabel, [activeGenre]) ||
        mix.seedLabel === activeGenre,
    )
  }, [personalizedMixes, activeGenre])

  const filteredShelves = useMemo(() => {
    if (!activeGenre) return genreShelves
    return genreShelves.filter(
      (shelf) =>
        shelf.genre === activeGenre ||
        matchesUserGenres(shelf.genre, [activeGenre]),
    )
  }, [genreShelves, activeGenre])

  const filteredNewTracks = useMemo(() => {
    if (!activeGenre) return newTracks
    // Mantém a lista; o filtro fino fica nas prateleiras/mixes
    return newTracks
  }, [newTracks, activeGenre])

  const catalogSeeds = useMemo(() => {
    const seeds: CatalogShortcutSeed[] = []
    const seen = new Set<string>()

    const pushSeed = (seed: CatalogShortcutSeed) => {
      const key = `${seed.type}:${seed.id}`
      if (seen.has(key)) return
      seen.add(key)
      seeds.push(seed)
    }

    for (const shelf of genreShelves) {
      for (const seed of tracksToCatalogSeeds(shelf.tracks, shelf.genre)) {
        pushSeed(seed)
      }
    }

    for (const seed of tracksToCatalogSeeds(newTracks)) {
      pushSeed(seed)
    }

    for (const mix of personalizedMixes) {
      pushSeed({
        id: mix.id,
        type: 'playlist',
        title: mix.name,
        subtitle: mix.seedLabel || 'Mix Azuri',
        coverUrl: mix.imageUrl,
        genre: mix.seedLabel,
        href: undefined,
        track:
          mix.tracks.length > 0
            ? toPlayerTrack(mix.tracks[0])
            : undefined,
      })
      for (const seed of tracksToCatalogSeeds(mix.tracks, mix.seedLabel)) {
        pushSeed(seed)
      }
    }

    return seeds
  }, [genreShelves, newTracks, personalizedMixes])

  const personalizedShortcuts = usePersonalizedShortcuts({
    selectedGenre: activeGenre,
    catalogSeeds,
    limit: 8,
  })

  const shortcuts = useMemo(() => {
    const featuredId = featuredRelease?.track?.id
    // Hero nunca deve repetir um atalho: tira a faixa em destaque e mantém 6 cards
    const withoutHero = featuredId
      ? personalizedShortcuts.filter((item) => item.id !== featuredId)
      : personalizedShortcuts
    return mapPersonalizedToShortcutItems({
      personalized: withoutHero.slice(0, 6),
      libraryPlaylists,
      artists,
      recentPlays,
      activeFilter,
      catalogSeeds,
    })
  }, [
    personalizedShortcuts,
    featuredRelease?.track?.id,
    libraryPlaylists,
    artists,
    recentPlays,
    activeFilter,
    catalogSeeds,
  ])

  const hybridRecent = useMemo(
    () =>
      buildHybridRecent({
        recentPlays,
        recentTracks: filteredNewTracks,
        artists,
      }),
    [recentPlays, filteredNewTracks, artists],
  )

  const showFeatured =
    (activeFilter === 'tudo' || activeFilter === 'musicas') &&
    spotlightTrack &&
    !activeGenre
  const showMix =
    (activeFilter === 'tudo' || activeFilter === 'playlists') &&
    filteredMixes.length > 0
  const resolvedBecauseShelves = useMemo(() => {
    if (becauseYouShelves && becauseYouShelves.length > 0) {
      return becauseYouShelves.filter((shelf) => shelf.tracks.length > 0)
    }
    return becauseYouListened && becauseYouListened.tracks.length > 0
      ? [becauseYouListened]
      : []
  }, [becauseYouShelves, becauseYouListened])

  const showBecauseYouListened =
    (activeFilter === 'tudo' || activeFilter === 'musicas') &&
    resolvedBecauseShelves.length > 0 &&
    !activeGenre
  const showRecent =
    (activeFilter === 'tudo' ||
      activeFilter === 'musicas' ||
      activeFilter === 'artistas') &&
    !activeGenre
  const showGenreShelves =
    (activeFilter === 'tudo' || activeFilter === 'musicas') &&
    filteredShelves.length > 0
  const communityPicks = useMemo(() => {
    const picks = communityShelf?.picks ?? []
    if (!activeGenre) return picks
    return picks.filter((pick) => matchesUserGenres(pick.genre, [activeGenre]))
  }, [communityShelf, activeGenre])
  const showCommunity =
    (activeFilter === 'tudo' || activeFilter === 'musicas') &&
    communityPicks.length > 0
  const hasFavoriteGenres = styleFilterChips.length > 0

  async function handlePlayTrack(track: PlayerTrack, queue?: PlayerTrack[]) {
    await playTrack(track, queue)
  }

  function handlePlayMix(mix: PersonalizedMix) {
    if (mix.tracks.length === 0) return
    recordListeningPlay({
      id: mix.id,
      type: 'playlist',
      title: mix.name,
      subtitle: mix.seedLabel || 'Mix Azuri',
      coverUrl: mix.imageUrl,
      genre: mix.seedLabel,
    })
    const queue = mix.tracks.map(toPlayerTrack)
    void handlePlayTrack(queue[0], queue)
  }

  function handleShortcutActivate(item: ShortcutItem) {
    if (item.kind === 'track' && item.track) {
      void handlePlayTrack(item.track, [item.track])
      return
    }
    if (item.kind === 'playlist') {
      if (item.id.startsWith('placeholder-')) {
        if (item.href) navigate(item.href)
        return
      }

      recordListeningPlay({
        id: item.id,
        type: 'playlist',
        title: item.title,
        subtitle: item.subtitle || 'Playlist',
        coverUrl: item.imageUrl,
      })

      const local = getPlaylistById(item.id)
      if (local && local.tracks.length > 0) {
        void handlePlayTrack(local.tracks[0], local.tracks)
        return
      }
      if (item.track) {
        void handlePlayTrack(item.track, [item.track])
        return
      }
      if (item.href) {
        navigate(item.href)
        return
      }
      return
    }
    if (item.kind === 'artist' && item.href) {
      const artistId = item.id.replace(/^artist-/, '')
      pushRecentPlay({
        kind: 'artist',
        id: artistId,
        name: item.title,
        imageUrl: item.imageUrl,
      })
      navigate(item.href, { state: { artistName: item.title } })
      return
    }
    if (item.href) navigate(item.href)
  }

  function handleAddSpotlightToPlaylist() {
    if (!spotlightTrack) return
    setPlaylistTrack(toPlayerTrack(spotlightTrack))
  }

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-[#0B0F19] pb-[calc(10rem+env(safe-area-inset-bottom))] md:pb-28">
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-64 bg-gradient-to-b from-cyan-500/10 via-transparent to-transparent"
        aria-hidden
      />

      <header className="relative z-10 px-4 pb-2 pt-2 md:px-8 md:pt-4">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <h1 className="min-w-0 text-2xl sm:text-3xl font-bold text-white flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <span>{getGreeting()}</span>
            {userHandle ? (
              <Link
                to="/profile"
                className="min-w-0 text-cyan-400 hover:text-cyan-300 font-semibold text-xl sm:text-2xl tracking-tight drop-shadow-[0_0_12px_rgba(34,211,238,0.35)] transition-colors truncate max-w-full"
              >
                {userHandle}
              </Link>
            ) : null}
          </h1>
          {refreshControl}
        </div>
        <div className="no-scrollbar mt-4 flex flex-nowrap gap-2 overflow-x-auto pb-1">
          {FILTERS.map((filter) => {
            const isActive = activeFilter === filter.id
            return (
              <button
                key={filter.id}
                type="button"
                onClick={() => setActiveFilter(filter.id)}
                className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm transition-colors ${
                  isActive
                    ? 'bg-cyan-400 font-bold text-[#0B0F19]'
                    : 'border border-white/10 bg-white/5 text-gray-300 hover:bg-white/10'
                }`}
              >
                {filter.label}
              </button>
            )
          })}
        </div>

        {hasFavoriteGenres && (
          <div className="mt-3">
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-cyan-400/80">
              Feito para você
            </p>
            <div className="no-scrollbar flex flex-nowrap gap-2 overflow-x-auto pb-1">
              <button
                type="button"
                onClick={() => setActiveGenre(null)}
                className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm transition-colors ${
                  activeGenre === null
                    ? 'bg-cyan-400/20 font-semibold text-cyan-300 ring-1 ring-cyan-400/50'
                    : 'border border-white/10 bg-white/5 text-gray-300 hover:bg-white/10'
                }`}
              >
                Todos os seus estilos
              </button>
              {styleFilterChips.map((genre) => {
                const isActive = activeGenre === genre
                return (
                  <button
                    key={genre}
                    type="button"
                    onClick={() =>
                      setActiveGenre((prev) => (prev === genre ? null : genre))
                    }
                    className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm transition-colors ${
                      isActive
                        ? 'bg-cyan-400 font-bold text-[#0B0F19]'
                        : 'border border-cyan-400/25 bg-cyan-400/5 text-cyan-100/90 hover:border-cyan-400/50 hover:bg-cyan-400/10'
                    }`}
                  >
                    {genre}
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </header>

      <div className="relative z-10 space-y-8 px-4 py-4 md:px-8">
        {isLoading && (
          <p className="text-sm text-[#94A3B8]">Carregando sua home...</p>
        )}

        {!isLoading && error && (
          <p className="text-sm text-red-400">{error}</p>
        )}

        {!isLoading && !error && (
          <>
            <section>
              <h3 className="mb-3 text-lg font-semibold text-[#F8FAFC]">
                Atalhos rápidos
              </h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-2 lg:grid-cols-3">
                {shortcuts.map((item) => (
                  <div
                    key={`${item.kind}-${item.id}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleShortcutActivate(item)}
                    onKeyDown={(event) =>
                      activateOnEnterOrSpace(event, () =>
                        handleShortcutActivate(item),
                      )
                    }
                    className="group flex h-16 cursor-pointer items-center gap-3 overflow-hidden rounded-xl border border-white/5 bg-white/5 pr-4 transition-all hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
                  >
                    {item.imageUrl ? (
                      <PlaylistCover
                        coverUrl={item.imageUrl}
                        alt=""
                        className={`h-full w-16 shrink-0 ${
                          item.kind === 'artist' ? 'rounded-none' : ''
                        }`}
                      />
                    ) : (
                      <div className="flex h-full w-16 shrink-0 items-center justify-center bg-[#111827]">
                        <User className="size-5 text-[#94A3B8]" strokeWidth={ICON_STROKE} />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <span className="block truncate text-left text-sm font-semibold text-[#F8FAFC]">
                        {item.title}
                      </span>
                      {item.subtitle ? (
                        <span className="block truncate text-left text-xs text-[#94A3B8]">
                          {item.subtitle}
                        </span>
                      ) : null}
                    </div>
                    <PlayPillButton
                      label={`Reproduzir ${item.title}`}
                      onClick={() => handleShortcutActivate(item)}
                    />
                  </div>
                ))}
              </div>
            </section>

            {showFeatured && spotlightTrack && (
              <section>
                <article className="flex flex-col items-start gap-4 rounded-2xl border border-white/10 bg-gradient-to-r from-[#111827] via-[#131C2E] to-cyan-950/30 p-4 sm:flex-row sm:items-center md:p-5">
                  {spotlightTrack.albumCoverUrl ? (
                    <img
                      src={spotlightTrack.albumCoverUrl}
                      alt={spotlightTrack.name}
                      className="h-44 w-full shrink-0 rounded-xl object-cover shadow-2xl sm:h-36 sm:w-36"
                    />
                  ) : (
                    <div className="h-44 w-full shrink-0 rounded-xl bg-[#0B0F19] shadow-2xl sm:h-36 sm:w-36" />
                  )}

                  <div className="flex min-w-0 flex-1 flex-col items-start gap-3 text-left">
                    <span className="rounded-full bg-cyan-400/15 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.14em] text-cyan-300">
                      {featuredRelease?.badgeReason ?? 'Lançamento em destaque'}
                    </span>
                    <h3 className="text-2xl font-bold text-[#F8FAFC] sm:text-3xl">
                      {spotlightTrack.name}
                    </h3>
                    <p className="text-sm text-[#94A3B8]">
                      {spotlightTrack.artists.map((artist, index) => (
                        <span key={`${artist.id}-${artist.name}`}>
                          {index > 0 && ', '}
                          {artist.id ? (
                            <Link
                              to={`/artist/${artist.id}`}
                              state={{ artistName: artist.name }}
                              className="transition-colors hover:text-cyan-400 hover:underline"
                            >
                              {artist.name}
                            </Link>
                          ) : (
                            artist.name
                          )}
                        </span>
                      ))}
                    </p>

                    <MiniWaveform />

                    <div className="mt-1 flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          void handlePlayTrack(
                            toPlayerTrack(spotlightTrack),
                            [toPlayerTrack(spotlightTrack)],
                          )
                        }
                        className="inline-flex items-center gap-2 rounded-full bg-cyan-400 px-5 py-2.5 text-sm font-bold text-[#0B0F19] shadow-[0_0_18px_rgba(34,211,238,0.35)] transition-transform hover:scale-[1.02]"
                      >
                        <Play
                          className="size-4 translate-x-px"
                          strokeWidth={ICON_STROKE}
                          fill="currentColor"
                        />
                        Play
                      </button>
                      <button
                        type="button"
                        onClick={handleAddSpotlightToPlaylist}
                        aria-label="Adicionar à playlist"
                        title="Adicionar à playlist"
                        className="inline-flex size-11 items-center justify-center rounded-full border border-white/15 bg-white/5 text-[#F8FAFC] transition-colors hover:border-cyan-400/40 hover:text-cyan-300"
                      >
                        <Plus className="size-5" strokeWidth={ICON_STROKE} />
                      </button>
                    </div>
                  </div>
                </article>
              </section>
            )}

            {showMix && (
              <section>
                <div className="mb-3 flex items-end justify-between gap-4">
                  <h3 className="text-xl font-bold text-[#F8FAFC]">
                    {activeGenre
                      ? `Recomendados · ${activeGenre}`
                      : mixesTitle}
                  </h3>
                </div>
                <div className="no-scrollbar -mx-4 flex snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto px-4 pt-1 pb-3 md:mx-0 md:grid md:grid-cols-4 md:gap-4 md:overflow-visible md:px-0 md:py-0 md:max-lg:grid-cols-3 lg:grid-cols-5">
                  {filteredMixes.slice(0, 5).map((mix, index) => {
                    const badge = MIX_BADGES[index] ?? MIX_BADGES[0]
                    return (
                      <button
                        key={`mix-${mix.id}`}
                        type="button"
                        onClick={() => handlePlayMix(mix)}
                        className="group min-w-[260px] shrink-0 snap-start text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 sm:min-w-[290px] md:min-w-0"
                      >
                        <div className="relative mb-3 h-28 w-full overflow-hidden rounded-xl bg-[#111827] sm:h-32 md:aspect-square md:h-auto">
                          {mix.imageUrl ? (
                            <img
                              src={mix.imageUrl}
                              alt={mix.name}
                              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                            />
                          ) : (
                            <div className="h-full w-full bg-[#111827]" />
                          )}
                          <span
                            className={`absolute bottom-2 left-2 rounded-md px-2 py-1 text-[10px] font-black tracking-wide ${badge.className} ${badge.glow}`}
                          >
                            {badge.label}
                          </span>
                          <span className="absolute bottom-2 right-2 flex size-10 translate-y-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-100 shadow-[0_0_15px_rgba(34,211,238,0.5)] transition-all sm:translate-y-1 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100">
                            <Play
                              className="size-4 translate-x-px"
                              strokeWidth={ICON_STROKE}
                              fill="currentColor"
                            />
                          </span>
                        </div>
                        <h4 className="truncate text-sm font-semibold text-[#F8FAFC]">
                          {mix.name}
                        </h4>
                        <p className="mt-1 truncate text-xs text-[#94A3B8]">
                          {mix.description || 'Mix personalizado Azuri'}
                        </p>
                      </button>
                    )
                  })}
                </div>
              </section>
            )}

            {showGenreShelves &&
              filteredShelves.map((shelf) => (
                <section key={shelf.id}>
                  <h3 className="mb-3 text-xl font-bold text-[#F8FAFC]">
                    {shelf.title}
                  </h3>
                  <div className={SHELF_GRID_CLASS}>
                    {shelf.tracks.slice(0, 8).map((track) => {
                      const playerTrack = toPlayerTrack(track)
                      const queue = shelf.tracks.map(toPlayerTrack)
                      return (
                        <div
                          key={`${shelf.id}-${track.id}`}
                          className={`${SHELF_CARD_CLASS} relative`}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void handlePlayTrack(playerTrack, queue)
                            }
                            className="w-full text-left"
                          >
                            <div className={SHELF_COVER_CLASS}>
                              {track.albumCoverUrl ? (
                                <img
                                  src={track.albumCoverUrl}
                                  alt={track.name}
                                  className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                />
                              ) : (
                                <div className="h-full w-full bg-[#111827]" />
                              )}
                              <span className="absolute bottom-1.5 left-1.5 max-w-[85%] truncate rounded-md bg-cyan-400/90 px-2 py-0.5 text-[10px] font-bold text-[#0B0F19] md:bottom-2 md:left-2 md:max-w-none">
                                {shelf.genre}
                              </span>
                              <span className="absolute bottom-2 right-2 flex size-10 translate-y-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-100 shadow-[0_0_15px_rgba(34,211,238,0.5)] transition-all sm:translate-y-1 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100">
                                <Play
                                  className="size-4 translate-x-px"
                                  strokeWidth={ICON_STROKE}
                                  fill="currentColor"
                                />
                              </span>
                            </div>
                            <h4 className={SHELF_TITLE_CLASS}>{track.name}</h4>
                            <p className={SHELF_SUBTITLE_CLASS}>
                              {track.artistName}
                            </p>
                          </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation()
                              setPlaylistTrack(playerTrack)
                            }}
                            aria-label={`Adicionar ${track.name} à playlist`}
                            className="absolute top-2 right-2 z-10 flex size-8 items-center justify-center rounded-full border border-white/15 bg-[#0B0F19]/85 text-[#F8FAFC] opacity-100 shadow-lg backdrop-blur-sm transition-opacity hover:border-cyan-400/50 hover:text-cyan-300 sm:opacity-0 sm:group-hover:opacity-100"
                          >
                            <Plus className="size-4" strokeWidth={ICON_STROKE} />
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </section>
              ))}

            {showBecauseYouListened &&
              resolvedBecauseShelves.map((shelf) => (
                <section key={`because-shelf-${shelf.seedArtistName}`}>
                  <h3 className="mb-3 text-xl font-bold text-[#F8FAFC]">
                    {shelf.title ??
                      `Porque você ouviu ${shelf.seedArtistName}`}
                  </h3>
                  <div className={SHELF_GRID_CLASS}>
                    {shelf.tracks.slice(0, 8).map((track) => {
                      const playerTrack = toPlayerTrack(track)
                      const queue = shelf.tracks.map(toPlayerTrack)
                      return (
                        <div
                          key={`because-${shelf.seedArtistName}-${track.id}`}
                          className={`${SHELF_CARD_CLASS} relative`}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void handlePlayTrack(playerTrack, queue)
                            }
                            className="w-full text-left"
                          >
                            <div className={SHELF_COVER_CLASS}>
                              {track.albumCoverUrl ? (
                                <img
                                  src={track.albumCoverUrl}
                                  alt={track.name}
                                  className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                />
                              ) : (
                                <div className="h-full w-full bg-[#111827]" />
                              )}
                              <span className="absolute bottom-2 right-2 flex size-10 translate-y-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-100 shadow-[0_0_15px_rgba(34,211,238,0.5)] transition-all sm:translate-y-1 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100">
                                <Play
                                  className="size-4 translate-x-px"
                                  strokeWidth={ICON_STROKE}
                                  fill="currentColor"
                                />
                              </span>
                            </div>
                            <h4 className={SHELF_TITLE_CLASS}>{track.name}</h4>
                            <p className={SHELF_SUBTITLE_CLASS}>
                              {track.artistName}
                            </p>
                          </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation()
                              setPlaylistTrack(playerTrack)
                            }}
                            aria-label={`Adicionar ${track.name} à playlist`}
                            className="absolute top-2 right-2 z-10 flex size-8 items-center justify-center rounded-full border border-white/15 bg-[#0B0F19]/85 text-[#F8FAFC] opacity-100 shadow-lg backdrop-blur-sm transition-opacity hover:border-cyan-400/50 hover:text-cyan-300 sm:opacity-0 sm:group-hover:opacity-100"
                          >
                            <Plus className="size-4" strokeWidth={ICON_STROKE} />
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </section>
              ))}

            {showCommunity && communityShelf && (
              <section>
                <div className="mb-3">
                  <h3 className="text-xl font-bold text-[#F8FAFC]">
                    {communityShelf.title}
                  </h3>
                  <p className="mt-0.5 text-xs text-[#94A3B8] sm:text-sm">
                    {communityShelf.subtitle}
                  </p>
                </div>
                <div className={SHELF_GRID_CLASS}>
                  {communityPicks.map((pick) => (
                    <button
                      key={`community-${pick.track.id}`}
                      type="button"
                      title={pick.reason}
                      onClick={() =>
                        void handlePlayTrack(
                          pick.track,
                          communityPicks.map((item) => item.track),
                        )
                      }
                      className={SHELF_CARD_CLASS}
                    >
                      <div className={SHELF_COVER_CLASS}>
                        <PlaylistCover
                          coverUrl={pick.coverUrl}
                          alt={pick.releaseTitle}
                          className="h-full w-full transition-transform duration-300 group-hover:scale-105"
                        />
                        <span className="absolute bottom-1.5 left-1.5 max-w-[85%] truncate rounded-md bg-cyan-400/90 px-2 py-0.5 text-[10px] font-bold text-[#0B0F19] md:bottom-2 md:left-2 md:max-w-none">
                          {pick.genre || 'Azuri Studio'}
                        </span>
                        <span className="absolute bottom-2 right-2 flex size-10 translate-y-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-100 shadow-[0_0_15px_rgba(34,211,238,0.5)] transition-all sm:translate-y-1 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100">
                          <Play
                            className="size-4 translate-x-px"
                            strokeWidth={ICON_STROKE}
                            fill="currentColor"
                          />
                        </span>
                      </div>
                      <h4 className={SHELF_TITLE_CLASS}>{pick.track.name}</h4>
                      <p className={SHELF_SUBTITLE_CLASS}>@{pick.artistNick}</p>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {showRecent && hybridRecent.length > 0 && (
              <section>
                <h3 className="mb-3 text-xl font-bold text-[#F8FAFC]">
                  Recém reproduzido
                </h3>
                <div className={SHELF_GRID_CLASS}>
                  {hybridRecent
                    .filter((item) => {
                      if (activeFilter === 'musicas') return item.kind === 'track'
                      if (activeFilter === 'artistas') return item.kind === 'artist'
                      return true
                    })
                    .map((item) =>
                      item.kind === 'artist' ? (
                        <button
                          key={`recent-artist-${item.id}`}
                          type="button"
                          onClick={() => {
                            pushRecentPlay({
                              kind: 'artist',
                              id: item.id,
                              name: item.name,
                              imageUrl: item.imageUrl,
                            })
                            navigate(`/artist/${item.id}`, {
                              state: { artistName: item.name },
                            })
                          }}
                          className={SHELF_CARD_CLASS}
                        >
                          <div className="relative mx-auto mb-2 aspect-square w-full max-w-[9rem] md:mb-3">
                            {item.imageUrl ? (
                              <img
                                src={item.imageUrl}
                                alt={item.name}
                                className="h-full w-full rounded-full object-cover shadow-lg transition-transform group-hover:scale-105"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center rounded-full bg-[#111827]">
                                <User
                                  className="size-10 text-[#94A3B8]"
                                  strokeWidth={ICON_STROKE}
                                />
                              </div>
                            )}
                          </div>
                          <h4 className={`${SHELF_TITLE_CLASS} text-center`}>
                            {item.name}
                          </h4>
                          <p className="mt-0.5 text-center text-[11px] text-[#94A3B8] sm:text-xs">
                            Artista
                          </p>
                        </button>
                      ) : (
                        <button
                          key={`recent-track-${item.id}`}
                          type="button"
                          onClick={() => void handlePlayTrack(item.track, [item.track])}
                          className={SHELF_CARD_CLASS}
                        >
                          <div className={SHELF_COVER_CLASS}>
                            {item.imageUrl ? (
                              <img
                                src={item.imageUrl}
                                alt={item.name}
                                className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                              />
                            ) : (
                              <div className="h-full w-full bg-[#111827]" />
                            )}
                            <span className="absolute bottom-2 right-2 flex size-10 translate-y-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-100 shadow-[0_0_15px_rgba(34,211,238,0.5)] transition-all sm:translate-y-1 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100">
                              <Play
                                className="size-4 translate-x-px"
                                strokeWidth={ICON_STROKE}
                                fill="currentColor"
                              />
                            </span>
                          </div>
                          <h4 className={SHELF_TITLE_CLASS}>
                            {item.name}
                          </h4>
                          <p className={SHELF_SUBTITLE_CLASS}>
                            {item.subtitle}
                          </p>
                        </button>
                      ),
                    )}
                </div>
              </section>
            )}

          </>
        )}

        <RightSidebar
          variant="stack"
          artists={suggestedArtists}
          newTracks={newTracks.slice(0, 6)}
          onRefreshArtists={onRefreshArtists}
        />
      </div>

      {playlistTrack && (
        <AddToPlaylistModal
          open
          track={playlistTrack}
          onClose={() => setPlaylistTrack(null)}
        />
      )}
    </div>
  )
}

function personalizedToShortcutItem(
  item: PersonalizedShortcut,
): ShortcutItem {
  return {
    id: item.id,
    title: item.title,
    imageUrl: item.coverUrl,
    kind: item.type,
    href: item.href,
    track: item.track,
    artistName: item.type === 'track' ? item.subtitle : undefined,
    subtitle: item.subtitle,
  }
}

function mapPersonalizedToShortcutItems({
  personalized,
  libraryPlaylists,
  artists,
  recentPlays,
  activeFilter,
  catalogSeeds,
}: {
  personalized: PersonalizedShortcut[]
  libraryPlaylists: UserPlaylist[]
  artists: SuggestedArtist[]
  recentPlays: RecentPlayItem[]
  activeFilter: HomeFilter
  catalogSeeds: CatalogShortcutSeed[]
}): ShortcutItem[] {
  const items: ShortcutItem[] = []
  const seen = new Set<string>()

  const pushUnique = (item: ShortcutItem) => {
    if (items.length >= 6) return
    const key = `${item.kind}:${item.id}`
    if (seen.has(key)) return
    seen.add(key)
    items.push(item)
  }

  if (activeFilter === 'artistas') {
    for (const play of recentPlays) {
      if (play.kind !== 'artist') continue
      pushUnique({
        id: play.id,
        title: play.name,
        imageUrl: play.imageUrl,
        kind: 'artist',
        href: `/artist/${play.id}`,
        subtitle: 'Artista',
      })
    }
    for (const artist of artists) {
      pushUnique({
        id: artist.id,
        title: artist.name,
        imageUrl: artist.imageUrl,
        kind: 'artist',
        href: `/artist/${artist.id}`,
        subtitle: artist.genreTag || 'Artista',
      })
    }
  } else {
    const filteredPersonalized =
      activeFilter === 'musicas'
        ? personalized.filter((item) => item.type === 'track')
        : activeFilter === 'playlists'
          ? personalized.filter((item) => item.type === 'playlist')
          : personalized

    for (const item of filteredPersonalized) {
      pushUnique(personalizedToShortcutItem(item))
    }

    if (activeFilter === 'playlists' && items.length < 6) {
      for (const playlist of libraryPlaylists) {
        pushUnique({
          id: playlist.id,
          title: playlist.name,
          imageUrl: playlist.coverUrl,
          kind: 'playlist',
          href: `/playlist/${playlist.id}`,
          subtitle: 'Playlist',
        })
      }
    }

    if (items.length < 6) {
      for (const seed of catalogSeeds) {
        if (activeFilter === 'musicas' && seed.type !== 'track') continue
        if (activeFilter === 'playlists') {
          // Só playlists reais da conta (com href /playlist/...)
          if (
            seed.type !== 'playlist' ||
            !seed.href?.startsWith('/playlist/')
          ) {
            continue
          }
        }
        // Mixes dinâmicos do catálogo não contam como playlist da conta
        if (
          seed.type === 'playlist' &&
          !seed.href?.startsWith('/playlist/')
        ) {
          continue
        }
        pushUnique(personalizedToShortcutItem(seed))
      }
    }
  }

  while (items.length < 6) {
    items.push({
      id: `placeholder-${items.length}`,
      title: 'Explorar Azuri',
      imageUrl: '',
      kind: 'playlist',
      href: '/search',
      subtitle: 'Descubra novas faixas',
    })
  }

  return items.slice(0, 6)
}

type HybridRecentItem =
  | {
      kind: 'track'
      id: string
      name: string
      imageUrl: string
      subtitle: string
      track: PlayerTrack
    }
  | {
      kind: 'artist'
      id: string
      name: string
      imageUrl: string
    }

function buildHybridRecent({
  recentPlays,
  recentTracks,
  artists,
}: {
  recentPlays: RecentPlayItem[]
  recentTracks: SpotifyTrack[]
  artists: SuggestedArtist[]
}): HybridRecentItem[] {
  const items: HybridRecentItem[] = []
  const seen = new Set<string>()

  for (const play of recentPlays) {
    const key = `${play.kind}-${play.id}`
    if (seen.has(key)) continue
    seen.add(key)

    if (play.kind === 'track') {
      items.push({
        kind: 'track',
        id: play.id,
        name: play.name,
        imageUrl: play.imageUrl,
        subtitle: play.artists.map((a) => a.name).join(', ') || 'Faixa',
        track: {
          id: play.id,
          name: play.name,
          artists: play.artists,
          album: play.album,
          duration_ms: play.duration_ms,
          audioUrl: play.audioUrl,
        },
      })
    } else {
      items.push({
        kind: 'artist',
        id: play.id,
        name: play.name,
        imageUrl: play.imageUrl,
      })
    }
  }

  // Intercala faixas e artistas do catálogo para manter o layout híbrido
  const max = 10
  let trackIndex = 0
  let artistIndex = 0
  while (items.length < max && (trackIndex < recentTracks.length || artistIndex < artists.length)) {
    if (trackIndex < recentTracks.length) {
      const track = recentTracks[trackIndex++]
      const key = `track-${track.id}`
      if (!seen.has(key)) {
        seen.add(key)
        items.push({
          kind: 'track',
          id: track.id,
          name: track.name,
          imageUrl: track.albumCoverUrl,
          subtitle: track.artistName,
          track: toPlayerTrack(track),
        })
      }
    }

    if (items.length >= max) break

    if (artistIndex < artists.length) {
      const artist = artists[artistIndex++]
      const key = `artist-${artist.id}`
      if (!seen.has(key)) {
        seen.add(key)
        items.push({
          kind: 'artist',
          id: artist.id,
          name: artist.name,
          imageUrl: artist.imageUrl,
        })
      }
    }
  }

  return items
}
