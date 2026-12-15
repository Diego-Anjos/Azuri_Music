import { RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { MainContent } from '../components/layout/MainContent'
import { RightSidebar } from '../components/layout/RightSidebar'
import { useAuth } from '../contexts/AuthContext'
import {
  getPlaylists,
  getRecentPlays,
  subscribeLibraryUpdates,
  type RecentPlayItem,
  type UserPlaylist,
} from '../services/libraryStorage'
import { subscribeTasteSignals } from '../services/listeningHistoryService'
import {
  clearHomeRecommendationsCache,
  getHomeRecommendations,
  type PersonalizedHomeData,
} from '../services/recommendationService'
import { getWeightedTasteProfile } from '../services/tasteProfile'

function formatProfileHandle(handle?: string): string {
  if (!handle) return '@usuario'
  return handle.startsWith('@') ? handle : `@${handle}`
}

type HomeState = {
  /** Dono das recomendações — evita exibir a Home de outra conta. */
  ownerKey: string
  data: PersonalizedHomeData
}

export function Home() {
  const { profile, isAuthenticated } = useAuth()
  const userId = isAuthenticated && profile.userId ? profile.userId : null
  const ownerKey = userId ?? 'guest'
  const formattedHandle = formatProfileHandle(profile.handle)

  // Identidade estável: só muda quando a lista de gêneros muda de fato
  const genresSerialized = JSON.stringify(profile.favoriteGenres ?? [])
  const favoriteGenres = useMemo(
    () => JSON.parse(genresSerialized) as string[],
    [genresSerialized],
  )

  const [libraryPlaylists, setLibraryPlaylists] = useState<UserPlaylist[]>(() =>
    getPlaylists(),
  )
  const [recentPlays, setRecentPlays] = useState<RecentPlayItem[]>(() =>
    getRecentPlays(12),
  )
  const [home, setHome] = useState<HomeState | null>(null)
  const [isFetching, setIsFetching] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [rotationSeed, setRotationSeed] = useState(0)
  const [tasteTick, setTasteTick] = useState(0)
  const forceRefreshRef = useRef(false)

  useEffect(() => {
    const sync = () => {
      setLibraryPlaylists(getPlaylists())
      setRecentPlays(getRecentPlays(12))
    }
    sync()
    return subscribeLibraryUpdates(sync)
  }, [userId])

  useEffect(
    () => subscribeTasteSignals(() => setTasteTick((n) => n + 1), userId),
    [userId],
  )

  // Só refaz a Home quando o top de artistas/gêneros muda (não a cada play)
  const tasteSignature = useMemo(
    () => getWeightedTasteProfile({ userId, favoriteGenres }).signature,
    // tasteTick: novo sinal de escuta/curtida/follow
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, favoriteGenres, tasteTick],
  )

  useEffect(() => {
    let cancelled = false
    const forceRefresh = forceRefreshRef.current
    forceRefreshRef.current = false
    setIsFetching(true)
    setError(null)

    getHomeRecommendations({ userId, favoriteGenres, rotationSeed, forceRefresh })
      .then((data) => {
        if (!cancelled) setHome({ ownerKey: userId ?? 'guest', data })
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(
          err instanceof Error ? err.message : 'Erro ao carregar recomendações',
        )
      })
      .finally(() => {
        if (!cancelled) setIsFetching(false)
      })

    return () => {
      cancelled = true
    }
  }, [userId, favoriteGenres, tasteSignature, rotationSeed])

  const data = home?.ownerKey === ownerKey ? home.data : null
  const isLoading = !data && isFetching
  const isRefreshing = Boolean(data) && isFetching

  function handleRefresh() {
    clearHomeRecommendationsCache()
    forceRefreshRef.current = true
    setRotationSeed((n) => n + 1)
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <MainContent
        libraryPlaylists={libraryPlaylists}
        recentPlays={recentPlays}
        featuredRelease={data?.featuredRelease ?? null}
        personalizedMixes={data?.personalizedMixes ?? []}
        mixesTitle={data?.mixesTitle}
        becauseYouListened={data?.becauseYouShelves[0] ?? null}
        becauseYouShelves={data?.becauseYouShelves ?? []}
        suggestedArtists={data?.suggestedArtists ?? []}
        newTracks={data?.newTracks ?? []}
        genreShelves={data?.genreShelves ?? []}
        communityShelf={data?.communityShelf ?? null}
        favoriteGenres={favoriteGenres}
        styleChips={data?.styleChips ?? []}
        isLoading={isLoading}
        error={data ? null : error}
        userHandle={formattedHandle}
        refreshControl={
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isFetching}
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
        artists={data?.suggestedArtists ?? []}
        newTracks={(data?.newTracks ?? []).slice(0, 6)}
        onRefreshArtists={handleRefresh}
      />
    </div>
  )
}
