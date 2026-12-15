import { Check, Clock3, Play, Plus, Search, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { showToast } from '../components/AzuriToast'
import { CoverImage } from '../components/CoverImage'
import { PlaylistCoverEditable } from '../components/PlaylistCoverEditable'
import { useAuth } from '../contexts/AuthContext'
import {
  addTrackToPlaylist,
  getLikedTracks,
  getPlaylistById,
  isTrackInPlaylist,
  removeTrackFromPlaylist,
  subscribeLibraryUpdates,
  type LibraryTrack,
} from '../services/libraryStorage'
import { recordListeningPlay } from '../services/listeningHistory'
import { uploadPlaylistCover } from '../services/playlistsService'
import {
  getPlaylistDetails,
  searchTracksByQuery,
  type SpotifyPlaylistDetails,
  type SpotifyTrack,
} from '../services/spotify'
import { getUserProfile } from '../services/userProfileService'
import {
  usePlayerStore,
  type PlayerTrack,
} from '../store/usePlayerStore'
import { formatHandle } from '../utils/userIdentity'

function localPlaylistSubtitle(
  local: NonNullable<ReturnType<typeof getPlaylistById>>,
): string {
  const description = local.description?.trim()
  if (description) return description
  const handle = formatHandle(getUserProfile(), 'Você')
  return `Playlist • ${handle}`
}

function toSpotifyPlaylistDetails(
  local: NonNullable<ReturnType<typeof getPlaylistById>>,
): SpotifyPlaylistDetails {
  return {
    id: local.id,
    name: local.name,
    description: localPlaylistSubtitle(local),
    imageUrl: local.coverUrl,
    ownerName: formatHandle(getUserProfile(), 'Você'),
    tracks: {
      total: local.tracks.length,
      items: local.tracks.map((track) => ({
        track: {
          id: track.id,
          name: track.name,
          duration_ms: track.duration_ms ?? 0,
          artists: track.artists,
          album: track.album
            ? {
                name: track.album.name,
                release_date: track.album.release_date,
                images: track.album.images ?? null,
              }
            : null,
        },
      })),
    },
  }
}

function spotifyTrackToPlayerTrack(track: SpotifyTrack): PlayerTrack {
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

const ICON_STROKE = 1.5
const SEARCH_DEBOUNCE_MS = 350

function formatDuration(ms: number) {
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${seconds.toString().padStart(2, '0')}`
}

function PlaylistSkeleton() {
  return (
    <div className="animate-pulse">
      <header className="flex min-w-0 flex-col items-center gap-6 px-4 pb-6 pt-6 text-center md:flex-row md:items-end md:px-8 md:pt-8 md:text-left">
        <div className="mx-auto size-[180px] shrink-0 rounded-md bg-[#111827] min-[380px]:size-[200px] sm:size-[220px] md:mx-0 md:size-56" />
        <div className="min-w-0 flex-1 space-y-3 pb-1">
          <div className="h-3 w-16 rounded bg-white/10" />
          <div className="h-10 w-2/3 max-w-md rounded bg-white/10" />
          <div className="h-4 w-1/2 max-w-sm rounded bg-white/5" />
          <div className="h-4 w-32 rounded bg-white/5" />
        </div>
      </header>

      <section className="px-2 pb-8 md:px-6">
        <div className="mb-2 grid grid-cols-[28px_minmax(0,1fr)_minmax(4.5rem,auto)] gap-3 border-b border-white/10 px-3 pb-2 sm:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_72px]">
          <div className="mx-auto h-3 w-4 rounded bg-white/5" />
          <div className="h-3 w-12 rounded bg-white/5" />
          <div className="hidden h-3 w-14 rounded bg-white/5 sm:block" />
          <div className="ml-auto h-3 w-4 rounded bg-white/5" />
        </div>

        <ul className="space-y-1">
          {Array.from({ length: 8 }).map((_, index) => (
            <li
              key={index}
              className="grid grid-cols-[28px_minmax(0,1fr)_minmax(4.5rem,auto)] items-center gap-3 px-3 py-2 sm:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_72px]"
            >
              <div className="mx-auto h-3 w-4 rounded bg-white/5" />
              <div className="flex min-w-0 items-center gap-3">
                <div className="size-10 shrink-0 rounded bg-[#111827]" />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="h-3 w-3/4 rounded bg-white/10" />
                  <div className="h-3 w-1/2 rounded bg-white/5 sm:hidden" />
                </div>
              </div>
              <div className="hidden h-3 w-2/3 rounded bg-white/5 sm:block" />
              <div className="ml-auto h-3 w-8 rounded bg-white/5" />
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}

type SearchHit = {
  track: PlayerTrack
  coverUrl?: string
  source: 'local' | 'catalog'
}

function searchLocalTracks(query: string): SearchHit[] {
  const q = query.trim().toLowerCase()
  if (!q) return []

  const hits: SearchHit[] = []
  const seen = new Set<string>()

  for (const track of getLikedTracks()) {
    const blob = `${track.name} ${track.artists.map((a) => a.name).join(' ')}`.toLowerCase()
    if (!blob.includes(q) || seen.has(track.id)) continue
    seen.add(track.id)
    hits.push({
      track,
      coverUrl: track.album?.images?.[0]?.url,
      source: 'local',
    })
  }

  return hits
}

export function Playlist() {
  const { id } = useParams<{ id: string }>()
  const { isAuthenticated } = useAuth()
  const playTrack = usePlayerStore((state) => state.playTrack)

  const [playlist, setPlaylist] = useState<SpotifyPlaylistDetails | null>(null)
  const [isLocal, setIsLocal] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [coverUploading, setCoverUploading] = useState(false)

  const [findQuery, setFindQuery] = useState('')
  const [findResults, setFindResults] = useState<SearchHit[]>([])
  const [findLoading, setFindLoading] = useState(false)
  const [justAddedIds, setJustAddedIds] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    if (!id) return

    let cancelled = false

    async function loadPlaylist() {
      try {
        setIsLoading(true)
        setError(null)

        const local = getPlaylistById(id!)
        if (local) {
          if (!cancelled) {
            setPlaylist(toSpotifyPlaylistDetails(local))
            setIsLocal(true)
            setIsLoading(false)
          }
          return
        }

        const data = await getPlaylistDetails(id!)
        if (!cancelled) {
          setIsLocal(false)
          if (!data) {
            setPlaylist(null)
            setError('Erro ao carregar playlist')
          } else {
            setPlaylist(data)
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Erro ao carregar playlist',
          )
        }
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }

    void loadPlaylist()

    const unsubscribe = subscribeLibraryUpdates(() => {
      const local = getPlaylistById(id!)
      if (local) {
        setPlaylist(toSpotifyPlaylistDetails(local))
        setIsLocal(true)
      }
    })

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [id])

  useEffect(() => {
    if (!isLocal || !id) {
      setFindResults([])
      return
    }

    const q = findQuery.trim()
    if (q.length < 2) {
      setFindResults([])
      setFindLoading(false)
      return
    }

    let cancelled = false
    setFindLoading(true)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const localHits = searchLocalTracks(q)
          const catalog = await searchTracksByQuery(q, 12)
          if (cancelled) return

          const seen = new Set(localHits.map((hit) => hit.track.id))
          const catalogHits: SearchHit[] = catalog
            .filter((track) => !seen.has(track.id))
            .map((track) => ({
              track: spotifyTrackToPlayerTrack(track),
              coverUrl: track.albumCoverUrl,
              source: 'catalog' as const,
            }))

          setFindResults([...localHits, ...catalogHits].slice(0, 20))
        } catch {
          if (!cancelled) {
            setFindResults(searchLocalTracks(q))
          }
        } finally {
          if (!cancelled) setFindLoading(false)
        }
      })()
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [findQuery, isLocal, id])

  const trackItems = playlist?.tracks?.items ?? []
  const trackCount =
    playlist?.tracks?.total ?? playlist?.tracks?.items?.length ?? 0
  const playlistQueue = trackItems
    .map((item) => item.track)
    .filter((track): track is NonNullable<typeof track> => track != null)

  const playlistTrackIds = useMemo(() => {
    const ids = new Set<string>()
    for (const track of playlistQueue) ids.add(track.id)
    return ids
  }, [playlistQueue])

  function playFromPlaylist(
    track: (typeof playlistQueue)[number],
    queue = playlistQueue,
  ) {
    if (playlist) {
      recordListeningPlay({
        id: playlist.id,
        type: 'playlist',
        title: playlist.name,
        subtitle: playlist.ownerName || 'Playlist',
        coverUrl: playlist.imageUrl,
      })
    }
    void playTrack(track, queue)
  }

  function handleRemoveTrack(trackId: string, trackName: string) {
    if (!id || !isLocal) return
    const removed = removeTrackFromPlaylist(id, trackId)
    if (!removed) return
    setJustAddedIds((prev) => {
      if (!prev.has(trackId)) return prev
      const next = new Set(prev)
      next.delete(trackId)
      return next
    })
    showToast({
      title: `Removida de ${playlist?.name ?? 'playlist'}`,
      subtitle: trackName,
      variant: 'success',
    })
  }

  function handleAddSearchHit(hit: SearchHit) {
    if (!id || !isLocal) return
    const already =
      isTrackInPlaylist(id, hit.track.id) || playlistTrackIds.has(hit.track.id)
    if (already) {
      setJustAddedIds((prev) => new Set(prev).add(hit.track.id))
      return
    }

    const track: LibraryTrack = hit.track
    const added = addTrackToPlaylist(id, track)
    if (!added) return

    setJustAddedIds((prev) => new Set(prev).add(hit.track.id))
    showToast({
      title: `Adicionada a ${playlist?.name ?? 'playlist'}`,
      subtitle: hit.track.name,
      variant: 'success',
    })
  }

  async function handleCoverSelected(file: File) {
    if (!id || !isLocal) return
    if (!isAuthenticated) {
      showToast({
        title: 'Faça login para alterar a capa',
        variant: 'error',
      })
      return
    }

    setCoverUploading(true)
    try {
      const url = await uploadPlaylistCover(id, file)
      // Estado local já atualizado em setPlaylistCoverLocal; reforça o cabeçalho.
      setPlaylist((prev) => (prev ? { ...prev, imageUrl: url } : prev))
      showToast({
        title: 'Capa atualizada',
        subtitle: playlist?.name,
        variant: 'success',
      })
    } catch (err) {
      console.error('[Azuri] Falha ao persistir capa da playlist:', err)
      showToast({
        title:
          err instanceof Error ? err.message : 'Não foi possível salvar a capa',
        variant: 'error',
      })
    } finally {
      setCoverUploading(false)
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-gradient-to-b from-[#1E293B] to-[#0B0F19] pb-[calc(10rem+env(safe-area-inset-bottom))] md:pb-28">
      {isLoading && <PlaylistSkeleton />}

      {!isLoading && error && (
        <p className="px-4 pt-8 text-sm text-red-400 md:px-8">{error}</p>
      )}

      {!isLoading && !error && playlist && (
        <>
          <header className="flex min-w-0 flex-col items-center gap-6 px-4 pb-6 pt-6 text-center md:flex-row md:items-end md:px-8 md:pt-8 md:text-left">
            {isLocal ? (
              <PlaylistCoverEditable
                coverUrl={playlist.imageUrl || ''}
                alt={playlist.name}
                wrapperClassName="mx-auto size-[180px] shrink-0 rounded-md shadow-2xl shadow-black/50 min-[380px]:size-[200px] sm:size-[220px] md:mx-0 md:size-56"
                className="rounded-md"
                uploading={coverUploading}
                onFileSelected={(file) => {
                  void handleCoverSelected(file)
                }}
                onValidationError={(message) => {
                  showToast({ title: message, variant: 'error' })
                }}
              />
            ) : playlist.imageUrl ? (
              <div className="mx-auto size-[180px] shrink-0 overflow-hidden rounded-md shadow-2xl shadow-black/50 min-[380px]:size-[200px] sm:size-[220px] md:mx-0 md:size-56">
                <CoverImage
                  src={playlist.imageUrl}
                  alt={playlist.name}
                  className="h-full w-full object-cover"
                />
              </div>
            ) : (
              <div className="mx-auto size-[180px] shrink-0 rounded-md bg-[#111827] min-[380px]:size-[200px] sm:size-[220px] md:mx-0 md:size-56" />
            )}

            <div className="min-w-0 flex-1">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-[#F8FAFC]">
                Playlist
              </p>
              <h1 className="mb-3 break-words text-3xl font-bold tracking-tight text-[#F8FAFC] [overflow-wrap:anywhere] sm:text-5xl md:text-6xl">
                {playlist.name}
              </h1>
              {playlist.description && (
                <p className="mb-3 line-clamp-2 break-words text-sm text-[#94A3B8]">
                  {playlist.description.replace(/<[^>]+>/g, '')}
                </p>
              )}
              <p className="text-sm text-[#F8FAFC]">
                <span className="font-semibold">{playlist.ownerName}</span>
                <span className="text-[#94A3B8]"> · {trackCount} faixas</span>
              </p>
            </div>
          </header>

          <section className="px-2 pb-4 md:px-6">
            <div
              className={`grid grid-cols-[28px_minmax(0,1fr)_minmax(4.5rem,auto)] gap-3 border-b border-white/10 px-3 pb-2 text-xs font-medium uppercase tracking-wider text-[#94A3B8] ${
                isLocal
                  ? 'sm:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_56px_72px]'
                  : 'sm:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_72px]'
              }`}
            >
              <span className="text-center">#</span>
              <span>Título</span>
              <span className="hidden sm:block">Artista</span>
              {isLocal ? <span className="hidden sm:block" aria-hidden /> : null}
              <span className="flex justify-end">
                <Clock3 className="size-4" strokeWidth={ICON_STROKE} />
              </span>
            </div>

            <ul>
              {playlist.tracks.items.map((item, index) => {
                const track = item.track
                if (!track) return null

                const coverUrl =
                  track.album?.images?.[0]?.url || playlist.imageUrl
                const artistName =
                  track.artists?.[0]?.name ?? 'Artista desconhecido'

                return (
                  <li
                    key={`${track.id}-${index}`}
                    className={`group grid grid-cols-[28px_minmax(0,1fr)_minmax(4.5rem,auto)] items-center gap-3 rounded-md px-3 py-2 transition-colors hover:bg-white/5 ${
                      isLocal
                        ? 'sm:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_56px_72px]'
                        : 'sm:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_72px]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => playFromPlaylist(track)}
                      className="relative flex h-8 items-center justify-center"
                      aria-label={`Tocar ${track.name}`}
                    >
                      <span className="text-sm text-[#94A3B8] max-sm:hidden sm:group-hover:hidden">
                        {index + 1}
                      </span>
                      <span className="absolute inset-0 flex items-center justify-center text-[#F8FAFC] sm:hidden sm:group-hover:flex">
                        <Play
                          className="size-4 translate-x-px"
                          strokeWidth={ICON_STROKE}
                          fill="currentColor"
                        />
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => playFromPlaylist(track)}
                      className="flex min-w-0 items-center gap-3 text-left"
                    >
                      <CoverImage
                        src={coverUrl}
                        alt={track.name}
                        className="size-10 shrink-0 rounded"
                        iconClassName="size-4"
                      />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-[#F8FAFC]">
                          {track.name}
                        </p>
                        <p className="truncate text-xs text-[#94A3B8] sm:hidden">
                          {artistName}
                        </p>
                      </div>
                    </button>

                    <p className="hidden truncate text-sm text-[#94A3B8] sm:block">
                      {artistName}
                    </p>

                    {isLocal ? (
                      <div className="hidden justify-end sm:flex">
                        <button
                          type="button"
                          onClick={() =>
                            handleRemoveTrack(track.id, track.name)
                          }
                          aria-label={`Remover ${track.name} da playlist`}
                          className="rounded-full p-1.5 text-[#94A3B8] opacity-0 transition-all hover:bg-white/5 hover:text-red-400 group-hover:opacity-100"
                        >
                          <Trash2
                            className="size-4"
                            strokeWidth={ICON_STROKE}
                          />
                        </button>
                      </div>
                    ) : null}

                    <div className="flex items-center justify-end gap-1">
                      {isLocal ? (
                        <button
                          type="button"
                          onClick={() =>
                            handleRemoveTrack(track.id, track.name)
                          }
                          aria-label={`Remover ${track.name} da playlist`}
                          className="rounded-full p-1.5 text-[#94A3B8] transition-colors hover:bg-white/5 hover:text-red-400 sm:hidden"
                        >
                          <Trash2
                            className="size-3.5"
                            strokeWidth={ICON_STROKE}
                          />
                        </button>
                      ) : null}
                      <p className="text-right text-sm tabular-nums text-[#94A3B8]">
                        {formatDuration(track.duration_ms)}
                      </p>
                    </div>
                  </li>
                )
              })}
            </ul>

            {trackItems.length === 0 && (
              <p className="px-3 pt-6 text-sm text-[#94A3B8]">
                Esta playlist ainda não tem faixas. Busque músicas abaixo ou use
                &quot;Adicionar à Playlist&quot; numa faixa para começar.
              </p>
            )}
          </section>

          {isLocal && (
            <section className="border-t border-white/10 px-4 pt-6 pb-10 md:px-8">
              <h2 className="mb-1 text-xl font-bold text-[#F8FAFC]">
                Encontrar músicas para esta playlist
              </h2>
              <p className="mb-4 text-sm text-[#94A3B8]">
                Busque nas suas curtidas e no catálogo para adicionar faixas.
              </p>

              <label className="relative mb-4 block w-full max-w-xl">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[#94A3B8]"
                  strokeWidth={ICON_STROKE}
                />
                <input
                  type="search"
                  value={findQuery}
                  onChange={(event) => setFindQuery(event.target.value)}
                  placeholder="Buscar músicas..."
                  className="w-full rounded-full border border-white/10 bg-black/30 py-2.5 pr-4 pl-10 text-sm text-white outline-none placeholder:text-gray-500 focus:border-cyan-400"
                  aria-label="Buscar músicas para esta playlist"
                />
              </label>

              {findLoading && (
                <p className="text-sm text-[#94A3B8]">Buscando...</p>
              )}

              {!findLoading && findQuery.trim().length >= 2 && findResults.length === 0 && (
                <p className="text-sm text-[#94A3B8]">
                  Nenhuma música encontrada para &quot;{findQuery.trim()}&quot;.
                </p>
              )}

              <ul className="max-w-2xl space-y-1">
                {findResults.map((hit) => {
                  const artistsLabel =
                    hit.track.artists?.map((a) => a.name).join(', ') ||
                    'Artista'
                  const alreadyIn =
                    playlistTrackIds.has(hit.track.id) ||
                    justAddedIds.has(hit.track.id) ||
                    (id ? isTrackInPlaylist(id, hit.track.id) : false)

                  return (
                    <li
                      key={`${hit.source}-${hit.track.id}`}
                      className="flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-white/5"
                    >
                      <CoverImage
                        src={hit.coverUrl}
                        alt={hit.track.name}
                        className="size-10 shrink-0 rounded"
                        iconClassName="size-4"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-[#F8FAFC]">
                          {hit.track.name}
                        </p>
                        <p className="truncate text-xs text-[#94A3B8]">
                          {artistsLabel}
                          {hit.source === 'local' ? ' · Curtidas' : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={alreadyIn}
                        onClick={() => handleAddSearchHit(hit)}
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors max-[360px]:px-2 ${
                          alreadyIn
                            ? 'border border-cyan-400/40 bg-cyan-400/10 text-cyan-300'
                            : 'border border-white/15 text-[#F8FAFC] hover:border-cyan-400/50 hover:text-cyan-300'
                        }`}
                      >
                        {alreadyIn ? (
                          <>
                            <Check
                              className="size-3.5"
                              strokeWidth={ICON_STROKE}
                            />
                            <span className="max-[360px]:hidden">Adicionada</span>
                          </>
                        ) : (
                          <>
                            <Plus
                              className="size-3.5"
                              strokeWidth={ICON_STROKE}
                            />
                            <span className="max-[360px]:hidden">Adicionar</span>
                          </>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  )
}
