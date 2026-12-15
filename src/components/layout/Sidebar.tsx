import {
  Home,
  Library,
  ListMusic,
  MoreVertical,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../../contexts/AuthContext'
import {
  deletePlaylist,
  getPlaylists,
  subscribeLibraryUpdates,
  type UserPlaylist,
} from '../../services/libraryStorage'
import { showToast } from '../AzuriToast'
import { CreatePlaylistModal } from '../CreatePlaylistModal'
import { PlaylistCover } from '../PlaylistCover'

const navItems = [
  { id: 'home', label: 'Home', icon: Home, to: '/home' },
  { id: 'search', label: 'Search', icon: Search, to: '/search' },
  { id: 'library', label: 'Library', icon: Library, to: '/library' },
] as const

const ICON_STROKE = 1.5

type MenuPosition = { top: number; left: number }

export function Sidebar() {
  const location = useLocation()
  const navigate = useNavigate()
  const { profile, isAuthenticated } = useAuth()
  const userId = isAuthenticated && profile.userId ? profile.userId : null
  const [playlists, setPlaylists] = useState<UserPlaylist[]>(() => getPlaylists())
  const [isCreating, setIsCreating] = useState(false)
  const [menuPlaylistId, setMenuPlaylistId] = useState<string | null>(null)
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null)
  const [confirmPlaylist, setConfirmPlaylist] = useState<UserPlaylist | null>(
    null,
  )
  const [deleting, setDeleting] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setPlaylists(getPlaylists())
    return subscribeLibraryUpdates(() => {
      setPlaylists(getPlaylists())
    })
  }, [userId])

  useEffect(() => {
    if (!menuPlaylistId) return

    function handlePointerDown(event: MouseEvent | TouchEvent) {
      const target = event.target as Node | null
      if (menuRef.current?.contains(target)) return
      setMenuPlaylistId(null)
      setMenuPosition(null)
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenuPlaylistId(null)
        setMenuPosition(null)
      }
    }

    function handleReposition() {
      setMenuPlaylistId(null)
      setMenuPosition(null)
    }

    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('touchstart', handlePointerDown)
    document.addEventListener('keydown', handleEscape)
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)

    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('touchstart', handlePointerDown)
      document.removeEventListener('keydown', handleEscape)
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [menuPlaylistId])

  const menuPlaylist =
    menuPlaylistId != null
      ? playlists.find((item) => item.id === menuPlaylistId) ?? null
      : null

  function stopNav(event: ReactMouseEvent) {
    event.preventDefault()
    event.stopPropagation()
  }

  function openMenu(event: ReactMouseEvent, playlist: UserPlaylist) {
    stopNav(event)
    if (menuPlaylistId === playlist.id) {
      setMenuPlaylistId(null)
      setMenuPosition(null)
      return
    }

    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const menuWidth = 176
    const left = Math.min(
      window.innerWidth - menuWidth - 8,
      Math.max(8, rect.right - menuWidth),
    )
    const top = Math.min(window.innerHeight - 56, rect.bottom + 4)
    setMenuPosition({ top, left })
    setMenuPlaylistId(playlist.id)
  }

  function requestDelete(event: ReactMouseEvent, playlist: UserPlaylist) {
    stopNav(event)
    setMenuPlaylistId(null)
    setMenuPosition(null)
    setConfirmPlaylist(playlist)
  }

  function handleConfirmDelete() {
    if (!confirmPlaylist || deleting) return
    const target = confirmPlaylist
    setDeleting(true)

    const removed = deletePlaylist(target.id)
    setPlaylists(getPlaylists())
    setConfirmPlaylist(null)
    setDeleting(false)

    if (!removed) {
      showToast({
        title: 'Não foi possível excluir a playlist',
        variant: 'error',
      })
      return
    }

    showToast({
      title: 'Playlist excluída',
      subtitle: target.name,
      variant: 'success',
    })

    if (location.pathname === `/playlist/${target.id}`) {
      navigate('/home', { replace: true })
    }
  }

  return (
    <aside className="hidden h-full shrink-0 flex-col bg-[#0B0F19] md:flex md:w-60 lg:w-64">
      <div className="px-4 pt-6">
        <Link to="/home" className="block">
          <div className="mb-4 flex items-center gap-2.5 px-4 py-4">
            <img
              src="/logo.png"
              alt="Azuri Logo"
              className="h-14 w-14 shrink-0 scale-125 object-contain drop-shadow-[0_0_10px_rgba(0,229,255,0.6)]"
            />
            <h1 className="whitespace-nowrap bg-gradient-to-r from-white to-cyan-400 bg-clip-text text-xl font-bold tracking-tight text-transparent">
              Azuri Music
            </h1>
          </div>
        </Link>

        <nav className="flex flex-col gap-1">
          {navItems.map(({ id, label, icon: Icon, to }) => {
            const isActive =
              id === 'home'
                ? location.pathname === '/home'
                : location.pathname.startsWith(to)

            return (
              <Link
                key={id}
                to={to}
                className={`flex items-center gap-3 rounded-full px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${
                  isActive
                    ? 'bg-[#00E5FF] text-black'
                    : 'text-[#94A3B8] hover:text-[#F8FAFC]'
                }`}
              >
                <Icon className="size-5 shrink-0" strokeWidth={ICON_STROKE} />
                <span>{label}</span>
              </Link>
            )
          })}
        </nav>

        <button
          type="button"
          onClick={() => setIsCreating(true)}
          className="mt-4 flex w-full items-center gap-3 rounded-full px-4 py-2.5 text-sm font-medium text-[#94A3B8] transition-colors duration-200 hover:text-[#F8FAFC]"
        >
          <Plus className="size-5 shrink-0" strokeWidth={ICON_STROKE} />
          <span>Criar playlist</span>
        </button>
      </div>

      <div className="mx-4 mt-4 border-t border-white/10" />

      <div className="flex min-h-0 flex-1 flex-col px-2 pb-4 pt-3">
        <div className="mb-2 flex items-center justify-between px-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#94A3B8]">
            Sua Biblioteca
          </h2>
          <button
            type="button"
            aria-label="Criar playlist"
            onClick={() => setIsCreating(true)}
            className="rounded-full p-1 text-[#94A3B8] transition-colors hover:text-[#F8FAFC]"
          >
            <Plus className="size-4" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-1">
          {playlists.length === 0 ? (
            <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3.5 text-center">
              <ListMusic
                className="mx-auto mb-2 size-5 text-cyan-400/80"
                strokeWidth={ICON_STROKE}
              />
              <p className="text-sm font-medium text-[#F8FAFC]">
                Você ainda não criou playlists
              </p>
              <p className="mt-1.5 text-[11px] leading-relaxed text-[#94A3B8]">
                Crie sua primeira playlist para organizar suas faixas — ela
                ficará salva aqui.
              </p>
              <button
                type="button"
                onClick={() => setIsCreating(true)}
                className="mt-3 text-xs font-medium text-cyan-400 transition-colors hover:text-cyan-300"
              >
                + Criar playlist
              </button>
            </div>
          ) : (
            playlists.map((playlist) => {
              const isActive = location.pathname === `/playlist/${playlist.id}`
              const menuOpen = menuPlaylistId === playlist.id

              return (
                <div
                  key={playlist.id}
                  className={`group relative flex w-full items-center gap-2 rounded-md transition-colors hover:bg-white/5 ${
                    isActive || menuOpen ? 'bg-white/5' : ''
                  }`}
                >
                  <Link
                    to={`/playlist/${playlist.id}`}
                    className="flex min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left"
                  >
                    {playlist.coverUrl?.trim() ? (
                      <PlaylistCover
                        coverUrl={playlist.coverUrl}
                        alt={playlist.name}
                        className="size-10 shrink-0 rounded-md ring-1 ring-white/10"
                      />
                    ) : (
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-md bg-white/5 text-cyan-400 ring-1 ring-white/10">
                        <ListMusic
                          className="size-4"
                          strokeWidth={ICON_STROKE}
                        />
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-[#F8FAFC]">
                        {playlist.name}
                      </p>
                      <p className="truncate text-xs text-[#94A3B8]">
                        Playlist • {playlist.tracks.length}{' '}
                        {playlist.tracks.length === 1 ? 'faixa' : 'faixas'}
                      </p>
                    </div>
                  </Link>

                  <button
                    type="button"
                    aria-label={`Opções de ${playlist.name}`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={(event) => openMenu(event, playlist)}
                    className={`mr-1 flex size-10 shrink-0 items-center justify-center rounded-full text-[#94A3B8] transition-opacity hover:bg-white/10 hover:text-[#F8FAFC] ${
                      menuOpen
                        ? 'opacity-100'
                        : 'opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100'
                    }`}
                  >
                    <MoreVertical
                      className="size-4"
                      strokeWidth={ICON_STROKE}
                    />
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>

      {menuPlaylist && menuPosition && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label={`Opções de ${menuPlaylist.name}`}
              className="fixed z-[70] min-w-[11rem] overflow-hidden rounded-xl border border-white/10 bg-[#111827] py-1 shadow-2xl shadow-black/50"
              style={{ top: menuPosition.top, left: menuPosition.left }}
              onClick={stopNav}
              onMouseDown={stopNav}
            >
              <button
                type="button"
                role="menuitem"
                onClick={(event) => requestDelete(event, menuPlaylist)}
                className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm font-medium text-red-400 transition-colors hover:bg-red-500/10"
              >
                <Trash2 className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
                Excluir playlist
              </button>
            </div>,
            document.body,
          )
        : null}

      {confirmPlaylist && typeof document !== 'undefined'
        ? createPortal(
            <div
              className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
              role="dialog"
              aria-modal="true"
              aria-labelledby="azuri-delete-playlist-title"
              onClick={() => {
                if (!deleting) setConfirmPlaylist(null)
              }}
            >
              <div
                className="max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md overflow-y-auto rounded-2xl border border-white/10 bg-[#111827] p-5 shadow-2xl"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="mb-4 flex items-start justify-between gap-3">
                  <h2
                    id="azuri-delete-playlist-title"
                    className="text-base font-bold text-[#F8FAFC]"
                  >
                    Excluir playlist?
                  </h2>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setConfirmPlaylist(null)}
                    className="rounded-full p-1.5 text-[#94A3B8] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
                    aria-label="Fechar"
                  >
                    <X className="size-4" strokeWidth={ICON_STROKE} />
                  </button>
                </div>
                <p className="mb-5 text-sm leading-relaxed text-[#94A3B8]">
                  Excluir playlist &apos;{confirmPlaylist.name}&apos;? Esta ação
                  removerá a playlist e suas faixas salvas.
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setConfirmPlaylist(null)}
                    className="flex-1 rounded-full border border-white/15 px-4 py-2.5 text-sm font-semibold text-[#F8FAFC] transition-colors hover:bg-white/5 disabled:opacity-40"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={handleConfirmDelete}
                    className="flex flex-1 items-center justify-center gap-2 rounded-full bg-red-500 px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-red-400 disabled:opacity-40"
                  >
                    <Trash2
                      className="size-4"
                      strokeWidth={ICON_STROKE}
                    />
                    Excluir
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}

      <CreatePlaylistModal
        open={isCreating}
        onClose={() => setIsCreating(false)}
        onCreated={(playlist) => {
          setPlaylists(getPlaylists())
          showToast({
            title: 'Playlist criada e salva na sua biblioteca!',
            subtitle: `"${playlist.name}" • 0 faixas`,
            variant: 'success',
          })
          navigate(`/playlist/${playlist.id}`)
        }}
      />
    </aside>
  )
}
