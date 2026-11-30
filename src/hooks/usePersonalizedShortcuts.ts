import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../contexts/AuthContext'
import {
  getLikedTracks,
  getPlaylists,
  subscribeLibraryUpdates,
  type LikedTrackEntry,
  type UserPlaylist,
} from '../services/libraryStorage'
import {
  getListeningHistoryForUser,
  resolveListeningUserId,
  subscribeListeningHistory,
  type ListeningHistoryItem,
} from '../services/listeningHistory'
import {
  getPersonalizedShortcuts,
  type CatalogShortcutSeed,
  type PersonalizedShortcut,
} from '../utils/personalizedShortcuts'

type UsePersonalizedShortcutsOptions = {
  selectedGenre?: string | null
  catalogSeeds?: CatalogShortcutSeed[]
  limit?: number
}

/**
 * Atalhos reativos: atualiza ao tocar faixas, curtir, criar playlists
 * ou trocar de conta — sempre isolado por user.$id.
 */
export function usePersonalizedShortcuts(
  options: UsePersonalizedShortcutsOptions = {},
): PersonalizedShortcut[] {
  const { selectedGenre = null, catalogSeeds = [], limit = 6 } = options
  const { profile, isAuthenticated } = useAuth()
  // Mesma resolução usada em recordListeningPlay — evita divergência de chave
  const userId =
    isAuthenticated && profile.userId
      ? profile.userId
      : resolveListeningUserId()
  const favoriteGenres = profile.favoriteGenres ?? []
  const genresKey = useMemo(
    () => favoriteGenres.map((g) => g.trim().toLowerCase()).join('|'),
    [favoriteGenres],
  )

  const [history, setHistory] = useState<ListeningHistoryItem[]>(() =>
    getListeningHistoryForUser(userId),
  )
  const [likedTracks, setLikedTracks] = useState<LikedTrackEntry[]>(() =>
    getLikedTracks(),
  )
  const [userPlaylists, setUserPlaylists] = useState<UserPlaylist[]>(() =>
    getPlaylists(),
  )
  const [libraryTick, setLibraryTick] = useState(0)

  useEffect(() => {
    setHistory(getListeningHistoryForUser(userId))
  }, [userId])

  useEffect(() => {
    return subscribeListeningHistory(() => {
      setHistory(getListeningHistoryForUser(userId))
    }, userId)
  }, [userId])

  useEffect(() => {
    const refreshLibrary = () => {
      setLikedTracks(getLikedTracks())
      setUserPlaylists(getPlaylists())
      setLibraryTick((n) => n + 1)
    }
    refreshLibrary()
    return subscribeLibraryUpdates(refreshLibrary)
  }, [userId])

  const stableFavorites = useMemo(
    () => favoriteGenres,
    // genresKey estabiliza mudanças de conteúdo
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [genresKey],
  )

  return useMemo(
    () =>
      getPersonalizedShortcuts({
        history,
        likedTracks,
        userPlaylists,
        favoriteGenres: stableFavorites,
        selectedGenre,
        catalogSeeds,
        limit,
      }),
    [
      history,
      likedTracks,
      userPlaylists,
      stableFavorites,
      selectedGenre,
      catalogSeeds,
      limit,
      libraryTick,
    ],
  )
}
