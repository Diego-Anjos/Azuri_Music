import { Lock } from 'lucide-react'
import type { KeyboardEvent, MouseEvent } from 'react'
import { formatPreviewTime } from '../../hooks/useGuestPreview'

const KEY_STEP_SEC = 5

type PreviewProgressBarProps = {
  currentTime: number
  /** Fim da janela audível (0:30 para faixas longas). */
  previewWindow: number
  isLimited: boolean
  /** Tempo solicitado — o pai bloqueia (e abre o aviso) se for ≥ 0:30. */
  onSeek: (seconds: number) => void
  onLockedClick: () => void
  disabled?: boolean
}

export function PreviewProgressBar({
  currentTime,
  previewWindow,
  isLimited,
  onSeek,
  onLockedClick,
  disabled = false,
}: PreviewProgressBarProps) {
  const percent =
    previewWindow > 0 ? Math.min(100, (currentTime / previewWindow) * 100) : 0

  function handleClick(event: MouseEvent<HTMLDivElement>) {
    if (disabled) return
    const rect = event.currentTarget.getBoundingClientRect()
    const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
    onSeek(fraction * previewWindow)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled) return
    if (event.key === 'ArrowRight' || event.key === 'End') {
      event.preventDefault()
      onSeek(event.key === 'End' ? previewWindow : currentTime + KEY_STEP_SEC)
    } else if (event.key === 'ArrowLeft' || event.key === 'Home') {
      event.preventDefault()
      onSeek(event.key === 'Home' ? 0 : Math.max(0, currentTime - KEY_STEP_SEC))
    }
  }

  return (
    <div className="flex w-full min-w-0 items-center gap-2">
      <span className="w-8 shrink-0 text-right text-[11px] tabular-nums text-[#94A3B8]">
        {formatPreviewTime(currentTime)}
      </span>

      <div className="flex min-w-0 flex-1 items-center gap-1">
        <div
          role="slider"
          tabIndex={disabled ? -1 : 0}
          aria-label="Progresso da prévia"
          aria-valuemin={0}
          aria-valuemax={Math.round(previewWindow)}
          aria-valuenow={Math.round(currentTime)}
          aria-valuetext={`${formatPreviewTime(currentTime)} de ${formatPreviewTime(previewWindow)}`}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          className={`group relative flex h-4 min-w-0 flex-1 items-center outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 rounded-full ${
            disabled ? 'cursor-default' : 'cursor-pointer'
          }`}
        >
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-cyan-500 to-[#00E5FF] shadow-[0_0_10px_rgba(0,229,255,0.6)]"
              style={{ width: `${percent}%` }}
            />
          </div>
          <span
            className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white opacity-0 shadow-[0_0_8px_rgba(0,229,255,0.8)] transition-opacity group-hover:opacity-100"
            style={{ left: `${percent}%` }}
          />
        </div>

        {isLimited && (
          <button
            type="button"
            onClick={onLockedClick}
            title="Restante da faixa disponível com conta gratuita"
            aria-label="Ouvir além de 0:30 — requer conta gratuita"
            className="flex h-4 w-7 shrink-0 items-center justify-center rounded-full bg-[repeating-linear-gradient(135deg,rgba(148,163,184,0.18)_0_3px,transparent_3px_6px)] text-[#94A3B8] transition-colors hover:text-cyan-300 sm:w-10"
          >
            <Lock className="h-2.5 w-2.5" strokeWidth={2} />
          </button>
        )}
      </div>

      <span className="w-8 shrink-0 text-[11px] tabular-nums text-[#94A3B8]">
        {formatPreviewTime(previewWindow)}
      </span>
    </div>
  )
}
