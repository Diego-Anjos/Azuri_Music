import {
  Activity,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Library,
  LogOut,
  Pencil,
  Settings,
  UploadCloud,
  UserRound,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import {
  getUserProfile,
  subscribeProfileUpdates,
  type UserProfile,
} from '../services/userProfileService'
import { formatHandle } from '../utils/userIdentity'

const ICON_STROKE = 1.5

function canGoBackInTab(): boolean {
  const idx = (window.history.state as { idx?: number } | null)?.idx
  if (typeof idx === 'number') return idx > 0
  return window.history.length > 1
}

export function TopNavControls() {
  const navigate = useNavigate()
  const location = useLocation()
  const { profile: authProfile, logout } = useAuth()
  const menuRef = useRef<HTMLDivElement>(null)
  const [profile, setProfile] = useState<UserProfile>(
    () => authProfile ?? getUserProfile(),
  )
  const [menuOpen, setMenuOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const isUploadActive =
    location.pathname === '/studio/upload' || location.pathname === '/upload'

  useEffect(() => {
    setProfile(authProfile)
  }, [authProfile])

  useEffect(() => {
    return subscribeProfileUpdates(() => {
      setProfile(getUserProfile())
    })
  }, [])

  useEffect(() => {
    if (!menuOpen) return

    function handlePointerDown(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setMenuOpen(false)
    }

    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [menuOpen])

  function handleBack() {
    if (canGoBackInTab()) {
      navigate(-1)
      return
    }
    navigate('/home')
  }

  function handleForward() {
    navigate(1)
  }

  function goTo(path: string) {
    setMenuOpen(false)
    navigate(path)
  }

  async function handleSignOut() {
    if (signingOut) return
    setSigningOut(true)
    setMenuOpen(false)
    try {
      await logout()
    } finally {
      setSigningOut(false)
    }
  }

  return (
    <header className="sticky top-0 z-50 flex min-w-0 items-center justify-between gap-2 bg-[#0B0F19]/80 px-3 py-3 backdrop-blur-md max-lg:pt-[calc(0.75rem+env(safe-area-inset-top))] sm:px-4 md:px-8">
      <div className="flex min-w-0 shrink-0 items-center gap-2">
        <Link
          to="/home"
          aria-label="Azuri Music — Início"
          className="flex shrink-0 items-center gap-1.5 md:hidden"
        >
          <img
            src="/logo.png"
            alt=""
            className="h-8 w-8 shrink-0 object-contain drop-shadow-[0_0_8px_rgba(0,229,255,0.55)]"
          />
          <span className="hidden bg-gradient-to-r from-white to-cyan-400 bg-clip-text text-sm font-bold tracking-tight text-transparent min-[400px]:inline">
            Azuri
          </span>
        </Link>

        <div className="hidden shrink-0 items-center gap-2 sm:flex">
          <button
            type="button"
            title="Voltar"
            aria-label="Voltar"
            onClick={handleBack}
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-white/10 bg-black/60 text-white shadow-lg backdrop-blur-md transition-all hover:border-cyan-400/50 hover:bg-black/85 hover:text-cyan-400"
          >
            <ChevronLeft className="h-5 w-5" strokeWidth={ICON_STROKE} />
          </button>

          <button
            type="button"
            title="Avançar"
            aria-label="Avançar"
            onClick={handleForward}
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-white/5 bg-black/40 text-gray-300 backdrop-blur-md transition-all hover:bg-black/70 hover:text-white"
          >
            <ChevronRight className="h-5 w-5" strokeWidth={ICON_STROKE} />
          </button>
        </div>
      </div>

      <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
        <button
          type="button"
          aria-label="Upload"
          aria-current={isUploadActive ? 'page' : undefined}
          onClick={() => navigate('/studio/upload')}
          className={`flex shrink-0 items-center gap-1.5 rounded-full border border-cyan-300/40 bg-gradient-to-r from-[#00d4ff] to-[#0099ff] px-2.5 py-1.5 text-xs font-semibold text-[#041019] transition-all duration-200 hover:brightness-110 hover:shadow-[0_0_24px_rgba(0,212,255,0.55)] active:scale-95 sm:gap-2 sm:px-4 sm:py-2 sm:text-sm ${
            isUploadActive
              ? 'shadow-[0_0_26px_rgba(0,212,255,0.65)] ring-2 ring-cyan-300/60'
              : 'shadow-[0_0_18px_rgba(0,212,255,0.35)]'
          }`}
        >
          <UploadCloud
            className="h-4 w-4 shrink-0 text-[#041019]"
            strokeWidth={2.2}
          />
          <span className="hidden text-[#041019] min-[360px]:inline">Upload</span>
        </button>

        <div className="relative min-w-0" ref={menuRef}>
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
          className="flex min-w-0 cursor-pointer items-center gap-2 rounded-full border border-white/10 bg-white/5 py-1 pl-1.5 pr-2.5 transition-all hover:border-cyan-400/50 hover:bg-white/10 sm:gap-2.5 sm:pr-3.5"
        >
          <img
            src={profile.avatarUrl}
            alt=""
            className="h-7 w-7 shrink-0 rounded-full bg-[#111827] object-cover ring-1 ring-cyan-400/60"
          />
          <span className="min-w-0 max-w-[115px] truncate text-sm font-medium text-white min-[390px]:max-w-[155px] sm:max-w-[160px] md:max-w-[200px]">
            {formatHandle(profile)}
          </span>
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-[#94A3B8] transition-transform ${
              menuOpen ? 'rotate-180' : ''
            }`}
            strokeWidth={ICON_STROKE}
          />
        </button>

        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 z-[60] mt-2 w-52 max-w-[calc(100vw-1.5rem)] max-lg:max-h-[calc(100dvh-5rem)] max-lg:overflow-y-auto rounded-xl border border-white/10 bg-[#111827]/95 py-1.5 shadow-2xl backdrop-blur-xl"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => goTo('/profile')}
              className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-[#F8FAFC] transition-colors hover:bg-white/5 hover:text-cyan-300"
            >
              <UserRound className="h-4 w-4" strokeWidth={ICON_STROKE} />
              Meu Perfil
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => goTo('/pulse')}
              className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-[#F8FAFC] transition-colors hover:bg-white/5 hover:text-cyan-300"
            >
              <Activity
                className="h-4 w-4 text-[#22d3ee]"
                strokeWidth={ICON_STROKE}
              />
              <span className="flex-1">Meu Pulso</span>
              <span className="rounded-md border border-cyan-400/25 bg-cyan-400/10 px-1.5 py-0.5 text-[9px] font-bold tracking-wider text-cyan-300">
                STATS
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => goTo('/profile?edit=true')}
              className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-[#F8FAFC] transition-colors hover:bg-white/5 hover:text-cyan-300"
            >
              <Pencil className="h-4 w-4" strokeWidth={ICON_STROKE} />
              Editar Perfil
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => goTo('/library')}
              className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-[#F8FAFC] transition-colors hover:bg-white/5 hover:text-cyan-300"
            >
              <Library className="h-4 w-4" strokeWidth={ICON_STROKE} />
              Sua Biblioteca
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => goTo('/settings')}
              className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-[#F8FAFC] transition-colors hover:bg-white/5 hover:text-cyan-300"
            >
              <Settings className="h-4 w-4" strokeWidth={ICON_STROKE} />
              Configurações
            </button>

            <div className="my-1.5 border-t border-white/10" />
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleSignOut()}
              disabled={signingOut}
              className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-red-400/90 transition-colors hover:bg-red-500/10 hover:text-red-300 disabled:opacity-60"
            >
              <LogOut className="h-4 w-4" strokeWidth={ICON_STROKE} />
              {signingOut ? 'Saindo…' : 'Sair'}
            </button>
          </div>
        )}
        </div>
      </div>
    </header>
  )
}
