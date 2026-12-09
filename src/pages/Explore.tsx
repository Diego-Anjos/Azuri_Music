import {
  Compass,
  Flame,
  Globe2,
  Headphones,
  Loader2,
  Search as SearchIcon,
  Sparkles,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AuthModal, type AuthMode, type InfoModalKey } from '../components/AuthModal'
import { CoverImage } from '../components/CoverImage'
import {
  GlobalTrackRow,
  StudioReleaseCard,
  TrendingTrackRow,
} from '../components/explore/ExploreCards'
import {
  GuestConversionModal,
  type GuestGate,
  type GuestGateReason,
} from '../components/explore/GuestConversionModal'
import { GuestPlanComparison } from '../components/explore/GuestPlanComparison'
import { GuestPreviewPlayer } from '../components/explore/GuestPreviewPlayer'
import { LandingFooter } from '../components/landing/LandingFooter'
import { LandingHeader, type LandingNavTarget } from '../components/landing/LandingHeader'
import { useAuth } from '../contexts/AuthContext'
import { useExploreCatalog } from '../hooks/useExploreCatalog'
import { useExploreSearch, type ExploreSearchState } from '../hooks/useExploreSearch'
import {
  IDLE_PREVIEW_STATE,
  useGuestPreview,
  type TrackPreviewState,
} from '../hooks/useGuestPreview'
import {
  GENRE_FILTERS,
  matchesGenreFilter,
  type ExploreRelease,
  type ExploreTrack,
  type GenreFilterId,
} from '../services/exploreCatalog'
import { InfoModal } from './Landing'

const TRENDING_LIMIT = 10
const NEW_RELEASES_LIMIT = 10
const RESULTS_ANCHOR = 'explore-resultados'

export function Explore() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const {
    authModalOpen,
    authModalMode,
    openAuthModal,
    setAuthModalOpen,
    setAuthModalMode,
    isAuthenticated,
  } = useAuth()
  const { tracks, releases, isLoading } = useExploreCatalog()

  const searchQuery = searchParams.get('q') ?? ''
  const search = useExploreSearch(searchQuery)
  const [genre, setGenre] = useState<GenreFilterId>('all')
  const [gate, setGate] = useState<GuestGate | null>(null)
  const [activeInfoModal, setActiveInfoModal] = useState<InfoModalKey | null>(null)

  const handleLimitReached = useCallback((track: ExploreTrack) => {
    setGate({ reason: 'preview-ended', track })
  }, [])
  const preview = useGuestPreview({ onLimitReached: handleLimitReached })
  const { pause: pausePreview } = preview

  useEffect(() => {
    if (authModalOpen) pausePreview()
  }, [authModalOpen, pausePreview])

  const setSearchQuery = useCallback(
    (value: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (value) next.set('q', value)
          else next.delete('q')
          return next
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )

  const filteredTracks = useMemo(
    () => tracks.filter((track) => matchesGenreFilter(track, genre)),
    [tracks, genre],
  )

  const newReleases = useMemo(
    () =>
      releases
        .filter((release) => matchesGenreFilter(release, genre))
        .slice(0, NEW_RELEASES_LIMIT),
    [releases, genre],
  )

  const studioResults = useMemo(
    () => search.studio.filter((track) => matchesGenreFilter(track, genre)),
    [search.studio, genre],
  )

  const trending = useMemo(() => {
    const listedStudioReleaseIds = new Set(
      newReleases.filter((release) => release.isStudio).map((release) => release.id),
    )
    return filteredTracks
      .filter((track) => !(track.isStudio && listedStudioReleaseIds.has(track.releaseId)))
      .sort((a, b) => b.plays - a.plays)
      .slice(0, TRENDING_LIMIT)
  }, [filteredTracks, newReleases])

  const genreStats = useMemo(
    () =>
      GENRE_FILTERS.filter((filter) => filter.id !== 'all').map((filter) => {
        const genreTracks = tracks.filter((track) => matchesGenreFilter(track, filter.id))
        return { filter, count: genreTracks.length, cover: genreTracks[0]?.coverUrl }
      }),
    [tracks],
  )

  const hasActiveFilters = genre !== 'all'

  const openGate = useCallback(
    (reason: GuestGateReason, track?: ExploreTrack | null, artistNick?: string) => {
      setGate({ reason, track: track ?? null, artistNick })
    },
    [],
  )
  const closeGate = useCallback(() => setGate(null), [])

  function goToAuth(mode: AuthMode) {
    setGate(null)
    pausePreview()
    openAuthModal(mode)
  }

  function handleSeek(seconds: number) {
    if (!preview.seek(seconds)) openGate('seek', preview.track)
  }

  function trackState(track: ExploreTrack): TrackPreviewState {
    if (preview.track?.id !== track.id) return IDLE_PREVIEW_STATE
    return {
      isCurrent: true,
      isPlaying: preview.isPlaying,
      isLoading: preview.status === 'loading',
      isEnded: preview.status === 'limit',
      isError: preview.status === 'error',
    }
  }

  function releaseState(release: ExploreRelease): TrackPreviewState {
    const current = preview.track
    if (!current || current.releaseId !== release.id) return IDLE_PREVIEW_STATE
    return trackState(current)
  }

  function playRelease(release: ExploreRelease) {
    const current = preview.track
    if (current && current.releaseId === release.id) {
      preview.toggle()
      return
    }
    const first = release.tracks[0]
    if (first) preview.playTrack(first)
  }

  function scrollToResults() {
    document.getElementById(RESULTS_ANCHOR)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function handleHeaderSearch(event: FormEvent) {
    event.preventDefault()
    scrollToResults()
  }

  function handleNavigate(target: LandingNavTarget) {
    if (target === 'explorar') {
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    navigate('/', { state: { scrollTo: target } })
  }

  function selectGenre(id: GenreFilterId) {
    setGenre(id)
    scrollToResults()
  }

  function clearFilters() {
    setGenre('all')
    setSearchQuery('')
  }

  return (
    <div
      className={`min-h-dvh w-full max-w-full overflow-x-hidden bg-[#080B12] text-[#F8FAFC] supports-[overflow:clip]:overflow-x-clip ${
        preview.track ? 'pb-36 md:pb-24' : ''
      }`}
    >
      <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(34,211,238,0.08),_transparent_55%)]" />

      <LandingHeader
        activeNav="explorar"
        onNavigate={handleNavigate}
        searchValue={searchQuery}
        onSearchChange={setSearchQuery}
        onSearchSubmit={handleHeaderSearch}
        onLogin={() => goToAuth('login')}
        onSignup={() => goToAuth('signup')}
        onUpload={() => goToAuth('signup')}
        isAuthenticated={isAuthenticated}
      />

      <main className="relative w-full min-w-0 max-w-full">
        {/* Banner Modo Visitante */}
        <div className="mx-auto w-full max-w-7xl px-4 pt-5 sm:px-6 lg:px-8">
          <div className="relative flex flex-col gap-3 overflow-hidden rounded-2xl border border-cyan-400/25 bg-gradient-to-r from-cyan-500/[0.10] via-[#0D1322] to-[#0B0F19] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div className="pointer-events-none absolute inset-y-0 left-0 w-px bg-gradient-to-b from-transparent via-cyan-400/70 to-transparent" />
            <div className="flex min-w-0 items-start gap-3 sm:items-center">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-400/10 text-[#00E5FF]">
                <Headphones className="h-4 w-4" strokeWidth={1.75} />
              </span>
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-[#00E5FF]">
                  Modo Visitante · Prévias de 30s
                </p>
                <p className="mt-0.5 text-sm text-[#94A3B8]">
                  Crie uma conta gratuita para ouvir músicas inteiras, acompanhar letras ao vivo e
                  salvar playlists.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => goToAuth('signup')}
              className="shrink-0 self-start whitespace-nowrap rounded-full bg-[#00E5FF] px-4 py-2 text-xs font-bold text-[#0B0F19] transition-colors hover:bg-cyan-300 sm:self-auto sm:text-sm"
            >
              Criar conta grátis
            </button>
          </div>
        </div>

        {/* Título + busca + filtros */}
        <section className="mx-auto w-full max-w-7xl px-4 pt-8 sm:px-6 sm:pt-10 lg:px-8">
          <div className="flex flex-col gap-1">
            <p className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.25em] text-[#00E5FF]">
              <Compass className="h-3.5 w-3.5" strokeWidth={2} />
              Descoberta pública
            </p>
            <h1 className="text-3xl font-black tracking-tight sm:text-5xl">Explorar</h1>
            <p className="max-w-xl text-sm text-[#94A3B8] sm:text-base">
              Lançamentos reais da cena independente no Azuri Studio. Dê o play — sem cadastro.
            </p>
          </div>

          <div className="mt-6 flex flex-col gap-4">
            <label className="flex w-full items-center gap-2.5 rounded-xl border border-white/10 bg-white/5 px-3.5 py-3 text-sm transition-colors focus-within:border-cyan-400/60 sm:max-w-lg">
              <SearchIcon className="h-4 w-4 shrink-0 text-[#94A3B8]" strokeWidth={1.75} />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar por título ou @nick do artista"
                aria-label="Buscar por título ou @nick do artista"
                className="w-full min-w-0 bg-transparent text-[#F8FAFC] outline-none placeholder:text-[#94A3B8]/70"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Limpar busca"
                  className="shrink-0 rounded-full p-0.5 text-[#94A3B8] hover:text-white"
                >
                  <X className="h-4 w-4" strokeWidth={1.75} />
                </button>
              )}
            </label>

            <div
              role="tablist"
              aria-label="Filtrar por gênero"
              className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0"
            >
              {GENRE_FILTERS.map((filter) => {
                const active = genre === filter.id
                return (
                  <button
                    key={filter.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setGenre(filter.id)}
                    className={`shrink-0 whitespace-nowrap rounded-full border px-4 py-1.5 text-sm font-medium transition-all ${
                      active
                        ? 'border-[#00E5FF] bg-[#00E5FF] text-[#0B0F19] shadow-[0_0_16px_rgba(0,229,255,0.4)]'
                        : 'border-white/10 bg-white/[0.03] text-[#94A3B8] hover:border-cyan-400/40 hover:text-[#F8FAFC]'
                    }`}
                  >
                    {filter.label}
                  </button>
                )
              })}
            </div>
          </div>
        </section>

        <div id={RESULTS_ANCHOR} className="scroll-mt-24" />

        {search.isActive ? (
          <SearchResults
            search={search}
            studioResults={studioResults}
            trackState={trackState}
            onPlay={(track) => preview.playTrack(track)}
            onGate={openGate}
            onClear={clearFilters}
          />
        ) : isLoading ? (
          <ExploreSkeleton />
        ) : filteredTracks.length === 0 && newReleases.length === 0 ? (
          <section className="mx-auto w-full max-w-7xl px-4 py-16 text-center sm:px-6 lg:px-8">
            <p className="text-lg font-semibold">Nada encontrado por aqui.</p>
            <p className="mt-1 text-sm text-[#94A3B8]">
              Tente outro título, outro @nick ou um estilo diferente.
            </p>
            <button
              type="button"
              onClick={clearFilters}
              className="mt-5 rounded-full border border-cyan-400/40 px-5 py-2 text-sm font-medium text-[#00E5FF] hover:bg-cyan-400/10"
            >
              Limpar filtros
            </button>
          </section>
        ) : (
          <>
            {hasActiveFilters && (
              <div className="mx-auto mt-6 flex w-full max-w-7xl items-center justify-between gap-3 px-4 text-sm text-[#94A3B8] sm:px-6 lg:px-8">
                <span>
                  {filteredTracks.length} {filteredTracks.length === 1 ? 'faixa' : 'faixas'}{' '}
                  encontradas
                </span>
                <button type="button" onClick={clearFilters} className="text-[#00E5FF] hover:underline">
                  Limpar filtros
                </button>
              </div>
            )}

            {trending.length > 0 && (
              <section className="mx-auto w-full min-w-0 max-w-7xl px-4 pt-10 sm:px-6 lg:px-8">
                <SectionHeading icon={Flame} title="Em Alta Agora" subtitle="As faixas mais ouvidas da semana" />
                <ol className="mt-5 grid w-full min-w-0 grid-cols-1 gap-2 lg:grid-cols-2 lg:gap-3">
                  {trending.map((track, index) => (
                    <TrendingTrackRow
                      key={track.id}
                      track={track}
                      rank={index + 1}
                      state={trackState(track)}
                      onPlay={() => preview.playTrack(track)}
                      onGate={(reason) => openGate(reason, track, track.artistNick)}
                    />
                  ))}
                </ol>
              </section>
            )}

            {newReleases.length > 0 && (
              <section className="mx-auto w-full min-w-0 max-w-7xl px-4 pt-14 sm:px-6 lg:px-8">
                <SectionHeading
                  icon={Sparkles}
                  title="Novos Lançamentos no Azuri Studio"
                  subtitle="Publicados agora pela comunidade de criadores"
                />
                <div className="mt-5 grid w-full min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 xl:grid-cols-5">
                  {newReleases.map((release) => (
                    <StudioReleaseCard
                      key={release.id}
                      release={release}
                      state={releaseState(release)}
                      onPlay={() => playRelease(release)}
                      onFollow={() => openGate('follow', release.tracks[0], release.artistNick)}
                    />
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        <section className="mx-auto w-full max-w-7xl px-4 pt-14 sm:px-6 lg:px-8">
          <SectionHeading icon={Compass} title="Explorar por Estilo" subtitle="Escolha uma vibe e dê o play" />
          <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-6">
            {genreStats.map(({ filter, count, cover }) => {
              const active = genre === filter.id
              return (
                <button
                  key={filter.id}
                  type="button"
                  onClick={() => selectGenre(filter.id)}
                  className={`group relative h-24 overflow-hidden rounded-2xl border bg-[#111827] p-3 text-left transition-all sm:h-28 ${
                    active
                      ? 'border-[#00E5FF] shadow-[0_0_24px_rgba(0,229,255,0.3)]'
                      : 'border-white/5 hover:border-cyan-400/40'
                  }`}
                >
                  <div className={`absolute inset-0 bg-gradient-to-br ${filter.gradient}`} />
                  {cover && (
                    <CoverImage
                      src={cover}
                      alt=""
                      className="absolute -bottom-3 -right-3 h-16 w-16 rotate-[18deg] rounded-lg opacity-80 shadow-xl transition-transform duration-300 group-hover:rotate-[10deg] group-hover:scale-110 sm:h-20 sm:w-20"
                    />
                  )}
                  <span className="relative block text-sm font-bold sm:text-base">{filter.label}</span>
                  <span className="relative mt-0.5 block text-[11px] text-[#94A3B8]">
                    {count} {count === 1 ? 'faixa' : 'faixas'}
                  </span>
                </button>
              )
            })}
          </div>
        </section>

        <GuestPlanComparison onSignup={() => goToAuth('signup')} />
      </main>

      <LandingFooter onOpenInfo={setActiveInfoModal} />

      <GuestPreviewPlayer
        preview={preview}
        onSeek={handleSeek}
        onGate={(reason) => openGate(reason, preview.track, preview.track?.artistNick)}
      />

      <GuestConversionModal
        gate={gate}
        onClose={closeGate}
        onSignup={() => goToAuth('signup')}
        onLogin={() => goToAuth('login')}
      />

      <AuthModal
        mode={authModalMode}
        onModeChange={setAuthModalMode}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={() => {
          setAuthModalOpen(false)
          navigate('/home')
        }}
        onOpenInfo={(key) => setActiveInfoModal(key)}
        isOpen={authModalOpen}
      />

      {activeInfoModal && (
        <InfoModal
          modalKey={activeInfoModal}
          onClose={() => setActiveInfoModal(null)}
          onStudioCta={() => {
            setActiveInfoModal(null)
            goToAuth('signup')
          }}
        />
      )}
    </div>
  )
}

function SectionHeading({
  icon: Icon,
  title,
  subtitle,
}: {
  icon: typeof Flame
  title: string
  subtitle: string
}) {
  return (
    <div className="flex w-full min-w-0 items-end gap-3">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-[#00E5FF]">
        <Icon className="h-4 w-4" strokeWidth={1.75} />
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="min-w-0 break-words text-xl font-bold tracking-tight sm:text-2xl">{title}</h2>
        <p className="min-w-0 break-words text-xs text-[#94A3B8] sm:text-sm">{subtitle}</p>
      </div>
    </div>
  )
}

function SearchResults({
  search,
  studioResults,
  trackState,
  onPlay,
  onGate,
  onClear,
}: {
  search: ExploreSearchState
  studioResults: ExploreTrack[]
  trackState: (track: ExploreTrack) => TrackPreviewState
  onPlay: (track: ExploreTrack) => void
  onGate: (reason: GuestGateReason, track?: ExploreTrack | null, artistNick?: string) => void
  onClear: () => void
}) {
  const hasResults = studioResults.length > 0 || search.global.length > 0

  return (
    <div className="w-full min-w-0">
      <div
        className="mx-auto mt-6 flex w-full min-w-0 max-w-7xl items-center justify-between gap-3 px-4 text-sm text-[#94A3B8] sm:px-6 lg:px-8"
        aria-live="polite"
      >
        <span className="flex min-w-0 items-center gap-2">
          {search.isLoading ? (
            <>
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#00E5FF]" strokeWidth={2} />
              <span className="truncate">Buscando “{search.query}”…</span>
            </>
          ) : (
            <span className="truncate">
              Resultados para <span className="text-[#F8FAFC]">“{search.query}”</span>
            </span>
          )}
        </span>
        <button type="button" onClick={onClear} className="shrink-0 text-[#00E5FF] hover:underline">
          Limpar busca
        </button>
      </div>

      {studioResults.length > 0 && (
        <section className="mx-auto w-full min-w-0 max-w-7xl px-4 pt-8 sm:px-6 lg:px-8">
          <SectionHeading
            icon={Sparkles}
            title="Resultados no Azuri Studio"
            subtitle="Criadores independentes publicados no Azuri"
          />
          <ol className="mt-5 grid w-full min-w-0 grid-cols-1 gap-2 lg:grid-cols-2 lg:gap-3">
            {studioResults.map((track) => (
              <TrendingTrackRow
                key={track.id}
                track={track}
                state={trackState(track)}
                onPlay={() => onPlay(track)}
                onGate={(reason) => onGate(reason, track, track.artistNick)}
              />
            ))}
          </ol>
        </section>
      )}

      {search.global.length > 0 && (
        <section className="mx-auto w-full min-w-0 max-w-7xl px-4 pt-10 sm:px-6 lg:px-8">
          <SectionHeading
            icon={Globe2}
            title="Catálogo Global (Prévias de 30s)"
            subtitle="Ouça os primeiros 30 segundos de qualquer faixa"
          />
          <ol className="mt-5 grid w-full min-w-0 grid-cols-1 gap-2 lg:grid-cols-2 lg:gap-3">
            {search.global.map((track) => (
              <GlobalTrackRow
                key={track.id}
                track={track}
                state={trackState(track)}
                onPlay={() => onPlay(track)}
              />
            ))}
          </ol>
        </section>
      )}

      {!hasResults && !search.isLoading && (
        <section className="mx-auto w-full max-w-7xl px-4 py-16 text-center sm:px-6 lg:px-8">
          <p className="text-lg font-semibold">Nada encontrado para “{search.query}”.</p>
          <p className="mt-1 text-sm text-[#94A3B8]">
            {search.globalFailed
              ? 'O catálogo global está indisponível agora. Tente novamente em instantes.'
              : 'Tente outro título, artista ou @nick.'}
          </p>
        </section>
      )}

      {!hasResults && search.isLoading && <ExploreSkeleton />}
    </div>
  )
}

function ExploreSkeleton() {
  return (
    <div className="mx-auto w-full max-w-7xl animate-pulse px-4 pt-10 sm:px-6 lg:px-8" aria-busy>
      <div className="h-7 w-48 rounded-lg bg-white/5" />
      <div className="mt-5 grid grid-cols-1 gap-2 lg:grid-cols-2">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="h-16 rounded-2xl bg-white/[0.04]" />
        ))}
      </div>
      <div className="mt-14 h-7 w-72 rounded-lg bg-white/5" />
      <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="aspect-[3/4] rounded-2xl bg-white/[0.04]" />
        ))}
      </div>
    </div>
  )
}
