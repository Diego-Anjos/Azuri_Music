import { create } from 'zustand'

export type ToastVariant = 'default' | 'success' | 'error'

export type ToastInput = {
  message?: string
  title?: string
  subtitle?: string
  variant?: ToastVariant
  /** Duração da barra regressiva. Padrão: 4000 ms. Ignorado se persistent. */
  durationMs?: number
  /** Se true, não auto-fecha (sem barra regressiva). */
  persistent?: boolean
}

export type ToastItem = {
  id: string
  message?: string
  title?: string
  subtitle?: string
  variant: ToastVariant
  durationMs: number
  persistent: boolean
}

type ToastStore = {
  toasts: ToastItem[]
  show: (input: string | ToastInput) => string
  dismiss: (id: string) => void
  dismissAll: () => void
}

const DEFAULT_DURATION_MS = 4000
const MAX_VISIBLE = 3

function normalizeInput(input: string | ToastInput): Omit<ToastItem, 'id'> {
  if (typeof input === 'string') {
    return {
      message: input,
      variant: 'default',
      durationMs: DEFAULT_DURATION_MS,
      persistent: false,
    }
  }

  const persistent = Boolean(input.persistent)
  return {
    message: input.message,
    title: input.title,
    subtitle: input.subtitle,
    variant: input.variant ?? 'default',
    durationMs: persistent
      ? 0
      : Math.max(800, input.durationMs ?? DEFAULT_DURATION_MS),
    persistent,
  }
}

export const useToastStore = create<ToastStore>((set) => ({
  toasts: [],

  show: (input) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const item: ToastItem = { id, ...normalizeInput(input) }
    set((state) => ({
      toasts: [...state.toasts, item].slice(-MAX_VISIBLE),
    }))
    return id
  },

  dismiss: (id) => {
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    }))
  },

  dismissAll: () => set({ toasts: [] }),
}))

/** API imperativa — use em qualquer lugar (handlers, services). */
export function showToast(input: string | ToastInput): string {
  return useToastStore.getState().show(input)
}

export function dismissToast(id: string): void {
  useToastStore.getState().dismiss(id)
}

export function dismissAllToasts(): void {
  useToastStore.getState().dismissAll()
}
