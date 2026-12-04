import { ChevronLeft, ChevronRight } from 'lucide-react'

const ICON_STROKE = 1.5

export type PaginationProps = {
  currentPage: number
  totalItems: number
  pageSize: number
  onPageChange: (page: number) => void
  /** Rótulo do contador, ex.: 'músicas', 'artistas', 'playlists'. */
  itemLabel?: string
  className?: string
}

function buildPageNumbers(totalPages: number, currentPage: number): number[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1)
  }

  const pages = new Set<number>([1, totalPages, currentPage])
  for (let delta = 1; delta <= 2; delta++) {
    if (currentPage - delta > 1) pages.add(currentPage - delta)
    if (currentPage + delta < totalPages) pages.add(currentPage + delta)
  }

  return [...pages].sort((a, b) => a - b)
}

const glassBtn =
  'inline-flex items-center justify-center gap-1 rounded-full border border-white/10 bg-white/[0.03] px-3.5 py-2 text-sm text-slate-300 transition-colors hover:border-cyan-400/40 hover:bg-white/[0.06] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-white/10 disabled:hover:bg-white/[0.03]'

/**
 * Paginação reutilizável Azuri — glassmorphism + ciano neon.
 * Oculta automaticamente quando totalPages <= 1.
 */
export function Pagination({
  currentPage,
  totalItems,
  pageSize,
  onPageChange,
  itemLabel = 'itens',
  className = '',
}: PaginationProps) {
  const safeSize = Math.max(1, pageSize)
  const totalPages = Math.max(1, Math.ceil(Math.max(0, totalItems) / safeSize))
  const safePage = Math.min(Math.max(1, currentPage), totalPages)

  if (totalPages <= 1 || totalItems <= 0) return null

  const start = (safePage - 1) * safeSize + 1
  const end = Math.min(safePage * safeSize, totalItems)
  const pageNumbers = buildPageNumbers(totalPages, safePage)

  function goTo(page: number) {
    const next = Math.min(totalPages, Math.max(1, page))
    if (next !== safePage) onPageChange(next)
  }

  return (
    <nav
      aria-label="Paginação"
      className={`mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${className}`}
    >
      <p className="text-xs text-slate-500 tabular-nums">
        Mostrando{' '}
        <span className="text-slate-400">
          {start}–{end}
        </span>{' '}
        de <span className="text-slate-400">{totalItems}</span> {itemLabel}
      </p>

      <div className="flex flex-wrap items-center justify-center gap-1.5 sm:justify-end">
        <button
          type="button"
          onClick={() => goTo(safePage - 1)}
          disabled={safePage <= 1}
          className={glassBtn}
          aria-label="Página anterior"
        >
          <ChevronLeft className="h-4 w-4" strokeWidth={ICON_STROKE} />
          <span className="hidden sm:inline">Anterior</span>
        </button>

        {pageNumbers.map((page, idx) => {
          const prev = pageNumbers[idx - 1]
          const showEllipsis = prev != null && page - prev > 1
          const isActive = page === safePage

          return (
            <span key={page} className="contents">
              {showEllipsis ? (
                <span
                  className="px-1.5 text-sm text-slate-500 select-none"
                  aria-hidden
                >
                  …
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => goTo(page)}
                aria-label={`Página ${page}`}
                aria-current={isActive ? 'page' : undefined}
                className={
                  isActive
                    ? 'min-w-9 rounded-full bg-cyan-400 px-3 py-2 text-sm font-semibold text-slate-950 shadow-[0_0_16px_rgba(34,211,238,0.45)] transition-all'
                    : `${glassBtn} min-w-9 px-3`
                }
              >
                {page}
              </button>
            </span>
          )
        })}

        <button
          type="button"
          onClick={() => goTo(safePage + 1)}
          disabled={safePage >= totalPages}
          className={glassBtn}
          aria-label="Próxima página"
        >
          <span className="hidden sm:inline">Próxima</span>
          <ChevronRight className="h-4 w-4" strokeWidth={ICON_STROKE} />
        </button>
      </div>
    </nav>
  )
}

/** Helpers para fatiar listas no perfil / páginas. */
export function getPageSlice<T>(
  items: T[],
  currentPage: number,
  pageSize: number,
): { pageItems: T[]; startIndex: number; safePage: number; totalPages: number } {
  const safeSize = Math.max(1, pageSize)
  const totalPages = Math.max(1, Math.ceil(items.length / safeSize))
  const safePage = Math.min(Math.max(1, currentPage), totalPages)
  const startIndex = (safePage - 1) * safeSize
  return {
    pageItems: items.slice(startIndex, startIndex + safeSize),
    startIndex,
    safePage,
    totalPages,
  }
}
