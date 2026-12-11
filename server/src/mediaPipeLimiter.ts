/**
 * Limite de pipes yt-dlp | ffmpeg simultâneos (Render 512 MB).
 * STREAM_MAX_PIPES=1|2 (padrão 2). Ao pedir um slot:
 *  1. encerra pipes anteriores do mesmo cliente com outra mídia (troca de faixa);
 *  2. encerra pipes de prefetch e depois pipes ociosos;
 *  3. espera na fila até MEDIA_PIPE_QUEUE_WAIT_MS;
 *  4. encerra o pipe mais antigo.
 * Prefetch (prefetch=1) nunca encerra nada: sem slot livre, é recusado.
 */
const MEDIA_PIPE_QUEUE_WAIT_MS = 4000

/** Lido sob demanda: os imports ESM rodam antes do loadDotenv() do index.ts. */
export function getMediaPipeLimit(): number {
  return Math.min(2, Math.max(1, Number(process.env.STREAM_MAX_PIPES) || 2))
}

export class MediaPipeEvictedError extends Error {
  constructor(reason: string) {
    super(`Pipe encerrado: ${reason}`)
    this.name = 'MediaPipeEvictedError'
  }
}

/** Prefetch recusado: já existe pipe em execução (nunca despeja reprodução). */
export class MediaPipeBusyError extends Error {
  constructor() {
    super('Pipe ocupado — prefetch ignorado')
    this.name = 'MediaPipeBusyError'
  }
}

export class MediaPipeLease {
  idle = false
  released = false
  /** Pipe de prefetch — primeiro a ser despejado quando a reprodução precisa de slot. */
  prefetch = false
  readonly startedAt = Date.now()
  private abortHandler: ((error: MediaPipeEvictedError) => void) | null = null

  constructor(
    readonly id: number,
    readonly clientKey: string,
    readonly mediaKey: string,
  ) {}

  /** Chamado quando o pipe é despejado para liberar memória. */
  onAbort(handler: (error: MediaPipeEvictedError) => void): void {
    this.abortHandler = handler
  }

  /** Cliente desconectou — pipe pode ser encerrado primeiro. */
  markIdle(): void {
    this.idle = true
  }

  abort(reason: string): void {
    if (this.released) return
    console.warn(
      `[stream] Encerrando pipe #${this.id} (${reason}) → ${this.mediaKey.slice(0, 80)}`,
    )
    const handler = this.abortHandler
    this.release()
    try {
      handler?.(new MediaPipeEvictedError(reason))
    } catch (error) {
      console.warn('[stream] Falha ao encerrar pipe:', error)
    }
  }

  release(): void {
    if (this.released) return
    this.released = true
    activeLeases.delete(this.id)
    const waiters = slotWaiters.splice(0)
    for (const wake of waiters) wake()
  }
}

const activeLeases = new Map<number, MediaPipeLease>()
let slotWaiters: Array<() => void> = []
let nextLeaseId = 1

function waitForSlot(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer)
      slotWaiters = slotWaiters.filter((item) => item !== wake)
      resolve()
    }
    const timer = setTimeout(wake, timeoutMs)
    slotWaiters.push(wake)
  })
}

function oldestLease(predicate: (lease: MediaPipeLease) => boolean) {
  let oldest: MediaPipeLease | null = null
  for (const lease of activeLeases.values()) {
    if (!predicate(lease)) continue
    if (!oldest || lease.startedAt < oldest.startedAt) oldest = lease
  }
  return oldest
}

export function hasActiveMediaPipes(): boolean {
  return activeLeases.size > 0
}

/** Reprodução passou a consumir um pipe iniciado por prefetch. */
export function promoteMediaPipe(mediaKey: string): void {
  for (const lease of activeLeases.values()) {
    if (lease.mediaKey === mediaKey) lease.prefetch = false
  }
}

export async function acquireMediaPipeSlot(
  clientKey: string,
  mediaKey: string,
  options?: { prefetch?: boolean },
): Promise<MediaPipeLease> {
  // Prefetch nunca encerra nem espera por outro pipe: ou há slot livre, ou é ignorado
  if (options?.prefetch) {
    if (activeLeases.size > 0) throw new MediaPipeBusyError()
    const lease = new MediaPipeLease(nextLeaseId++, clientKey, mediaKey)
    lease.prefetch = true
    activeLeases.set(lease.id, lease)
    console.log(
      `[stream] Pipe #${lease.id} (prefetch) iniciado (${activeLeases.size}/${getMediaPipeLimit()}) → ${mediaKey.slice(0, 80)}`,
    )
    return lease
  }

  for (const lease of [...activeLeases.values()]) {
    if (lease.clientKey === clientKey && lease.mediaKey !== mediaKey) {
      lease.abort('cliente trocou de faixa')
    }
  }

  const limit = getMediaPipeLimit()
  const deadline = Date.now() + MEDIA_PIPE_QUEUE_WAIT_MS
  while (activeLeases.size >= limit) {
    const prefetch = oldestLease((lease) => lease.prefetch)
    if (prefetch) {
      prefetch.abort('prefetch cede slot à reprodução')
      continue
    }
    const idle = oldestLease((lease) => lease.idle)
    if (idle) {
      idle.abort('pipe ocioso — liberando memória')
      continue
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      oldestLease(() => true)?.abort(
        `limite de ${limit} pipe(s) simultâneo(s)`,
      )
      continue
    }
    await waitForSlot(remaining)
  }

  const lease = new MediaPipeLease(nextLeaseId++, clientKey, mediaKey)
  activeLeases.set(lease.id, lease)
  console.log(
    `[stream] Pipe #${lease.id} iniciado (${activeLeases.size}/${limit}) → ${mediaKey.slice(0, 80)}`,
  )
  return lease
}
