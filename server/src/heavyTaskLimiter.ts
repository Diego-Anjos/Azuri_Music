/**
 * Semáforo global para tarefas pesadas (yt-dlp, ffmpeg, extração Gemini).
 * Máx. 2 em execução + fila de 4. Acima disso: load shedding imediato.
 */

export const HEAVY_TASK_MAX_CONCURRENT = 2
export const HEAVY_TASK_MAX_QUEUE = 4

export class HeavyTaskOverloadedError extends Error {
  constructor(message = 'Servidor sobrecarregado — tarefa pesada rejeitada') {
    super(message)
    this.name = 'HeavyTaskOverloadedError'
  }
}

type Waiter = {
  resolve: (release: () => void) => void
  reject: (error: Error) => void
}

let running = 0
const waitQueue: Waiter[] = []

export function heavyTaskStats(): { running: number; queued: number } {
  return { running, queued: waitQueue.length }
}

/** true se uma nova tarefa seria rejeitada agora (fila cheia). */
export function isHeavyTaskOverloaded(): boolean {
  return running >= HEAVY_TASK_MAX_CONCURRENT && waitQueue.length >= HEAVY_TASK_MAX_QUEUE
}

function releaseSlot(): void {
  running = Math.max(0, running - 1)
  const next = waitQueue.shift()
  if (!next) return
  running += 1
  next.resolve(releaseSlot)
}

/**
 * Adquire um slot. Se já há 2 rodando e 4 na fila, rejeita imediatamente
 * (não deixa a requisição pendurada).
 */
export function acquireHeavySlot(): Promise<() => void> {
  if (running < HEAVY_TASK_MAX_CONCURRENT) {
    running += 1
    return Promise.resolve(releaseSlot)
  }
  if (waitQueue.length >= HEAVY_TASK_MAX_QUEUE) {
    return Promise.reject(new HeavyTaskOverloadedError())
  }
  return new Promise<() => void>((resolve, reject) => {
    waitQueue.push({ resolve, reject })
  })
}

/** Executa `fn` sob o semáforo; propaga HeavyTaskOverloadedError se a fila estiver cheia. */
export async function runHeavyTask<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireHeavySlot()
  try {
    return await fn()
  } finally {
    release()
  }
}

/** Como runHeavyTask, mas em overload devolve `fallback` em vez de lançar. */
export async function runHeavyTaskOrFallback<T>(
  fn: () => Promise<T>,
  fallback: () => T | Promise<T>,
): Promise<T> {
  if (isHeavyTaskOverloaded()) {
    return fallback()
  }
  try {
    return await runHeavyTask(fn)
  } catch (error) {
    if (error instanceof HeavyTaskOverloadedError) return fallback()
    throw error
  }
}
