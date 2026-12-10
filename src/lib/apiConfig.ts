/**
 * Backend Azuri (Node/FFmpeg). Em produção defina VITE_STREAM_API_URL com o
 * domínio real; VITE_API_URL segue aceito por compatibilidade com .env antigos.
 */
export const STREAM_API_URL = String(
  import.meta.env.VITE_STREAM_API_URL ||
    import.meta.env.VITE_API_URL ||
    'http://localhost:3001',
).replace(/\/+$/, '')

export function streamApiUrl(path: string): string {
  return `${STREAM_API_URL}${path.startsWith('/') ? path : `/${path}`}`
}
