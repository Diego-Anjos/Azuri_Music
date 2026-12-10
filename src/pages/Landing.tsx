import {
  AudioWaveform,
  Disc3,
  Headphones,
  Music,
  Music2,
  Radio,
  Volume2,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  AuthModal,
  type AuthMode,
  type InfoModalKey,
} from '../components/AuthModal'
import { AzuriInfoModal } from '../components/AzuriInfoModal'
import {
  CatalogShowcase,
  LibraryShowcase,
  LyricsShowcase,
} from '../components/landing/LandingFeatureShowcases'
import { LandingFooter } from '../components/landing/LandingFooter'
import {
  LandingHeader,
  type LandingNavTarget,
} from '../components/landing/LandingHeader'
import { LandingInteractivePreview } from '../components/landing/LandingInteractivePreview'
import { SpinningDisc } from '../components/SpinningDisc'
import { useAuth } from '../contexts/AuthContext'

const ICON_STROKE = 1.5

type DevicePreview = 'desktop' | 'mobile'

export function Landing() {
  const navigate = useNavigate()
  const location = useLocation()
  const {
    isAuthenticated,
    isInitializing,
    isSigningOut,
    authModalOpen,
    authModalMode,
    openAuthModal,
    setAuthModalOpen,
    setAuthModalMode,
  } = useAuth()
  const [preview, setPreview] = useState<DevicePreview>('desktop')
  const [activeInfoModal, setActiveInfoModal] = useState<InfoModalKey | null>(
    null,
  )

  // Visitante tentou abrir rota privada manualmente → pede login.
  // Nunca durante o logout (RequireAuth já redireciona sem openAuth).
  useEffect(() => {
    const state = location.state as { scrollTo?: string } | null
    if (!state?.scrollTo) return
    const id = state.scrollTo
    // Sem cleanup: limpar o state re-executa o efeito antes do scroll.
    window.setTimeout(() => scrollTo(id), 60)
    navigate(location.pathname, { replace: true, state: {} })
  }, [location.pathname, location.state, navigate])

  useEffect(() => {
    const state = location.state as { openAuth?: AuthMode } | null
    if (!state?.openAuth) return
    if (!isSigningOut) {
      openAuthModal(state.openAuth === 'signup' ? 'signup' : 'login')
    }
    navigate(location.pathname, { replace: true, state: {} })
  }, [location.pathname, location.state, navigate, isSigningOut, openAuthModal])

  useEffect(() => {
    if (!isInitializing && isAuthenticated) {
      navigate('/home', { replace: true })
    }
  }, [isAuthenticated, isInitializing, navigate])

  function openAuth(mode: AuthMode) {
    openAuthModal(mode)
  }

  function requireAuth(mode: AuthMode = 'login') {
    openAuth(mode)
  }

  function closeInfoModal() {
    setActiveInfoModal(null)
  }

  function goToExplore() {
    navigate('/explore')
  }

  function scrollTo(id: string) {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function goToLiveLyrics() {
    navigate('/lyrics')
  }

  function handleNavigate(target: LandingNavTarget) {
    if (target === 'explorar') goToExplore()
    else goToLiveLyrics()
  }

  return (
    <div className="min-h-dvh w-full max-w-full overflow-x-hidden bg-[#080B12] supports-[overflow:clip]:overflow-x-clip text-white">
      <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(34,211,238,0.08),_transparent_55%)]" />

      <LandingHeader
        onNavigate={handleNavigate}
        onLogin={() => openAuth('login')}
        onSignup={() => openAuth('signup')}
        onUpload={() => requireAuth('signup')}
        isAuthenticated={isAuthenticated}
      />

      <main className="relative">
        <section className="mx-auto w-full max-w-7xl overflow-x-clip px-4 pb-16 pt-14 sm:px-6 sm:pt-20 lg:px-8">
          <div className="relative mx-auto mb-6 w-full max-w-4xl">
            <div
              className="pointer-events-none absolute inset-0 select-none"
              aria-hidden
            >
              <Music2
                strokeWidth={ICON_STROKE}
                className="azuri-note-float-a absolute top-4 left-[12%] h-6 w-6 text-cyan-400 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] sm:left-[18%] sm:h-7 sm:w-7"
                style={{ animationDuration: '5.5s' }}
              />
              <span className="absolute top-1/2 left-[4%] -translate-y-1/2 sm:left-[10%]">
                <AudioWaveform
                  strokeWidth={ICON_STROKE}
                  className="azuri-wave-pulse h-7 w-7 text-sky-400 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] sm:h-8 sm:w-8"
                  style={{
                    animationDuration: '4.8s',
                    animationDelay: '0.6s',
                  }}
                />
              </span>
              <Headphones
                strokeWidth={ICON_STROKE}
                className="azuri-note-float-b absolute bottom-6 left-[14%] h-5 w-5 text-cyan-400 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] sm:left-[21%] sm:h-6 sm:w-6"
                style={{
                  animationDuration: '6.4s',
                  animationDelay: '1.2s',
                }}
              />
              <Music
                strokeWidth={ICON_STROKE}
                className="azuri-note-float-b absolute top-12 left-[24%] hidden h-5 w-5 text-cyan-300/80 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] md:block"
                style={{
                  animationDuration: '7s',
                  animationDelay: '0.4s',
                }}
              />
              <Music
                strokeWidth={ICON_STROKE}
                className="azuri-note-float-b absolute top-6 right-[12%] h-6 w-6 text-cyan-400 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] sm:right-[18%] sm:h-7 sm:w-7"
                style={{
                  animationDuration: '5.8s',
                  animationDelay: '0.3s',
                }}
              />
              <span className="absolute top-1/2 right-[5%] -translate-y-1/2 sm:right-[11%]">
                <Volume2
                  strokeWidth={ICON_STROKE}
                  className="azuri-wave-pulse h-7 w-7 text-sky-400 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] sm:h-8 sm:w-8"
                  style={{
                    animationDuration: '5.2s',
                    animationDelay: '1s',
                  }}
                />
              </span>
              <Disc3
                strokeWidth={ICON_STROKE}
                className="azuri-note-float-a absolute bottom-6 right-[14%] h-6 w-6 text-cyan-400 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] sm:right-[20%]"
                style={{
                  animationDuration: '6.8s',
                  animationDelay: '1.5s',
                }}
              />
              <Radio
                strokeWidth={ICON_STROKE}
                className="azuri-note-float-a absolute top-14 right-[24%] hidden h-5 w-5 text-cyan-300/80 drop-shadow-[0_0_12px_rgba(34,211,238,0.75)] md:block"
                style={{
                  animationDuration: '6.2s',
                  animationDelay: '0.8s',
                }}
              />
            </div>

            <div className="relative z-10 flex flex-col items-center justify-center">
              <div className="relative flex items-center justify-center">
                <div
                  className="azuri-aura-breath pointer-events-none absolute h-64 w-64 rounded-full bg-radial from-cyan-400/35 via-cyan-500/10 to-transparent blur-3xl sm:h-80 sm:w-80"
                  aria-hidden
                />
                <div
                  className="pointer-events-none absolute h-44 w-44 animate-[spin_10s_linear_infinite] rounded-full border border-cyan-400/15 border-t-cyan-300/60 sm:h-56 sm:w-56"
                  aria-hidden
                />
                <div className="azuri-float relative z-10">
                  <img
                    src="/logo.png"
                    alt="Azuri Music"
                    className="azuri-led-pulse h-40 w-40 object-contain transition-transform duration-300 hover:scale-105 sm:h-48 sm:w-48 md:h-56 md:w-56"
                  />
                </div>
              </div>
              <p className="mt-3 text-sm font-extrabold uppercase tracking-[0.35em] text-white sm:text-base">
                Azuri{' '}
                <span className="text-cyan-400 drop-shadow-[0_0_12px_rgba(34,211,238,0.6)]">
                  Music
                </span>
              </p>
            </div>
          </div>

          <div className="mx-auto flex max-w-3xl flex-col items-center text-center">
            <div className="mb-5 inline-flex max-w-xl items-center gap-2 rounded-full border border-cyan-400/30 bg-cyan-500/10 px-4 py-1.5 text-xs font-medium text-cyan-300 sm:text-sm">
              <SpinningDisc />
              <span>
                Bem-vindo ao Azuri Music — Onde cada batida ganha vida e cada
                verso acende no seu ritmo.
              </span>
            </div>
            <h1 className="text-3xl font-black tracking-tight text-white sm:text-5xl">
              Sua música. Sem limites. Onde você estiver.
            </h1>
            <p className="mt-4 max-w-xl text-base text-gray-400 sm:text-lg">
              Descubra artistas independentes, acompanhe letras sincronizadas em
              tempo real e publique seus próprios lançamentos.
            </p>
          </div>

          <div className="mt-10 flex items-center justify-center gap-8">
            {(
              [
                { id: 'desktop', label: 'Desktop Experience' },
                { id: 'mobile', label: 'Mobile Experience' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setPreview(tab.id)}
                className={`pb-2 text-sm font-medium transition-colors ${
                  preview === tab.id
                    ? 'border-b-2 border-cyan-400 text-white'
                    : 'border-b-2 border-transparent text-gray-500 hover:text-gray-300'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="relative mx-auto mt-10 w-full min-w-0 max-w-4xl">
            <LandingInteractivePreview mode={preview} />
          </div>

          <div className="mt-12 flex flex-col items-center gap-4">
            <button
              type="button"
              onClick={() => openAuth('signup')}
              className="rounded-full bg-cyan-400 px-8 py-3.5 text-base font-bold text-[#080B12] shadow-[0_0_25px_rgba(34,211,238,0.35)] transition-all hover:bg-cyan-300"
            >
              Começar a ouvir agora
            </button>
            <button
              type="button"
              onClick={() => goToExplore()}
              className="text-sm text-gray-400 underline-offset-4 transition-colors hover:text-cyan-400 hover:underline"
            >
              Ou explorar sem conta
            </button>
          </div>
        </section>

        <section
          id="catalogo"
          className="mx-auto grid w-full max-w-7xl grid-cols-1 items-center gap-10 px-4 py-20 sm:px-6 lg:grid-cols-2 lg:px-8"
        >
          <FeatureCopy
            title="Suas músicas favoritas. Som em alta definição."
            body="Explore milhões de faixas, ajuste cada frequência no equalizador em tempo real e descubra lançamentos originais de artistas independentes."
            linkLabel="Explorar catálogo →"
            onLink={() => goToExplore()}
          />
          <div className="min-w-0">
            <CatalogShowcase mode={preview} />
          </div>
        </section>

        <section
          id="letras"
          className="mx-auto grid w-full max-w-7xl grid-cols-1 items-center gap-10 px-4 py-20 sm:px-6 lg:grid-cols-2 lg:px-8"
        >
          <div className="order-2 min-w-0 lg:order-1">
            <LyricsShowcase mode={preview} />
          </div>
          <div className="order-1 min-w-0 lg:order-2">
            <FeatureCopy
              title="Letras sincronizadas. Sinta cada verso ao vivo."
              body="Acompanhe a letra linha por linha no ritmo exato da batida, com ajuste fino de tempo e modo karaoke imersivo."
              linkLabel="Testar letras ao vivo →"
              onLink={goToLiveLyrics}
            />
          </div>
        </section>

        <section
          id="estudio"
          className="mx-auto grid w-full max-w-7xl grid-cols-1 items-center gap-10 px-4 py-20 sm:px-6 lg:grid-cols-2 lg:px-8"
        >
          <FeatureCopy
            title="Mais curtidas. Mais playlists. E espaço para sua arte."
            body="Monte suas playlists, siga seus artistas favoritos ou publique seus próprios singles e álbuns no Azuri Studio."
            linkLabel="Acessar Estúdio →"
            onLink={() => requireAuth('signup')}
          />
          <div className="min-w-0">
            <LibraryShowcase mode={preview} />
          </div>
        </section>

        <section className="mx-auto flex w-full max-w-4xl flex-col items-center px-4 py-24 text-center sm:px-6">
          <h2 className="max-w-2xl break-words text-2xl font-bold tracking-tight text-white sm:text-3xl">
            Pronto para dar o play?
          </h2>
          <p className="mt-3 max-w-xl text-base text-gray-400">
            Entre agora e monte sua biblioteca.
          </p>
          <button
            type="button"
            onClick={() => openAuth('signup')}
            className="mt-8 rounded-full bg-white px-8 py-3 font-bold text-[#080B12] transition-colors hover:bg-cyan-400"
          >
            Criar conta grátis
          </button>
        </section>
      </main>

      <LandingFooter onOpenInfo={setActiveInfoModal} />

      <AuthModal
        mode={authModalMode}
        onModeChange={setAuthModalMode}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={() => {
          setAuthModalOpen(false)
          navigate('/home')
        }}
        onOpenInfo={(key) => setActiveInfoModal(key)}
        isOpen={authModalOpen}
      />

      {activeInfoModal && (
        <AzuriInfoModal
          initialTab={activeInfoModal}
          onClose={closeInfoModal}
          onSignup={() => {
            closeInfoModal()
            requireAuth('signup')
          }}
        />
      )}
    </div>
  )
}

function FeatureCopy({
  title,
  body,
  linkLabel,
  onLink,
}: {
  title: string
  body: string
  linkLabel: string
  onLink: () => void
}) {
  return (
    <div className="min-w-0">
      <h2 className="break-words text-2xl font-bold tracking-tight text-white sm:text-3xl">
        {title}
      </h2>
      <p className="mt-4 max-w-md text-base leading-relaxed text-gray-400">
        {body}
      </p>
      <button
        type="button"
        onClick={onLink}
        className="mt-6 text-sm font-medium text-cyan-400 transition-colors hover:text-cyan-300"
      >
        {linkLabel}
      </button>
    </div>
  )
}
