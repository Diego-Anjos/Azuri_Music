/**
 * Catálogo curado de capas musicais (Unsplash) — visual escuro/neon Azuri.
 * Usadas como banner padrão do perfil até o usuário enviar capa própria.
 */

export const DEFAULT_MUSIC_COVERS = [
  'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?auto=format&fit=crop&w=1600&q=80',
  'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1600&q=80',
  'https://images.unsplash.com/photo-1598488035139-bdbb2231ce04?auto=format&fit=crop&w=1600&q=80',
  'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?auto=format&fit=crop&w=1600&q=80',
  'https://images.unsplash.com/photo-1493225457124-a3eb161ffa5f?auto=format&fit=crop&w=1600&q=80',
  'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?auto=format&fit=crop&w=1600&q=80',
  'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?auto=format&fit=crop&w=1600&q=80',
] as const

export type DefaultMusicCoverUrl = (typeof DEFAULT_MUSIC_COVERS)[number]

/** Sorteia uma capa do catálogo, opcionalmente evitando a URL atual. */
export function getRandomMusicCover(excludeUrl?: string): string {
  const pool =
    excludeUrl && excludeUrl.trim()
      ? DEFAULT_MUSIC_COVERS.filter((url) => url !== excludeUrl.trim())
      : [...DEFAULT_MUSIC_COVERS]
  const list = pool.length > 0 ? pool : [...DEFAULT_MUSIC_COVERS]
  return list[Math.floor(Math.random() * list.length)]!
}

/**
 * Capa determinística a partir de um seed (ex.: userId).
 * Para contas antigas sem banner_url no Appwrite — sem depender de picsum/praia.
 */
export function getFallbackMusicCover(seed?: string): string {
  if (!seed?.trim()) return DEFAULT_MUSIC_COVERS[0]!
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  return DEFAULT_MUSIC_COVERS[hash % DEFAULT_MUSIC_COVERS.length]!
}

/** Detecta banners genéricos legados (picsum) ou URL vazia. */
export function isMissingOrLegacyBanner(url?: string | null): boolean {
  const trimmed = url?.trim() ?? ''
  if (!trimmed) return true
  if (trimmed.includes('picsum.photos')) return true
  return false
}

/** Resolve a capa a exibir / persistir: URL salva ou fallback musical. */
export function resolveProfileBannerUrl(
  bannerUrl: string | null | undefined,
  userId?: string,
): string {
  if (!isMissingOrLegacyBanner(bannerUrl)) return bannerUrl!.trim()
  return getFallbackMusicCover(userId)
}
