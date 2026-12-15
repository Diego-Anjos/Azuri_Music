import {
  Check,
  Headphones,
  Heart,
  Lock,
  Mic2,
  Plus,
  UserPlus,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useId, useRef } from 'react'
import { trackArtistLabel, type ExploreTrack } from '../../services/exploreCatalog'
import { CoverImage } from '../CoverImage'
import { SpinningDisc } from '../SpinningDisc'

export type GuestGateReason =
  | 'preview-ended'
  | 'seek'
  | 'full-track'
  | 'like'
  | 'playlist'
  | 'lyrics'
  | 'follow'
  | 'generic'

export type GuestGate = {
  reason: GuestGateReason
  track?: ExploreTrack | null
  /** Nick (sem `@`) para o motivo `follow`. */
  artistNick?: string
}

type GateCopy = {
  icon: LucideIcon
  eyebrow: string
  title: string
  body: string
}

function gateCopy(gate: GuestGate): GateCopy {
  const nick = gate.artistNick || gate.track?.artistNick || 'artista'
  switch (gate.reason) {
    case 'preview-ended':
      return {
        icon: SpinningDisc,
        eyebrow: 'Prévia encerrada · 0:30',
        title: 'Gostou dessa música?',
        body: 'Crie sua conta gratuita no Azuri Music para ouvir a faixa completa sem limites, ver a letra sincronizada e salvar na sua biblioteca.',
      }
    case 'seek':
      return {
        icon: Lock,
        eyebrow: 'Modo Visitante · Prévias de 30s',
        title: 'Quer ir além dos 30 segundos?',
        body: 'No modo visitante você ouve os primeiros 30s de cada faixa. Com a conta gratuita, avance para qualquer parte da música — drop, refrão ou outro.',
      }
    case 'full-track':
      return {
        icon: Headphones,
        eyebrow: 'Grátis para sempre',
        title: 'Ouça a faixa completa',
        body: 'Crie sua conta gratuita e libere faixas completas e ilimitadas de todo o catálogo do Azuri Studio, sem prévias.',
      }
    case 'like':
      return {
        icon: Heart,
        eyebrow: 'Recurso para contas',
        title: 'Guarde suas favoritas',
        body: 'Cada faixa curtida vai direto para a sua biblioteca e ajuda o Azuri Music a recomendar sons da sua vibe.',
      }
    case 'playlist':
      return {
        icon: Plus,
        eyebrow: 'Recurso para contas',
        title: 'Monte suas playlists',
        body: 'Salve esta faixa em playlists personalizadas, com capa própria, e leve a sua seleção para qualquer dispositivo.',
      }
    case 'lyrics':
      return {
        icon: Mic2,
        eyebrow: 'Letras ao Vivo',
        title: 'Sinta cada verso no ritmo',
        body: 'Acompanhe a letra linha por linha, sincronizada com a batida, em modo karaokê imersivo — exclusivo para contas Azuri.',
      }
    case 'follow':
      return {
        icon: UserPlus,
        eyebrow: 'Recurso para contas',
        title: `Siga @${nick}`,
        body: `Receba os novos lançamentos de @${nick} assim que chegarem ao Azuri Studio e acompanhe a evolução do artista.`,
      }
    default:
      return {
        icon: SpinningDisc,
        eyebrow: 'Azuri Music',
        title: 'Desbloqueie a experiência completa',
        body: 'Crie sua conta gratuita para ouvir faixas completas, acompanhar letras ao vivo e salvar suas playlists.',
      }
  }
}

const BENEFITS = [
  'Faixas completas e ilimitadas',
  'Letras sincronizadas ao vivo',
  'Playlists e curtidas salvas',
]

type GuestConversionModalProps = {
  gate: GuestGate | null
  onClose: () => void
  onSignup: () => void
  onLogin: () => void
}

export function GuestConversionModal({
  gate,
  onClose,
  onSignup,
  onLogin,
}: GuestConversionModalProps) {
  const titleId = useId()
  const primaryRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!gate) return
    primaryRef.current?.focus()
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [gate, onClose])

  if (!gate) return null

  const copy = gateCopy(gate)
  const Icon = copy.icon
  const track = gate.track

  return (
    <div
      className="fixed inset-0 z-[55] flex items-end justify-center bg-black/75 p-0 backdrop-blur-md sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={onClose}
    >
      <div
        className="relative max-h-[90dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-3xl border border-cyan-400/30 bg-[#0D1322]/95 p-5 shadow-[0_0_60px_rgba(0,229,255,0.18)] sm:w-[calc(100vw-2rem)] sm:rounded-3xl sm:p-7"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />
        <div className="pointer-events-none absolute -top-20 left-1/2 h-40 w-40 -translate-x-1/2 rounded-full bg-cyan-400/20 blur-3xl" />

        <button
          type="button"
          aria-label="Fechar"
          onClick={onClose}
          className="absolute right-3 top-3 rounded-full p-1.5 text-[#94A3B8] transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-5 w-5" strokeWidth={1.5} />
        </button>

        <div className="relative flex flex-col items-center text-center">
          {track ? (
            <div className="relative mb-4">
              <CoverImage
                src={track.coverUrl}
                alt={track.title}
                className="h-24 w-24 rounded-2xl ring-2 ring-cyan-400/60 shadow-[0_0_30px_rgba(0,229,255,0.3)]"
              />
              <span className="absolute -bottom-2 -right-2 flex h-9 w-9 items-center justify-center rounded-full border border-cyan-400/40 bg-[#0B0F19] text-[#00E5FF]">
                <Icon className="h-4 w-4" strokeWidth={1.75} />
              </span>
            </div>
          ) : (
            <span className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-cyan-400/30 bg-cyan-400/10 text-[#00E5FF]">
              <Icon className="h-6 w-6" strokeWidth={1.75} />
            </span>
          )}

          <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#00E5FF]">
            {copy.eyebrow}
          </p>
          <h2 id={titleId} className="mt-2 text-2xl font-bold text-[#F8FAFC]">
            {copy.title}
          </h2>
          {track && (
            <p className="mt-1 max-w-full truncate text-sm text-[#94A3B8]">
              {track.title} · <span className="text-cyan-300">{trackArtistLabel(track)}</span>
            </p>
          )}
          <p className="mt-3 text-sm leading-relaxed text-[#94A3B8]">
            {copy.body}
          </p>

          <ul className="mt-5 w-full space-y-2 text-left">
            {BENEFITS.map((benefit) => (
              <li
                key={benefit}
                className="flex items-center gap-2.5 rounded-xl border border-white/5 bg-white/[0.03] px-3 py-2 text-sm text-[#F8FAFC]"
              >
                <Check className="h-4 w-4 shrink-0 text-[#00E5FF]" strokeWidth={2} />
                {benefit}
              </li>
            ))}
          </ul>

          <div className="mt-6 flex w-full flex-col gap-2.5">
            <button
              ref={primaryRef}
              type="button"
              onClick={onSignup}
              className="w-full rounded-full bg-[#00E5FF] px-6 py-3 text-sm font-bold text-[#0B0F19] shadow-[0_0_25px_rgba(0,229,255,0.35)] transition-colors hover:bg-cyan-300"
            >
              Criar conta gratuita
            </button>
            <button
              type="button"
              onClick={onLogin}
              className="w-full rounded-full border border-white/10 px-6 py-3 text-sm font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-cyan-300"
            >
              Já tenho conta (Entrar)
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
