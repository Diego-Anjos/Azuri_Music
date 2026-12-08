import { RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { MainContent } from '../components/layout/MainContent'
import { RightSidebar } from '../components/layout/RightSidebar'
import { useAuth } from '../contexts/AuthContext'
import {
  buildBasedOnBadge,
  getSimilarRecommendations,
  getTopListenedArtists,
  normalizeArtistKey,
  pickAffinitySeed,
  sanitizeArtistDisplayName,
} from '../services/artistAffinity'
import {
  getFollowingArtists,
  getLikedTracks,
  getPlaylists,
  getRecentPlays,
  subscribeLibraryUpdates,
  type RecentPlayItem,
  type UserPlaylist,
} from '../services/libraryStorage'
import {
  getListeningHistoryForUser,
  subscribeListeningHistory,
} from '../services/listeningHistory'
import {
  claimTrackKeys,
  clearHomeRecommendationsCache,
  getPersonalizedHomeData,
  isTrackUsed,
  takeExclusiveTracks,
  type BecauseYouListened,
  type FeaturedRelease,
  type GenreShelf,
  type PersonalizedMix,
  type SuggestedArtist,
} from '../services/recommendationService'
import { isSpotifyInCooldown, type SpotifyTrack } from '../services/spotify'

function formatProfileHandle(handle?: string): string {
  if (!handle) return '@usuario'
  return handle.startsWith('@') ? handle : `@${handle}`
}

function dedupeTracks(tracks: SpotifyTrack[]): SpotifyTrack[] {
  const seen = new Set<string>()
  const result: SpotifyTrack[] = []
  for (const track of tracks) {
    if (!track?.id || seen.has(track.id)) continue
    seen.add(track.id)
    result.push(track)
  }
  return result
}

export function Home() {
  const { profile, isAuthenticated } = useAuth()
  const favoriteGenres = profile.favoriteGenres ?? []
  const genresKey = useMemo(
    () => favoriteGenres.map((g) => g.trim().toLowerCase()).join('|'),
    [favoriteGenres],
  )
  const userId = isAuthenticated && profile.userId ? profile.userId : null
  const formattedHandle = formatProfileHandle(profile.handle)

  const [libraryPlaylists, setLibraryPlaylists] = useState<UserPlaylist[]>(() =>
    getPlaylists(),
  )
  const [recentPlays, setRecentPlays] = useState<RecentPlayItem[]>(() =>
    getRecentPlays(12),
  )
  const [featuredRelease, setFeaturedRelease] =
    useState<FeaturedRelease | null>(null)
  const [personalizedMixes, setPersonalizedMixes] = useState<PersonalizedMix[]>(
    [],
  )
  const [becauseYouListened, setBecauseYouListened] =
    useState<BecauseYouListened | null>(null)
  const [suggestedArtists, setSuggestedArtists] = useState<SuggestedArtist[]>(
    [],
  )
  const [newTracks, setNewTracks] = useState<SpotifyTrack[]>([])
  const [genreShelves, setGenreShelves] = useState<GenreShelf[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  /** Rotaciona o artista seed do hero a cada Atualizar. */
  const [seedRotation, setSeedRotation] = useState(0)
  /** Tick reativo: play / like / troca de conta. */
  const [affinityTick, setAffinityTick] = useState(0)

  useEffect(() => {
    setLibraryPlaylists(getPlaylists())
    return subscribeLibraryUpdates(() => {
      setLibraryPlaylists(getPlaylists())
      setRecentPlays(getRecentPlays(12))
      setAffinityTick((n) => n + 1)
    })
  }, [userId])

  useEffect(() => {
    return subscribeListeningHistory(() => {
      setAffinityTick((n) => n + 1)
    }, userId)
  }, [userId])

  useEffect(() => {
    setAffinityTick((n) => n + 1)
  }, [userId])

  useEffect(() => {
    let cancelled = false

    async function run() {
      try {
        const spotifyBlocked = isSpotifyInCooldown()

        if (reloadToken > 0) {
          setIsRefreshing(true)
          if (!spotifyBlocked) {
            clearHomeRecommendationsCache()
          }
        } else {
          setIsLoading(true)
        }
        setError(null)

        const data = await getPersonalizedHomeData({
          forceRefresh: reloadToken > 0 && !spotifyBlocked,
          favoriteGenres,
          userId,
          rotationSeed: seedRotation,
        })

        if (cancelled) return

        setFeaturedRelease(data.featuredRelease)
        setPersonalizedMixes(data.personalizedMixes)
        setBecauseYouListened(data.becauseYouListened)
        setSuggestedArtists(data.suggestedArtists)
        setNewTracks(data.newTracks)
        setGenreShelves(data.genreShelves ?? [])
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : 'Erro ao carregar recomendações',
          )
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false)
          setIsRefreshing(false)
        }
      }
    }

    void run()

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [genresKey, reloadToken, userId, seedRotation])

  const topArtists = useMemo(
    () => getTopListenedArtists(userId, 8),
    // affinityTick força recálculo após plays/curtidas
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, affinityTick],
  )

  const userHistory = useMemo(
    () => getListeningHistoryForUser(userId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, affinityTick],
  )

  const catalogTracks = useMemo(() => {
    return dedupeTracks([
      ...newTracks,
      ...genreShelves.flatMap((shelf) => shelf.tracks),
      ...personalizedMixes.flatMap((mix) => mix.tracks),
      ...(becauseYouListened?.tracks ?? []),
      ...(featuredRelease ? [featuredRelease.track] : []),
    ])
  }, [
    newTracks,
    genreShelves,
    personalizedMixes,
    becauseYouListened,
    featuredRelease,
  ])

  const catalogArtists = useMemo(() => {
    const fromSuggested = suggestedArtists.map((artist) => ({
      id: artist.id,
      name: artist.name,
      imageUrl: artist.imageUrl,
    }))
    const fromTracks = catalogTracks.flatMap((track) =>
      track.artists.map((artist) => ({
        id: artist.id || `name:${artist.name.toLowerCase()}`,
        name: artist.name,
        imageUrl: track.albumCoverUrl,
      })),
    )
    const seen = new Set<string>()
    const result = []
    for (const artist of [...fromSuggested, ...fromTracks]) {
      if (!artist.id || seen.has(artist.id)) continue
      seen.add(artist.id)
      result.push(artist)
    }
    return result
  }, [suggestedArtists, catalogTracks])

  const recentTrackIds = useMemo(
    () =>
      userHistory
        .filter((item) => item.type === 'track')
        .slice(0, 4)
        .map((item) => item.id),
    [userHistory],
  )

  /**
   * Montagem exclusiva da Home:
   * Hero → prateleiras de gênero → "Porque você ouviu".
   * usedTrackKeys garante zero repetição entre seções.
   */
  const {
    affinityFeatured,
    exclusiveGenreShelves,
    becauseYouShelves,
  } = useMemo(() => {
    const usedTrackKeys = new Set<string>()
    const personalize = {
      history: userHistory,
      liked: getLikedTracks(),
      userId,
      rotationSeed: seedRotation,
    }

    // 1) Card Hero
    let featured: FeaturedRelease | null = null
    const seed = pickAffinitySeed(topArtists, seedRotation)
    if (seed) {
      const similar = getSimilarRecommendations({
        seedArtist: seed,
        catalogTracks,
        catalogArtists,
        history: userHistory,
        favoriteGenres,
        excludeTrackIds: recentTrackIds,
        trackLimit: 8,
      })
      const track =
        similar.tracks.find((item) => item.id !== recentTrackIds[0]) ??
        similar.tracks[0] ??
        featuredRelease?.track ??
        null
      if (track) {
        claimTrackKeys(track, usedTrackKeys)
        featured = {
          track,
          badgeReason: buildBasedOnBadge(seed.artistName),
          seedArtistName: seed.artistName,
        }
      }
    }
    if (!featured && featuredRelease) {
      claimTrackKeys(featuredRelease.track, usedTrackKeys)
      featured = featuredRelease
    } else if (!featured && favoriteGenres[0] && catalogTracks[0]) {
      const fallbackTrack =
        catalogTracks.find((t) => !isTrackUsed(t, usedTrackKeys)) ??
        catalogTracks[0]
      claimTrackKeys(fallbackTrack, usedTrackKeys)
      featured = {
        track: fallbackTrack,
        badgeReason: `FEITO PARA VOCÊ • ${favoriteGenres[0].toUpperCase()}`,
      }
    }

    // 2) Prateleiras por gênero favorito (já vindas exclusivas do serviço; revalida)
    const shelves: GenreShelf[] = []
    for (const shelf of genreShelves) {
      const tracks = takeExclusiveTracks(
        shelf.tracks,
        usedTrackKeys,
        8,
        personalize,
      )
      if (tracks.length === 0) continue
      shelves.push({ ...shelf, tracks })
    }

    // 3) Porque você ouviu [Artista]
    const because: BecauseYouListened[] = []
    const seeds = topArtists.slice(0, 2)
    if (seeds.length === 0) {
      if (becauseYouListened && becauseYouListened.tracks.length > 0) {
        const tracks = takeExclusiveTracks(
          becauseYouListened.tracks,
          usedTrackKeys,
          8,
          personalize,
        )
        if (tracks.length > 0) {
          because.push({ ...becauseYouListened, tracks })
        }
      }
    } else {
      seeds.forEach((artistSeed, index) => {
        const similar = getSimilarRecommendations({
          seedArtist: artistSeed,
          catalogTracks,
          catalogArtists,
          history: userHistory,
          favoriteGenres,
          excludeTrackIds: [
            ...recentTrackIds,
            ...[...usedTrackKeys]
              .filter((key) => key.startsWith('id:'))
              .map((key) => key.slice(3)),
          ],
          trackLimit: 12,
          artistLimit: 6,
        })
        const pool =
          similar.tracks.length > 0
            ? similar.tracks
            : index === 0
              ? becauseYouListened?.tracks ?? []
              : []
        const tracks = takeExclusiveTracks(pool, usedTrackKeys, 8, personalize)
        if (tracks.length === 0) return
        because.push({
          seedArtistName: artistSeed.artistName,
          tracks,
          similarArtists: similar.artists,
          title:
            index === 0
              ? `Porque você ouviu ${artistSeed.artistName}`
              : `Semelhantes a ${artistSeed.artistName}`,
        })
      })
    }

    return {
      affinityFeatured: featured,
      exclusiveGenreShelves: shelves,
      becauseYouShelves: because,
    }
  }, [
    topArtists,
    seedRotation,
    catalogTracks,
    catalogArtists,
    userHistory,
    favoriteGenres,
    recentTrackIds,
    featuredRelease,
    genreShelves,
    becauseYouListened,
    userId,
  ])

  const affinitySuggested = useMemo((): SuggestedArtist[] => {
    const followed = getFollowingArtists()
    const followedKeys = new Set<string>()
    for (const artist of followed) {
      if (artist.id) followedKeys.add(artist.id)
      const key = normalizeArtistKey(artist.name)
      if (key) followedKeys.add(key)
    }

    const officialImageById = new Map(
      suggestedArtists
        .filter((artist) => artist.imageUrl?.trim())
        .map((artist) => [artist.id, artist.imageUrl] as const),
    )

    const isFollowed = (artist: { id?: string; name?: string }) => {
      if (artist.id && followedKeys.has(artist.id)) return true
      const key = normalizeArtistKey(artist.name ?? '')
      return Boolean(key && followedKeys.has(key))
    }

    const withOfficialImage = (artist: SuggestedArtist): SuggestedArtist => ({
      ...artist,
      name: sanitizeArtistDisplayName(artist.name) || artist.name,
      imageUrl: officialImageById.get(artist.id) || artist.imageUrl || '',
    })

    const seeds = (() => {
      const picked: typeof topArtists = []
      const seen = new Set<string>()
      const push = (artistId: string, artistName: string) => {
        const name = sanitizeArtistDisplayName(artistName) || artistName
        const key = normalizeArtistKey(name) || artistId
        if (!key || seen.has(key)) return
        seen.add(key)
        picked.push({ artistId, artistName: name, score: 0 })
      }
      for (const seed of topArtists.slice(0, 6)) {
        push(seed.artistId, seed.artistName)
        if (picked.length >= 5) break
      }
      for (const artist of followed.slice(0, 6)) {
        if (picked.length >= 5) break
        push(artist.id, artist.name)
      }
      return picked.slice(0, 5)
    })()

    const SUGGESTED_LIMIT = 18

    if (seeds.length === 0) {
      return suggestedArtists
        .filter((artist) => !isFollowed(artist))
        .map((artist) =>
          withOfficialImage({
            ...artist,
            imageUrl: '',
            genreTag:
              artist.genreTag ||
              (favoriteGenres[0]
                ? `No estilo de ${favoriteGenres[0]}`
                : 'Artista'),
          }),
        )
        .slice(0, SUGGESTED_LIMIT)
    }

    const buckets: SuggestedArtist[][] = seeds.map((seed) => {
      const similar = getSimilarRecommendations({
        seedArtist: seed,
        catalogTracks,
        catalogArtists,
        history: userHistory,
        favoriteGenres,
        artistLimit: 8,
      })
      const bucket: SuggestedArtist[] = []
      for (const artist of similar.artists) {
        if (isFollowed(artist)) continue
        bucket.push(
          withOfficialImage({
            ...artist,
            imageUrl: '',
            genreTag:
              artist.genreTag ||
              `Semelhante a ${sanitizeArtistDisplayName(seed.artistName) || seed.artistName}`,
          }),
        )
        if (bucket.length >= 6) break
      }
      return bucket
    })

    const ranked: SuggestedArtist[] = []
    const seen = new Set<string>()
    for (let slot = 0; slot < 6; slot++) {
      for (const bucket of buckets) {
        const candidate = bucket[slot]
        if (!candidate || seen.has(candidate.id)) continue
        seen.add(candidate.id)
        ranked.push(candidate)
        if (ranked.length >= SUGGESTED_LIMIT) break
      }
      if (ranked.length >= SUGGESTED_LIMIT) break
    }

    for (const artist of suggestedArtists) {
      if (ranked.length >= SUGGESTED_LIMIT) break
      if (seen.has(artist.id) || isFollowed(artist)) continue
      seen.add(artist.id)
      ranked.push(
        withOfficialImage({
          ...artist,
          imageUrl: '',
          genreTag:
            artist.genreTag ||
            (favoriteGenres[0]
              ? `No estilo de ${favoriteGenres[0]}`
              : 'Artista'),
        }),
      )
    }

    return ranked.slice(0, SUGGESTED_LIMIT)
  }, [
    topArtists,
    catalogTracks,
    catalogArtists,
    userHistory,
    favoriteGenres,
    suggestedArtists,
    affinityTick,
  ])

  function handleRefresh() {
    setSeedRotation((n) => n + 1)
    setReloadToken((n) => n + 1)
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <MainContent
        libraryPlaylists={libraryPlaylists}
        recentPlays={recentPlays}
        featuredRelease={affinityFeatured}
        personalizedMixes={personalizedMixes}
        becauseYouListened={becauseYouShelves[0] ?? null}
        becauseYouShelves={becauseYouShelves}
        suggestedArtists={affinitySuggested}
        newTracks={newTracks}
        genreShelves={exclusiveGenreShelves}
        favoriteGenres={favoriteGenres}
        isLoading={isLoading}
        error={error}
        userHandle={formattedHandle}
        refreshControl={
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isLoading || isRefreshing}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-cyan-400/30 hover:text-cyan-300 disabled:opacity-50"
            aria-label="Atualizar recomendações"
          >
            <RefreshCw
              className={`size-3 ${isRefreshing ? 'animate-spin' : ''}`}
              strokeWidth={1.5}
            />
            Atualizar
          </button>
        }
        onRefreshArtists={handleRefresh}
      />
      <RightSidebar
        variant="rail"
        artists={affinitySuggested}
        newTracks={newTracks.slice(0, 6)}
        onRefreshArtists={handleRefresh}
      />
    </div>
  )
}
