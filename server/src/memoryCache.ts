import type { NextFunction, Request, Response } from 'express'

export const MEMORY_CACHE_TTL_MS = 30 * 60 * 1000

type Entry<V> = { value: V; at: number; expiresAt: number }

/**
 * Cache LRU com TTL: get promove a entrada; set descarta a mais antiga
 * quando `maxEntries` é excedido. Dados expirados podem ser lidos via `peekStale`.
 */
export class LRUCache<K, V> {
  private readonly entries = new Map<K, Entry<V>>()

  constructor(
    private readonly maxEntries: number,
    private readonly defaultTtlMs: number,
  ) {}

  get size(): number {
    return this.entries.size
  }

  /** HIT fresco; promove no LRU. Expirado → null (mantém entrada para peekStale). */
  get(key: K): { value: V; ageMs: number } | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    const now = Date.now()
    if (now >= entry.expiresAt) return null
    this.entries.delete(key)
    this.entries.set(key, entry)
    return { value: entry.value, ageMs: now - entry.at }
  }

  /**
   * Lê mesmo expirado (fallback de emergência). Não promove.
   * `fresh` indica se ainda está dentro do TTL.
   */
  peekStale(key: K): { value: V; ageMs: number; fresh: boolean } | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    const now = Date.now()
    return {
      value: entry.value,
      ageMs: now - entry.at,
      fresh: now < entry.expiresAt,
    }
  }

  set(key: K, value: V, ttlMs = this.defaultTtlMs): void {
    if (!(ttlMs > 0) || this.maxEntries <= 0) return
    const now = Date.now()
    this.entries.delete(key)
    this.entries.set(key, { value, at: now, expiresAt: now + ttlMs })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  delete(key: K): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }
}

/** Alias compatível: chave string + mesmo contrato get/set/delete do TtlCache antigo. */
export class TtlCache<V> {
  private readonly lru: LRUCache<string, V>

  constructor(
    private readonly defaultTtlMs = MEMORY_CACHE_TTL_MS,
    maxEntries = 500,
  ) {
    this.lru = new LRUCache<string, V>(maxEntries, defaultTtlMs)
  }

  get(key: string): { value: V; ageMs: number } | null {
    return this.lru.get(key)
  }

  peekStale(key: string): { value: V; ageMs: number; fresh: boolean } | null {
    return this.lru.peekStale(key)
  }

  set(key: string, value: V, ttlMs = this.defaultTtlMs): void {
    this.lru.set(key, value, ttlMs)
  }

  delete(key: string): void {
    this.lru.delete(key)
  }
}

type JsonCacheOptions = {
  ttlMs?: number
  maxEntries?: number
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
  const cache = new TtlCache<unknown>(ttlMs, options.maxEntries ?? 500)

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
