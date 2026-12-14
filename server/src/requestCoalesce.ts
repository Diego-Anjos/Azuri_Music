/**
 * Deduplicação in-flight: N callers com a mesma chave compartilham 1 Promise.
 */

const inflight = new Map<string, Promise<unknown>>()

export function coalesceAsync<T>(
  key: string,
  factory: () => Promise<T>,
): Promise<T> {
  const existing = inflight.get(key)
  if (existing) return existing as Promise<T>

  const promise = Promise.resolve()
    .then(factory)
    .finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key)
    })

  inflight.set(key, promise)
  return promise
}

export function coalescedInFlightCount(): number {
  return inflight.size
}
