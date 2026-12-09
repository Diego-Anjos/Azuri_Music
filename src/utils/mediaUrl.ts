const HTTP_URL_RE = /^https?:\/\//i
const SAFE_COVER_URL_RE = /^(https?:\/\/|data:image\/)/i

/** URL remota absoluta (http/https). */
export function isHttpUrl(value: string | null | undefined): value is string {
  return HTTP_URL_RE.test(value?.trim() ?? '')
}

/** Devolve a URL só se for http(s); caso contrário "". */
export function sanitizeHttpUrl(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? ''
  return HTTP_URL_RE.test(trimmed) ? trimmed : ''
}

/** Aceita http(s) e data:image/; qualquer outro texto (ex.: "Anya") vira "". */
export function sanitizeCoverUrl(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? ''
  return SAFE_COVER_URL_RE.test(trimmed) ? trimmed : ''
}
