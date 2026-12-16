import type { CorsOptions } from 'cors'
import type express from 'express'

/* -------------------------------------------------------------------------- */
/*  Origens permitidas (CORS)                                                  */
/* -------------------------------------------------------------------------- */

const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173']

/** Produção e previews do projeto na Vercel (ex.: azuri-music-git-main-xyz.vercel.app). */
const VERCEL_ORIGIN_PATTERN = /^https:\/\/azuri-music(-[a-z0-9-]+)?\.vercel\.app$/

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production'
}

function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase()
}

/** Item de ALLOWED_ORIGINS: aceita "app.vercel.app" (→ https://), aspas e barra/caminho final. */
function normalizeConfiguredOrigin(value: string): string {
  let origin = value.trim().replace(/^["']+|["']+$/g, '').trim()
  if (!origin) return ''
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(origin)) origin = `https://${origin}`
  try {
    return normalizeOrigin(new URL(origin).origin)
  } catch {
    return normalizeOrigin(origin)
  }
}

/** Lido sob demanda: os imports ESM rodam antes do loadDotenv() do index.ts. */
let allowedOriginsCache: Set<string> | null = null

function getAllowedOrigins(): Set<string> {
  if (allowedOriginsCache) return allowedOriginsCache
  const raw = (process.env.ALLOWED_ORIGINS || '').trim()
  const list = raw
    ? raw.split(',').map(normalizeConfiguredOrigin).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS
  allowedOriginsCache = new Set(list)
  return allowedOriginsCache
}

/** Em dev, qualquer porta em localhost/127.0.0.1 (Vite pode subir em 5174, preview 4173…). */
function isLoopbackOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin)
    return (
      (protocol === 'http:' || protocol === 'https:') &&
      (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]')
    )
  } catch {
    return false
  }
}

export function isOriginAllowed(origin: string | undefined | null): boolean {
  if (!origin) return false
  const normalized = normalizeOrigin(origin)
  if (getAllowedOrigins().has(normalized)) return true
  if (VERCEL_ORIGIN_PATTERN.test(normalized)) return true
  return !isProduction() && isLoopbackOrigin(normalized)
}

export function getAllowedOriginsSummary(): string {
  return [...getAllowedOrigins(), VERCEL_ORIGIN_PATTERN.source].join(', ')
}

export const corsOptions: CorsOptions = {
  origin(origin, callback) {
    // Sem Origin: <audio> sem crossorigin, curl, health checks — não há CORS a negociar.
    callback(null, !origin || isOriginAllowed(origin))
  },
  methods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Range', 'Accept', 'Origin'],
  exposedHeaders: ['Accept-Ranges', 'Content-Length', 'Content-Range', 'Content-Type', 'Retry-After'],
  maxAge: 600,
}

/** 403 para navegadores em sites não listados (requisições sem Origin seguem). */
export function originGuard(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const origin = req.headers.origin
  if (origin && !isOriginAllowed(origin)) {
    res.status(403).json({ error: 'Origem não permitida' })
    return
  }
  next()
}

/** Cabeçalhos CORS das rotas de mídia (<audio crossorigin> / Web Audio API). */
export function applyMediaCorsHeaders(res: express.Response) {
  const origin = res.req?.headers.origin
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.append('Vary', 'Origin')
  }
}

/* -------------------------------------------------------------------------- */
/*  Cabeçalhos de segurança                                                    */
/* -------------------------------------------------------------------------- */

export function securityHeaders(
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  next()
}

/* -------------------------------------------------------------------------- */
/*  Rate limiting em memória (por IP, janela fixa)                             */
/* -------------------------------------------------------------------------- */

type RateBucket = { count: number; resetAt: number }

export type RateLimiterOptions = {
  name: string
  windowMs: number
  /** Função para ler o env só na primeira requisição (após o loadDotenv). */
  max: number | (() => number)
  /**
   * Requisições Range de continuação (seek no <audio>) usam um balde próprio
   * com `max * rangeMultiplier`, para não derrubar o player em buscas rápidas.
   */
  rangeMultiplier?: number
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

function isContinuationRange(req: express.Request): boolean {
  const range = req.headers.range
  if (typeof range !== 'string') return false
  const match = /^bytes=(\d+)-/i.exec(range.trim())
  return Boolean(match && Number(match[1]) > 0)
}

const allBuckets: Array<Map<string, RateBucket>> = []

setInterval(() => {
  const now = Date.now()
  for (const buckets of allBuckets) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key)
    }
  }
}, 60_000).unref()

/**
 * IP real atrás de proxy (Render/Railway/Nginx): primeiro hop de X-Forwarded-For.
 * Sem o header, cai em req.ip (respeita trust proxy) e depois no socket.
 */
export function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const first = forwarded.split(',')[0]?.trim()
    if (first) return first
  } else if (Array.isArray(forwarded)) {
    for (const entry of forwarded) {
      const first = entry.split(',')[0]?.trim()
      if (first) return first
    }
  }
  return req.ip || req.socket.remoteAddress || 'unknown'
}

export function createRateLimiter(options: RateLimiterOptions): express.RequestHandler {
  const buckets = new Map<string, RateBucket>()
  allBuckets.push(buckets)
  let baseMax: number | null = null

  return (req, res, next) => {
    if (req.method === 'OPTIONS') {
      next()
      return
    }

    if (baseMax == null) {
      baseMax = typeof options.max === 'function' ? options.max() : options.max
    }

    const ip = getClientIp(req)
    const isRange = Boolean(options.rangeMultiplier) && isContinuationRange(req)
    const key = isRange ? `${ip}|range` : ip
    const max = isRange ? baseMax * (options.rangeMultiplier ?? 1) : baseMax

    const now = Date.now()
    let bucket = buckets.get(key)
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs }
      buckets.set(key, bucket)
    }
    bucket.count += 1

    const remaining = Math.max(0, max - bucket.count)
    res.setHeader('X-RateLimit-Limit', String(max))
    res.setHeader('X-RateLimit-Remaining', String(remaining))

    if (bucket.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
      applyMediaCorsHeaders(res)
      res.setHeader('Retry-After', String(retryAfterSec))
      console.warn(`[rate-limit] ${options.name} bloqueado para ${ip} (${bucket.count}/${max})`)
      res.status(429).json({
        error: 'Muitas requisições. Aguarde alguns segundos e tente novamente.',
        retryAfter: retryAfterSec,
      })
      return
    }

    next()
  }
}

export const streamRateLimiter = createRateLimiter({
  name: 'stream',
  windowMs: 60_000,
  max: () => readPositiveInt(process.env.RATE_LIMIT_STREAM_PER_MIN, 30),
  rangeMultiplier: 4,
})

export const spotifyRateLimiter = createRateLimiter({
  name: 'spotify',
  windowMs: 60_000,
  max: () => readPositiveInt(process.env.RATE_LIMIT_SPOTIFY_PER_MIN, 60),
})

/** Teto global /api/*: 240/min por IP real (excluir avatar no mount). */
export const apiRateLimiter = createRateLimiter({
  name: 'api',
  windowMs: 60_000,
  max: () => readPositiveInt(process.env.RATE_LIMIT_API_PER_MIN, 240),
})

/** Login por @nick: 10 tentativas / 15 min por IP real (força bruta). */
export const loginNickRateLimiter = createRateLimiter({
  name: 'login-nick',
  windowMs: 15 * 60_000,
  max: () => readPositiveInt(process.env.RATE_LIMIT_LOGIN_NICK_PER_15MIN, 10),
})

/* -------------------------------------------------------------------------- */
/*  Sanitização de entrada                                                     */
/* -------------------------------------------------------------------------- */

export const MAX_SEARCH_QUERY_LENGTH = 120

/** Remove caracteres de controle, colapsa espaços e limita a 120 caracteres. */
export function sanitizeSearchText(
  value: unknown,
  maxLength = MAX_SEARCH_QUERY_LENGTH,
): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim()
}

/* -------------------------------------------------------------------------- */
/*  Allowlist de URLs (anti-SSRF)                                              */
/* -------------------------------------------------------------------------- */

/** Páginas de mídia aceitas como entrada do yt-dlp. */
const MEDIA_PAGE_DOMAINS = ['youtube.com', 'youtu.be', 'soundcloud.com']

/** CDNs para onde essas páginas resolvem (URLs assinadas devolvidas pelo yt-dlp). */
const MEDIA_CDN_DOMAINS = ['googlevideo.com', 'sndcdn.com', 'soundcloud.cloud']

const GENIUS_DOMAINS = ['genius.com']

function hostMatches(hostname: string, domains: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

function parseSafeHttpUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.username || url.password) return null
    if (url.port && url.port !== '80' && url.port !== '443') return null
    return url
  } catch {
    return null
  }
}

export function isTrustedMediaPageUrl(value: unknown): boolean {
  const url = parseSafeHttpUrl(value)
  return Boolean(url && hostMatches(url.hostname, MEDIA_PAGE_DOMAINS))
}

export function isTrustedMediaUrl(value: unknown): boolean {
  const url = parseSafeHttpUrl(value)
  return Boolean(
    url && hostMatches(url.hostname, [...MEDIA_PAGE_DOMAINS, ...MEDIA_CDN_DOMAINS]),
  )
}

export function isYoutubeHostUrl(value: unknown): boolean {
  const url = parseSafeHttpUrl(value)
  return Boolean(
    url && hostMatches(url.hostname, ['youtube.com', 'youtu.be', 'googlevideo.com']),
  )
}

export function isSoundCloudHostUrl(value: unknown): boolean {
  const url = parseSafeHttpUrl(value)
  return Boolean(url && hostMatches(url.hostname, ['soundcloud.com']))
}

export function isTrustedGeniusUrl(value: unknown): boolean {
  const url = parseSafeHttpUrl(value)
  return Boolean(url && url.protocol === 'https:' && hostMatches(url.hostname, GENIUS_DOMAINS))
}

export function assertTrustedMediaUrl(value: string, context: string): void {
  if (!isTrustedMediaUrl(value)) {
    throw new Error(`[security] URL fora da allowlist (${context}): ${String(value).slice(0, 80)}`)
  }
}
