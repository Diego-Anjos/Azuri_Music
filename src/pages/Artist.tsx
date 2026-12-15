import { ChevronLeft, ChevronRight, Loader2, MapPin, Play } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { showToast } from '../components/AzuriToast'
import { TrackRow } from '../components/TrackRow'
import { prioritizePageNavigation } from '../lib/navigationPriority'
import {
  createPageLoadSignal,
  isAbortError,
  isTimeoutError,
} from '../lib/pageData'
import {
  isFollowingArtist,
  subscribeLibraryUpdates,
  toggleFollowArtist,
} from '../services/libraryStorage'
import {
  getAllArtistTracks,
  getArtistProfile,
  getArtistProfileStaleOrLocal,
  peekArtistProfileCache,
  type ArtistProfile,
  type ArtistProfileTrack,
} from '../services/spotify'
import { usePlayerStore } from '../store/usePlayerStore'

const ICON_STROKE = 1.5
const TRACKS_PER_PAGE = 10

const BEAT_LOADER_BARS = [
  { h: 'h-3', delay: '0ms', duration: '0.75s' },
  { h: 'h-5', delay: '80ms', duration: '0.82s' },
  { h: 'h-8', delay: '140ms', duration: '0.7s' },
  { h: 'h-11', delay: '40ms', duration: '0.9s' },
  { h: 'h-7', delay: '160ms', duration: '0.78s' },
  { h: 'h-5', delay: '100ms', duration: '0.85s' },
  { h: 'h-3', delay: '200ms', duration: '0.72s' },
] as const

type ArtistLocationState = {
  artistName?: string
}

function ArtistBeatLoader() {
  return (
    <div
      className="relative flex min-h-[70vh] w-full flex-col items-center justify-center overflow-hidden bg-gradient-to-b from-[#080f16] via-[#0B0F19] to-[#0d1d28] px-4 py-16"
      role="status"
      aria-live="polite"
      aria-label="Carregando perfil do artista"
    >
      {/* Skeleton glass de fundo — estrutura do perfil */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 mx-auto w-full max-w-[1600px] px-3 opacity-40 sm:px-6 md:px-8"
        aria-hidden
      >
        <div className="relative mt-2 h-56 overflow-hidden rounded-2xl border border-white/5 bg-white/[0.03] md:h-72">
          <div className="absolute inset-0 animate-pulse bg-gradient-to-br from-cyan-500/10 via-transparent to-transparent" />
          <div className="absolute bottom-6 left-6 flex items-end gap-5 md:left-10">
            <div className="h-28 w-28 animate-pulse rounded-full border-2 border-[#00d4ff]/50 bg-white/[0.06] shadow-[0_0_28px_rgba(0,212,255,0.25)] md:h-36 md:w-36" />
            <div className="mb-2 space-y-3">
              <div className="h-3 w-28 animate-pulse rounded-full bg-white/10" />
              <div className="h-7 w-48 animate-pulse rounded-lg bg-white/10 md:w-72" />
              <div className="h-3 w-36 animate-pulse rounded-full bg-white/[0.07]" />
            </div>
          </div>
        </div>
        <div className="mt-8 space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div
              key={i}
              className="flex animate-pulse items-center gap-4 rounded-xl border border-white/5 bg-white/[0.03] px-4 py-3"
              style={{ animationDelay: `${i * 90}ms` }}
            >
              <div className="h-4 w-4 rounded bg-white/10" />
              <div className="h-10 w-10 rounded-md bg-white/[0.06]" />
              <div className="flex-1 space-y-2">
                <div className="h-3 w-2/5 rounded bg-white/10" />
                <div className="h-2.5 w-1/4 rounded bg-white/[0.06]" />
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Equalizador neon central + sonar */}
      <div className="relative z-10 flex flex-col items-center">
        <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
          <div className="azuri-sonar-ring absolute left-1/2 top-1/2 h-40 w-40 -translate-x-1/2 -translate-y-1/2 rounded-full border border-[#00d4ff]/25" />
          <div className="azuri-sonar-ring-delay absolute left-1/2 top-1/2 h-56 w-56 -translate-x-1/2 -translate-y-1/2 rounded-full border border-[#00d4ff]/15" />
          <div className="azuri-aura-breath absolute left-1/2 top-1/2 h-72 w-72 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#00d4ff]/10 blur-2xl" />
        </div>

        <span
          className="azuri-note-float-a pointer-events-none absolute -left-16 top-0 text-2xl text-[#00d4ff]/25"
          aria-hidden
        >
          ♪
        </span>
        <span
          className="azuri-note-float-b pointer-events-none absolute -right-14 top-4 text-xl text-[#00d4ff]/20"
          aria-hidden
        >
          ♫
        </span>

        <div
          className="relative flex h-14 items-end justify-center gap-1.5"
          aria-hidden
        >
          {BEAT_LOADER_BARS.map((bar, i) => (
            <span
              key={i}
              className={`azuri-boot-eq-bar w-2 rounded-full bg-[#00d4ff] ${bar.h}`}
              style={{
                animationDelay: bar.delay,
                animationDuration: bar.duration,
                boxShadow:
                  '0 0 12px rgba(0, 212, 255, 0.75), 0 0 22px rgba(0, 212, 255, 0.35)',
              }}
            />
          ))}
        </div>

        <p className="mt-8 text-sm font-medium tracking-wide text-[#00d4ff]/90">
          Sincronizando batida Azuri…
        </p>
        <p className="mt-1 text-xs text-slate-400/80">Carregando perfil do artista</p>
      </div>
    </div>
  )
}

function isValidHttpsUrl(url: string | null | undefined): url is string {
  return Boolean(url && /^https:\/\//i.test(url.trim()))
}

function getAlbumFallback(artist: ArtistProfile): string | null {
  const albumCover = artist.albums?.[0]?.imageUrl
  return isValidHttpsUrl(albumCover) ? albumCover : null
}

function getAvatarFallback(artist: ArtistProfile): string | null {
  const avatar = artist.images?.[0]?.url
  return isValidHttpsUrl(avatar) ? avatar : null
}

/** Capa de faixa/álbum já em memória quando /api/artist/avatar ou images[] falham. */
function getTrackCoverFallback(
  artist: ArtistProfile,
  tracks: ArtistProfileTrack[],
): string | null {
  for (const track of tracks) {
    const url = track.album?.images?.[0]?.url
    if (isValidHttpsUrl(url)) return url
  }
  for (const track of artist.topTracks ?? []) {
    const url = track.album?.images?.[0]?.url
    if (isValidHttpsUrl(url)) return url
  }
  return null
}

function resolveArtistDisplayAvatar(
  artist: ArtistProfile,
  tracks: ArtistProfileTrack[],
): string | null {
  return (
    getAvatarFallback(artist) ||
    getAlbumFallback(artist) ||
    getTrackCoverFallback(artist, tracks)
  )
}

function resolveInitialBanner(artist: ArtistProfile): {
  src: string | null
  isOfficial: boolean
} {
  if (isValidHttpsUrl(artist.bannerUrl)) {
    return { src: artist.bannerUrl.trim(), isOfficial: true }
  }
  const album = getAlbumFallback(artist)
  if (album) return { src: album, isOfficial: false }
  const avatar = getAvatarFallback(artist)
  if (avatar) return { src: avatar, isOfficial: false }
  return { src: null, isOfficial: false }
}

function buildPageNumbers(totalPages: number, currentPage: number): number[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1)
  }

  const pages = new Set<number>([1, totalPages, currentPage])
  for (let delta = 1; delta <= 2; delta++) {
    if (currentPage - delta > 1) pages.add(currentPage - delta)
    if (currentPage + delta < totalPages) pages.add(currentPage + delta)
  }

  return [...pages].sort((a, b) => a - b)
}

export function Artist() {
  const { id } = useParams<{ id: string }>()
  const location = useLocation()
  const navigate = useNavigate()
  const playTrack = usePlayerStore((state) => state.playTrack)
  // Nome opcional da navegação — lido via ref (não como dependência do efeito)
  // para evitar reload quando o state muda sem mudar o id da rota.
  const tracksSectionRef = useRef<HTMLDivElement | null>(null)
  const artistNameHintRef = useRef<string | undefined>(undefined)
  artistNameHintRef.current =
    (location.state as ArtistLocationState | null)?.artistName || undefined

  const artistNameHint =
    (location.state as ArtistLocationState | null)?.artistName || undefined
  const cachedProfile =
    id ? peekArtistProfileCache(id, artistNameHint) : null

  const [artist, setArtist] = useState<ArtistProfile | null>(cachedProfile)
  const [loading, setLoading] = useState(!cachedProfile)
  const [isFollowing, setIsFollowing] = useState(false)
  const [followersDelta, setFollowersDelta] = useState(0)
  const [allTracks, setAllTracks] = useState<ArtistProfileTrack[]>(
    () => cachedProfile?.topTracks ?? [],
  )
  const [currentPage, setCurrentPage] = useState(1)
  const [showAllTracks, setShowAllTracks] = useState(false)
  const [isLoadingTracks, setIsLoadingTracks] = useState(!cachedProfile)
  const [isBioExpanded, setIsBioExpanded] = useState(false)
  const [bannerSrc, setBannerSrc] = useState<string | null>(() => {
    if (!cachedProfile) return null
    return resolveInitialBanner(cachedProfile).src
  })
  const [isOfficialBanner, setIsOfficialBanner] = useState(() => {
    if (!cachedProfile) return false
    return resolveInitialBanner(cachedProfile).isOfficial
  })

  useEffect(() => {
    if (!id) return
    setIsFollowing(isFollowingArtist(id))
    setFollowersDelta(0)
    return subscribeLibraryUpdates(() => {
      setIsFollowing(isFollowingArtist(id))
    })
  }, [id])

  useEffect(() => {
    if (!id) return
    const artistId = id
    const artistNameHint = artistNameHintRef.current

    // Libera /api/video e prefetch de fila para a nova tela
    prioritizePageNavigation()

    const controller = new AbortController()
    const { signal } = controller

    function applyProfile(data: ArtistProfile) {
      setArtist(data)
      setIsFollowing(isFollowingArtist(artistId))
      const resolved = resolveInitialBanner(data)
      setBannerSrc(resolved.src)
      setIsOfficialBanner(resolved.isOfficial)
      setAllTracks(data.topTracks ?? [])
    }

    async function loadData() {
      const stale = peekArtistProfileCache(artistId, artistNameHint)
      if (stale) {
        // Stale-while-revalidate: UI instantânea, refresh em background
        applyProfile(stale)
        setLoading(false)
        setIsLoadingTracks(!stale.isFallback)
        setIsBioExpanded(false)
        setCurrentPage(1)
        setShowAllTracks(false)
        setFollowersDelta(0)
      } else {
        setLoading(true)
        setIsBioExpanded(false)
        setBannerSrc(null)
        setIsOfficialBanner(false)
        setAllTracks([])
        setCurrentPage(1)
        setShowAllTracks(false)
        setIsLoadingTracks(true)
        setFollowersDelta(0)
      }

      const profileLoad = createPageLoadSignal(signal)
      try {
        const data = await getArtistProfile(artistId, artistNameHint, {
          signal: profileLoad.signal,
        })
        if (signal.aborted) return

        if (data) {
          applyProfile(data)

          if (data.isFallback) {
            setIsLoadingTracks(false)
            setLoading(false)
            return
          }

          const catalogLoad = createPageLoadSignal(signal)
          try {
            const catalog = await getAllArtistTracks(data.id, data.name, {
              artistImageUrl: data.images?.[0]?.url ?? null,
              signal: catalogLoad.signal,
            })
            if (signal.aborted) return

            const unified =
              catalog.tracks.length > 0 ? catalog.tracks : data.topTracks ?? []
            const syncedTotal = Math.max(
              unified.length,
              catalog.soundcloudTotal,
              catalog.total,
            )

            setAllTracks(unified)
            setArtist({
              ...data,
              topTracks: unified,
              totalTracksCount: syncedTotal,
            })
          } catch (error) {
            if (signal.aborted) return
            if (isAbortError(error) || isTimeoutError(error)) {
              // Timeout / abort do catálogo: mantém topTracks do perfil
            } else {
              console.error('Erro ao carregar catálogo completo:', error)
            }
          } finally {
            catalogLoad.dispose()
            if (!signal.aborted) setIsLoadingTracks(false)
          }
        } else if (!signal.aborted) {
          if (!stale) setArtist(null)
          setIsLoadingTracks(false)
        }
      } catch (error) {
        if (signal.aborted) return
        // Timeout / falha de rede: mantém stale ou cai para catálogo local
        if (!stale) {
          try {
            const fallback = await getArtistProfileStaleOrLocal(
              artistId,
              artistNameHint,
            )
            if (!signal.aborted && fallback) applyProfile(fallback)
            else if (!signal.aborted) setArtist(null)
          } catch {
            if (!signal.aborted) setArtist(null)
          }
        }
        if (!signal.aborted) setIsLoadingTracks(false)
      } finally {
        profileLoad.dispose()
        if (!signal.aborted) setLoading(false)
      }
    }

    void loadData()

    return () => {
      controller.abort()
    }
  }, [id])

  const avatarUrl = artist
    ? resolveArtistDisplayAvatar(artist, allTracks)
    : null
  const loadedCount = allTracks.length
  // Mesmo número no Resumo e no "Mostrando … de N músicas"
  const displayTrackCount =
    loadedCount > 0
      ? Math.max(artist?.totalTracksCount ?? 0, loadedCount)
      : artist?.totalTracksCount ?? 0
  const totalPages = Math.max(1, Math.ceil(loadedCount / TRACKS_PER_PAGE))
  const safePage = Math.min(currentPage, totalPages)
  const startIndex = showAllTracks ? 0 : (safePage - 1) * TRACKS_PER_PAGE
  const endIndex = showAllTracks
    ? loadedCount
    : Math.min(startIndex + TRACKS_PER_PAGE, loadedCount)
  const visibleTracks = allTracks.slice(startIndex, endIndex)
  const showPagination = !showAllTracks && loadedCount > TRACKS_PER_PAGE
  const pageNumbers = buildPageNumbers(totalPages, safePage)

  function scrollToTracksSection() {
    tracksSectionRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    })
  }

  function goToPage(page: number) {
    const next = Math.min(totalPages, Math.max(1, page))
    setShowAllTracks(false)
    setCurrentPage(next)
    scrollToTracksSection()
  }

  function handlePlayTrack(track: ArtistProfileTrack) {
    if (!artist) return
    void playTrack(track, allTracks.length > 0 ? allTracks : artist.topTracks)
  }

  function handlePlayAll() {
    const queue = allTracks.length > 0 ? allTracks : artist?.topTracks ?? []
    const first = queue[0]
    if (!first || !artist) return
    void playTrack(first, queue)
  }

  function handleToggleFollow() {
    if (!artist) return

    const next = toggleFollowArtist({
      id: artist.id,
      name: artist.name,
      imageUrl: artist.images?.[0]?.url,
      genres: artist.genres,
    })
    setIsFollowing(next)
    setFollowersDelta((prev) => prev + (next ? 1 : -1))
    showToast({
      title: next ? 'Seguindo' : 'Deixou de seguir',
      subtitle: artist.name,
      variant: 'success',
      durationMs: 2200,
    })
  }

  function handleBannerError() {
    if (!artist) {
      setBannerSrc(null)
      setIsOfficialBanner(false)
      return
    }

    const fallback =
      getAlbumFallback(artist) || getAvatarFallback(artist) || null

    if (fallback && fallback !== bannerSrc) {
      setBannerSrc(fallback)
      setIsOfficialBanner(false)
      return
    }

    setBannerSrc(null)
    setIsOfficialBanner(false)
  }

  if (loading) {
    return <ArtistBeatLoader />
  }

  if (!artist) {
    return (
      <div className="flex flex-1 items-center justify-center bg-gradient-to-b from-[#080f16] to-[#0B0F19] p-10 text-red-400">
        Não foi possível carregar o perfil do artista.
      </div>
    )
  }

  const atmosphereUrl = avatarUrl || bannerSrc

  return (
    <div className="relative w-full min-w-0 overflow-hidden bg-gradient-to-b from-[#080f16] via-[#0B0F19] to-[#0d1d28] pb-[calc(10rem+env(safe-area-inset-bottom))] md:pb-28">
      {artist.isFallback && (
        <div
          role="status"
          className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-2 text-center text-xs text-amber-200/90 md:px-8"
        >
          Exibindo catálogo local e alternativo enquanto a API do Spotify
          aguarda liberação
        </div>
      )}

      {/* 1. HERO — aura da foto + banner + avatar subwoofer */}
      <div className="relative flex min-h-72 w-full flex-col justify-end overflow-hidden pt-16 sm:pt-2 md:min-h-80 md:pt-4">
        {/* Aura dinâmica (foto ampliada + blur) */}
        {atmosphereUrl ? (
          <img
            src={atmosphereUrl}
            alt=""
            aria-hidden
            className="pointer-events-none absolute inset-0 h-full w-full scale-125 object-cover opacity-25 blur-3xl"
          />
        ) : null}

        {bannerSrc ? (
          <img
            src={bannerSrc}
            alt=""
            onError={handleBannerError}
            className={`absolute inset-0 h-full w-full object-cover object-center ${
              isOfficialBanner
                ? 'scale-100 opacity-55 blur-none'
                : 'scale-110 opacity-40 blur-md'
            }`}
          />
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-[#0d1d28] to-[#080f16]" />
        )}

        <div className="absolute inset-0 bg-gradient-to-t from-[#080f16] via-[#0B0F19]/55 to-black/40" />
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_30%_40%,rgba(0,212,255,0.08),transparent_55%)]" />

        {/* Notas musicais laterais */}
        <span
          className="azuri-note-float-a pointer-events-none absolute top-10 left-4 text-2xl text-[#00d4ff]/15 md:left-10 md:text-3xl"
          aria-hidden
        >
          ♪
        </span>
        <span
          className="azuri-note-float-b pointer-events-none absolute top-20 right-6 text-xl text-[#00d4ff]/12 md:right-16 md:text-2xl"
          aria-hidden
        >
          ♫
        </span>
        <span
          className="azuri-note-float-a pointer-events-none absolute bottom-24 right-10 text-lg text-[#00d4ff]/10 md:bottom-28"
          aria-hidden
          style={{ animationDelay: '1.2s' }}
        >
          ♬
        </span>

        <div className="relative z-10 flex w-full min-w-0 flex-col items-center gap-4 px-4 text-center sm:flex-row sm:items-end sm:gap-6 sm:text-left md:gap-6 md:px-8 md:pb-6">
          <div className="relative shrink-0">
            <div
              className="pointer-events-none absolute inset-[-18%] rounded-full"
              style={{
                background:
                  'radial-gradient(circle, rgba(0, 212, 255, calc(0.18 + var(--led-kick, 0) * 0.45)) 0%, transparent 70%)',
                transform: 'scale(calc(1 + var(--led-kick, 0) * 0.05))',
                transition: 'transform 75ms linear',
              }}
              aria-hidden
            />
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt={artist.name}
                className="relative z-10 h-28 w-28 rounded-full border-4 border-[#080f16] bg-[#111827] object-cover sm:h-36 sm:w-36 md:h-44 md:w-44"
                style={{
                  transform: 'scale(calc(1 + var(--led-kick, 0) * 0.03))',
                  boxShadow:
                    '0 0 32px rgba(0, 212, 255, calc(0.22 + var(--led-kick, 0) * 0.5)), 0 12px 40px rgba(0, 0, 0, 0.55)',
                  transition: 'transform 75ms linear',
                }}
                onError={(event) => {
                  const cover =
                    getAlbumFallback(artist) ||
                    getTrackCoverFallback(artist, allTracks)
                  const img = event.currentTarget
                  if (cover && img.src !== cover) {
                    img.src = cover
                    return
                  }
                  img.style.display = 'none'
                }}
              />
            ) : (
              <div
                className="relative z-10 flex h-28 w-28 items-center justify-center rounded-full border-4 border-[#080f16] bg-[#111827] sm:h-36 sm:w-36 md:h-44 md:w-44"
                style={{
                  transform: 'scale(calc(1 + var(--led-kick, 0) * 0.03))',
                  boxShadow:
                    '0 0 32px rgba(0, 212, 255, calc(0.22 + var(--led-kick, 0) * 0.5))',
                  transition: 'transform 75ms linear',
                }}
              >
                <span className="text-gray-500">Sem foto</span>
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1 pb-4 sm:pb-0">
            <div className="mb-2 flex items-center justify-center gap-2 sm:justify-start">
              <span className="rounded-full border border-[#00d4ff]/35 bg-[#0b1326]/80 px-3 py-1 text-xs font-bold uppercase tracking-wider text-[#00d4ff] backdrop-blur-sm">
                Artista Verificado
              </span>
            </div>

            <h1 className="mb-5 line-clamp-2 break-words text-2xl font-bold tracking-tight text-[#F8FAFC] sm:text-4xl md:text-5xl">
              {artist.name}
            </h1>

            <div className="flex flex-wrap items-center justify-center gap-4 sm:justify-start">
              <button
                type="button"
                onClick={handlePlayAll}
                disabled={allTracks.length === 0}
                aria-label="Tocar faixas em destaque"
                className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[#00d4ff] text-black transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
                style={{
                  boxShadow:
                    '0 0 22px rgba(0, 212, 255, calc(0.35 + var(--led-kick, 0) * 0.55)), 0 0 40px rgba(0, 212, 255, calc(0.12 + var(--led-mid, 0) * 0.35))',
                }}
              >
                <Play
                  className="ml-1 h-7 w-7 fill-current"
                  strokeWidth={ICON_STROKE}
                />
              </button>

              <button
                type="button"
                onClick={handleToggleFollow}
                className={`shrink-0 rounded-full border px-6 py-3 font-bold backdrop-blur-md transition-colors sm:px-8 ${
                  isFollowing
                    ? 'border-[#00d4ff] bg-[#00d4ff]/10 text-[#00d4ff]'
                    : 'border-white/25 bg-white/[0.03] text-white hover:border-white hover:bg-white/10'
                }`}
              >
                {isFollowing ? 'Seguindo' : 'Seguir'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Linha LED horizonte — separa banner da lista */}
      <div
        className="relative h-[1px] w-full"
        style={{
          background:
            'linear-gradient(90deg, transparent 0%, rgba(0, 212, 255, calc(0.25 + var(--led-mid, 0) * 0.65)) 50%, transparent 100%)',
          boxShadow:
            '0 0 12px rgba(0, 212, 255, calc(0.2 + var(--led-mid, 0) * 0.55))',
        }}
        aria-hidden
      />

      {/* 2. GRID PRINCIPAL DE CONTEÚDO */}
      <div className="mx-auto min-w-0 max-w-[1600px] px-3 py-6 sm:px-6 md:px-8 md:py-8">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <div className="min-w-0 lg:col-span-2">
            {/* 1. FAIXAS EM DESTAQUE */}
            <div
              ref={tracksSectionRef}
              className="mb-6 flex flex-wrap items-end justify-between gap-3 scroll-mt-20"
            >
              <h2 className="text-2xl font-bold text-[#F8FAFC]">
                Faixas em Destaque
              </h2>
              {loadedCount > 0 && (
                <p className="flex items-center gap-2 text-sm text-gray-400">
                  {isLoadingTracks && (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin text-cyan-400"
                      strokeWidth={ICON_STROKE}
                    />
                  )}
                  {showAllTracks
                    ? `Mostrando 1–${loadedCount} de ${displayTrackCount} músicas`
                    : `Mostrando ${startIndex + 1}–${Math.min(endIndex, allTracks.length)} de ${displayTrackCount} músicas`}
                </p>
              )}
            </div>

            {loadedCount > 0 ? (
              <div className="pb-12">
                <div className="flex flex-col gap-2">
                  {visibleTracks.map((track, index) => (
                    <TrackRow
                      key={`${track.id}-${startIndex + index}`}
                      track={track}
                      index={startIndex + index}
                      variant="featured"
                      artistsFallback={artist.name}
                      onPlay={() => handlePlayTrack(track)}
                    />
                  ))}
                </div>

                {showPagination && (
                  <div className="mt-6 flex flex-col items-center gap-3">
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => goToPage(safePage - 1)}
                        disabled={safePage <= 1}
                        className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/5 px-3.5 py-2 text-sm text-gray-300 transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ChevronLeft
                          className="h-4 w-4"
                          strokeWidth={ICON_STROKE}
                        />
                        Anterior
                      </button>

                      {pageNumbers.map((page, idx) => {
                        const prev = pageNumbers[idx - 1]
                        const showEllipsis =
                          prev != null && page - prev > 1
                        const isActive = page === safePage

                        return (
                          <span key={page} className="contents">
                            {showEllipsis && (
                              <span className="px-1 text-sm text-gray-500">
                                …
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => goToPage(page)}
                              className={`min-w-9 rounded-full px-3 py-2 text-sm transition-all ${
                                isActive
                                  ? 'bg-cyan-400 font-bold text-[#080B12] shadow-[0_0_15px_rgba(34,211,238,0.4)]'
                                  : 'border border-white/10 bg-white/5 text-gray-300 hover:bg-white/10'
                              }`}
                            >
                              {page}
                            </button>
                          </span>
                        )
                      })}

                      <button
                        type="button"
                        onClick={() => goToPage(safePage + 1)}
                        disabled={safePage >= totalPages}
                        className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/5 px-3.5 py-2 text-sm text-gray-300 transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Próxima
                        <ChevronRight
                          className="h-4 w-4"
                          strokeWidth={ICON_STROKE}
                        />
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setShowAllTracks(true)
                        scrollToTracksSection()
                      }}
                      className="text-xs font-medium text-gray-500 transition-colors hover:text-cyan-400"
                    >
                      Ver todas
                    </button>
                  </div>
                )}

                {showAllTracks && loadedCount > TRACKS_PER_PAGE && (
                  <div className="mt-4 flex justify-center">
                    <button
                      type="button"
                      onClick={() => {
                        setShowAllTracks(false)
                        setCurrentPage(1)
                        scrollToTracksSection()
                      }}
                      className="text-xs font-medium text-gray-500 transition-colors hover:text-cyan-400"
                    >
                      Paginar lista
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-gray-400">
                {isLoadingTracks
                  ? 'A carregar músicas…'
                  : 'Nenhuma faixa em destaque encontrada.'}
              </p>
            )}

            {/* 2. DISCOGRAFIA (ÁLBUNS E SINGLES) */}
            <h2 className="mb-6 mt-16 text-2xl font-bold text-[#F8FAFC]">
              Discografia
            </h2>
            {artist.albums?.length > 0 ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-6 md:grid-cols-4 md:max-lg:grid-cols-3 md:max-lg:gap-4">
                {artist.albums.map((album) => (
                  <div
                    key={album.id}
                    onClick={() => navigate(`/album/${album.id}`)}
                    className="group min-w-0 cursor-pointer rounded-xl border border-white/5 bg-white/[0.025] p-3 transition-all sm:p-4 duration-300 hover:border-cyan-400/30 hover:bg-cyan-500/[0.08]"
                  >
                    <div className="relative mb-4 overflow-hidden rounded-md shadow-lg">
                      {album.imageUrl ? (
                        <img
                          src={album.imageUrl}
                          alt={album.name}
                          className="aspect-square w-full object-cover transition-transform duration-500 group-hover:scale-105"
                        />
                      ) : (
                        <div className="flex aspect-square w-full items-center justify-center bg-white/5 text-xs text-gray-500">
                          Sem capa
                        </div>
                      )}
                      <button
                        type="button"
                        className="pointer-events-none absolute bottom-2 right-2 flex h-10 w-10 translate-y-0 items-center justify-center rounded-full bg-[#00d4ff] text-black opacity-100 shadow-[0_0_18px_rgba(0,212,255,0.55)] transition-all sm:translate-y-4 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100"
                        aria-label={`Tocar ${album.name}`}
                      >
                        <Play
                          className="ml-1 h-5 w-5 fill-current"
                          strokeWidth={ICON_STROKE}
                        />
                      </button>
                    </div>
                    <h3 className="truncate font-bold text-white transition-colors group-hover:text-[#00d4ff]">
                      {album.name}
                    </h3>
                    <p className="mt-1 text-sm capitalize text-gray-400">
                      {album.albumType === 'single' ? 'Single' : 'Álbum'} •{' '}
                      {album.year}
                    </p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-gray-400">Nenhum lançamento encontrado.</p>
            )}
          </div>

          <div className="min-w-0 space-y-8 lg:col-span-1">
            <div className="rounded-2xl border border-white/5 bg-white/[0.025] p-4 backdrop-blur-md sm:p-6">
              <h3 className="mb-5 text-xs font-bold uppercase tracking-wider text-gray-400">
                Resumo do Artista
              </h3>

              <div className="grid grid-cols-3 gap-3">
                <div className="min-w-0">
                  <p className="truncate text-xl font-bold text-white">
                    {new Intl.NumberFormat('pt-BR', {
                      notation: 'compact',
                      compactDisplay: 'short',
                    }).format(
                      Math.max(0, (artist.followers ?? 0) + followersDelta),
                    )}
                  </p>
                  <p className="mt-0.5 truncate text-[10px] uppercase text-gray-400 sm:text-xs">
                    Seguidores
                  </p>
                </div>
                <div className="min-w-0">
                  <p className="truncate text-xl font-bold text-white">
                    {displayTrackCount}
                  </p>
                  <p className="mt-0.5 truncate text-[10px] uppercase text-gray-400 sm:text-xs">
                    Músicas
                  </p>
                </div>
                <div className="min-w-0">
                  <p className="truncate text-xl font-bold text-white">
                    {artist.albums?.length || 0}
                  </p>
                  <p className="mt-0.5 truncate text-[10px] uppercase text-gray-400 sm:text-xs">
                    Lançamentos
                  </p>
                </div>
              </div>

              <div className="mt-5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs uppercase text-gray-400">
                    Popularidade
                  </span>
                  <span className="text-sm font-semibold text-white">
                    {artist.popularity}/100
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#00d4ff] to-blue-500 transition-all duration-500"
                    style={{
                      width: `${Math.min(100, Math.max(0, artist.popularity ?? 0))}%`,
                      boxShadow:
                        '0 0 10px rgba(0, 212, 255, calc(0.25 + var(--led-mid, 0) * 0.45))',
                    }}
                  />
                </div>
              </div>

              {artist.description ? (
                <div className="mt-4 border-t border-white/5 pt-4">
                  <p
                    className={`text-sm leading-relaxed text-gray-300 ${
                      isBioExpanded ? '' : 'line-clamp-3'
                    }`}
                  >
                    {artist.description}
                  </p>
                  {artist.description.length > 140 && (
                    <button
                      type="button"
                      onClick={() => setIsBioExpanded((prev) => !prev)}
                      className="mt-2 text-xs font-medium text-cyan-400 transition-colors hover:text-cyan-300"
                    >
                      {isBioExpanded ? 'Ver menos' : 'Ver mais'}
                    </button>
                  )}
                </div>
              ) : null}

              {artist.location ? (
                <p className="mt-3 flex items-center gap-1.5 text-xs text-gray-400">
                  <MapPin className="h-3.5 w-3.5 shrink-0" strokeWidth={ICON_STROKE} />
                  {artist.location}
                </p>
              ) : null}

              {artist.genres && artist.genres.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {artist.genres.slice(0, 6).map((genre) => (
                    <span
                      key={genre}
                      className="rounded-full border border-[#00d4ff]/20 bg-[#00d4ff]/10 px-2.5 py-0.5 text-xs text-[#00d4ff]"
                    >
                      {genre}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="rounded-xl border border-white/5 bg-white/[0.025] p-4 backdrop-blur-md sm:p-6">
              <h3 className="mb-4 text-xs font-bold uppercase tracking-wider text-gray-400">
                Lançamentos Recentes
              </h3>

              {artist.albums?.length > 0 ? (
                <div className="grid grid-cols-2 gap-4 sm:max-lg:grid-cols-3">
                  {artist.albums.slice(0, 4).map((album) => (
                    <div
                      key={album.id}
                      onClick={() => navigate(`/album/${album.id}`)}
                      className="group min-w-0 cursor-pointer rounded-lg border border-transparent p-1.5 transition-all hover:border-cyan-400/25 hover:bg-cyan-500/[0.06]"
                    >
                      {album.imageUrl ? (
                        <img
                          src={album.imageUrl}
                          alt={album.name}
                          className="mb-2 aspect-square w-full rounded-md object-cover transition-opacity group-hover:opacity-90"
                        />
                      ) : (
                        <div className="mb-2 flex aspect-square w-full items-center justify-center rounded-md bg-white/5 text-[10px] text-gray-500">
                          Sem capa
                        </div>
                      )}
                      <p className="truncate text-sm font-medium text-white transition-colors group-hover:text-[#00d4ff]">
                        {album.name}
                      </p>
                      <p className="text-xs text-gray-400">{album.year}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-gray-400">
                  Nenhum lançamento encontrado.
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
