/**
 * Helpers de capa (banner_url) do perfil Azuri.
 * A persistência no Appwrite ocorre em AuthContext (createRow / updateRow em profiles).
 */

import {
  DEFAULT_MUSIC_COVERS,
  getFallbackMusicCover,
  getRandomMusicCover,
  isMissingOrLegacyBanner,
  resolveProfileBannerUrl,
} from '../constants/defaultCovers'

export {
  DEFAULT_MUSIC_COVERS,
  getFallbackMusicCover,
  getRandomMusicCover,
  isMissingOrLegacyBanner,
  resolveProfileBannerUrl,
}

/**
 * Valor de `banner_url` na criação da conta:
 * upload do usuário ou capa musical sorteada e salva no Appwrite.
 */
export function resolveBannerUrlForNewProfile(
  uploadedBannerUrl?: string | null,
): string {
  const uploaded = uploadedBannerUrl?.trim() ?? ''
  if (uploaded) return uploaded
  return getRandomMusicCover()
}
