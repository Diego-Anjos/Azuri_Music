import { Play, Search } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { Link } from 'react-router-dom'
import { showToast } from '../AzuriToast'
import { useAuth } from '../../contexts/AuthContext'
import {
  normalizeArtistKey,
  sanitizeArtistDisplayName,
} from '../../services/artistAffinity'
import { syncFollowedArtistsFromRemote } from '../../services/followedArtistsService'
import {
  getFollowingArtistIds,
  getFollowingArtists,
  getRecentLikedTracks,
  subscribeLibraryUpdates,
  toggleFollowArtist,
  type FollowingArtist,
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

function artistInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (
    (parts[0][0] ?? '') + (parts[parts.length - 1][0] ?? '')
  ).toUpperCase()
}

/** Gradiente escuro→ciano sutilmente variado pelo nome. */
function avatarGradientStyle(name: string): CSSProperties {
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  }
  const angle = hash % 360
  const cyanAlpha = 0.18 + (hash % 12) / 100
  return {
    background: `linear-gradient(${angle}deg, #0c1926 0%, rgba(0, 212, 255, ${cyanAlpha}) 100%)`,
  }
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
  return (
    artist.imageUrl?.trim() ||
    artist.image?.trim() ||
    artist.avatarUrl?.trim() ||
    ''
  )
}

function SuggestedArtistAvatar({
  artist,
}: {
  artist: DisplaySuggestedArtist
}) {
  const avatarSrc = resolveAvatarSrc(artist)
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
  }, [avatarSrc])

  const showTypographic = !avatarSrc || imgFailed

  if (showTypographic) {
    return (
      <span
        aria-hidden
        className="flex size-11 items-center justify-center rounded-full text-xs font-semibold tracking-wide text-cyan-200/90 ring-1 ring-cyan-400/25"
        style={avatarGradientStyle(artist.displayName)}
      >
        {artistInitials(artist.displayName)}
      </span>
    )
  }

  return (
    <span className="block size-11 overflow-hidden rounded-full ring-1 ring-white/10">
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

/** Filtra seguidos e monta até 5 candidatos finais (antes de resolver fotos). */
function pickSuggestedArtistsForDisplay(
  source: Array<SpotifyArtist | SuggestedArtist>,
  followingIds: string[],
  sessionFollowedIds: Set<string>,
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
    if (result.length >= 5) break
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
    const res = await fetch(`/api/artist/avatar?${params.toString()}`)
    if (!res.ok) return null
    const data = (await res.json()) as { imageUrl?: string | null }
    const url = data.imageUrl?.trim() || ''
    return url || null
  } catch {
    return null
  }
}

async function enrichSuggestedArtistsWithAvatars(
  artists: DisplaySuggestedArtist[],
): Promise<DisplaySuggestedArtist[]> {
  const usedImageUrls = new Set<string>()
  const result: DisplaySuggestedArtist[] = []

  for (const artist of artists) {
    const url = await fetchSuggestedArtistAvatar({
      id: artist.id,
      name: artist.fullName || artist.name,
    })
    const canUse = Boolean(url) && url !== null && !usedImageUrls.has(url)
    if (canUse && url) usedImageUrls.add(url)
    result.push({
      ...artist,
      imageUrl: canUse && url ? url : '',
    })
  }

  return result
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
  const [releasesLoading, setReleasesLoading] = useState(false)
  const [playingReleaseId, setPlayingReleaseId] = useState<string | null>(null)
  const loadGenRef = useRef(0)
  const lastReleaseIdsSigRef = useRef<string | null>(null)
  /** Seguidos a partir desta lista nesta sessão — permanecem visíveis até reload. */
  const sessionFollowedFromSuggestionsRef = useRef(new Set<string>())
  const [displayArtists, setDisplayArtists] = useState<DisplaySuggestedArtist[]>(
    () =>
      pickSuggestedArtistsForDisplay(
        artists.length > 0 ? artists : FALLBACK_ARTISTS,
        getFollowingArtistIds(),
        new Set(),
      ),
  )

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

  // Avatares dos 5 finais via /api/artist/avatar (Spotify→Deezer, anti-duplicidade)
  useEffect(() => {
    const source = artists.length > 0 ? artists : FALLBACK_ARTISTS
    const finalFive = pickSuggestedArtistsForDisplay(
      source,
      followingIds,
      sessionFollowedFromSuggestionsRef.current,
    )
    let cancelled = false
    setDisplayArtists(finalFive)

    if (finalFive.length === 0) {
      return () => {
        cancelled = true
      }
    }

    void enrichSuggestedArtistsWithAvatars(finalFive)
      .then((enriched) => {
        if (!cancelled) setDisplayArtists(enriched)
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [artists, followingIds])

  const guestTracks =
    newTracks.length > 0 ? newTracks.slice(0, 6) : FALLBACK_TRACKS
  const isStack = variant === 'stack'
  const showFollowedEmpty =
    isAuthenticated && followingCount === 0 && !releasesLoading
  const showFollowedCarousel =
    isAuthenticated && followingCount > 0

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
