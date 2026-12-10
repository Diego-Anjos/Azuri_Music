import { Check, Headphones, ListMusic, Mic2, Minus, UploadCloud, type LucideIcon } from 'lucide-react'
import { SpinningDisc } from '../SpinningDisc'

const VISITOR_ITEMS: { label: string; included: boolean }[] = [
  { label: 'Prévias de 30s de todo o catálogo', included: true },
  { label: 'Faixas completas', included: false },
  { label: 'Letras sincronizadas ao vivo', included: false },
  { label: 'Playlists e curtidas salvas', included: false },
  { label: 'Publicação no Azuri Studio', included: false },
]

const ACCOUNT_ITEMS: { icon: LucideIcon; label: string; detail: string }[] = [
  { icon: Headphones, label: 'Faixas completas ilimitadas', detail: 'Sem prévias, sem cortes em 0:30.' },
  { icon: Mic2, label: 'Letras sincronizadas ao vivo', detail: 'Linha a linha, no ritmo exato da batida.' },
  { icon: ListMusic, label: 'Playlists personalizadas', detail: 'Curta, salve e organize do seu jeito.' },
  { icon: UploadCloud, label: 'Publicação gratuita no Azuri Studio', detail: 'Singles, EPs e álbuns com a sua arte.' },
]

export function GuestPlanComparison({ onSignup }: { onSignup: () => void }) {
  return (
    <section
      aria-labelledby="explore-plans-title"
      className="relative mx-auto w-full max-w-7xl px-4 py-16 sm:px-6 sm:py-20 lg:px-8"
    >
      <div className="pointer-events-none absolute left-1/2 top-1/2 h-72 w-72 -translate-x-1/2 -translate-y-1/2 rounded-full bg-cyan-500/10 blur-[120px]" />

      <div className="relative mx-auto max-w-2xl text-center">
        <p className="text-[11px] font-semibold uppercase tracking-[0.25em] text-[#00E5FF]">
          Visitante vs. Conta gratuita
        </p>
        <h2
          id="explore-plans-title"
          className="mt-3 text-2xl font-black tracking-tight text-[#F8FAFC] sm:text-4xl"
        >
          30 segundos foi só o começo.
        </h2>
        <p className="mt-3 text-sm text-[#94A3B8] sm:text-base">
          Criar sua conta no Azuri Music é grátis e leva menos de um minuto.
        </p>
      </div>

      <div className="relative mt-10 grid grid-cols-1 gap-4 sm:gap-6 md:grid-cols-2">
        <div className="flex min-w-0 flex-col rounded-3xl border border-white/10 bg-[#111827]/60 p-5 sm:p-7">
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#94A3B8]">
            Modo Visitante
          </p>
          <p className="mt-2 text-xl font-bold text-[#F8FAFC] sm:text-2xl">Prévias de 30s</p>
          <p className="mt-1 text-sm text-[#94A3B8]">O que você está usando agora.</p>
          <ul className="mt-6 space-y-3">
            {VISITOR_ITEMS.map((item) => (
              <li key={item.label} className="flex items-start gap-3 text-sm">
                <span
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
                    item.included ? 'bg-white/10 text-[#F8FAFC]' : 'bg-white/5 text-[#94A3B8]/60'
                  }`}
                >
                  {item.included ? (
                    <Check className="h-3 w-3" strokeWidth={2.5} />
                  ) : (
                    <Minus className="h-3 w-3" strokeWidth={2.5} />
                  )}
                </span>
                <span className={item.included ? 'text-[#F8FAFC]' : 'text-[#94A3B8]/70 line-through decoration-white/20'}>
                  {item.label}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="relative flex min-w-0 flex-col overflow-hidden rounded-3xl border border-cyan-400/50 bg-gradient-to-br from-cyan-500/[0.12] via-[#0D1322] to-[#0B0F19] p-5 shadow-[0_0_50px_rgba(0,229,255,0.15)] sm:p-7">
          <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-300 to-transparent" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#00E5FF]">
              Conta Gratuita Azuri Music
            </p>
            <span className="inline-flex items-center gap-1 rounded-full bg-[#00E5FF] px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-[#0B0F19]">
              <SpinningDisc className="h-3 w-3 shrink-0" />
              Recomendado
            </span>
          </div>
          <p className="mt-2 text-xl font-bold text-[#F8FAFC] sm:text-2xl">
            R$ 0 <span className="text-sm font-medium text-[#94A3B8]">· para sempre</span>
          </p>
          <ul className="mt-6 space-y-3.5">
            {ACCOUNT_ITEMS.map(({ icon: Icon, label, detail }) => (
              <li key={label} className="flex items-start gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-cyan-400/30 bg-cyan-400/10 text-[#00E5FF]">
                  <Icon className="h-4 w-4" strokeWidth={1.75} />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-[#F8FAFC]">{label}</span>
                  <span className="block text-xs text-[#94A3B8]">{detail}</span>
                </span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={onSignup}
            className="mt-7 w-full rounded-full bg-[#00E5FF] px-6 py-3.5 text-sm font-bold text-[#0B0F19] shadow-[0_0_25px_rgba(0,229,255,0.4)] transition-colors hover:bg-cyan-300 sm:text-base"
          >
            Criar conta gratuita
          </button>
        </div>
      </div>
    </section>
  )
}
