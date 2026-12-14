import {
  ChevronLeft,
  ChevronRight,
  Play,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { Link } from 'react-router-dom'
import { showToast } from '../AzuriToast'
import { CoverImage } from '../CoverImage'
import { useAuth } from '../../contexts/AuthContext'
import { STREAM_API_URL } from '../../lib/apiConfig'
import {
  normalizeArtistKey,
  sanitizeArtistDisplayName,
} from '../../services/artistAffinity'
import { syncFollowedArtistsFromRemote } from '../../services/followedArtistsService'
import {
  getReleaseArtistNick,
  subscribeReleasesUpdates,
  userTrackToPlayerTrack,
  type UserRelease,
} from '../../services/creatorService'
import {
  getFollowingArtistIds,
  getFollowingArtists,
  getRecentLikedTracks,
  subscribeLibraryUpdates,
  toggleFollowArtist,
  type FollowingArtist,
  type LikedTrackEntry,
} from '../../services/libraryStorage'
import { getPublicReleases } from '../../services/releasesService'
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
  /** Regenera sugestões a partir de outros seeds do histórico. */
  onRefreshArtists?: () => void
}

const SUGGESTED_SIDEBAR_LIMIT = 5
/** /api/spotify/token pode fazer retry de cold start (502) por vários segundos. */
const ALBUM_DETAILS_TIMEOUT_MS = 1500
const SUGGESTED_POOL_LIMIT = 18
const AVATAR_BATCH_SIZE = 5
const AVATAR_BATCH_GAP_MS = 250

function getArtistGenreTag(artist: SpotifyArtist | SuggestedArtist): string {
  if ('genreTag' in artist && artist.genreTag) return artist.genreTag
  return 'Artista'
}

function artistInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (
    (parts[0][0] ?? '') + (parts[parts.length - 1][0] ?? '')
  ).toUpperCase()
}

/** Silhueta cinza genérica do Deezer — nunca usar como avatar Azuri. */
function isGenericDeezerArtistImage(url: string | null | undefined): boolean {
  if (!url?.trim()) return true
  const cleaned = url.trim()
  return (
    /images\/artist\/\//i.test(cleaned) ||
    /\/artist\/\/+/i.test(cleaned) ||
    /default_artist/i.test(cleaned) ||
    /\/artist\/0\//i.test(cleaned)
  )
}

type DisplaySuggestedArtist = (SpotifyArtist | SuggestedArtist) & {
  displayName: string
  fullName: string
  image?: string
  avatarUrl?: string
}

function resolveAvatarSrc(artist: {
  imageUrl?: string
  image?: string
  avatarUrl?: string
}): string {
  const raw =
    artist.imageUrl?.trim() ||
    artist.image?.trim() ||
    artist.avatarUrl?.trim() ||
    ''
  if (!raw || isGenericDeezerArtistImage(raw)) return ''
  return raw
}

function TypographicArtistAvatar({
  name,
  sizeClass = 'size-11',
  textClass = 'text-xs',
}: {
  name: string
  sizeClass?: string
  textClass?: string
}) {
  return (
    <span
      aria-hidden
      className={`flex ${sizeClass} items-center justify-center rounded-full border border-cyan-500/25 bg-gradient-to-br from-slate-800 to-cyan-950 ${textClass} font-semibold tracking-wide text-cyan-300`}
    >
      {artistInitials(name)}
    </span>
  )
}

function SuggestedArtistAvatar({
  artist,
  sizeClass = 'size-11',
  textClass = 'text-xs',
}: {
  artist: DisplaySuggestedArtist
  sizeClass?: string
  textClass?: string
}) {
  const avatarSrc = resolveAvatarSrc(artist)
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
  }, [avatarSrc])

  const showTypographic = !avatarSrc || imgFailed

  if (showTypographic) {
    return (
      <TypographicArtistAvatar
        name={artist.displayName}
        sizeClass={sizeClass}
        textClass={textClass}
      />
    )
  }

  return (
    <span
      className={`block ${sizeClass} overflow-hidden rounded-full border border-cyan-500/20`}
    >
      <img
        src={avatarSrc}
        alt={artist.name}
        referrerPolicy="no-referrer"
        className="h-full w-full object-cover"
        onError={() => setImgFailed(true)}
      />
    </span>
  )
}

/** Filtra seguidos e monta pool ampliado (até 18) para sidebar + modal. */
function pickSuggestedArtistsPool(
  source: Array<SpotifyArtist | SuggestedArtist>,
  followingIds: string[],
  sessionFollowedIds: Set<string>,
  limit = SUGGESTED_POOL_LIMIT,
): DisplaySuggestedArtist[] {
  const followed = getFollowingArtists()
  const followedIdSet = new Set(followingIds)
  const followedNameKeys = new Set<string>()
  for (const artist of followed) {
    const key = normalizeArtistKey(artist.name)
    if (key) followedNameKeys.add(key)
  }

  const isPersistentlyFollowed = (artist: { id: string; name: string }) => {
    if (sessionFollowedIds.has(artist.id)) return false
    if (followedIdSet.has(artist.id)) return true
    const nameKey = normalizeArtistKey(artist.name)
    return Boolean(nameKey && followedNameKeys.has(nameKey))
  }

  const result: DisplaySuggestedArtist[] = []
  for (const artist of source) {
    if (!artist?.id) continue
    if (isPersistentlyFollowed(artist)) continue

    const fullName = artist.name
    const displayName =
      sanitizeArtistDisplayName(fullName) || fullName || 'Artista'
    result.push({
      ...artist,
      name: displayName,
      displayName,
      fullName,
      imageUrl: '',
    })
    if (result.length >= limit) break
  }
  return result
}

/** Avatar via backend Spotify→Deezer (/api/artist/avatar). */
async function fetchSuggestedArtistAvatar(artist: {
  id?: string
  name: string
}): Promise<string | null> {
  const params = new URLSearchParams()
  const name = artist.name?.trim()
  const id = artist.id?.trim()
  if (name) params.set('name', name)
  if (id) params.set('id', id)
  if (![...params.keys()].length) return null

  try {
    const res = await fetch(`${STREAM_API_URL}/api/artist/avatar?${params.toString()}`)
    if (!res.ok) return null
    const data = (await res.json()) as { imageUrl?: string | null }
    const url = data.imageUrl?.trim() || ''
    if (!url || isGenericDeezerArtistImage(url)) return null
    return url
  } catch {
    return null
  }
}

async function enrichSuggestedArtistsWithAvatars(
  artists: DisplaySuggestedArtist[],
  usedImageUrls: Set<string> = new Set(),
  options?: { batchSize?: number; gapMs?: number; signal?: { cancelled: boolean } },
): Promise<DisplaySuggestedArtist[]> {
  const batchSize = options?.batchSize ?? artists.length
  const gapMs = options?.gapMs ?? 0
  const result = [...artists]

  for (let i = 0; i < artists.length; i += batchSize) {
    if (options?.signal?.cancelled) break
    const slice = artists.slice(i, i + batchSize)
    await Promise.all(
      slice.map(async (artist, offset) => {
        const index = i + offset
        if (resolveAvatarSrc(artist)) {
          const existing = resolveAvatarSrc(artist)
          if (existing) usedImageUrls.add(existing)
          result[index] = artist
          return
        }
        const url = await fetchSuggestedArtistAvatar({
          id: artist.id,
          name: artist.fullName || artist.name,
        })
        const canUse = Boolean(url) && url !== null && !usedImageUrls.has(url)
        if (canUse && url) usedImageUrls.add(url)
        result[index] = {
          ...artist,
          imageUrl: canUse && url ? url : '',
        }
      }),
    )
    if (gapMs > 0 && i + batchSize < artists.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, gapMs))
    }
  }

  return result
}

/** Largura de 4 colunas: 3× gap-3 (12px) = 36px entre os itens. */
const NOVAS_FAIXAS_ITEM_WIDTH = 'w-[calc((100%-36px)/4)]'

const NOVAS_FAIXAS_CARD_CLASS = `group ${NOVAS_FAIXAS_ITEM_WIDTH} flex min-w-0 shrink-0 snap-start flex-col items-center pt-1 pb-1 disabled:opacity-70`

/** Wrapper do avatar sem overflow-hidden: o scale e o brilho do anel não são recortados. */
const NOVAS_FAIXAS_AVATAR_CLASS =
  'relative aspect-square w-[85%] rounded-full transition-transform duration-200 group-hover:scale-105'

const NOVAS_FAIXAS_RING_CLASS =
  'h-full w-full overflow-hidden rounded-full object-cover ring-2 ring-[#00E5FF]/70 ring-offset-2 ring-offset-[#0B0F19] transition-shadow duration-200 group-hover:shadow-[0_0_14px_rgba(0,229,255,0.45)]'

function novasFaixasTextClass(expanded: boolean, base: string): string {
  return `w-full text-center ${base} ${
    expanded ? 'whitespace-normal break-words leading-snug' : 'truncate'
  }`
}

/**
 * Carrossel paginado de Novas Faixas: exatamente 4 itens visíveis,
 * setas no cabeçalho e roda do mouse → scroll horizontal.
 */
function NovasFaixasCarousel({
  itemCount,
  children,
}: {
  itemCount: number
  children: ReactNode
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)
  const showArrows = itemCount > 4

  const updateScrollState = useCallback(() => {
    const el = scrollerRef.current
    if (!el) {
      setCanScrollLeft(false)
      setCanScrollRight(false)
      return
    }
    const maxScroll = el.scrollWidth - el.clientWidth
    setCanScrollLeft(el.scrollLeft > 2)
    setCanScrollRight(maxScroll > 2 && el.scrollLeft < maxScroll - 2)
  }, [])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    updateScrollState()
    const ro = new ResizeObserver(() => updateScrollState())
    ro.observe(el)
    return () => ro.disconnect()
  }, [updateScrollState, itemCount])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el || itemCount <= 4) return

    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 2) return
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      event.preventDefault()
      el.scrollLeft += event.deltaY
      updateScrollState()
    }

    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [itemCount, updateScrollState])

  const scrollByPage = (direction: -1 | 1) => {
    const el = scrollerRef.current
    if (!el) return
    const style = window.getComputedStyle(el)
    const padding =
      (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
    const gap = parseFloat(style.columnGap) || 0
    const page = el.clientWidth - padding + gap
    el.scrollBy({ left: direction * page, behavior: 'smooth' })
  }

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-[#F8FAFC]">Novas Faixas</h2>
        {showArrows ? (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-label="Faixas anteriores"
              disabled={!canScrollLeft}
              onClick={() => scrollByPage(-1)}
              className="flex h-6 w-6 items-center justify-center rounded-full bg-white/5 text-slate-300 transition-colors hover:bg-white/10 disabled:cursor-default disabled:opacity-25"
            >
              <ChevronLeft className="size-3.5" strokeWidth={ICON_STROKE} />
            </button>
            <button
              type="button"
              aria-label="Próximas faixas"
              disabled={!canScrollRight}
              onClick={() => scrollByPage(1)}
              className="flex h-6 w-6 items-center justify-center rounded-full bg-white/5 text-slate-300 transition-colors hover:bg-white/10 disabled:cursor-default disabled:opacity-25"
            >
              <ChevronRight className="size-3.5" strokeWidth={ICON_STROKE} />
            </button>
          </div>
        ) : null}
      </div>

      <div
        ref={scrollerRef}
        onScroll={updateScrollState}
        className="no-scrollbar -mx-2 flex snap-x snap-mandatory scroll-px-2 items-start gap-3 overflow-x-auto px-2 py-3"
      >
        {children}
      </div>
    </div>
  )
}

function NovasFaixasSkeleton({ count = 4 }: { count?: number }) {
  return (
    <NovasFaixasCarousel itemCount={count}>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={`skel-${i}`}
          className={`${NOVAS_FAIXAS_ITEM_WIDTH} flex shrink-0 snap-start flex-col items-center`}
        >
          <div className="aspect-square w-[85%] animate-pulse rounded-full bg-white/10" />
          <div className="mt-2 h-2.5 w-full animate-pulse rounded bg-white/5" />
          <div className="mt-1 h-2 w-3/4 animate-pulse rounded bg-white/5" />
        </div>
      ))}
    </NovasFaixasCarousel>
  )
}

function DiscoverArtistsModal({
  artists,
  followingIds,
  refreshing,
  onClose,
  onToggleFollow,
  onRefresh,
}: {
  artists: DisplaySuggestedArtist[]
  followingIds: string[]
  refreshing: boolean
  onClose: () => void
  onToggleFollow: (artist: DisplaySuggestedArtist) => void
  onRefresh?: () => void
}) {
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
    }
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="discover-artists-title"
        className="flex max-h-[min(90dvh,720px)] w-[calc(100vw-2rem)] max-w-lg flex-col overflow-hidden rounded-2xl border border-cyan-500/20 bg-[#0a131f]/95 shadow-[0_0_40px_rgba(0,212,255,0.08)] backdrop-blur-xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/10 px-4 py-4 sm:px-5">
          <div className="min-w-0">
            <h2
              id="discover-artists-title"
              className="text-base font-semibold text-[#F8FAFC]"
            >
              Descobrir Artistas
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Recomendações baseadas no seu histórico
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {onRefresh ? (
              <button
                type="button"
                onClick={onRefresh}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-[11px] font-medium text-slate-300 transition-colors hover:border-cyan-400/30 hover:text-cyan-300 disabled:opacity-50"
              >
                <RefreshCw
                  className={`size-3 shrink-0 ${refreshing ? 'animate-spin' : ''}`}
                  strokeWidth={ICON_STROKE}
                />
                <span className="hidden sm:inline">Atualizar sugestões</span>
                <span className="sm:hidden">Atualizar</span>
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Fechar"
              onClick={onClose}
              className="flex size-8 items-center justify-center rounded-full bg-white/5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X className="size-4" strokeWidth={ICON_STROKE} />
            </button>
          </div>
        </div>

        <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 py-3">
          {artists.length === 0 ? (
            <li className="px-2 py-8 text-center text-xs text-slate-400">
              Nenhuma sugestão disponível no momento.
            </li>
          ) : (
            artists.map((artist) => {
              const isFollowing = followingIds.includes(artist.id)
              const subtitle = getArtistGenreTag(artist)
              return (
                <li
                  key={artist.id}
                  className="flex items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-white/[0.04]"
                >
                  <Link
                    to={`/artist/${artist.id}`}
                    state={{
                      artistName: artist.fullName || artist.displayName,
                    }}
                    className="shrink-0"
                    title={artist.fullName}
                    onClick={onClose}
                  >
                    <SuggestedArtistAvatar
                      artist={artist}
                      sizeClass="size-12"
                      textClass="text-sm"
                    />
                  </Link>
                  <div className="min-w-0 flex-1">
                    <Link
                      to={`/artist/${artist.id}`}
                      state={{
                        artistName: artist.fullName || artist.displayName,
                      }}
                      title={artist.fullName}
                      onClick={onClose}
                      className="block truncate text-sm font-medium text-[#F8FAFC] transition-colors hover:text-cyan-400"
                    >
                      {artist.displayName}
                    </Link>
                    <p
                      className="truncate text-xs text-slate-400"
                      title={subtitle}
                    >
                      {subtitle}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onToggleFollow(artist)}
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
            })
          )}
        </ul>
      </div>
    </div>
  )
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

function studioReleaseTooltip(release: UserRelease): string {
  return `${release.title} · ${getReleaseArtistNick(release)} · Azuri Studio`
}

type NovasFaixasCarouselItem =
  | {
      key: string
      kind: 'studio'
      release: UserRelease
      name: string
      artistName: string
      coverUrl: string
    }
  | {
      key: string
      kind: 'spotify'
      release: FollowedArtistRelease
      name: string
      artistName: string
      coverUrl: string
    }

function studioReleaseToCarouselItem(release: UserRelease): NovasFaixasCarouselItem {
  return {
    key: `studio-${release.id}`,
    kind: 'studio',
    release,
    name: release.title,
    artistName: getReleaseArtistNick(release),
    coverUrl: release.coverUrl,
  }
}

function spotifyReleaseToCarouselItem(
  release: FollowedArtistRelease,
): NovasFaixasCarouselItem {
  return {
    key: `spotify-${release.id}`,
    kind: 'spotify',
    release,
    name: release.name,
    artistName: release.artistName,
    coverUrl: release.albumCoverUrl,
  }
}

/** Assinatura estável dos IDs — evita refetch de Novas Faixas sem mudança real. */
function followedArtistIdsSignature(artists: Array<{ id: string }>): string {
  return artists
    .map((artist) => artist.id.trim())
    .filter(Boolean)
    .sort()
    .join(',')
}

export function RightSidebar({
  artists = [],
  newTracks = [],
  variant = 'rail',
  onRefreshArtists,
}: RightSidebarProps) {
  const { user, isAuthenticated } = useAuth()
  const userId = user?.$id?.trim() || null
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
  const [studioReleases, setStudioReleases] = useState<UserRelease[]>([])
  const [releasesLoading, setReleasesLoading] = useState(false)
  const [studioLoading, setStudioLoading] = useState(false)
  const [playingReleaseId, setPlayingReleaseId] = useState<string | null>(null)
  const loadGenRef = useRef(0)
  const lastReleaseIdsSigRef = useRef<string | null>(null)
  /** Seguidos a partir desta lista nesta sessão — permanecem visíveis até reload. */
  const sessionFollowedFromSuggestionsRef = useRef(new Set<string>())
  const usedAvatarUrlsRef = useRef(new Set<string>())
  const [artistPool, setArtistPool] = useState<DisplaySuggestedArtist[]>(() =>
    pickSuggestedArtistsPool(
      artists.length > 0 ? artists : FALLBACK_ARTISTS,
      getFollowingArtistIds(),
      new Set(),
      SUGGESTED_POOL_LIMIT,
    ),
  )
  const [discoverOpen, setDiscoverOpen] = useState(false)
  const [discoverRefreshing, setDiscoverRefreshing] = useState(false)
  const displayArtists = artistPool.slice(0, SUGGESTED_SIDEBAR_LIMIT)
  const showVerMais = artistPool.length > SUGGESTED_SIDEBAR_LIMIT

  const refreshFollowState = useCallback(() => {
    setFollowingIds(getFollowingArtistIds())
    setFollowingCount(getFollowingArtists().length)
    setLikedTracks(getRecentLikedTracks(4))
  }, [])

  /**
   * Busca Novas Faixas no Spotify só quando a assinatura de IDs muda.
   * Não chama sync remoto — isso evita ciclo com azuri-library-updated.
   */
  const loadNovasFaixas = useCallback(
    async (followed: FollowingArtist[]) => {
      if (!isAuthenticated) {
        lastReleaseIdsSigRef.current = null
        setFollowedReleases([])
        setReleasesLoading(false)
        return
      }

      const signature = followedArtistIdsSignature(followed)
      if (signature === lastReleaseIdsSigRef.current) {
        return
      }

      if (followed.length === 0) {
        lastReleaseIdsSigRef.current = signature
        setFollowedReleases([])
        setReleasesLoading(false)
        return
      }

      const gen = ++loadGenRef.current
      lastReleaseIdsSigRef.current = signature
      setReleasesLoading(true)
      try {
        const releases = await getFollowedArtistsNewReleases(followed)
        if (gen !== loadGenRef.current) return
        setFollowedReleases(releases)
      } catch {
        if (gen !== loadGenRef.current) return
        setFollowedReleases([])
      } finally {
        if (gen === loadGenRef.current) setReleasesLoading(false)
      }
    },
    [isAuthenticated],
  )

  // Sync remoto apenas quando userId (primitivo) muda — nunca depende de arrays/objetos.
  useEffect(() => {
    if (!userId || !isAuthenticated) {
      lastReleaseIdsSigRef.current = null
      setFollowedReleases([])
      setReleasesLoading(false)
      refreshFollowState()
      return
    }

    let cancelled = false
    const local = getFollowingArtists()
    setFollowingCount(local.length)
    setFollowingIds(local.map((artist) => artist.id))
    void loadNovasFaixas(local)

    void syncFollowedArtistsFromRemote(userId)
      .then((remote) => {
        if (cancelled) return
        setFollowingCount(remote.length)
        setFollowingIds(remote.map((artist) => artist.id))
        return loadNovasFaixas(remote)
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [userId, isAuthenticated, loadNovasFaixas, refreshFollowState])

  // Listener de library: só atualiza UI a partir do cache local.
  // NUNCA chama syncFollowedArtistsFromRemote aqui — o sync dispara este evento.
  useEffect(() => {
    return subscribeLibraryUpdates(() => {
      refreshFollowState()
      if (!isAuthenticated) return
      void loadNovasFaixas(getFollowingArtists())
    })
  }, [refreshFollowState, loadNovasFaixas, isAuthenticated])

  // Lançamentos públicos do Azuri Studio (Appwrite releases / release_tracks).
  useEffect(() => {
    let cancelled = false
    setStudioLoading(true)

    const loadStudio = () => {
      void getPublicReleases(12)
        .then((releases) => {
          if (!cancelled) setStudioReleases(releases)
        })
        .catch((error) => {
          console.warn('[Azuri] Falha ao carregar lançamentos públicos:', error)
          if (!cancelled) setStudioReleases([])
        })
        .finally(() => {
          if (!cancelled) setStudioLoading(false)
        })
    }

    loadStudio()
    const unsubscribe = subscribeReleasesUpdates(() => {
      setStudioLoading(true)
      loadStudio()
    })

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  // Pool até 18; avatares só dos 5 da sidebar no load (lazy para o modal)
  useEffect(() => {
    const source = artists.length > 0 ? artists : FALLBACK_ARTISTS
    const pool = pickSuggestedArtistsPool(
      source,
      followingIds,
      sessionFollowedFromSuggestionsRef.current,
      SUGGESTED_POOL_LIMIT,
    )
    let cancelled = false
    usedAvatarUrlsRef.current = new Set()
    setArtistPool(pool)

    const sidebarSlice = pool.slice(0, SUGGESTED_SIDEBAR_LIMIT)
    if (sidebarSlice.length === 0) {
      return () => {
        cancelled = true
      }
    }

    void enrichSuggestedArtistsWithAvatars(
      sidebarSlice,
      usedAvatarUrlsRef.current,
    )
      .then((enriched) => {
        if (cancelled) return
        setArtistPool((prev) => {
          const next = [...prev]
          for (let i = 0; i < enriched.length; i += 1) {
            next[i] = enriched[i]!
          }
          return next
        })
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [artists, followingIds])

  // Modal Ver mais: resolve avatares restantes em lotes de 5 (250ms)
  useEffect(() => {
    if (!discoverOpen) return
    const pending = artistPool.filter((artist) => !resolveAvatarSrc(artist))
    if (pending.length === 0) return

    const signal = { cancelled: false }
    void enrichSuggestedArtistsWithAvatars(pending, usedAvatarUrlsRef.current, {
      batchSize: AVATAR_BATCH_SIZE,
      gapMs: AVATAR_BATCH_GAP_MS,
      signal,
    })
      .then((enrichedPending) => {
        if (signal.cancelled) return
        const byId = new Map(
          enrichedPending.map((artist) => [artist.id, artist] as const),
        )
        setArtistPool((prev) =>
          prev.map((artist) => byId.get(artist.id) ?? artist),
        )
      })
      .catch(() => undefined)

    return () => {
      signal.cancelled = true
    }
  }, [discoverOpen, artists])

  const handleRefreshDiscover = useCallback(() => {
    if (!onRefreshArtists) return
    setDiscoverRefreshing(true)
    onRefreshArtists()
    window.setTimeout(() => setDiscoverRefreshing(false), 1200)
  }, [onRefreshArtists])

  const guestTracks =
    newTracks.length > 0 ? newTracks.slice(0, 6) : FALLBACK_TRACKS
  const isStack = variant === 'stack'
  const novasFaixasItems: NovasFaixasCarouselItem[] = [
    ...studioReleases.map(studioReleaseToCarouselItem),
    ...(isAuthenticated
      ? followedReleases.map(spotifyReleaseToCarouselItem)
      : []),
  ]
  const novasFaixasLoading =
    (studioLoading && studioReleases.length === 0) ||
    (isAuthenticated &&
      followingCount > 0 &&
      releasesLoading &&
      followedReleases.length === 0 &&
      studioReleases.length === 0)
  const showNovasFaixasEmpty =
    isAuthenticated &&
    followingCount === 0 &&
    studioReleases.length === 0 &&
    !studioLoading &&
    !releasesLoading
  const showNovasFaixasCarousel = novasFaixasItems.length > 0
  const showGuestFallback =
    !isAuthenticated && !showNovasFaixasCarousel && !novasFaixasLoading

  function handleToggleFollow(
    artist: SpotifyArtist | SuggestedArtist | DisplaySuggestedArtist,
  ) {
    const genreTag =
      'genreTag' in artist && typeof artist.genreTag === 'string'
        ? artist.genreTag.trim()
        : ''
    const fullName =
      'fullName' in artist && typeof artist.fullName === 'string' && artist.fullName
        ? artist.fullName
        : artist.name
    const next = toggleFollowArtist({
      id: artist.id,
      name: fullName,
      imageUrl: artist.imageUrl,
      genres: genreTag ? [genreTag] : undefined,
    })
    if (next) {
      sessionFollowedFromSuggestionsRef.current.add(artist.id)
      setFollowingIds((prev) =>
        prev.includes(artist.id) ? prev : [...prev, artist.id],
      )
    } else {
      sessionFollowedFromSuggestionsRef.current.delete(artist.id)
      setFollowingIds((prev) => prev.filter((id) => id !== artist.id))
    }
    setFollowingCount(getFollowingArtists().length)
    showToast({
      title: next ? 'Seguindo' : 'Deixou de seguir',
      subtitle: sanitizeArtistDisplayName(fullName) || fullName,
      variant: 'success',
      durationMs: 2200,
    })
  }

  async function handlePlayStudioRelease(release: UserRelease) {
    setPlayingReleaseId(release.id)
    try {
      const queue = release.tracks
        .filter((track) => Boolean(track.audioUrl?.trim()))
        .map((track) => userTrackToPlayerTrack(track, release))
      const first = queue[0]
      if (!first) {
        showToast({
          title: 'Faixa sem áudio',
          subtitle: release.title,
          variant: 'error',
          durationMs: 2400,
        })
        return
      }
      await playTrack(first, queue)
    } catch {
      showToast({
        title: 'Não foi possível reproduzir',
        subtitle: release.title,
        variant: 'error',
        durationMs: 2400,
      })
    } finally {
      setPlayingReleaseId(null)
    }
  }

  async function handlePlayRelease(release: FollowedArtistRelease) {
    setPlayingReleaseId(release.id)
    try {
      // Single: o card já tem título/artista → resolve imediato, sem Spotify.
      // Álbum: espera a tracklist no máximo ALBUM_DETAILS_TIMEOUT_MS.
      const album =
        release.albumType === 'single'
          ? null
          : await Promise.race([
              getAlbumDetails(release.id).catch(() => null),
              new Promise<null>((resolve) =>
                window.setTimeout(() => resolve(null), ALBUM_DETAILS_TIMEOUT_MS),
              ),
            ])
      const first = album?.tracks?.[0]
      if (first?.id) {
        const normalizeAlbumTrack = (track: {
          id?: string | null
          name?: string | null
          duration_ms?: number
          artists?: Array<{ id?: string | null; name?: string | null }> | null
          album?: {
            id?: string | null
            name?: string | null
            images?: Array<{ url: string }> | null
            release_date?: string | null
          } | null
        }) =>
          albumTrackToPlayerTrack(
            {
              id: String(track.id ?? ''),
              name: String(track.name ?? ''),
              duration_ms: track.duration_ms,
              artists: (track.artists ?? []).map((a) => ({
                id: String(a.id ?? ''),
                name: String(a.name ?? ''),
              })),
              album: track.album
                ? {
                    id: track.album.id != null ? String(track.album.id) : undefined,
                    name:
                      track.album.name != null ? String(track.album.name) : undefined,
                    images: track.album.images ?? undefined,
                    release_date:
                      track.album.release_date != null
                        ? String(track.album.release_date)
                        : undefined,
                  }
                : undefined,
            },
            release,
          )

        const playerTrack = normalizeAlbumTrack(first)
        const queue = (album?.tracks ?? [])
          .filter((t) => t?.id)
          .map((t) => normalizeAlbumTrack(t))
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
      {novasFaixasLoading ? (
        <NovasFaixasSkeleton count={4} />
      ) : showNovasFaixasEmpty ? (
        <>
          <h2 className="mb-3 text-sm font-semibold text-[#F8FAFC]">
            Novas Faixas
          </h2>
          <div className="rounded-xl border border-white/5 bg-white/[0.03] px-3 py-4">
            <p className="text-xs leading-relaxed text-[#94A3B8]">
              Publique no Azuri Studio ou siga artistas para ver novos
              lançamentos aqui
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link
                to="/studio/upload"
                className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-1.5 text-[11px] font-semibold text-cyan-300 transition-colors hover:border-cyan-400/50 hover:bg-cyan-400/15 hover:text-cyan-200"
              >
                Publicar lançamento
              </Link>
              <Link
                to="/search"
                className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-[11px] font-semibold text-[#94A3B8] transition-colors hover:border-cyan-400/40 hover:text-cyan-300"
              >
                <Search className="size-3" strokeWidth={ICON_STROKE} />
                Buscar artistas
              </Link>
            </div>
          </div>
        </>
      ) : showNovasFaixasCarousel ? (
        <NovasFaixasCarousel itemCount={novasFaixasItems.length}>
          {novasFaixasItems.map((item) => (
            <button
              key={item.key}
              type="button"
              title={
                item.kind === 'studio'
                  ? studioReleaseTooltip(item.release)
                  : releaseTooltip(item.release)
              }
              disabled={playingReleaseId === item.release.id}
              onClick={() =>
                void (item.kind === 'studio'
                  ? handlePlayStudioRelease(item.release)
                  : handlePlayRelease(item.release))
              }
              className={NOVAS_FAIXAS_CARD_CLASS}
              aria-label={`Reproduzir ${item.name} de ${item.artistName}`}
            >
              <div className={NOVAS_FAIXAS_AVATAR_CLASS}>
                <CoverImage
                  src={item.coverUrl}
                  className={NOVAS_FAIXAS_RING_CLASS}
                />
                <span className="pointer-events-none absolute -bottom-0.5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-[#0B0F19]/90 px-1.5 py-px text-[8px] font-semibold uppercase tracking-wide text-cyan-300 ring-1 ring-cyan-400/40">
                  {item.kind === 'studio' ? 'Studio' : 'Novo'}
                </span>
              </div>
              <span
                className={novasFaixasTextClass(
                  isStack,
                  'mt-2 text-xs font-medium text-white',
                )}
                title={item.name}
              >
                {item.name}
              </span>
              <span
                className={novasFaixasTextClass(
                  isStack,
                  'text-[11px] text-slate-400',
                )}
                title={item.artistName}
              >
                {item.artistName}
              </span>
            </button>
          ))}
        </NovasFaixasCarousel>
      ) : showGuestFallback ? (
        <NovasFaixasCarousel itemCount={guestTracks.length}>
          {guestTracks.map((track) => (
            <button
              key={track.id}
              type="button"
              title={`${track.name} · ${track.artistName}`}
              onClick={() =>
                void playTrack(toPlayerTrack(track), [toPlayerTrack(track)])
              }
              className={NOVAS_FAIXAS_CARD_CLASS}
              aria-label={`Reproduzir ${track.name}`}
            >
              <div className={NOVAS_FAIXAS_AVATAR_CLASS}>
                <img
                  src={
                    track.albumCoverUrl ||
                    'https://picsum.photos/seed/azuri-fallback/80/80'
                  }
                  alt=""
                  className={NOVAS_FAIXAS_RING_CLASS}
                />
              </div>
              <span
                className={novasFaixasTextClass(
                  isStack,
                  'mt-2 text-xs font-medium text-white',
                )}
                title={track.name}
              >
                {track.name}
              </span>
              <span
                className={novasFaixasTextClass(
                  isStack,
                  'text-[11px] text-slate-400',
                )}
                title={track.artistName}
              >
                {track.artistName}
              </span>
            </button>
          ))}
        </NovasFaixasCarousel>
      ) : (
        <>
          <h2 className="mb-3 text-sm font-semibold text-[#F8FAFC]">
            Novas Faixas
          </h2>
          <p className="text-xs text-[#94A3B8]">
            Nenhum lançamento recente por enquanto.
          </p>
        </>
      )}
    </section>
  )

  const content = (
    <>
      {novasFaixasSection}

      <section className="border-t border-white/10 pt-5">
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#F8FAFC]">
            Artistas que você deveria seguir
          </h2>
          {showVerMais ? (
            <button
              type="button"
              onClick={() => setDiscoverOpen(true)}
              className="text-xs font-medium text-slate-400 transition-colors hover:text-cyan-400"
            >
              Ver mais
            </button>
          ) : null}
        </div>
        <ul className="space-y-4">
          {displayArtists.map((artist) => {
            const isFollowing = followingIds.includes(artist.id)
            const subtitle = getArtistGenreTag(artist)

            return (
              <li key={artist.id} className="flex items-center gap-3">
                <Link
                  to={`/artist/${artist.id}`}
                  state={{ artistName: artist.fullName || artist.displayName }}
                  className="shrink-0"
                  title={artist.fullName}
                >
                  <SuggestedArtistAvatar artist={artist} />
                </Link>
                <div className="min-w-0 flex-1">
                  <Link
                    to={`/artist/${artist.id}`}
                    state={{ artistName: artist.fullName || artist.displayName }}
                    title={artist.fullName}
                    className="block truncate text-sm font-medium text-[#F8FAFC] transition-colors hover:text-cyan-400"
                  >
                    {artist.displayName}
                  </Link>
                  <p className="truncate text-xs text-[#94A3B8]" title={subtitle}>
                    {subtitle}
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
                    <CoverImage
                      src={cover}
                      className="h-10 w-10 shrink-0 rounded-md"
                    />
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
                      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] opacity-100 shadow-[0_0_12px_rgba(34,211,238,0.45)] transition-all focus-visible:opacity-100 md:opacity-0 md:group-hover:opacity-100"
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

  const discoverModal = discoverOpen ? (
    <DiscoverArtistsModal
      artists={artistPool}
      followingIds={followingIds}
      refreshing={discoverRefreshing}
      onClose={() => setDiscoverOpen(false)}
      onToggleFollow={handleToggleFollow}
      onRefresh={onRefreshArtists ? handleRefreshDiscover : undefined}
    />
  ) : null

  if (isStack) {
    return (
      <>
        <div className="-mx-4 space-y-6 border-t border-white/10 px-4 pt-8 md:-mx-8 md:px-8 xl:hidden">
          {content}
        </div>
        {discoverModal}
      </>
    )
  }

  return (
    <>
      <aside className="hidden min-w-0 shrink-0 flex-col gap-6 border-l border-white/10 bg-[#111827] px-5 pt-6 pb-28 xl:flex xl:w-80">
        {content}
      </aside>
      {discoverModal}
    </>
  )
}
