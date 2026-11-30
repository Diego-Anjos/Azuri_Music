/**
 * Capas temáticas exclusivas do Azuri Music (SVG Data URI).
 * Usadas no modal Nova playlist e persistidas como coverUrl.
 */

export type PlaylistCoverThemeId =
  | 'azuri-pulse'
  | 'midnight-vinyl'
  | 'deep-bass'
  | 'neon-synth'
  | 'after-hours'
  | 'studio-session'

export type PlaylistCoverTheme = {
  id: PlaylistCoverThemeId
  label: string
  coverUrl: string
}

/** Encode SVG so hex colors (#) and special chars are safe in <img src>. */
export function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg.trim())}`
}

const AZURI_PULSE = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#06182c"/>
      <stop offset="55%" stop-color="#0a4a6e"/>
      <stop offset="100%" stop-color="#0891b2"/>
    </linearGradient>
    <linearGradient id="wave" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="#00E5FF" stop-opacity="0.55"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="45%" r="55%">
      <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#06182c" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="400" height="400" fill="url(#bg)"/>
  <rect width="400" height="400" fill="url(#glow)"/>
  <g fill="url(#wave)" transform="translate(70,95)">
    <rect x="0" y="90" width="18" height="70" rx="9"/>
    <rect x="36" y="55" width="18" height="140" rx="9"/>
    <rect x="72" y="30" width="18" height="190" rx="9"/>
    <rect x="108" y="70" width="18" height="110" rx="9"/>
    <rect x="144" y="20" width="18" height="210" rx="9"/>
    <rect x="180" y="50" width="18" height="150" rx="9"/>
    <rect x="216" y="85" width="18" height="80" rx="9"/>
    <rect x="252" y="40" width="18" height="170" rx="9"/>
  </g>
  <circle cx="200" cy="200" r="118" fill="none" stroke="#22d3ee" stroke-opacity="0.12" stroke-width="1.5"/>
</svg>
`)

const MIDNIGHT_VINYL = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
  <defs>
    <linearGradient id="bg" x1="20%" y1="0%" x2="80%" y2="100%">
      <stop offset="0%" stop-color="#090d1a"/>
      <stop offset="100%" stop-color="#1e3a8a"/>
    </linearGradient>
    <radialGradient id="disc" cx="42%" cy="40%" r="55%">
      <stop offset="0%" stop-color="#1a2744"/>
      <stop offset="70%" stop-color="#0c1224"/>
      <stop offset="100%" stop-color="#060910"/>
    </radialGradient>
    <linearGradient id="shine" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.45"/>
      <stop offset="40%" stop-color="#22d3ee" stop-opacity="0"/>
      <stop offset="100%" stop-color="#00E5FF" stop-opacity="0.15"/>
    </linearGradient>
  </defs>
  <rect width="400" height="400" fill="url(#bg)"/>
  <circle cx="200" cy="200" r="138" fill="url(#disc)" stroke="#22d3ee" stroke-opacity="0.2" stroke-width="1.5"/>
  <circle cx="200" cy="200" r="118" fill="none" stroke="#94a3b8" stroke-opacity="0.12" stroke-width="1"/>
  <circle cx="200" cy="200" r="98" fill="none" stroke="#94a3b8" stroke-opacity="0.1" stroke-width="1"/>
  <circle cx="200" cy="200" r="78" fill="none" stroke="#94a3b8" stroke-opacity="0.08" stroke-width="1"/>
  <circle cx="200" cy="200" r="58" fill="none" stroke="#22d3ee" stroke-opacity="0.18" stroke-width="1.5"/>
  <circle cx="200" cy="200" r="22" fill="#0B0F19" stroke="#00E5FF" stroke-opacity="0.55" stroke-width="2"/>
  <circle cx="200" cy="200" r="8" fill="#00E5FF" fill-opacity="0.85"/>
  <path d="M95 120 Q200 70 305 145" fill="none" stroke="url(#shine)" stroke-width="18" stroke-linecap="round" opacity="0.55"/>
</svg>
`)

const DEEP_BASS = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
  <defs>
    <linearGradient id="bg" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#0b1120"/>
      <stop offset="100%" stop-color="#2563eb"/>
    </linearGradient>
    <radialGradient id="center" cx="50%" cy="50%" r="45%">
      <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#0b1120" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="400" height="400" fill="url(#bg)"/>
  <rect width="400" height="400" fill="url(#center)"/>
  <circle cx="200" cy="200" r="155" fill="none" stroke="#60a5fa" stroke-opacity="0.18" stroke-width="2"/>
  <circle cx="200" cy="200" r="120" fill="none" stroke="#38bdf8" stroke-opacity="0.28" stroke-width="2"/>
  <circle cx="200" cy="200" r="85" fill="none" stroke="#22d3ee" stroke-opacity="0.4" stroke-width="2.5"/>
  <circle cx="200" cy="200" r="50" fill="none" stroke="#00E5FF" stroke-opacity="0.55" stroke-width="3"/>
  <circle cx="200" cy="200" r="18" fill="#00E5FF" fill-opacity="0.75"/>
  <circle cx="200" cy="200" r="8" fill="#F8FAFC" fill-opacity="0.9"/>
</svg>
`)

const NEON_SYNTH = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="55%" stop-color="#312e81"/>
      <stop offset="100%" stop-color="#1e1b4b"/>
    </linearGradient>
    <linearGradient id="key" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="#22d3ee" stop-opacity="0.25"/>
    </linearGradient>
    <linearGradient id="grid" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#22d3ee" stop-opacity="0"/>
      <stop offset="100%" stop-color="#22d3ee" stop-opacity="0.35"/>
    </linearGradient>
  </defs>
  <rect width="400" height="400" fill="url(#bg)"/>
  <g stroke="#22d3ee" stroke-opacity="0.12" stroke-width="1">
    <line x1="40" y1="260" x2="360" y2="260"/>
    <line x1="40" y1="290" x2="360" y2="290"/>
    <line x1="40" y1="320" x2="360" y2="320"/>
    <path d="M40 340 L80 300 L140 310 L200 250 L260 280 L320 220 L360 240" fill="none" stroke="#22d3ee" stroke-opacity="0.55" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
  <g fill="url(#key)">
    <rect x="70" y="95" width="40" height="110" rx="6"/>
    <rect x="130" y="70" width="40" height="135" rx="6"/>
    <rect x="190" y="55" width="40" height="150" rx="6"/>
    <rect x="250" y="80" width="40" height="125" rx="6"/>
    <rect x="310" y="105" width="28" height="100" rx="6"/>
  </g>
  <circle cx="320" cy="70" r="28" fill="none" stroke="#22d3ee" stroke-opacity="0.5" stroke-width="2"/>
  <circle cx="320" cy="70" r="10" fill="#22d3ee" fill-opacity="0.7"/>
</svg>
`)

const AFTER_HOURS = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0a101d"/>
      <stop offset="100%" stop-color="#164e63"/>
    </linearGradient>
    <radialGradient id="halo" cx="50%" cy="42%" r="50%">
      <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#0a101d" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="400" height="400" fill="url(#bg)"/>
  <rect width="400" height="400" fill="url(#halo)"/>
  <g fill="none" stroke="#67e8f9" stroke-width="10" stroke-linecap="round" stroke-linejoin="round" opacity="0.9">
    <path d="M140 175 C140 125 180 95 200 95 C220 95 260 125 260 175"/>
    <path d="M140 175 L140 245 C140 262 154 275 170 275"/>
    <path d="M260 175 L260 245 C260 262 246 275 230 275"/>
    <rect x="125" y="165" width="30" height="55" rx="12" fill="#0a101d" stroke="#67e8f9"/>
    <rect x="245" y="165" width="30" height="55" rx="12" fill="#0a101d" stroke="#67e8f9"/>
  </g>
  <circle cx="200" cy="320" r="4" fill="#22d3ee" fill-opacity="0.6"/>
  <circle cx="185" cy="335" r="3" fill="#22d3ee" fill-opacity="0.35"/>
  <circle cx="215" cy="335" r="3" fill="#22d3ee" fill-opacity="0.35"/>
</svg>
`)

const STUDIO_SESSION = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
  <defs>
    <linearGradient id="bg" x1="10%" y1="0%" x2="90%" y2="100%">
      <stop offset="0%" stop-color="#0c1322"/>
      <stop offset="100%" stop-color="#1d4ed8"/>
    </linearGradient>
    <linearGradient id="mic" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#e2e8f0"/>
      <stop offset="100%" stop-color="#94a3b8"/>
    </linearGradient>
  </defs>
  <rect width="400" height="400" fill="url(#bg)"/>
  <g opacity="0.35" stroke="#22d3ee" stroke-width="2" stroke-linecap="round">
    <line x1="48" y1="300" x2="48" y2="330"/>
    <line x1="64" y1="285" x2="64" y2="330"/>
    <line x1="80" y1="295" x2="80" y2="330"/>
    <line x1="96" y1="270" x2="96" y2="330"/>
    <line x1="112" y1="290" x2="112" y2="330"/>
    <line x1="288" y1="290" x2="288" y2="330"/>
    <line x1="304" y1="270" x2="304" y2="330"/>
    <line x1="320" y1="295" x2="320" y2="330"/>
    <line x1="336" y1="285" x2="336" y2="330"/>
    <line x1="352" y1="300" x2="352" y2="330"/>
  </g>
  <g transform="translate(200,175)">
    <rect x="-28" y="-70" width="56" height="90" rx="28" fill="url(#mic)" opacity="0.95"/>
    <rect x="-18" y="-58" width="36" height="10" rx="3" fill="#0B0F19" opacity="0.35"/>
    <rect x="-18" y="-40" width="36" height="10" rx="3" fill="#0B0F19" opacity="0.35"/>
    <rect x="-18" y="-22" width="36" height="10" rx="3" fill="#0B0F19" opacity="0.35"/>
    <path d="M-48 -10 C-48 30 -28 55 0 55 C28 55 48 30 48 -10" fill="none" stroke="#22d3ee" stroke-width="5" stroke-linecap="round" opacity="0.85"/>
    <line x1="0" y1="55" x2="0" y2="95" stroke="#94a3b8" stroke-width="6" stroke-linecap="round"/>
    <line x1="-36" y1="95" x2="36" y2="95" stroke="#00E5FF" stroke-width="5" stroke-linecap="round" opacity="0.8"/>
  </g>
</svg>
`)

export const PLAYLIST_COVER_THEMES: readonly PlaylistCoverTheme[] = [
  { id: 'azuri-pulse', label: 'Azuri Pulse', coverUrl: AZURI_PULSE },
  { id: 'midnight-vinyl', label: 'Midnight Vinyl', coverUrl: MIDNIGHT_VINYL },
  { id: 'deep-bass', label: 'Deep Bass', coverUrl: DEEP_BASS },
  { id: 'neon-synth', label: 'Neon Synth', coverUrl: NEON_SYNTH },
  { id: 'after-hours', label: 'After Hours', coverUrl: AFTER_HOURS },
  { id: 'studio-session', label: 'Studio Session', coverUrl: STUDIO_SESSION },
] as const

export const DEFAULT_PLAYLIST_COVER_URL = PLAYLIST_COVER_THEMES[0].coverUrl

export function getPlaylistThemeByCoverUrl(
  coverUrl: string | null | undefined,
): PlaylistCoverTheme | null {
  if (!coverUrl) return null
  return PLAYLIST_COVER_THEMES.find((theme) => theme.coverUrl === coverUrl) ?? null
}

export function getPlaylistThemeById(
  id: string | null | undefined,
): PlaylistCoverTheme | null {
  if (!id) return null
  return PLAYLIST_COVER_THEMES.find((theme) => theme.id === id) ?? null
}
