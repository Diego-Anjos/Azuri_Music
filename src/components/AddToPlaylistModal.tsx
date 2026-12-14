import { Check, ListMusic, Plus, Search, X } from 'lucide-react'
import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  createPlaylist,
  getPlaylists,
  isTrackInPlaylist,
  subscribeLibraryUpdates,
  toggleTrackInPlaylist,
  type LibraryTrack,
  type UserPlaylist,
} from '../services/libraryStorage'
import { showToast } from './AzuriToast'
import { PlaylistCover } from './PlaylistCover'

const ICON_STROKE = 1.5

type AddToPlaylistModalProps = {
  open: boolean
  track: LibraryTrack
  onClose: () => void
  onAdded?: (playlistName: string) => void
  onRemoved?: (playlistName: string) => void
}

export function AddToPlaylistModal({
  open,
  track,
  onClose,
  onAdded,
  onRemoved,
}: AddToPlaylistModalProps) {
  const [playlists, setPlaylists] = useState<UserPlaylist[]>(() => getPlaylists())
  const [filter, setFilter] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')

  useEffect(() => {
    if (!open) return
    setPlaylists(getPlaylists())
    setFilter('')
    setCreating(false)
    setNewName('')

    return subscribeLibraryUpdates(() => {
      setPlaylists(getPlaylists())
    })
  }, [open])

  useEffect(() => {
    if (!open) return

    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }

    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', handleEscape)

    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', handleEscape)
    }
  }, [open, onClose])

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return playlists
    return playlists.filter((playlist) =>
      playlist.name.toLowerCase().includes(q),
    )
  }, [filter, playlists])

  if (!open || typeof document === 'undefined') return null

  function handleToggle(playlist: UserPlaylist, event: MouseEvent) {
    event.stopPropagation()
    const result = toggleTrackInPlaylist(playlist.id, track)
    if (!result) return

    setPlaylists(getPlaylists())

    if (result === 'added') {
      showToast({
        title: `Adicionada a ${playlist.name}`,
        subtitle: track.name,
        variant: 'success',
      })
      onAdded?.(playlist.name)
    } else {
      showToast({
        title: `Removida de ${playlist.name}`,
        subtitle: track.name,
        variant: 'success',
      })
      onRemoved?.(playlist.name)
    }
  }

  function handleCreate(event: FormEvent) {
    event.preventDefault()
    event.stopPropagation()
    const trimmed = newName.trim()
    if (!trimmed) return

    const playlist = createPlaylist(trimmed)
    toggleTrackInPlaylist(playlist.id, track)
    setPlaylists(getPlaylists())
    showToast({
      title: `Adicionada a ${playlist.name}`,
      subtitle: track.name,
      variant: 'success',
    })
    onAdded?.(playlist.name)
    setNewName('')
    setCreating(false)
    onClose()
  }

  const artistsLabel =
    track.artists?.map((artist) => artist.name).filter(Boolean).join(', ') ||
    'Artista'

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="azuri-add-playlist-title"
      onClick={(event) => {
        event.stopPropagation()
        onClose()
      }}
    >
      <div
        className="flex max-h-[90dvh] w-[calc(100vw-2rem)] max-w-lg flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#111827] p-5 shadow-2xl max-lg:max-h-[88dvh] sm:max-w-sm"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex shrink-0 items-center justify-between gap-3">
          <h2
            id="azuri-add-playlist-title"
            className="text-base font-bold text-white"
          >
            Adicionar à Playlist
          </h2>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              onClose()
            }}
            className="shrink-0 rounded-full p-1.5 text-gray-400 transition-colors hover:bg-white/10 hover:text-white max-lg:p-2.5"
            aria-label="Fechar"
          >
            <X className="h-4 w-4" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <p className="mb-1 shrink-0 truncate text-sm font-medium text-[#F8FAFC]">
          {track.name}
        </p>
        <p className="mb-4 shrink-0 truncate text-xs text-[#94A3B8]">
          {artistsLabel}
        </p>

        <label className="relative mb-3 block shrink-0">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[#94A3B8]"
            strokeWidth={ICON_STROKE}
          />
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filtrar playlists..."
            className="w-full rounded-xl border border-white/10 bg-black/40 py-2.5 pr-3 pl-10 text-sm text-white outline-none placeholder:text-gray-500 focus:border-cyan-400"
            aria-label="Filtrar playlists"
          />
        </label>

        {creating ? (
          <form onSubmit={handleCreate} className="mb-3 flex shrink-0 gap-2">
            <input
              type="text"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="Nome da nova playlist..."
              autoFocus
              className="min-w-0 flex-1 rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white outline-none placeholder:text-gray-500 focus:border-cyan-400"
            />
            <button
              type="submit"
              disabled={!newName.trim()}
              className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-cyan-400 px-3 py-2 text-xs font-bold text-black transition-colors hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Criar
            </button>
            <button
              type="button"
              onClick={() => {
                setCreating(false)
                setNewName('')
              }}
              className="shrink-0 rounded-xl px-2 text-xs text-[#94A3B8] transition-colors hover:text-white"
            >
              Cancelar
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="mb-3 flex w-full shrink-0 items-center gap-2 rounded-xl border border-dashed border-cyan-400/35 bg-cyan-400/5 px-3 py-2.5 text-left text-sm font-medium text-cyan-300 transition-colors hover:border-cyan-400/60 hover:bg-cyan-400/10"
          >
            <Plus className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
            + Criar nova playlist
          </button>
        )}

        <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain pr-1 sm:max-h-64">
          {filtered.length === 0 ? (
            <li className="px-2 py-6 text-center text-sm text-[#94A3B8]">
              {playlists.length === 0
                ? 'Nenhuma playlist ainda. Crie a primeira acima.'
                : 'Nenhuma playlist corresponde ao filtro.'}
            </li>
          ) : (
            filtered.map((playlist) => {
              const inPlaylist = isTrackInPlaylist(playlist.id, track.id)
              return (
                <li key={playlist.id}>
                  <button
                    type="button"
                    onClick={(event) => handleToggle(playlist, event)}
                    aria-pressed={inPlaylist}
                    className={`flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/5 ${
                      inPlaylist ? 'bg-cyan-400/5' : ''
                    }`}
                  >
                    {playlist.coverUrl ? (
                      <PlaylistCover
                        coverUrl={playlist.coverUrl}
                        alt=""
                        className="h-10 w-10 shrink-0 rounded-md"
                      />
                    ) : (
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-white/5 text-cyan-400">
                        <ListMusic
                          className="h-4 w-4"
                          strokeWidth={ICON_STROKE}
                        />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-white">
                        {playlist.name}
                      </p>
                      <p className="truncate text-xs text-gray-400">
                        {playlist.tracks.length}{' '}
                        {playlist.tracks.length === 1 ? 'faixa' : 'faixas'}
                      </p>
                    </div>
                    {inPlaylist ? (
                      <span
                        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19]"
                        aria-label="Já na playlist"
                      >
                        <Check className="size-3.5" strokeWidth={2.5} />
                      </span>
                    ) : (
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-white/15 text-[#94A3B8]">
                        <Plus className="size-3.5" strokeWidth={ICON_STROKE} />
                      </span>
                    )}
                  </button>
                </li>
              )
            })
          )}
        </ul>
      </div>
    </div>,
    document.body,
  )
}
