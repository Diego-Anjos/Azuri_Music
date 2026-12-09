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
      <div className="flex min-w-0 flex-col items-center justify-between gap-4 border-b border-white/5 pb-6 md:flex-row">
        <nav className="flex min-w-0 flex-wrap items-center justify-center gap-x-3 gap-y-2 text-xs text-gray-500 md:justify-start">
          {FOOTER_LINKS.map(({ key, label }, index, arr) => (
            <span key={key} className="inline-flex items-center gap-3">
              <button
                type="button"
                onClick={() => onOpenInfo(key)}
                className="cursor-pointer transition-colors hover:text-cyan-400"
              >
                {label}
              </button>
              {index < arr.length - 1 && (
                <span className="text-gray-700" aria-hidden>
                  •
                </span>
              )}
            </span>
          ))}
        </nav>
        <p className="shrink-0 whitespace-nowrap text-xs text-gray-500">
          Idioma:{' '}
          <span className="font-medium text-cyan-400">Português (Brasil)</span>
        </p>
      </div>

      <div className="pt-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-gray-500">
        <div className="flex items-center gap-2">
          <img
            src="/logo.png"
            alt=""
            className="w-5 h-5 object-contain opacity-80"
            aria-hidden
          />
          <p>© 2026 Azuri Music. Todos os direitos reservados.</p>
        </div>
        <p className="text-center sm:text-right">
          Plataforma Independente de Streaming &amp; Áudio{' '}
          <span className="text-cyan-400" aria-hidden>
            •
          </span>{' '}
          Brasil
        </p>
      </div>
    </footer>
  )
}
