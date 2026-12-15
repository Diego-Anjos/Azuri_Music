import type { LikedTrackEntry, UserPlaylist } from '../services/libraryStorage'
import type { ListeningHistoryItem } from '../services/listeningHistory'
import { sortListeningHistory } from '../services/listeningHistory'
import type { SpotifyTrack } from '../services/spotify'
import { artistCapKeyFromSubtitle } from '../services/tasteProfile'
import type { PlayerTrack } from '../store/usePlayerStore'
import { matchesUserGenres, textMatchesUserGenres } from './genreMatch'

/** Teto de diversidade nos atalhos rápidos da Home. */
const MAX_TRACKS_PER_ARTIST = 2

export type PersonalizedShortcut = {
  id: string
  type: 'track' | 'playlist'
  title: string
  subtitle: string
  coverUrl: string
  genre: string
  href?: string
  track?: PlayerTrack
}

export type CatalogShortcutSeed = {
  id: string
  type: 'track' | 'playlist'
  title: string
  subtitle: string
  coverUrl: string
  genre: string
  href?: string
  track?: PlayerTrack
}

export type GetPersonalizedShortcutsInput = {
  history: ListeningHistoryItem[]
  likedTracks: LikedTrackEntry[]
  userPlaylists: UserPlaylist[]
  favoriteGenres: string[]
  /** Chip ativo em "Feito para você"; null = todos os estilos. */
  selectedGenre: string | null
  /** Faixas/playlists do catálogo (Home) para fallback por gênero. */
  catalogSeeds?: CatalogShortcutSeed[]
  limit?: number
}

function itemMatchesGenre(
  title: string,
  subtitle: string,
  genre: string,
  selected: string,
): boolean {
  if (!selected) return true
  if (genre && matchesUserGenres(genre, [selected])) return true
  const haystack = `${title} ${subtitle} ${genre}`
  return (
    textMatchesUserGenres(haystack, [selected]) ||
    matchesUserGenres(haystack, [selected])
  )
}

function likedToShortcut(track: LikedTrackEntry): PersonalizedShortcut {
  const subtitle =
    track.artists?.map((a) => a.name).filter(Boolean).join(', ') || 'Faixa'
  return {
    id: track.id,
    type: 'track',
    title: track.name,
    subtitle,
    coverUrl: track.album?.images?.[0]?.url ?? '',
    genre: '',
    track: {
      id: track.id,
      name: track.name,
      artists: track.artists,
      album: track.album,
      duration_ms: track.duration_ms,
      audioUrl: track.audioUrl,
      videoUrl: track.videoUrl,
    },
  }
}

function playlistToShortcut(playlist: UserPlaylist): PersonalizedShortcut {
  return {
    id: playlist.id,
    type: 'playlist',
    title: playlist.name,
    subtitle: 'Playlist',
    coverUrl: playlist.coverUrl,
    genre: '',
    href: `/playlist/${playlist.id}`,
  }
}

function historyToShortcut(item: ListeningHistoryItem): PersonalizedShortcut {
  const shortcut: PersonalizedShortcut = {
    id: item.id,
    type: item.type,
    title: item.title,
    subtitle: item.subtitle,
    coverUrl: item.coverUrl,
    genre: item.genre,
  }

  if (item.type === 'playlist') {
    shortcut.href = `/playlist/${item.id}`
  } else {
    shortcut.track = {
      id: item.id,
      name: item.title,
      artists:
        item.artists && item.artists.length > 0
          ? item.artists
          : [{ name: item.subtitle || 'Artista' }],
      album:
        item.album ??
        (item.coverUrl
          ? { images: [{ url: item.coverUrl }] }
          : null),
      duration_ms: item.duration_ms,
    }
  }

  return shortcut
}

function catalogToShortcut(seed: CatalogShortcutSeed): PersonalizedShortcut {
  return {
    id: seed.id,
    type: seed.type,
    title: seed.title,
    subtitle: seed.subtitle,
    coverUrl: seed.coverUrl,
    genre: seed.genre,
    href: seed.href,
    track: seed.track,
  }
}

/**
 * Monta sempre até `limit` atalhos únicos (sem duplicar IDs), na ordem:
 * 1) histórico (playCount + recência)
 * 2) curtidas recentes + playlists da biblioteca
 * 3) fallback do catálogo pelos gêneros favoritos
 *
 * Com `selectedGenre`, prioriza itens daquele estilo em cada etapa.
 */
export function getPersonalizedShortcuts({
  history,
  likedTracks,
  userPlaylists,
  favoriteGenres,
  selectedGenre,
  catalogSeeds = [],
  limit = 6,
}: GetPersonalizedShortcutsInput): PersonalizedShortcut[] {
  const items: PersonalizedShortcut[] = []
  const seen = new Set<string>()
  const perArtist = new Map<string, number>()

  const pushUnique = (item: PersonalizedShortcut) => {
    if (items.length >= limit) return
    const key = `${item.type}:${item.id}`
    if (seen.has(key)) return

    // Diversidade: no máx. 2 faixas do mesmo artista (playlists livres)
    if (item.type === 'track') {
      const artistKey = artistCapKeyFromSubtitle(
        item.subtitle || item.track?.artists?.[0]?.name || '',
      )
      if (artistKey) {
        const count = perArtist.get(artistKey) ?? 0
        if (count >= MAX_TRACKS_PER_ARTIST) return
        perArtist.set(artistKey, count + 1)
      }
    }

    seen.add(key)
    items.push(item)
  }

  const genreFilter = selectedGenre?.trim() || null
  const genresForFallback = genreFilter
    ? [genreFilter]
    : favoriteGenres.filter(Boolean)

  const weekAgo = Date.now() - 7 * 86_400_000
  const sortedHistory = sortListeningHistory(history)
  const weeklyHistory = sortedHistory.filter(
    (item) => (item.lastPlayedAt ?? 0) >= weekAgo || (item.playCount ?? 0) > 1,
  )
  const historyPool =
    weeklyHistory.length > 0 ? weeklyHistory : sortedHistory

  const matchingHistory = genreFilter
    ? historyPool.filter((item) =>
        itemMatchesGenre(item.title, item.subtitle, item.genre, genreFilter),
      )
    : historyPool
  const otherHistory = genreFilter
    ? sortedHistory.filter(
        (item) =>
          !itemMatchesGenre(item.title, item.subtitle, item.genre, genreFilter),
      )
    : []

  // Curtidas recentes
  const likedSorted = [...likedTracks].sort(
    (a, b) => (b.likedAt ?? 0) - (a.likedAt ?? 0),
  )
  const likedMatching = genreFilter
    ? likedSorted.filter((track) => {
        const subtitle =
          track.artists?.map((a) => a.name).join(', ') ?? ''
        return itemMatchesGenre(track.name, subtitle, '', genreFilter)
      })
    : likedSorted

  // Playlists do usuário (ordem da biblioteca = mais recentes primeiro)
  const playlistsMatching = genreFilter
    ? userPlaylists.filter((playlist) =>
        itemMatchesGenre(playlist.name, 'Playlist', '', genreFilter),
      )
    : userPlaylists

  // Intercala: ouvidos da semana → curtidas → playlists (diversidade de artista)
  const historyQ = matchingHistory.map(historyToShortcut)
  const likedQ = likedMatching.map(likedToShortcut)
  const playlistQ = playlistsMatching.map(playlistToShortcut)
  const maxLen = Math.max(historyQ.length, likedQ.length, playlistQ.length)
  for (let i = 0; i < maxLen && items.length < limit; i++) {
    if (historyQ[i]) pushUnique(historyQ[i])
    if (likedQ[i]) pushUnique(likedQ[i])
    if (playlistQ[i]) pushUnique(playlistQ[i])
  }

  // Completa com resto do histórico / curtidas / playlists (sem filtro de chip)
  if (genreFilter && items.length < limit) {
    for (const item of otherHistory) pushUnique(historyToShortcut(item))
    for (const track of likedSorted) pushUnique(likedToShortcut(track))
    for (const playlist of userPlaylists) {
      pushUnique(playlistToShortcut(playlist))
    }
  }

  // Só playlists reais da conta (nunca Mix Neon / Focus Flow / mixes fictícios)
  const isRealPlaylistSeed = (seed: CatalogShortcutSeed) =>
    seed.type !== 'playlist' ||
    Boolean(seed.href?.startsWith('/playlist/'))

  // Fallback catálogo por gêneros favoritos / chip ativo
  if (items.length < limit && genresForFallback.length > 0) {
    const catalogMatching = catalogSeeds.filter(
      (seed) =>
        isRealPlaylistSeed(seed) &&
        (itemMatchesGenre(
          seed.title,
          seed.subtitle,
          seed.genre,
          genresForFallback[0] ?? '',
        ) ||
          genresForFallback.some((g) =>
            itemMatchesGenre(seed.title, seed.subtitle, seed.genre, g),
          )),
    )
    for (const seed of catalogMatching) {
      pushUnique(catalogToShortcut(seed))
    }
  }

  // Último recurso: qualquer seed do catálogo (sem playlists fictícias)
  if (items.length < limit) {
    for (const seed of catalogSeeds) {
      if (!isRealPlaylistSeed(seed)) continue
      pushUnique(catalogToShortcut(seed))
    }
  }

  return items.slice(0, limit)
}

/** Converte faixas Spotify em seeds de fallback para atalhos. */
export function tracksToCatalogSeeds(
  tracks: SpotifyTrack[],
  genre = '',
): CatalogShortcutSeed[] {
  return tracks.map((track) => ({
    id: track.id,
    type: 'track' as const,
    title: track.name,
    subtitle: track.artistName,
    coverUrl: track.albumCoverUrl,
    genre,
    track: {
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
    },
  }))
}
