import { ChevronDown, Loader2, Search, X } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'

const IBGE_ESTADOS_URL =
  'https://servicodados.ibge.gov.br/api/v1/localidades/estados?orderBy=nome'

function ibgeMunicipiosUrl(uf: string): string {
  return `https://servicodados.ibge.gov.br/api/v1/localidades/estados/${uf}/municipios?orderBy=nome`
}

const SCROLLBAR_CLS =
  '[&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-cyan-500/30'

const POPOVER_CLS = `fixed z-[60] overflow-hidden rounded-xl border border-cyan-500/25 bg-[#0b1326]/98 shadow-2xl shadow-cyan-950/60 backdrop-blur-xl ${SCROLLBAR_CLS}`

const TRIGGER_BASE =
  'flex w-full min-w-0 items-center justify-between gap-2 rounded-xl border bg-white/[0.04] px-3.5 py-2.5 text-sm outline-none transition-colors'

/** Fallback estático das 27 UFs (ordem alfabética por nome). */
const FALLBACK_STATES: IbgeState[] = [
  { sigla: 'AC', nome: 'Acre' },
  { sigla: 'AL', nome: 'Alagoas' },
  { sigla: 'AP', nome: 'Amapá' },
  { sigla: 'AM', nome: 'Amazonas' },
  { sigla: 'BA', nome: 'Bahia' },
  { sigla: 'CE', nome: 'Ceará' },
  { sigla: 'DF', nome: 'Distrito Federal' },
  { sigla: 'ES', nome: 'Espírito Santo' },
  { sigla: 'GO', nome: 'Goiás' },
  { sigla: 'MA', nome: 'Maranhão' },
  { sigla: 'MT', nome: 'Mato Grosso' },
  { sigla: 'MS', nome: 'Mato Grosso do Sul' },
  { sigla: 'MG', nome: 'Minas Gerais' },
  { sigla: 'PA', nome: 'Pará' },
  { sigla: 'PB', nome: 'Paraíba' },
  { sigla: 'PR', nome: 'Paraná' },
  { sigla: 'PE', nome: 'Pernambuco' },
  { sigla: 'PI', nome: 'Piauí' },
  { sigla: 'RJ', nome: 'Rio de Janeiro' },
  { sigla: 'RN', nome: 'Rio Grande do Norte' },
  { sigla: 'RS', nome: 'Rio Grande do Sul' },
  { sigla: 'RO', nome: 'Rondônia' },
  { sigla: 'RR', nome: 'Roraima' },
  { sigla: 'SC', nome: 'Santa Catarina' },
  { sigla: 'SP', nome: 'São Paulo' },
  { sigla: 'SE', nome: 'Sergipe' },
  { sigla: 'TO', nome: 'Tocantins' },
]

export type IbgeState = { sigla: string; nome: string }

type OpenMenu = 'state' | 'city' | null

/** Cache em memória de municípios por UF (módulo). */
const cityCache = new Map<string, string[]>()

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

function formatLocation(city: string, uf: string): string {
  return `${city}, ${uf}`.slice(0, 100)
}

/** Extrai cidade e UF de strings no formato "Cidade, UF". */
function parseLocation(value: string): { city: string; uf: string } {
  const trimmed = value.trim()
  if (!trimmed) return { city: '', uf: '' }
  const match = trimmed.match(/^(.+),\s*([A-Za-z]{2})$/)
  if (!match) return { city: '', uf: '' }
  return { city: match[1].trim(), uf: match[2].trim().toUpperCase() }
}

async function fetchStates(): Promise<IbgeState[]> {
  try {
    const res = await fetch(IBGE_ESTADOS_URL)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as Array<{ sigla: string; nome: string }>
    if (!Array.isArray(data) || data.length === 0) throw new Error('empty')
    return data
      .map((s) => ({ sigla: s.sigla, nome: s.nome }))
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
  } catch {
    return FALLBACK_STATES
  }
}

async function fetchCities(uf: string): Promise<string[]> {
  const key = uf.toUpperCase()
  const cached = cityCache.get(key)
  if (cached) return cached

  const res = await fetch(ibgeMunicipiosUrl(key))
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as Array<{ nome: string }>
  const names = data
    .map((m) => m.nome)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'pt-BR'))
  cityCache.set(key, names)
  return names
}

function usePopoverPosition(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
) {
  const [pos, setPos] = useState<{
    top: number
    left: number
    width: number
  } | null>(null)

  const update = useCallback(() => {
    const el = anchorRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const width = Math.max(rect.width, 220)
    const estimatedHeight = 280
    const gap = 6
    const spaceBelow = window.innerHeight - rect.bottom
    const openUp = spaceBelow < estimatedHeight && rect.top > spaceBelow
    let left = rect.left
    if (left + width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - width - 8)
    }
    setPos({
      top: openUp
        ? Math.max(8, rect.top - estimatedHeight - gap)
        : rect.bottom + gap,
      left,
      width,
    })
  }, [anchorRef])

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    update()
    const onScrollOrResize = () => update()
    window.addEventListener('resize', onScrollOrResize)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [open, update])

  return pos
}

type MenuPopoverProps = {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  label: string
  search: string
  onSearchChange: (value: string) => void
  searchPlaceholder: string
  children: ReactNode
  emptyLabel?: string
  footer?: ReactNode
}

function MenuPopover({
  open,
  anchorRef,
  label,
  search,
  onSearchChange,
  searchPlaceholder,
  children,
  emptyLabel,
  footer,
}: MenuPopoverProps) {
  const pos = usePopoverPosition(open, anchorRef)
  const searchRef = useRef<HTMLInputElement>(null)
  const listId = useId()

  useEffect(() => {
    if (!open) return
    const t = window.setTimeout(() => searchRef.current?.focus(), 20)
    return () => window.clearTimeout(t)
  }, [open])

  if (!open || !pos) return null

  return createPortal(
    <div
      role="listbox"
      aria-label={label}
      id={listId}
      className={POPOVER_CLS}
      style={{ top: pos.top, left: pos.left, width: pos.width }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="border-b border-cyan-500/15 p-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-cyan-400/70"
            strokeWidth={1.75}
          />
          <input
            ref={searchRef}
            type="text"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={searchPlaceholder}
            className="w-full rounded-lg border border-white/10 bg-white/[0.04] py-2 pl-8 pr-3 text-xs text-white outline-none placeholder:text-slate-500 focus:border-cyan-400/60"
          />
        </div>
      </div>
      <div className={`max-h-48 overflow-y-auto py-1 ${SCROLLBAR_CLS}`}>
        {children}
        {emptyLabel && (
          <p className="px-3 py-2.5 text-xs text-slate-500">{emptyLabel}</p>
        )}
      </div>
      {footer}
    </div>,
    document.body,
  )
}

export type AzuriLocationSelectProps = {
  value: string
  onChange: (location: string) => void
  className?: string
}

export function AzuriLocationSelect({
  value,
  onChange,
  className = '',
}: AzuriLocationSelectProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const stateBtnRef = useRef<HTMLButtonElement>(null)
  const cityBtnRef = useRef<HTMLButtonElement>(null)

  const parsed = useMemo(() => parseLocation(value), [value])

  const [states, setStates] = useState<IbgeState[]>(FALLBACK_STATES)
  const [uf, setUf] = useState(parsed.uf)
  const [city, setCity] = useState(parsed.city)
  const [cities, setCities] = useState<string[]>([])
  const [loadingCities, setLoadingCities] = useState(false)
  const [cityError, setCityError] = useState('')
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null)
  const [stateSearch, setStateSearch] = useState('')
  const [citySearch, setCitySearch] = useState('')

  // Sync from external value (ex.: reset do form)
  useEffect(() => {
    const next = parseLocation(value)
    setUf(next.uf)
    setCity(next.city)
  }, [value])

  useEffect(() => {
    let cancelled = false
    void fetchStates().then((list) => {
      if (!cancelled) setStates(list)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Carrega municípios ao escolher UF (com cache)
  useEffect(() => {
    if (!uf) {
      setCities([])
      setLoadingCities(false)
      setCityError('')
      return
    }

    let cancelled = false
    setLoadingCities(true)
    setCityError('')

    void fetchCities(uf)
      .then((list) => {
        if (cancelled) return
        setCities(list)
        setLoadingCities(false)
      })
      .catch(() => {
        if (cancelled) return
        setCities([])
        setLoadingCities(false)
        setCityError('Não foi possível carregar as cidades')
      })

    return () => {
      cancelled = true
    }
  }, [uf])

  // Fecha menus ao clicar fora / Esc
  useEffect(() => {
    if (!openMenu) return
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node
      if (rootRef.current?.contains(target)) return
      // Portals: cliques no popover já stopPropagation no mousedown
      const portal = (target as Element).closest?.('[role="listbox"]')
      if (portal) return
      setOpenMenu(null)
      setStateSearch('')
      setCitySearch('')
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      event.preventDefault()
      setOpenMenu(null)
      setStateSearch('')
      setCitySearch('')
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [openMenu])

  function emit(nextCity: string, nextUf: string) {
    if (!nextCity || !nextUf) {
      onChange('')
      return
    }
    onChange(formatLocation(nextCity, nextUf))
  }

  function selectState(next: IbgeState) {
    setUf(next.sigla)
    setCity('')
    setCitySearch('')
    setOpenMenu(null)
    setStateSearch('')
    onChange('')
  }

  function selectCity(name: string) {
    setCity(name)
    setOpenMenu(null)
    setCitySearch('')
    emit(name, uf)
  }

  function clearAll() {
    setUf('')
    setCity('')
    setCities([])
    setOpenMenu(null)
    setStateSearch('')
    setCitySearch('')
    onChange('')
  }

  const filteredStates = useMemo(() => {
    const q = stripDiacritics(stateSearch.trim())
    if (!q) return states
    return states.filter(
      (s) =>
        stripDiacritics(s.sigla).includes(q) ||
        stripDiacritics(s.nome).includes(q),
    )
  }, [states, stateSearch])

  const filteredCities = useMemo(() => {
    const q = stripDiacritics(citySearch.trim())
    if (!q) return cities
    return cities.filter((c) => stripDiacritics(c).includes(q))
  }, [cities, citySearch])

  const selectedState = states.find((s) => s.sigla === uf)
  const hasSelection = Boolean(uf || city || value)
  const cityDisabled = !uf

  const stateTriggerOpen = openMenu === 'state'
  const cityTriggerOpen = openMenu === 'city'

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[150px_1fr]">
        {/* Estado */}
        <button
          ref={stateBtnRef}
          type="button"
          aria-haspopup="listbox"
          aria-expanded={stateTriggerOpen}
          onClick={() => {
            setOpenMenu((prev) => (prev === 'state' ? null : 'state'))
            setCitySearch('')
            if (openMenu !== 'state') setStateSearch('')
          }}
          className={`${TRIGGER_BASE} ${
            stateTriggerOpen
              ? 'border-cyan-400/60 text-white'
              : 'border-white/10 text-slate-200 hover:border-white/25'
          }`}
        >
          <span className={`truncate ${uf ? 'text-white' : 'text-gray-600'}`}>
            {selectedState
              ? `${selectedState.sigla} — ${selectedState.nome}`
              : 'Estado'}
          </span>
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-cyan-400 transition-transform ${
              stateTriggerOpen ? 'rotate-180' : ''
            }`}
            strokeWidth={1.75}
          />
        </button>

        {/* Cidade */}
        <div className="relative flex min-w-0 gap-1.5">
          <button
            ref={cityBtnRef}
            type="button"
            aria-haspopup="listbox"
            aria-expanded={cityTriggerOpen}
            disabled={cityDisabled}
            onClick={() => {
              if (cityDisabled) return
              setOpenMenu((prev) => (prev === 'city' ? null : 'city'))
              setStateSearch('')
              if (openMenu !== 'city') setCitySearch('')
            }}
            className={`${TRIGGER_BASE} flex-1 ${
              cityDisabled
                ? 'cursor-not-allowed opacity-50 border-white/10 text-gray-600'
                : cityTriggerOpen
                  ? 'border-cyan-400/60 text-white'
                  : 'border-white/10 text-slate-200 hover:border-white/25'
            }`}
          >
            <span
              className={`truncate ${
                city ? 'text-white' : 'text-gray-600'
              }`}
            >
              {cityDisabled
                ? 'Selecione um estado'
                : loadingCities
                  ? 'Carregando cidades...'
                  : city || 'Cidade'}
            </span>
            {loadingCities ? (
              <Loader2
                className="h-4 w-4 shrink-0 animate-spin text-cyan-400"
                strokeWidth={1.75}
              />
            ) : (
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-cyan-400 transition-transform ${
                  cityTriggerOpen ? 'rotate-180' : ''
                }`}
                strokeWidth={1.75}
              />
            )}
          </button>

          {hasSelection && (
            <button
              type="button"
              aria-label="Limpar localização"
              onClick={clearAll}
              className="flex h-[42px] w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/[0.04] text-slate-500 transition-colors hover:border-cyan-400/40 hover:text-cyan-300"
            >
              <X className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          )}
        </div>
      </div>

      <MenuPopover
        open={stateTriggerOpen}
        anchorRef={stateBtnRef}
        label="Selecionar estado"
        search={stateSearch}
        onSearchChange={setStateSearch}
        searchPlaceholder="Buscar estado..."
        emptyLabel={
          filteredStates.length === 0 ? 'Nenhum estado encontrado' : undefined
        }
      >
        {filteredStates.map((s) => {
          const active = s.sigla === uf
          return (
            <button
              key={s.sigla}
              type="button"
              role="option"
              aria-selected={active}
              onClick={() => selectState(s)}
              className={[
                'flex w-full px-3 py-2 text-left text-xs transition-colors',
                active
                  ? 'border-l-2 border-cyan-400 bg-cyan-400/20 font-semibold text-cyan-300'
                  : 'border-l-2 border-transparent text-slate-300 hover:bg-sky-500/15 hover:text-white',
              ].join(' ')}
            >
              <span className="font-medium tabular-nums text-cyan-300/90">
                {s.sigla}
              </span>
              <span className="mx-1.5 text-slate-600">—</span>
              <span className="truncate">{s.nome}</span>
            </button>
          )
        })}
      </MenuPopover>

      <MenuPopover
        open={cityTriggerOpen && !cityDisabled}
        anchorRef={cityBtnRef}
        label="Selecionar cidade"
        search={citySearch}
        onSearchChange={setCitySearch}
        searchPlaceholder="Buscar cidade..."
        emptyLabel={
          loadingCities
            ? undefined
            : cityError
              ? cityError
              : filteredCities.length === 0
                ? 'Nenhuma cidade encontrada'
                : undefined
        }
        footer={
          loadingCities ? (
            <div className="flex items-center gap-2 border-t border-cyan-500/15 px-3 py-2 text-[11px] text-cyan-300/80">
              <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
              Carregando cidades...
            </div>
          ) : undefined
        }
      >
        {!loadingCities &&
          filteredCities.map((name) => {
            const active = name === city
            return (
              <button
                key={name}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => selectCity(name)}
                className={[
                  'flex w-full px-3 py-2 text-left text-xs transition-colors',
                  active
                    ? 'border-l-2 border-cyan-400 bg-cyan-400/20 font-semibold text-cyan-300'
                    : 'border-l-2 border-transparent text-slate-300 hover:bg-sky-500/15 hover:text-white',
                ].join(' ')}
              >
                {name}
              </button>
            )
          })}
      </MenuPopover>
    </div>
  )
}
