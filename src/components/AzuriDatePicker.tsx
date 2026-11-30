import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { MIN_BIRTH_YEAR, MIN_USER_AGE } from '../lib/appwrite'

const MONTHS = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
] as const

const WEEKDAYS = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'] as const

const SCROLLBAR_CLS =
  '[&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-cyan-500/30'

const DROPDOWN_TRIGGER_CLS =
  'flex min-w-0 items-center justify-between gap-1.5 rounded-xl border border-cyan-500/20 bg-cyan-950/40 px-3 py-1.5 text-xs font-medium text-slate-100 outline-none transition-colors hover:border-cyan-400/50'

const DROPDOWN_PANEL_CLS = `absolute z-10 mt-1.5 max-h-52 w-full overflow-y-auto rounded-xl border border-cyan-500/25 bg-[#0b1326]/98 py-1 shadow-2xl shadow-cyan-950/60 backdrop-blur-xl ${SCROLLBAR_CLS}`

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function toIso(y: number, m: number, d: number): string {
  return `${y}-${pad2(m + 1)}-${pad2(d)}`
}

function parseIso(iso: string): { y: number; m: number; d: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
  const [ys, ms, ds] = iso.split('-')
  const y = Number(ys)
  const m = Number(ms) - 1
  const d = Number(ds)
  const date = new Date(y, m, d)
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== m ||
    date.getDate() !== d
  ) {
    return null
  }
  return { y, m, d }
}

function isoToDisplay(iso: string): string {
  const parsed = parseIso(iso)
  if (!parsed) return ''
  return `${pad2(parsed.d)}/${pad2(parsed.m + 1)}/${parsed.y}`
}

/** Apply dd/mm/aaaa mask from raw digit input. */
function maskDateInput(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8)
  if (digits.length <= 2) return digits
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`
}

/** Parse display dd/mm/aaaa → ISO if the calendar date is real. */
function displayToIso(display: string): string | null {
  const m = display.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (!m) return null
  const day = Number(m[1])
  const month = Number(m[2]) - 1
  const year = Number(m[3])
  const date = new Date(year, month, day)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day
  ) {
    return null
  }
  return toIso(year, month, day)
}

function getTodayISO(): string {
  const d = new Date()
  return toIso(d.getFullYear(), d.getMonth(), d.getDate())
}

/** Desabilita apenas datas futuras (posteriores a hoje) e anos &lt; 1920. */
function isDateDisabled(y: number, m: number, d: number, todayISO: string): boolean {
  if (y < MIN_BIRTH_YEAR) return true
  return toIso(y, m, d) > todayISO
}

function daysInMonth(y: number, m: number): number {
  return new Date(y, m + 1, 0).getDate()
}

function buildCalendarCells(y: number, m: number) {
  const firstDow = new Date(y, m, 1).getDay()
  const total = daysInMonth(y, m)
  const prevTotal = daysInMonth(y, m === 0 ? 11 : m - 1)
  const cells: { day: number; inMonth: boolean; y: number; m: number }[] = []

  for (let i = firstDow - 1; i >= 0; i--) {
    const day = prevTotal - i
    const pm = m === 0 ? 11 : m - 1
    const py = m === 0 ? y - 1 : y
    cells.push({ day, inMonth: false, y: py, m: pm })
  }

  for (let day = 1; day <= total; day++) {
    cells.push({ day, inMonth: true, y, m })
  }

  const remainder = cells.length % 7
  if (remainder !== 0) {
    const nm = m === 11 ? 0 : m + 1
    const ny = m === 11 ? y + 1 : y
    for (let day = 1; day <= 7 - remainder; day++) {
      cells.push({ day, inMonth: false, y: ny, m: nm })
    }
  }

  return cells
}

type OpenMenu = 'month' | 'year' | null

export type AzuriDatePickerProps = {
  value: string
  onChange: (iso: string) => void
  hasError?: boolean
  id?: string
  className?: string
  placeholder?: string
}

export function AzuriDatePicker({
  value,
  onChange,
  hasError = false,
  id,
  className = '',
  placeholder = 'dd/mm/aaaa',
}: AzuriDatePickerProps) {
  const listboxId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const monthMenuRef = useRef<HTMLDivElement>(null)
  const yearMenuRef = useRef<HTMLDivElement>(null)
  const yearListRef = useRef<HTMLDivElement>(null)
  const activeYearBtnRef = useRef<HTMLButtonElement>(null)

  const todayISO = useMemo(() => getTodayISO(), [])
  const today = useMemo(() => new Date(), [])
  const currentYear = today.getFullYear()
  const currentMonth = today.getMonth()
  const years = useMemo(() => {
    const list: number[] = []
    for (let y = currentYear; y >= MIN_BIRTH_YEAR; y--) list.push(y)
    return list
  }, [currentYear])

  const [display, setDisplay] = useState(() => isoToDisplay(value))
  const [open, setOpen] = useState(false)
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null)
  const [viewYear, setViewYear] = useState(() => {
    const p = parseIso(value)
    return p?.y ?? currentYear
  })
  const [viewMonth, setViewMonth] = useState(() => {
    const p = parseIso(value)
    return p?.m ?? currentMonth
  })
  const [popoverPos, setPopoverPos] = useState<{
    top: number
    left: number
    width: number
  } | null>(null)

  // Keep display in sync when value changes externally
  useEffect(() => {
    setDisplay(isoToDisplay(value))
    const p = parseIso(value)
    if (p) {
      setViewYear(p.y)
      setViewMonth(p.m)
    }
  }, [value])

  // Reset menus when calendar closes
  useEffect(() => {
    if (!open) setOpenMenu(null)
  }, [open])

  // Scroll active year into view when year menu opens
  useLayoutEffect(() => {
    if (openMenu !== 'year') return
    activeYearBtnRef.current?.scrollIntoView({ block: 'center' })
  }, [openMenu, viewYear])

  const updatePosition = useCallback(() => {
    const el = rootRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const popoverWidth = Math.max(rect.width, 304)
    const estimatedHeight = 380
    const gap = 6
    const spaceBelow = window.innerHeight - rect.bottom
    const openUp = spaceBelow < estimatedHeight && rect.top > spaceBelow

    let left = rect.left
    if (left + popoverWidth > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - popoverWidth - 8)
    }

    setPopoverPos({
      top: openUp
        ? Math.max(8, rect.top - estimatedHeight - gap)
        : rect.bottom + gap,
      left,
      width: popoverWidth,
    })
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      setPopoverPos(null)
      return
    }
    updatePosition()
    const onScrollOrResize = () => updatePosition()
    window.addEventListener('resize', onScrollOrResize)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [open, updatePosition])

  // Outside click: close menu first, then calendar
  useEffect(() => {
    if (!open) return
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node
      if (rootRef.current?.contains(target)) return
      if (popoverRef.current?.contains(target)) {
        // Click inside calendar but outside open dropdown → close only the menu
        if (openMenu === 'month' && !monthMenuRef.current?.contains(target)) {
          setOpenMenu(null)
        } else if (openMenu === 'year' && !yearMenuRef.current?.contains(target)) {
          setOpenMenu(null)
        }
        return
      }
      setOpenMenu(null)
      setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [open, openMenu])

  // Esc — close menu first, then picker (stop modal from closing)
  useEffect(() => {
    if (!open) return
    function onKey(event: Event) {
      const ke = event as globalThis.KeyboardEvent
      if (ke.key !== 'Escape') return
      ke.stopPropagation()
      ke.preventDefault()
      if (openMenu) {
        setOpenMenu(null)
        return
      }
      setOpen(false)
      inputRef.current?.focus()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, openMenu])

  function commitDisplay(nextDisplay: string) {
    setDisplay(nextDisplay)
    if (nextDisplay.length === 0) {
      onChange('')
      return
    }
    if (nextDisplay.length < 10) {
      if (value) onChange('')
      return
    }
    const iso = displayToIso(nextDisplay)
    if (!iso) {
      onChange('')
      return
    }
    // Aceita qualquer data real até hoje (inclui idade < 13 — validação no AuthModal).
    // Bloqueia apenas datas futuras e anos < 1920.
    const parsed = parseIso(iso)
    if (!parsed || parsed.y < MIN_BIRTH_YEAR || iso > todayISO) {
      onChange('')
      return
    }
    onChange(iso)
  }

  function handleInputChange(raw: string) {
    commitDisplay(maskDateInput(raw))
  }

  function openPicker() {
    const p = parseIso(value)
    if (p) {
      setViewYear(p.y)
      setViewMonth(p.m)
    } else {
      // Campo vazio → abre no mês/ano atuais
      setViewYear(currentYear)
      setViewMonth(currentMonth)
    }
    setOpenMenu(null)
    setOpen(true)
  }

  function selectDay(y: number, m: number, d: number) {
    if (isDateDisabled(y, m, d, todayISO)) return
    const iso = toIso(y, m, d)
    onChange(iso)
    setDisplay(isoToDisplay(iso))
    setOpenMenu(null)
    setOpen(false)
    inputRef.current?.focus()
  }

  function clear() {
    onChange('')
    setDisplay('')
    setOpenMenu(null)
    setOpen(false)
    inputRef.current?.focus()
  }

  function shiftMonth(delta: number) {
    setOpenMenu(null)
    let m = viewMonth + delta
    let y = viewYear
    if (m < 0) {
      m = 11
      y -= 1
    } else if (m > 11) {
      m = 0
      y += 1
    }
    if (y < MIN_BIRTH_YEAR || y > currentYear) return
    setViewMonth(m)
    setViewYear(y)
  }

  function toggleMenu(menu: 'month' | 'year') {
    setOpenMenu((prev) => (prev === menu ? null : menu))
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' && !open) {
      event.preventDefault()
      openPicker()
    }
  }

  const cells = useMemo(
    () => buildCalendarCells(viewYear, viewMonth),
    [viewYear, viewMonth],
  )

  const selected = parseIso(value)

  const inputBorder = hasError
    ? 'border-rose-500/80 ring-1 ring-rose-500/40'
    : 'border-white/10'

  const popover =
    open && popoverPos
      ? createPortal(
          <div
            ref={popoverRef}
            id={listboxId}
            role="dialog"
            aria-label="Selecionar data de nascimento"
            className="fixed z-[60] rounded-2xl border border-cyan-400/25 bg-gradient-to-b from-[#0d172e]/98 to-[#080e1d]/98 p-3.5 shadow-[0_20px_50px_rgba(6,182,212,0.18)] backdrop-blur-2xl"
            style={{
              top: popoverPos.top,
              left: popoverPos.left,
              width: popoverPos.width,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {/* Header: arrows + custom month/year menus */}
            <div className="mb-3 flex items-center gap-1.5">
              <button
                type="button"
                aria-label="Mês anterior"
                onClick={() => shiftMonth(-1)}
                disabled={viewYear === MIN_BIRTH_YEAR && viewMonth === 0}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-transparent bg-white/[0.03] text-slate-300 transition hover:border-cyan-400/30 hover:bg-cyan-500/15 hover:text-cyan-300 disabled:pointer-events-none disabled:opacity-30"
              >
                <ChevronLeft className="h-4 w-4" strokeWidth={1.75} />
              </button>

              <div className="flex min-w-0 flex-1 gap-1.5">
                {/* Month menu */}
                <div ref={monthMenuRef} className="relative min-w-0 flex-1">
                  <button
                    type="button"
                    aria-label="Mês"
                    aria-haspopup="listbox"
                    aria-expanded={openMenu === 'month'}
                    onClick={() => toggleMenu('month')}
                    className={`${DROPDOWN_TRIGGER_CLS} w-full`}
                  >
                    <span className="truncate">{MONTHS[viewMonth]}</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 shrink-0 text-cyan-400 transition-transform ${
                        openMenu === 'month' ? 'rotate-180' : ''
                      }`}
                      strokeWidth={2}
                    />
                  </button>
                  {openMenu === 'month' && (
                    <div
                      role="listbox"
                      aria-label="Selecionar mês"
                      className={DROPDOWN_PANEL_CLS}
                    >
                      {MONTHS.map((label, idx) => {
                        const active = idx === viewMonth
                        return (
                          <button
                            key={label}
                            type="button"
                            role="option"
                            aria-selected={active}
                            onClick={() => {
                              setViewMonth(idx)
                              setOpenMenu(null)
                            }}
                            className={[
                              'flex w-full px-3 py-1.5 text-left text-xs transition-colors',
                              active
                                ? 'border-l-2 border-cyan-400 bg-cyan-400/20 font-semibold text-cyan-300'
                                : 'border-l-2 border-transparent text-slate-300 hover:bg-sky-500/15 hover:text-white',
                            ].join(' ')}
                          >
                            {label}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Year menu */}
                <div ref={yearMenuRef} className="relative w-[5.25rem] shrink-0">
                  <button
                    type="button"
                    aria-label="Ano"
                    aria-haspopup="listbox"
                    aria-expanded={openMenu === 'year'}
                    onClick={() => toggleMenu('year')}
                    className={`${DROPDOWN_TRIGGER_CLS} w-full`}
                  >
                    <span>{viewYear}</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 shrink-0 text-cyan-400 transition-transform ${
                        openMenu === 'year' ? 'rotate-180' : ''
                      }`}
                      strokeWidth={2}
                    />
                  </button>
                  {openMenu === 'year' && (
                    <div
                      ref={yearListRef}
                      role="listbox"
                      aria-label="Selecionar ano"
                      className={DROPDOWN_PANEL_CLS}
                    >
                      {years.map((y) => {
                        const active = y === viewYear
                        return (
                          <button
                            key={y}
                            ref={active ? activeYearBtnRef : undefined}
                            type="button"
                            role="option"
                            aria-selected={active}
                            onClick={() => {
                              setViewYear(y)
                              setOpenMenu(null)
                            }}
                            className={[
                              'flex w-full px-3 py-1.5 text-left text-xs tabular-nums transition-colors',
                              active
                                ? 'border-l-2 border-cyan-400 bg-cyan-400/20 font-semibold text-cyan-300'
                                : 'border-l-2 border-transparent text-slate-300 hover:bg-sky-500/15 hover:text-white',
                            ].join(' ')}
                          >
                            {y}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>

              <button
                type="button"
                aria-label="Próximo mês"
                onClick={() => shiftMonth(1)}
                disabled={viewYear === currentYear && viewMonth === 11}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-transparent bg-white/[0.03] text-slate-300 transition hover:border-cyan-400/30 hover:bg-cyan-500/15 hover:text-cyan-300 disabled:pointer-events-none disabled:opacity-30"
              >
                <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>

            {/* Weekday headers */}
            <div className="mb-1 grid grid-cols-7 gap-0.5">
              {WEEKDAYS.map((label, i) => (
                <div
                  key={`${label}-${i}`}
                  className="flex h-7 items-center justify-center text-xs font-semibold text-cyan-400/80"
                >
                  {label}
                </div>
              ))}
            </div>

            {/* Day grid */}
            <div className="grid grid-cols-7 gap-0.5" role="grid">
              {cells.map((cell) => {
                const disabled = isDateDisabled(
                  cell.y,
                  cell.m,
                  cell.day,
                  todayISO,
                )
                const isSelected =
                  !!selected &&
                  selected.y === cell.y &&
                  selected.m === cell.m &&
                  selected.d === cell.day

                return (
                  <button
                    key={`${cell.y}-${cell.m}-${cell.day}-${cell.inMonth ? 'i' : 'o'}`}
                    type="button"
                    role="gridcell"
                    disabled={disabled}
                    aria-selected={isSelected}
                    onClick={() => {
                      setOpenMenu(null)
                      selectDay(cell.y, cell.m, cell.day)
                    }}
                    className={[
                      'flex h-8 items-center justify-center text-xs transition',
                      !cell.inMonth && !isSelected && 'text-slate-600/70',
                      cell.inMonth && !isSelected && !disabled && 'text-slate-200',
                      disabled && 'pointer-events-none opacity-25',
                      !disabled &&
                        !isSelected &&
                        'rounded-xl hover:bg-cyan-500/15 hover:text-cyan-200 hover:ring-1 hover:ring-cyan-400/30',
                      isSelected &&
                        'rounded-xl bg-gradient-to-br from-cyan-400 to-sky-500 font-bold text-slate-950 shadow-[0_0_16px_rgba(34,211,238,0.45)]',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {cell.day}
                  </button>
                )
              })}
            </div>

            {/* Footer */}
            <div className="mt-3 flex items-center justify-between border-t border-cyan-500/15 pt-2.5">
              <button
                type="button"
                onClick={clear}
                className="rounded-lg px-2.5 py-1 text-xs text-slate-400 transition hover:text-cyan-300"
              >
                Limpar
              </button>
              <span className="rounded-full border border-cyan-500/20 bg-cyan-500/10 px-2.5 py-0.5 text-[11px] text-cyan-300/90">
                Mínimo: {MIN_USER_AGE} anos
              </span>
            </div>
          </div>,
          document.body,
        )
      : null

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <div className="relative">
        <input
          ref={inputRef}
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="bday"
          placeholder={placeholder}
          value={display}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={onInputKeyDown}
          className={`w-full rounded-lg border bg-white/5 py-2.5 pl-3.5 pr-10 text-sm text-white outline-none transition-colors placeholder:text-gray-600 focus:border-cyan-400/60 ${inputBorder}`}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label="Abrir calendário"
          onClick={() => (open ? setOpen(false) : openPicker())}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-500 transition-colors hover:text-cyan-300"
        >
          <Calendar className="h-4 w-4" strokeWidth={1.5} />
        </button>
      </div>
      {popover}
    </div>
  )
}
