export const MIN_PASSWORD_LENGTH = 8

export const PASSWORD_TOO_SHORT_MESSAGE = `A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres`

export const RATE_LIMIT_MESSAGE =
  'Muitas tentativas em pouco tempo. Aguarde alguns minutos e tente novamente.'

export function normalizeEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase()
}

export function getPasswordError(password: string): string | null {
  if (!password) return 'Informe sua senha'
  if (password.length < MIN_PASSWORD_LENGTH) return PASSWORD_TOO_SHORT_MESSAGE
  return null
}

/**
 * Anti open-redirect: aceita só caminhos internos ("/home", "/artist/x?y=1").
 * Bloqueia "//evil.com", "/\\evil.com", "https://…", "javascript:" e controles.
 */
export function safeInternalPath(
  target: string | null | undefined,
  fallback = '/home',
): string {
  if (typeof target !== 'string') return fallback
  const path = target.trim()
  if (!path.startsWith('/')) return fallback
  if (path.startsWith('//') || path.startsWith('/\\')) return fallback
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F\\]/.test(path)) return fallback
  try {
    const base = 'https://azuri.internal'
    const resolved = new URL(path, base)
    if (resolved.origin !== base) return fallback
    return `${resolved.pathname}${resolved.search}${resolved.hash}`
  } catch {
    return fallback
  }
}

export function isRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const obj = error as { code?: unknown; status?: unknown; type?: unknown; message?: unknown }
  if (Number(obj.code) === 429 || Number(obj.status) === 429) return true
  const text = `${String(obj.type ?? '')} ${String(obj.message ?? '')}`.toLowerCase()
  return /rate[_ ]?limit|too many requests|\b429\b/.test(text)
}
