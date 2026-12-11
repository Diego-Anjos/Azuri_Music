import { STREAM_API_URL } from './apiConfig'

const COLD_START_RETRY_DELAY_MS = 2500
const COLD_START_MAX_RETRIES = 2

const IS_LOOPBACK_API = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(
  STREAM_API_URL,
)

/**
 * 502/503 do proxy do Render (instância acordando) vem em HTML. JSON é resposta
 * do próprio Express (ex.: "Spotify não configurado") — definitiva, sem retry.
 */
function isColdStartResponse(response: Response): boolean {
  if (response.status !== 502 && response.status !== 503) return false
  const contentType = response.headers.get('Content-Type') ?? ''
  return !contentType.includes('application/json')
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const id = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(id)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * fetch para o backend Azuri com retry curto de cold start: 502/503 (ou falha de
 * rede, já que o 502 do proxy do Render não traz CORS) → espera 2,5s e tenta de
 * novo até 2 vezes. Em localhost a falha de rede não é retentada (backend off).
 */
export async function fetchWithColdStartRetry(
  input: string,
  init?: RequestInit,
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const canRetry = attempt < COLD_START_MAX_RETRIES
    try {
      const response = await fetch(input, init)
      if (!canRetry || !isColdStartResponse(response)) return response
    } catch (error) {
      const aborted =
        init?.signal?.aborted ||
        (error instanceof DOMException && error.name === 'AbortError')
      if (aborted || !canRetry || IS_LOOPBACK_API) throw error
    }
    await sleep(COLD_START_RETRY_DELAY_MS, init?.signal)
  }
}

let healthPinged = false

/** Ping silencioso para acordar a instância do Render (uma vez por carregamento). */
export function pingApiHealth(): void {
  if (healthPinged) return
  healthPinged = true
  void fetch(`${STREAM_API_URL}/api/health`, { cache: 'no-store' }).catch(
    () => {},
  )
}
