import {
  AudioWaveform,
  BadgeCheck,
  Ban,
  Disc3,
  EyeOff,
  HardDrive,
  Headphones,
  Heart,
  History,
  MessageCircle,
  Mic2,
  Music,
  Music2,
  Radio,
  Scale,
  Shield,
  Sparkles,
  Type,
  UploadCloud,
  Users,
  Volume2,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  useEffect,
  useId,
  useState,
  type FormEvent,
} from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  AuthModal,
  type AuthMode,
  type InfoModalKey,
} from '../components/AuthModal'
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
import { useAuth } from '../contexts/AuthContext'

const ICON_STROKE = 1.5

type DevicePreview = 'desktop' | 'mobile'

type FooterModalTopic = {
  icon: LucideIcon
  title: string
  body: string
}

type FooterModalContent = {
  tag: string
  title: string
  intro: string
  topics: FooterModalTopic[]
  cta?: { label: string }
}

const FOOTER_MODAL_CONTENT: Record<InfoModalKey, FooterModalContent> = {
  sobre: {
    tag: 'Identidade • Azuri Music',
    title: 'Sobre o Azuri',
    intro:
      'O Azuri Music nasceu para unir a liberdade da cena underground e independente com uma experiência visual imersiva — onde cada batida ganha forma e cada verso acende no ritmo certo.',
    topics: [
      {
        icon: AudioWaveform,
        title: 'Player com waveforms dinâmicas',
        body: 'Visualize a energia da faixa em tempo real com ondas sonoras que acompanham cada drop, break e clímax.',
      },
      {
        icon: Type,
        title: 'Letras sincronizadas linha a linha',
        body: 'Acompanhe a letra ao vivo, com ajuste fino de timing e Tap Sync para alinhar cada verso ao beat.',
      },
      {
        icon: Mic2,
        title: 'Perfis completos de artistas',
        body: 'Explore biografias, discografias e a identidade visual de produtores e artistas da cena independente.',
      },
    ],
  },
  artistas: {
    tag: 'Azuri Studio • Criadores',
    title: 'Recursos para Artistas',
    intro:
      'O ecossistema Azuri Studio coloca o lançamento nas suas mãos: publique, sincronize letras e conecte-se direto com quem ouve sua arte.',
    topics: [
      {
        icon: Disc3,
        title: 'Singles, EPs e Álbuns',
        body: 'Publique lançamentos completos com metadados claros e organização por projeto.',
      },
      {
        icon: UploadCloud,
        title: 'Capas em alta definição',
        body: 'Envie artes nítidas que brilham no player, nas playlists e nos perfis da plataforma.',
      },
      {
        icon: Type,
        title: 'Letras nativas em destaque',
        body: 'Integre letras que ganham luz linha a linha durante a reprodução — o verso vira parte do show.',
      },
      {
        icon: BadgeCheck,
        title: 'Perfis verificados e comentários',
        body: 'Conecte-se com ouvintes através de perfis verificados e conversas diretas na faixa.',
      },
    ],
    cta: { label: 'Experimentar Upload →' },
  },
  diretrizes: {
    tag: 'Comunidade • Convivência',
    title: 'Diretrizes da Comunidade',
    intro:
      'A cena Azuri cresce quando artistas, produtores e ouvintes se respeitam. Estes são os pilares da nossa convivência.',
    topics: [
      {
        icon: Sparkles,
        title: 'Valorização do independente',
        body: 'Celebramos produtores e artistas da cena underground — crédito, espaço e audiência justa.',
      },
      {
        icon: Users,
        title: 'Crédito transparente em feats',
        body: 'Participações (feat.) devem ser creditadas com clareza: quem fez, quem colaborou, quem merece o reconhecimento.',
      },
      {
        icon: MessageCircle,
        title: 'Comentários construtivos',
        body: 'Feedback que eleva a faixa e o artista. Crítica ok — ataque pessoal, não.',
      },
      {
        icon: Ban,
        title: 'Tolerância zero',
        body: 'Spam, assédio e violação de direitos autorais não têm lugar no Azuri Music.',
      },
    ],
  },
  privacidade: {
    tag: 'Privacidade • Transparência',
    title: 'Política de Privacidade',
    intro:
      'No Azuri Music, seus dados pessoais ficam sob seu controle. Explicamos de forma direta como tudo funciona hoje.',
    topics: [
      {
        icon: HardDrive,
        title: 'Armazenamento local seguro',
        body: 'Playlists, faixas curtidas, histórico e ajustes de sincronização de letras ficam no seu dispositivo via localStorage.',
      },
      {
        icon: Heart,
        title: 'Preferências que são suas',
        body: 'Curtidas, biblioteca e fine-tuning de letras permanecem no navegador — sem conta obrigatória na nuvem.',
      },
      {
        icon: History,
        title: 'Histórico sob seu controle',
        body: 'O que você ouviu recentemente fica localmente, para retomar a sessão sem expor sua rotina.',
      },
      {
        icon: EyeOff,
        title: 'Sem rastreamento invasivo',
        body: 'Consultas anônimas de metadados musicais. Sem venda de dados. Sem vigilância disfarçada de “personalização”.',
      },
    ],
  },
  termos: {
    tag: 'Termos • Uso responsável',
    title: 'Termos de Uso',
    intro:
      'Ao usar o Azuri Music, você concorda com regras simples para ouvintes e criadores — pensadas para proteger a arte e a comunidade.',
    topics: [
      {
        icon: Headphones,
        title: 'Streaming para uso pessoal',
        body: 'O acesso ao catálogo é destinado à escuta pessoal e não comercial dentro da plataforma.',
      },
      {
        icon: Scale,
        title: 'Responsabilidade no Studio',
        body: 'Quem envia faixas e capas no Azuri Studio garante originalidade e direitos sobre o material publicado.',
      },
      {
        icon: Shield,
        title: 'Boas práticas na plataforma',
        body: 'Respeite artistas, créditos e a comunidade. Uso abusivo pode resultar em restrição de acesso.',
      },
    ],
  },
}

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
  const [searchQuery, setSearchQuery] = useState('')
  const [activeInfoModal, setActiveInfoModal] = useState<InfoModalKey | null>(
    null,
  )

  // Visitante tentou abrir rota privada manualmente → pede login.
  // Nunca durante o logout (RequireAuth já redireciona sem openAuth).
  // Vindo de /explore pelos links "Letras ao Vivo" / "Para Criadores".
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

  function goToExplore(query = '') {
    const q = query.trim()
    navigate(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore')
  }

  function handleSearchSubmit(event: FormEvent) {
    event.preventDefault()
    goToExplore(searchQuery)
  }

  function scrollTo(id: string) {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function handleNavigate(target: LandingNavTarget) {
    if (target === 'explorar') goToExplore()
    else scrollTo(target)
  }

  return (
    <div className="min-h-dvh w-full max-w-full overflow-x-hidden bg-[#080B12] supports-[overflow:clip]:overflow-x-clip text-white">
      <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(34,211,238,0.08),_transparent_55%)]" />

      <LandingHeader
        onNavigate={handleNavigate}
        searchValue={searchQuery}
        onSearchChange={setSearchQuery}
        onSearchSubmit={handleSearchSubmit}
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
              <span aria-hidden>✦</span>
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
            title="Mais faixas do momento. Mais da cena underground."
            body="Explore catálogos completos, descubra novos produtores e ouça com visualizador de ondas sonoras em tempo real."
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
              onLink={() => requireAuth('login')}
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

        <section className="mx-auto max-w-3xl px-6 py-24 text-center">
          <h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
            Pronto para dar o play? Entre agora e monte sua biblioteca.
          </h2>
          <button
            type="button"
            onClick={() => openAuth('signup')}
            className="mt-8 rounded-full bg-white px-8 py-3 font-bold text-[#080B12] transition-colors hover:bg-cyan-400"
          >
            Criar conta gratuita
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
        <InfoModal
          modalKey={activeInfoModal}
          onClose={closeInfoModal}
          onStudioCta={() => {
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

export function InfoModal({
  modalKey,
  onClose,
  onStudioCta,
}: {
  modalKey: InfoModalKey
  onClose: () => void
  onStudioCta: () => void
}) {
  const titleId = useId()
  const content = FOOTER_MODAL_CONTENT[modalKey]

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={onClose}
    >
      <div
        className="max-h-[90dvh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto overscroll-contain rounded-2xl border border-cyan-400/30 bg-[#0D1322]/95 p-5 text-left shadow-[0_0_50px_rgba(34,211,238,0.15)] sm:p-8"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-6 flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <img
              src="/logo.png"
              alt="Azuri Music"
              className="mt-0.5 h-7 w-7 shrink-0 object-contain drop-shadow-[0_0_10px_rgba(34,211,238,0.45)]"
            />
            <div className="min-w-0">
              <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-cyan-400">
                {content.tag}
              </p>
              <h2
                id={titleId}
                className="mt-1 text-2xl font-bold text-white"
              >
                {content.title}
              </h2>
            </div>
          </div>
          <button
            type="button"
            aria-label="Fechar"
            onClick={onClose}
            className="shrink-0 rounded-full p-1.5 text-gray-400 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-5 w-5" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <p className="text-sm leading-relaxed text-gray-400 sm:text-base">
          {content.intro}
        </p>

        <ul className="mt-6 space-y-4">
          {content.topics.map((topic) => {
            const Icon = topic.icon
            return (
              <li
                key={topic.title}
                className="flex gap-3 rounded-xl border border-white/5 bg-white/[0.03] p-4"
              >
                <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-400/10 text-cyan-400">
                  <Icon className="h-4 w-4" strokeWidth={ICON_STROKE} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-white">
                    {topic.title}
                  </h3>
                  <p className="mt-1 text-sm leading-relaxed text-gray-400">
                    {topic.body}
                  </p>
                </div>
              </li>
            )
          })}
        </ul>

        {content.cta && (
          <button
            type="button"
            onClick={onStudioCta}
            className="mt-6 text-sm font-medium text-cyan-400 transition-colors hover:text-cyan-300"
          >
            {content.cta.label}
          </button>
        )}

        <div className="mt-8 flex flex-col items-start justify-between gap-4 border-t border-white/10 pt-5 sm:flex-row sm:items-center">
          <p className="text-xs text-gray-500">
            Azuri Music • Experiência Sonora Independente
          </p>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full bg-cyan-400 px-6 py-2 text-sm font-bold text-[#080B12] transition-colors hover:bg-cyan-300"
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  )
}
