import { Search as SearchIcon, UploadCloud } from 'lucide-react'
import type { FormEvent } from 'react'
import { Link } from 'react-router-dom'

const ICON_STROKE = 1.5

export type LandingNavTarget = 'explorar' | 'letras' | 'estudio'

const NAV_ITEMS: { id: LandingNavTarget; label: string }[] = [
  { id: 'explorar', label: 'Explorar' },
  { id: 'letras', label: 'Letras ao Vivo' },
  { id: 'estudio', label: 'Para Criadores' },
]

type LandingHeaderProps = {
  activeNav?: LandingNavTarget
  onNavigate: (target: LandingNavTarget) => void
  searchValue: string
  onSearchChange: (value: string) => void
  onSearchSubmit: (event: FormEvent) => void
  onLogin: () => void
  onSignup: () => void
  onUpload: () => void
  /** Visitantes veem só Entrar / Criar conta; Upload exige conta. */
  isAuthenticated?: boolean
}

export function LandingHeader({
  activeNav,
  onNavigate,
  searchValue,
  onSearchChange,
  onSearchSubmit,
  onLogin,
  onSignup,
  onUpload,
  isAuthenticated = false,
}: LandingHeaderProps) {
  return (
    <header className="sticky top-0 z-40 border-b border-white/5 bg-[#080B12]/80 backdrop-blur-xl">
      <div className="mx-auto flex h-20 w-full max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
        <div className="flex min-w-0 shrink items-center gap-6">
          <Link to="/" className="flex shrink-0 items-center gap-2.5">
            <img
              src="/logo.png"
              alt="Azuri Music"
              className="h-10 w-10 object-contain drop-shadow-[0_0_12px_rgba(34,211,238,0.5)]"
            />
            <span className="hidden bg-gradient-to-r from-white to-cyan-400 bg-clip-text text-lg font-bold tracking-tight text-transparent sm:inline">
              Azuri Music
            </span>
          </Link>

          <nav className="hidden items-center gap-5 text-sm text-gray-400 lg:flex">
            {NAV_ITEMS.map((item) => {
              const active = item.id === activeNav
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onNavigate(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={
                    active
                      ? 'font-semibold text-cyan-400 drop-shadow-[0_0_10px_rgba(34,211,238,0.45)]'
                      : 'transition-colors hover:text-white'
                  }
                >
                  {item.label}
                </button>
              )
            })}
          </nav>
        </div>

        <form
          onSubmit={onSearchSubmit}
          role="search"
          className="hidden min-w-0 flex-1 max-w-md items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm transition-colors focus-within:border-cyan-400/60 md:flex lg:px-4"
        >
          <SearchIcon
            className="h-4 w-4 shrink-0 text-gray-500"
            strokeWidth={ICON_STROKE}
          />
          <input
            type="search"
            value={searchValue}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Pesquisar artistas, faixas ou álbuns..."
            aria-label="Pesquisar no Azuri Music"
            className="w-full min-w-0 bg-transparent text-white outline-none placeholder:text-gray-500"
          />
        </form>

        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          <button
            type="button"
            onClick={onLogin}
            className="shrink-0 px-2 py-2 text-sm text-white transition-colors hover:text-cyan-400 sm:px-3"
          >
            Entrar
          </button>
          <button
            type="button"
            onClick={onSignup}
            className="shrink-0 whitespace-nowrap rounded-full bg-cyan-400 px-4 py-2 text-sm font-bold text-[#080B12] transition-all hover:bg-cyan-300 sm:px-5"
          >
            Criar conta
          </button>
          {isAuthenticated && (
            <button
              type="button"
              onClick={onUpload}
              className="hidden items-center gap-1.5 text-xs text-gray-500 transition-colors hover:text-cyan-400 sm:inline-flex"
            >
              <UploadCloud className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
              Upload
            </button>
          )}
        </div>
      </div>
    </header>
  )
}
