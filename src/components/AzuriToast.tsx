import { Check, Info, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  showToast,
  useToastStore,
  type ToastInput,
  type ToastItem,
  type ToastVariant,
} from '../store/useToastStore'

export type AzuriToastVariant = ToastVariant

/** @deprecated Preferir showToast() / ToastInput do store. Mantido por compat. */
export type AzuriToastData = ToastInput

type AzuriToastProps = {
  /** Compat legado: string ou objeto. Prefira showToast() + AzuriToastHost. */
  message?: string | ToastInput | null
  onClose?: () => void
  durationMs?: number
}

/**
 * Host global — monte uma vez (ex.: App.tsx).
 * Renderiza a fila do useToastStore com barra regressiva CSS.
 */
export function AzuriToastHost() {
  const toasts = useToastStore((s) => s.toasts)
  const dismiss = useToastStore((s) => s.dismiss)

  if (typeof document === 'undefined' || toasts.length === 0) return null

  return createPortal(
    <div
      className="pointer-events-none fixed top-16 right-4 z-[90] flex w-[min(100vw-2rem,22rem)] flex-col items-end gap-2.5 max-sm:top-[calc(4rem+env(safe-area-inset-top))] sm:top-20 sm:right-6"
      aria-live="polite"
      aria-relevant="additions"
    >
      {toasts.map((toast) => (
        <ToastCard
          key={toast.id}
          toast={toast}
          onClose={() => dismiss(toast.id)}
        />
      ))}
    </div>,
    document.body,
  )
}

function ToastCard({
  toast,
  onClose,
}: {
  toast: ToastItem
  onClose: () => void
}) {
  const closedRef = useRef(false)
  const title =
    toast.title ||
    toast.message ||
    (toast.variant === 'success'
      ? 'Sucesso'
      : toast.variant === 'error'
        ? 'Algo deu errado'
        : 'Azuri Music')
  const subtitle =
    toast.subtitle ||
    (toast.title && toast.message ? toast.message : undefined)

  const isError = toast.variant === 'error'
  const isSuccess = toast.variant === 'success'
  const duration = toast.persistent ? 0 : toast.durationMs

  function handleClose() {
    if (closedRef.current) return
    closedRef.current = true
    onClose()
  }

  return (
    <div
      role="status"
      className={`group pointer-events-auto relative w-full overflow-hidden rounded-2xl border backdrop-blur-xl ${
        isError
          ? 'border-rose-400/35 bg-[#1a0f14]/90 shadow-[0_0_24px_rgba(244,63,94,0.2)]'
          : 'border-cyan-400/40 bg-[#07131c]/90 shadow-[0_0_24px_rgba(0,212,255,0.25)]'
      }`}
    >
      <div className="flex items-start gap-3.5 p-4 pr-11 pb-5">
        <span
          className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
            isError
              ? 'border-rose-400/35 bg-rose-500/15 text-rose-300'
              : 'border-cyan-400/35 bg-cyan-400/15 text-[#00d4ff]'
          }`}
        >
          {isError ? (
            <X className="h-5 w-5" strokeWidth={2} />
          ) : isSuccess ? (
            <Check className="h-5 w-5" strokeWidth={2.25} />
          ) : (
            <Info className="h-5 w-5" strokeWidth={2} />
          )}
        </span>
        <div className="min-w-0 pt-0.5">
          <p className="text-sm font-semibold tracking-tight text-slate-50">
            {title}
          </p>
          {subtitle ? (
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              {subtitle}
            </p>
          ) : null}
        </div>
      </div>

      <button
        type="button"
        aria-label="Fechar"
        onClick={handleClose}
        className="absolute top-3 right-3 rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-white/5 hover:text-white"
      >
        <X className="h-4 w-4" strokeWidth={1.75} />
      </button>

      {/* Trilha + barra regressiva (CSS keyframes) */}
      {!toast.persistent && duration > 0 ? (
        <div className="absolute right-0 bottom-0 left-0 h-[3px] bg-white/5">
          <div
            className="toast-progress-bar h-full w-full origin-left bg-gradient-to-r from-cyan-400 via-sky-400 to-blue-500 shadow-[0_0_12px_rgba(34,211,238,0.65)] group-hover:[animation-play-state:paused]"
            style={{
              animation: `toast-progress ${duration}ms linear forwards`,
            }}
            onAnimationEnd={handleClose}
          />
        </div>
      ) : null}
    </div>
  )
}

/**
 * Compatibilidade: ainda aceita `message` local e espelha no store global.
 * Novos fluxos devem chamar `showToast()` diretamente.
 */
export function AzuriToast({
  message,
  onClose,
  durationMs = 4000,
}: AzuriToastProps) {
  const lastIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!message) return

    const input: ToastInput =
      typeof message === 'string'
        ? { message, durationMs }
        : { ...message, durationMs: message.durationMs ?? durationMs }

    const id = showToast(input)
    lastIdRef.current = id

    const unsub = useToastStore.subscribe((state, prev) => {
      const stillThere = state.toasts.some((t) => t.id === id)
      const wasThere = prev.toasts.some((t) => t.id === id)
      if (wasThere && !stillThere) {
        onClose?.()
      }
    })

    return () => {
      unsub()
    }
  }, [message, durationMs, onClose])

  // Host global renderiza o card — este wrapper não desenha UI.
  return null
}

export { showToast, dismissToast } from '../store/useToastStore'
