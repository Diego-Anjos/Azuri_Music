import type { NextFunction, Request, Response } from 'express'

export const MEMORY_CACHE_TTL_MS = 30 * 60 * 1000

type Entry<V> = { value: V; at: number; expiresAt: number }

/** Map com TTL por entrada e teto de tamanho (descarta as mais antigas). */
export class TtlCache<V> {
  private readonly entries = new Map<string, Entry<V>>()

  constructor(
    private readonly defaultTtlMs = MEMORY_CACHE_TTL_MS,
    private readonly maxEntries = 500,
  ) {}

  get(key: string): { value: V; ageMs: number } | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    const now = Date.now()
    if (now >= entry.expiresAt) {
      this.entries.delete(key)
      return null
    }
    return { value: entry.value, ageMs: now - entry.at }
  }

  set(key: string, value: V, ttlMs = this.defaultTtlMs): void {
    if (!(ttlMs > 0)) return
    const now = Date.now()
    this.entries.delete(key)
    this.entries.set(key, { value, at: now, expiresAt: now + ttlMs })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  delete(key: string): void {
    this.entries.delete(key)
  }
}

type JsonCacheOptions = {
  ttlMs?: number
  /** TTL derivado do corpo (ex.: tokens com expires_in). */
  ttlForBody?: (body: unknown) => number
}

/** Corpo com `expires_in` (segundos) tem o tempo restante ajustado no HIT. */
function withElapsedExpiry(body: unknown, ageMs: number): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body
  const record = body as Record<string, unknown>
  if (typeof record.expires_in !== 'number') return body
  return {
    ...record,
    expires_in: Math.max(1, Math.floor(record.expires_in - ageMs / 1000)),
  }
}

/** Cache de respostas JSON 200 de GET, chaveado pela URL original. */
export function cacheJsonGetResponses(options: JsonCacheOptions = {}) {
  const ttlMs = options.ttlMs ?? MEMORY_CACHE_TTL_MS
  const cache = new TtlCache<unknown>(ttlMs)

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET') {
      next()
      return
    }
    const key = req.originalUrl
    const hit = cache.get(key)
    if (hit) {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Azuri-Cache', 'HIT')
      res.status(200).json(withElapsedExpiry(hit.value, hit.ageMs))
      return
    }

    const originalJson = res.json.bind(res)
    res.json = (body: unknown) => {
      if (res.statusCode === 200) {
        const ttl = Math.min(ttlMs, options.ttlForBody?.(body) ?? ttlMs)
        cache.set(key, body, ttl)
      }
      return originalJson(body)
    }
    next()
  }
}
