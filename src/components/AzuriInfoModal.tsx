import {
  AtSign,
  BadgeCheck,
  Ban,
  BookOpen,
  Compass,
  Copyright,
  Disc3,
  Headphones,
  HeartHandshake,
  History,
  Info,
  Lock,
  Mic2,
  Rocket,
  Scale,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  UserCog,
  UserPlus,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { InfoModalKey } from './AuthModal'

const ICON_STROKE = 1.75

type InfoCard = {
  icon: LucideIcon
  title: string
  body: string
}

type InfoTab = {
  key: InfoModalKey
  label: string
  icon: LucideIcon
  eyebrow: string
  title: string
  intro: string
  cards: InfoCard[]
  callout?: { icon: LucideIcon; text: string }
  cta?: string
}

const INFO_TABS: InfoTab[] = [
  {
    key: 'sobre',
    label: 'Sobre o Azuri',
    icon: Info,
    eyebrow: 'Nosso propósito',
    title: 'Música com brilho próprio',
    intro:
      'O Azuri Music é uma plataforma completa de streaming musical com estética ciano neon, criada para quem sente a música por inteiro. Unimos áudio de alta qualidade, equalizador em tempo real, letras sincronizadas, recomendações personalizadas e um espaço aberto para artistas independentes — tudo em um só lugar.',
    cards: [
      {
        icon: Headphones,
        title: 'Áudio de alta qualidade',
        body: 'Reprodução limpa e estável para cada detalhe da faixa chegar até você como o artista imaginou.',
      },
      {
        icon: SlidersHorizontal,
        title: 'Equalizador em tempo real',
        body: 'Ajuste graves, médios e agudos enquanto ouve e encontre o timbre perfeito para o seu fone ou caixa.',
      },
      {
        icon: Mic2,
        title: 'Letras sincronizadas ao vivo',
        body: 'Cada verso acende no ritmo exato da batida, pronto para cantar junto ou apenas sentir a letra.',
      },
      {
        icon: Sparkles,
        title: 'Recomendações inteligentes',
        body: 'Sua Home aprende com o que você ouve e sugere faixas e artistas com a sua cara.',
      },
      {
        icon: Users,
        title: 'Espaço para artistas independentes',
        body: 'Lançamentos originais do Azuri Studio dividem espaço com o catálogo global, com destaque de verdade.',
      },
    ],
    callout: {
      icon: Sparkles,
      text: 'Feito para ouvintes curiosos e criadores que querem ser ouvidos.',
    },
  },
  {
    key: 'artistas',
    label: 'Recursos para Artistas',
    icon: Disc3,
    eyebrow: 'Azuri Studio',
    title: 'Seu lançamento, do seu jeito',
    intro:
      'No Azuri Studio, criadores independentes publicam suas obras gratuitamente e constroem uma presença artística completa — sem intermediários e sem barreiras de entrada.',
    cards: [
      {
        icon: Disc3,
        title: 'Singles, EPs e Álbuns grátis',
        body: 'Publique lançamentos completos com capa, faixas e informações organizadas por projeto, sem custo.',
      },
      {
        icon: AtSign,
        title: 'Identidade com @nick exclusivo',
        body: 'Garanta seu @nick único e construa um perfil que representa sua arte em toda a plataforma.',
      },
      {
        icon: Compass,
        title: 'Vitrine pública de descoberta',
        body: 'Seus lançamentos aparecem no Explorar, onde visitantes e ouvintes encontram novos sons todos os dias.',
      },
      {
        icon: Rocket,
        title: 'Novos ouvintes, sem barreiras',
        body: 'Qualquer pessoa pode ouvir uma prévia do seu trabalho — mesmo antes de criar uma conta.',
      },
    ],
    cta: 'Publicar no Azuri Studio',
  },
  {
    key: 'diretrizes',
    label: 'Diretrizes',
    icon: BookOpen,
    eyebrow: 'Comunidade',
    title: 'Diretrizes da Comunidade',
    intro:
      'O Azuri cresce quando ouvintes e artistas se sentem bem-vindos. Estas regras simples mantêm a comunidade criativa, justa e segura para todos.',
    cards: [
      {
        icon: HeartHandshake,
        title: 'Respeito em primeiro lugar',
        body: 'Trate ouvintes e artistas com cordialidade. Crítica construtiva é bem-vinda; ataques pessoais, não.',
      },
      {
        icon: BadgeCheck,
        title: 'Somente conteúdo autoral ou licenciado',
        body: 'Publique apenas músicas e capas criadas por você ou devidamente licenciadas, com créditos corretos.',
      },
      {
        icon: Ban,
        title: 'Sem spam, pirataria ou ofensas',
        body: 'Envios repetitivos, cópias não autorizadas e conteúdo ofensivo ou discriminatório não são permitidos.',
      },
      {
        icon: ShieldCheck,
        title: 'Ambiente criativo seguro',
        body: 'Ajude a preservar um espaço onde todo mundo possa criar, ouvir e compartilhar com tranquilidade.',
      },
    ],
    callout: {
      icon: ShieldCheck,
      text: 'Conteúdos que violem estas diretrizes podem ser removidos e a conta, restringida.',
    },
  },
  {
    key: 'privacidade',
    label: 'Privacidade',
    icon: Lock,
    eyebrow: 'Transparência',
    title: 'Política de Privacidade',
    intro:
      'Seus dados existem para melhorar a sua experiência — e de mais nada. Veja, de forma direta, como cuidamos das suas informações.',
    cards: [
      {
        icon: AtSign,
        title: 'Identidade protegida',
        body: 'Publicamente, exibimos apenas o @nick que você escolheu. Seus dados pessoais nunca ficam visíveis.',
      },
      {
        icon: History,
        title: 'Histórico com um único propósito',
        body: 'Seu histórico de escuta é usado exclusivamente para melhorar as recomendações da sua Home.',
      },
      {
        icon: Lock,
        title: 'Preferências salvas com segurança',
        body: 'Playlists, curtidas e ajustes do equalizador ficam guardados de forma segura e vinculados à sua conta.',
      },
      {
        icon: UserCog,
        title: 'Controle total nas suas mãos',
        body: 'Você pode editar ou excluir seus dados quando quiser, diretamente nas configurações da conta.',
      },
    ],
    callout: {
      icon: ShieldCheck,
      text: 'Não vendemos seus dados. Nunca.',
    },
  },
  {
    key: 'termos',
    label: 'Termos',
    icon: ScrollText,
    eyebrow: 'Condições gerais',
    title: 'Termos de Uso',
    intro:
      'Ao usar o Azuri Music, você concorda com as condições abaixo — pensadas para proteger quem ouve e quem cria.',
    cards: [
      {
        icon: Headphones,
        title: 'Modo visitante gratuito',
        body: 'Sem cadastro, você ouve prévias de 30 segundos e pesquisa letras ao vivo de qualquer música.',
      },
      {
        icon: UserPlus,
        title: 'Conta gratuita completa',
        body: 'Com uma conta grátis, você libera faixas inteiras, playlists, equalizador e publicação no Azuri Studio.',
      },
      {
        icon: Scale,
        title: 'Respeito aos direitos autorais',
        body: 'Todo conteúdo pertence aos seus criadores. Não é permitido copiar, redistribuir ou monetizar obras de terceiros.',
      },
      {
        icon: Copyright,
        title: 'Direitos reservados',
        body: 'A marca, o design e o software do Azuri Music são protegidos e de uso exclusivo da plataforma.',
      },
    ],
    callout: {
      icon: Copyright,
      text: '© 2026 Azuri Music. Todos os direitos reservados.',
    },
    cta: 'Criar conta grátis',
  },
]

export function AzuriInfoModal({
  initialTab,
  onClose,
  onSignup,
}: {
  initialTab: InfoModalKey
  onClose: () => void
  onSignup: () => void
}) {
  const titleId = useId()
  const panelId = useId()
  const [activeKey, setActiveKey] = useState<InfoModalKey>(initialTab)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const tabRefs = useRef<Partial<Record<InfoModalKey, HTMLButtonElement | null>>>({})
  const tab = INFO_TABS.find((t) => t.key === activeKey) ?? INFO_TABS[0]

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 })
    tabRefs.current[activeKey]?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' })
  }, [activeKey])

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const index = INFO_TABS.findIndex((t) => t.key === activeKey)
    const delta = event.key === 'ArrowRight' ? 1 : -1
    const next = INFO_TABS[(index + delta + INFO_TABS.length) % INFO_TABS.length]
    setActiveKey(next.key)
    tabRefs.current[next.key]?.focus()
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-4 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={onClose}
    >
      <div
        className="flex max-h-[85dvh] w-[calc(100vw-2rem)] max-w-3xl flex-col overflow-hidden rounded-3xl border border-cyan-400/25 bg-[#0b1220]/95 text-left text-[#F8FAFC] shadow-[0_0_60px_rgba(34,211,238,0.12),0_25px_50px_rgba(0,0,0,0.5)] backdrop-blur-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex shrink-0 items-center justify-between gap-3 px-5 pt-5 sm:px-7 sm:pt-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <img
              src="/logo.png"
              alt=""
              aria-hidden
              className="h-8 w-8 shrink-0 object-contain drop-shadow-[0_0_10px_rgba(34,211,238,0.5)]"
            />
            <p className="truncate text-sm font-extrabold uppercase tracking-[0.2em]">
              Azuri <span className="text-cyan-400">Music</span>
            </p>
            <span className="shrink-0 rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2 py-0.5 text-[10px] font-bold tracking-wider text-cyan-300">
              2026
            </span>
          </div>
          <button
            type="button"
            aria-label="Fechar"
            onClick={onClose}
            className="shrink-0 rounded-full p-2 text-[#94A3B8] transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-5 w-5" strokeWidth={ICON_STROKE} />
          </button>
        </header>

        <div
          role="tablist"
          aria-label="Informações do Azuri Music"
          onKeyDown={handleTabKeyDown}
          className="mt-4 flex shrink-0 snap-x gap-1.5 overflow-x-auto overscroll-x-contain border-b border-white/10 px-5 pb-3 [scrollbar-width:none] sm:px-7 [&::-webkit-scrollbar]:hidden"
        >
          {INFO_TABS.map((t) => {
            const Icon = t.icon
            const selected = t.key === activeKey
            return (
              <button
                key={t.key}
                ref={(el) => {
                  tabRefs.current[t.key] = el
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveKey(t.key)}
                className={`inline-flex shrink-0 snap-start items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-all sm:text-sm ${
                  selected
                    ? 'border-cyan-400/60 bg-cyan-400/15 text-cyan-300 shadow-[0_0_14px_rgba(34,211,238,0.2)]'
                    : 'border-transparent text-[#94A3B8] hover:bg-white/5 hover:text-[#F8FAFC]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                {t.label}
              </button>
            )
          })}
        </div>

        <div
          ref={bodyRef}
          id={panelId}
          role="tabpanel"
          aria-labelledby={titleId}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-6 sm:px-7"
        >
          <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-cyan-400">
            {tab.eyebrow}
          </p>
          <h2 id={titleId} className="mt-1.5 text-2xl font-bold tracking-tight sm:text-3xl">
            {tab.title}
          </h2>
          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-[#94A3B8] sm:text-base">
            {tab.intro}
          </p>

          <ul className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {tab.cards.map((card) => {
              const Icon = card.icon
              return (
                <li
                  key={card.title}
                  className="flex min-w-0 gap-3 rounded-2xl border border-white/5 bg-white/[0.03] p-4 transition-colors hover:border-cyan-400/20"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-cyan-400">
                    <Icon className="h-4 w-4" strokeWidth={ICON_STROKE} />
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold">{card.title}</h3>
                    <p className="mt-1 text-sm leading-relaxed text-[#94A3B8]">{card.body}</p>
                  </div>
                </li>
              )
            })}
          </ul>

          {tab.callout && (
            <div className="mt-5 flex items-center gap-3 rounded-2xl border border-cyan-400/20 bg-gradient-to-r from-cyan-400/10 to-transparent px-4 py-3">
              <tab.callout.icon className="h-4 w-4 shrink-0 text-cyan-400" strokeWidth={ICON_STROKE} />
              <p className="text-sm font-medium text-cyan-100">{tab.callout.text}</p>
            </div>
          )}
        </div>

        <footer className="flex shrink-0 flex-col-reverse items-stretch gap-3 border-t border-white/10 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-7">
          <p className="text-center text-xs text-[#94A3B8] sm:text-left">
            Azuri Music • Experiência Sonora Independente
          </p>
          <div className="flex items-center justify-center gap-2">
            {tab.cta && (
              <button
                type="button"
                onClick={onSignup}
                className="rounded-full border border-cyan-400/40 px-5 py-2 text-sm font-semibold text-cyan-300 transition-colors hover:bg-cyan-400/10"
              >
                {tab.cta}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-full bg-cyan-400 px-6 py-2 text-sm font-bold text-[#080B12] transition-colors hover:bg-cyan-300"
            >
              Fechar
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
