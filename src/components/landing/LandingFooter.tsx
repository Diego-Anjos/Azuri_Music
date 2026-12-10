import type { InfoModalKey } from '../AuthModal'

const FOOTER_LINKS: { key: InfoModalKey; label: string }[] = [
  { key: 'sobre', label: 'Sobre o Azuri' },
  { key: 'artistas', label: 'Recursos para Artistas' },
  { key: 'diretrizes', label: 'Diretrizes' },
  { key: 'privacidade', label: 'Privacidade' },
  { key: 'termos', label: 'Termos' },
]

export function LandingFooter({
  onOpenInfo,
}: {
  onOpenInfo: (key: InfoModalKey) => void
}) {
  return (
    <footer className="mx-auto w-full max-w-7xl min-w-0 border-t border-white/10 px-4 py-10 sm:px-6">
      <nav
        aria-label="Informações institucionais"
        className="flex min-w-0 flex-wrap items-center justify-center gap-x-3 gap-y-2 text-center text-xs text-gray-400 sm:text-sm"
      >
        {FOOTER_LINKS.map(({ key, label }, index, arr) => (
          <span key={key} className="inline-flex items-center gap-x-3">
            <button
              type="button"
              onClick={() => onOpenInfo(key)}
              className="cursor-pointer rounded transition-colors hover:text-cyan-400 focus-visible:text-cyan-400 focus-visible:outline-none"
            >
              {label}
            </button>
            {index < arr.length - 1 && (
              <span className="text-cyan-400/40" aria-hidden>
                •
              </span>
            )}
          </span>
        ))}
      </nav>

      <div className="mt-6 flex flex-wrap items-center justify-center gap-x-3 gap-y-2 border-t border-white/5 pt-6 text-center text-xs text-gray-500">
        <span className="inline-flex items-center gap-2">
          <img src="/logo.png" alt="" className="h-5 w-5 object-contain opacity-80" aria-hidden />
          <span>© 2026 Azuri Music. Todos os direitos reservados.</span>
        </span>
        <span className="hidden text-cyan-400/40 sm:inline" aria-hidden>
          •
        </span>
        <span>
          Idioma: <span className="font-medium text-cyan-400">Português (Brasil)</span>
        </span>
        <span className="hidden text-cyan-400/40 sm:inline" aria-hidden>
          •
        </span>
        <span>Plataforma Independente de Streaming &amp; Áudio · Brasil</span>
      </div>
    </footer>
  )
}
