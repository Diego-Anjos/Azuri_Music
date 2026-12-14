/** Timeout máximo para dados de página (artista, álbum, top tracks). */
export const PAGE_DATA_TIMEOUT_MS = 8_000

export function isAbortError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return false
}

export function isTimeoutError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof DOMException && error.name === 'TimeoutError') return true
  if (error instanceof Error && error.name === 'TimeoutError') return true
  return false
}

/**
 * Combina um AbortSignal externo com timeout máximo.
 * Ao expirar o tempo, aborta o controller filho (propaga para fetches).
 */
export function createPageLoadSignal(
  parent?: AbortSignal | null,
  timeoutMs: number = PAGE_DATA_TIMEOUT_MS,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  let timeoutId: number | null = null

  const abortFromParent = () => {
    try {
      controller.abort(parent?.reason ?? new DOMException('Aborted', 'AbortError'))
    } catch {
      // ignore
    }
  }

  if (parent) {
    if (parent.aborted) {
      abortFromParent()
    } else {
      parent.addEventListener('abort', abortFromParent, { once: true })
    }
  }

  timeoutId = window.setTimeout(() => {
    try {
      controller.abort(new DOMException('Timeout', 'TimeoutError'))
    } catch {
      // ignore
    }
  }, timeoutMs)

  return {
    signal: controller.signal,
    dispose: () => {
      if (timeoutId != null) {
        window.clearTimeout(timeoutId)
        timeoutId = null
      }
      if (parent) {
        parent.removeEventListener('abort', abortFromParent)
      }
    },
  }
}

/**
 * Race de promise com timeout + AbortSignal (sem abortar a promise original
 * se ela não respeitar signal — útil como rede de segurança na UI).
 */
export function withPageTimeout<T>(
  promise: Promise<T>,
  options?: { signal?: AbortSignal | null; timeoutMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? PAGE_DATA_TIMEOUT_MS
  const signal = options?.signal

  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }

    let settled = false
    const timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      reject(new DOMException('Timeout', 'TimeoutError'))
    }, timeoutMs)

    const onAbort = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    promise.then(
      (value) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
