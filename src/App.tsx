import { useEffect, useState } from 'react'
import {
  BrowserRouter,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router-dom'
import { AzuriToastHost } from './components/AzuriToast'
import { LyricsView } from './components/LyricsView'
import { VideoStageView } from './components/VideoStageView'
import { pingApiHealth } from './lib/apiFetch'
import { AppLayout } from './components/layout/AppLayout'
import {
  AUTH_BOOT_FAILSAFE_MS,
  AuthNavigateBinder,
  AuthProvider,
  useAuth,
} from './contexts/AuthContext'
import { Album } from './pages/Album'
import { Artist } from './pages/Artist'
import { Explore } from './pages/Explore'
import { Home } from './pages/Home'
import { Landing } from './pages/Landing'
import { Library } from './pages/Library'
import { LiveLyrics } from './pages/LiveLyrics'
import { Playlist } from './pages/Playlist'
import { Profile } from './pages/Profile'
import { Pulse } from './pages/Pulse'
import { Search } from './pages/Search'
import { Settings } from './pages/Settings'
import { StudioUpload } from './pages/StudioUpload'
import { VideoEmbed } from './pages/VideoEmbed'
import { usePlayerStore } from './store/usePlayerStore'

const BOOT_EXIT_MS = 350
const BOOT_PROGRESS_MS = 1000

const EQ_BARS = [
  { h: 'h-3', delay: '0ms', duration: '0.85s' },
  { h: 'h-5', delay: '90ms', duration: '0.95s' },
  { h: 'h-7', delay: '40ms', duration: '0.78s' },
  { h: 'h-4', delay: '140ms', duration: '1.05s' },
  { h: 'h-8', delay: '70ms', duration: '0.88s' },
  { h: 'h-5', delay: '110ms', duration: '0.92s' },
  { h: 'h-3', delay: '30ms', duration: '0.8s' },
] as const

/** Overlay de letras no nível raiz — fixed top-0 sem herdar overflow/transform. */
function LyricsOverlay() {
  const isLyricsOpen = usePlayerStore((s) => s.isLyricsOpen)
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)
  const videoDisplayMode = usePlayerStore((s) => s.videoDisplayMode)
  if (!isLyricsOpen) return null
  if (isVideoMode && videoDisplayMode === 'split-lyrics') return null
  return <LyricsView />
}

/** Em mudança de rota com palco ativo → PiP flutuante. */
function VideoModeRouteSync() {
  const location = useLocation()
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)
  const videoDisplayMode = usePlayerStore((s) => s.videoDisplayMode)
  const setVideoDisplayMode = usePlayerStore((s) => s.setVideoDisplayMode)

  useEffect(() => {
    if (isVideoMode && videoDisplayMode === 'stage') {
      setVideoDisplayMode('pip')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- só reage a mudança de rota
  }, [location.pathname])

  return null
}

/** Tela de boot imersiva — aguarda account.get() / restauração de sessão. */
function AuthBootScreen({ exiting }: { exiting: boolean }) {
  const [progress, setProgress] = useState(0)

  useEffect(() => {
    // Duplo rAF garante que o width 0% pinte antes da transição até 100%.
    const id = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => setProgress(100))
    })
    return () => window.cancelAnimationFrame(id)
  }, [])

  return (
    <div
      className={[
        'fixed inset-0 z-50 flex items-center justify-center overflow-hidden bg-[#060b16]',
        'transition-all duration-300 ease-out',
        exiting
          ? 'pointer-events-none scale-[0.98] opacity-0'
          : 'scale-100 opacity-100',
      ].join(' ')}
      aria-busy={!exiting}
      aria-live="polite"
    >
      {/* Ambient glow */}
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute left-1/2 top-[38%] h-[420px] w-[420px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-cyan-500/15 blur-[130px]" />
        <div className="absolute left-[42%] top-[58%] h-[380px] w-[380px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-blue-600/15 blur-[150px]" />
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,_rgba(0,229,255,0.06),_transparent_60%)]" />
      </div>

      {/* Anéis acústicos concêntricos */}
      <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
        <div className="absolute left-1/2 top-1/2 h-[220px] w-[220px] -translate-x-1/2 -translate-y-1/2 rounded-full border border-cyan-400/10" />
        <div className="absolute left-1/2 top-1/2 h-[340px] w-[340px] -translate-x-1/2 -translate-y-1/2 rounded-full border border-cyan-400/10" />
        <div className="absolute left-1/2 top-1/2 h-[480px] w-[480px] -translate-x-1/2 -translate-y-1/2 rounded-full border border-cyan-400/[0.07]" />
        <div className="absolute left-1/2 top-1/2 h-[640px] w-[640px] -translate-x-1/2 -translate-y-1/2 rounded-full border border-cyan-400/[0.05]" />
      </div>

      {/* Card central */}
      <div className="relative w-[420px] max-w-[90vw] overflow-hidden rounded-3xl border border-cyan-500/25 bg-[#0b1326]/80 p-10 shadow-[0_0_70px_rgba(34,211,238,0.16)] backdrop-blur-2xl">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/60 to-transparent" />

        <div className="flex flex-col items-center text-center">
          <div className="relative mb-6">
            <div className="absolute inset-0 scale-125 rounded-full bg-cyan-400/20 blur-2xl animate-pulse" />
            <img
              src="/logo.png"
              alt="Azuri Music"
              className="relative h-20 w-20 animate-pulse object-contain drop-shadow-[0_0_24px_rgba(34,211,238,0.65)]"
            />
          </div>

          <h1 className="text-3xl font-bold tracking-tight text-white">
            Azuri{' '}
            <span className="bg-gradient-to-r from-cyan-300 via-cyan-400 to-sky-500 bg-clip-text text-transparent">
              Music
            </span>
          </h1>

          {/* Mini equalizador */}
          <div
            className="mt-5 flex h-8 items-end justify-center gap-1.5"
            aria-hidden
          >
            {EQ_BARS.map((bar, i) => (
              <span
                key={i}
                className={`azuri-boot-eq-bar w-1.5 rounded-full bg-gradient-to-t from-blue-500 via-cyan-400 to-cyan-200 ${bar.h}`}
                style={{
                  animationDelay: bar.delay,
                  animationDuration: bar.duration,
                }}
              />
            ))}
          </div>

          <p className="mt-6 text-sm font-medium text-slate-300/90">
            Sincronizando Núcleo Azuri...
          </p>
        </div>

        {/* Barra 0% → 100% ao longo do boot mínimo */}
        <div className="absolute inset-x-0 bottom-0 h-[3px] overflow-hidden bg-cyan-500/10">
          <div
            className="h-full rounded-full bg-gradient-to-r from-cyan-400 via-sky-400 to-blue-500 shadow-[0_0_12px_rgba(34,211,238,0.7)] transition-all ease-out duration-[1000ms]"
            style={{
              width: `${progress}%`,
              transitionDuration: `${BOOT_PROGRESS_MS}ms`,
            }}
          />
        </div>
      </div>
    </div>
  )
}

/** Landing livre; se já autenticado → /home. */
function PublicLanding() {
  const { isAuthenticated } = useAuth()
  if (isAuthenticated) return <Navigate to="/home" replace />
  return <Landing />
}

/** Explorar público (prévias de 30s); com sessão → busca completa. */
function PublicExplore() {
  const { isAuthenticated } = useAuth()
  if (isAuthenticated) return <Navigate to="/search" replace />
  return <Explore />
}

/**
 * Rotas internas: sem sessão → /. Só pede login (openAuth) quando o visitante
 * tentou abrir uma rota privada; no logout o redirect é silencioso.
 */
function RequireAuth() {
  const { isAuthenticated, isSigningOut } = useAuth()
  if (!isAuthenticated) {
    if (isSigningOut) return <Navigate to="/" replace />
    return (
      <Navigate to="/" replace state={{ openAuth: 'login' as const }} />
    )
  }
  return <Outlet />
}

function AuthenticatedOverlays() {
  const { isAuthenticated, isInitializing } = useAuth()
  if (isInitializing || !isAuthenticated) return null
  return (
    <>
      <VideoModeRouteSync />
      <LyricsOverlay />
      <VideoStageView />
    </>
  )
}

/** key={artistId} remonta a UI e limpa skeletons/estado ao trocar de artista. */
function ArtistRoute() {
  const { id } = useParams<{ id: string }>()
  return <Artist key={id ?? 'artist'} />
}

/** key={albumId} remonta a UI e limpa skeletons/estado ao trocar de álbum. */
function AlbumRoute() {
  const { id } = useParams<{ id: string }>()
  return <Album key={id ?? 'album'} />
}

function AppRoutes() {
  // Splash só no boot inicial da sessão — login/register não remonta o app.
  const { isInitializing } = useAuth()
  const [bootVisible, setBootVisible] = useState(true)
  const [bootExiting, setBootExiting] = useState(false)
  /** Fail-safe local: mesmo se isInitializing travar, a UI abre em ≤4s. */
  const [bootTimedOut, setBootTimedOut] = useState(false)

  useEffect(() => {
    const id = window.setTimeout(() => {
      setBootTimedOut(true)
      setBootExiting(true)
      window.setTimeout(() => setBootVisible(false), BOOT_EXIT_MS)
    }, AUTH_BOOT_FAILSAFE_MS)
    return () => window.clearTimeout(id)
  }, [])

  useEffect(() => {
    if (isInitializing && !bootTimedOut) return
    setBootExiting(true)
    const id = window.setTimeout(() => setBootVisible(false), BOOT_EXIT_MS)
    return () => window.clearTimeout(id)
  }, [isInitializing, bootTimedOut])

  const showApp = !isInitializing || bootTimedOut

  return (
    <>
      {showApp && (
        <Routes>
          <Route path="/" element={<PublicLanding />} />
          <Route path="/welcome" element={<PublicLanding />} />
          <Route path="/explore" element={<PublicExplore />} />
          <Route path="/lyrics" element={<LiveLyrics />} />
          {/* Same-origin bridge para YouTube embed (Document PiP / Erro 153) */}
          <Route path="/video-embed" element={<VideoEmbed />} />

          <Route element={<RequireAuth />}>
            <Route element={<AppLayout />}>
              <Route path="/home" element={<Home />} />
              <Route path="/search" element={<Search />} />
              <Route path="/library" element={<Library />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="/profile" element={<Profile />} />
              <Route path="/pulse" element={<Pulse />} />
              <Route path="/studio/upload" element={<StudioUpload />} />
              <Route
                path="/upload"
                element={<Navigate to="/studio/upload" replace />}
              />
              <Route path="/playlist/:id" element={<Playlist />} />
              <Route path="/artist/:id" element={<ArtistRoute />} />
              <Route path="/album/:id" element={<AlbumRoute />} />
              <Route path="*" element={<Navigate to="/home" replace />} />
            </Route>
          </Route>
        </Routes>
      )}

      {bootVisible && <AuthBootScreen exiting={bootExiting} />}
    </>
  )
}

function AppShell() {
  return (
    <>
      <AuthNavigateBinder />
      <AppRoutes />
      <AuthenticatedOverlays />
      <AzuriToastHost />
    </>
  )
}

function App() {
  // Acorda o backend no Render (cold start) enquanto a Home carrega
  useEffect(() => {
    pingApiHealth()
  }, [])

  // AuthProvider envolve TUDO (incluindo Router) para useAuth nunca ficar órfão.
  return (
    <AuthProvider>
      <BrowserRouter>
        <AppShell />
      </BrowserRouter>
    </AuthProvider>
  )
}

export default App
