import 'dotenv/config'
import dns from 'node:dns'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadDotenv } from 'dotenv'
import compression from 'compression'
import cors from 'cors'
import express from 'express'
import ffmpegStaticImport from 'ffmpeg-static'
import {
  YoutubeBotBlockError,
  initYtDlpCookiesFromEnv,
  isRenderWithoutYoutubeCookies,
  isYoutubeBotBlockError,
  isYoutubeBotBlockMessage,
  isYoutubeBotBlocked,
  markYoutubeBotBlocked,
  safePlayDlYoutubeSearch,
  youtubeBotBlockRemainingMs,
  ytDlpCookieArgs,
} from './youtubeGuard.js'
import {
  LRUCache,
  MEMORY_CACHE_TTL_MS,
  TtlCache,
  cacheJsonGetResponses,
} from './memoryCache.js'
import {
  type MediaPipeLease,
  HeavyTaskOverloadedError,
  MediaPipeBusyError,
  acquireMediaPipeSlot,
  getMediaPipeLimit,
  hasActiveMediaPipes,
  promoteMediaPipe,
} from './mediaPipeLimiter.js'
import {
  HEAVY_TASK_MAX_CONCURRENT,
  HEAVY_TASK_MAX_QUEUE,
  isHeavyTaskOverloaded,
} from './heavyTaskLimiter.js'
import { coalesceAsync } from './requestCoalesce.js'
import {
  throttleLrclib,
  throttleSpotifyAccounts,
} from './outboundThrottle.js'

// IPv6 sem rota → fetch para api.spotify.com dá ETIMEDOUT; resolve IPv4 primeiro
dns.setDefaultResultOrder('ipv4first')

/** Binário ffmpeg: ffmpeg-static primeiro; fallback para PATH. */
function resolveFfmpegBinaryPath(): string {
  const raw = ffmpegStaticImport as unknown
  if (typeof raw === 'string' && raw.length > 0) return raw
  if (raw && typeof raw === 'object' && 'default' in (raw as object)) {
    const inner = (raw as { default: unknown }).default
    if (typeof inner === 'string' && inner.length > 0) return inner
  }
  return 'ffmpeg'
}
const ffmpegPath = resolveFfmpegBinaryPath()
import {
  buildProportionalSyncedLines,
  handleAiLyricsSync,
  tryReconstructKnownLyricsWithGemini,
} from './aiLyricsSync.js'
import { handlePulseInsights } from './pulseInsights.js'
import {
  handleRecommendationsFeed,
  handleRelatedRecommendations,
} from './relatedRecommendations.js'
import {
  applyMediaCorsHeaders,
  assertTrustedMediaUrl,
  corsOptions,
  getAllowedOriginsSummary,
  isProduction,
  isSoundCloudHostUrl,
  isTrustedGeniusUrl,
  isYoutubeHostUrl,
  originGuard,
  sanitizeSearchText,
  securityHeaders,
  apiRateLimiter,
  loginNickRateLimiter,
  spotifyRateLimiter,
  streamRateLimiter,
} from './security.js'
import {
  buildSearchVariants,
  cleanLyricsArtist,
  cleanLyricsTitle,
  extractCjkBracketTitleParts,
  computeSuggestedLyricOffset,
  durationClose,
  isArtistMatch,
  isLyricsDurationMatch,
  isStrictTrackMatch,
  isTranslationMetadata,
  isValidLyricsText,
  lyricsMatchConfidence,
  MIN_LYRICS_CONFIDENCE,
  normalizeStrictTitle,
  rankLyricsCandidate,
  STRICT_LRC_DURATION_TOLERANCE,
  tokenSimilarity,
  type LyricsSearchVariant,
} from './utils/lyricsNormalizer.js'

// Garante server/.env mesmo se o cwd não for a pasta server/
const __serverDir = dirname(fileURLToPath(import.meta.url))
loadDotenv({
  path: resolve(__serverDir, '../.env'),
})
// Credenciais Spotify compartilhadas com o Vite (raiz do monorepo)
loadDotenv({
  path: resolve(__serverDir, '../../.env'),
})
loadDotenv({
  path: resolve(__serverDir, '../../.env.local'),
})

const app = express()
const PORT = Number(process.env.PORT) || 3001

app.disable('x-powered-by')
// Atrás de proxy reverso (Render, Railway, Nginx…) o IP real vem do X-Forwarded-For.
// Sem trust proxy, todos os clientes caem no mesmo IP (127.0.0.1 / IP do proxy).
{
  const raw = process.env.TRUST_PROXY?.trim()
  if (raw) {
    const hops = Number(raw)
    app.set(
      'trust proxy',
      Number.isFinite(hops) ? hops : raw === 'true' ? true : raw,
    )
  } else {
    app.set('trust proxy', 1)
  }
}

const GEMINI_KEY_PLACEHOLDER = /COLE_SUA_CHAVE|sua_chave_aqui|your[_-]?key/i

/** Aceita GEMINI_API_KEY ou VITE_GEMINI_API_KEY (dev compartilhado). */
function resolveGeminiApiKey(): string {
  const key = (
    process.env.GEMINI_API_KEY ||
    process.env.VITE_GEMINI_API_KEY ||
    ''
  ).trim()
  if (!key || GEMINI_KEY_PLACEHOLDER.test(key)) return ''
  return key
}

function isGeminiConfigured(): boolean {
  return resolveGeminiApiKey().length > 0
}

function maskApiKey(key: string): string {
  if (!key) return '(ausente)'
  if (key.length <= 8) return '***'
  return `${key.slice(0, 4)}…${key.slice(-4)} (${key.length} chars)`
}

function serverLyricsLog(...args: unknown[]) {
  console.log('[Azuri Server Lyrics]', ...args)
}

app.use(securityHeaders)
app.use(originGuard)
app.use(cors(corsOptions))
app.use(compression())
// Wake-up (Render free tier): nenhuma consulta externa
app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ ok: true })
})
// Teto global por IP real (240/min) — avatares ficam fora do bloqueador estrito
app.use('/api', (req, res, next) => {
  if (req.path === '/artist/avatar') {
    next()
    return
  }
  apiRateLimiter(req, res, next)
})
app.use('/api/stream', streamRateLimiter)
app.use('/api/spotify', spotifyRateLimiter)
// Respostas repetidas do Spotify saem da memória (evita 429 no upstream)
app.use(
  '/api/spotify',
  cacheJsonGetResponses({
    ttlForBody: (body) => {
      const expiresIn = (body as { expires_in?: unknown } | null)?.expires_in
      return typeof expiresIn === 'number'
        ? expiresIn * 1000 - 60_000
        : MEMORY_CACHE_TTL_MS
    },
  }),
)
app.use(express.json({ limit: '2mb' }))

/** Pasta temporária do SO — yt-dlp nunca grava .part/.frag dentro do projeto. */
const YT_DLP_TMP_DIR = tmpdir()

function ytDlpIsolationArgs(): string[] {
  return ['--no-part', '--paths', `temp:${YT_DLP_TMP_DIR}`]
}

function ytDlpSpawnOptions(): {
  cwd: string
  windowsHide: boolean
  stdio: ['ignore', 'pipe', 'pipe']
} {
  return {
    cwd: YT_DLP_TMP_DIR,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }
}

initYtDlpCookiesFromEnv()

/** Recovery: cliente pediu YouTube (ou excluiu SC) → ignora trava temporária. */
function shouldBypassYoutubeBotLock(opts?: {
  preferSource?: 'youtube' | 'soundcloud'
  excludeSource?: 'youtube' | 'soundcloud'
}): boolean {
  return (
    opts?.excludeSource === 'soundcloud' || opts?.preferSource === 'youtube'
  )
}

/** Pula candidatos YouTube só se a trava estiver ativa e NÃO for recovery. */
function shouldSkipYoutubeDueToBotLock(opts?: {
  preferSource?: 'youtube' | 'soundcloud'
  excludeSource?: 'youtube' | 'soundcloud'
  /** false = ranked sem SoundCloud válido → nunca pular YouTube. */
  hasSoundCloudCandidate?: boolean
}): boolean {
  if (!isYoutubeBotBlocked()) return false
  if (shouldBypassYoutubeBotLock(opts)) return false
  // Sem candidatos SC na lista ranqueada: ignora youtubeBotBlockedUntil
  if (opts?.hasSoundCloudCandidate === false) return false
  return true
}

/**
 * Com a trava anti-bot ativa: remove YouTube restante da fila (a partir de `fromIndex`)
 * e enfileira os melhores SoundCloud do ranked que ainda não estão nela.
 */
function applyBotLockToAttemptQueue(
  attempts: ResolvedStream[],
  fromIndex: number,
  ranked: ResolvedStream[],
  opts: {
    preferSource?: 'youtube' | 'soundcloud'
    excludeSource?: 'youtube' | 'soundcloud'
    hasSoundCloudCandidate?: boolean
  },
  limit = 4,
): void {
  if (!shouldSkipYoutubeDueToBotLock(opts)) return
  const remaining = attempts
    .slice(fromIndex)
    .filter((item) => item.source !== 'youtube')
  const queuedKeys = new Set(attempts.map(normalizeStreamCandidateKey))
  const extraSoundCloud = dedupeResolvedStreams(ranked)
    .filter(
      (item) =>
        item.source === 'soundcloud' &&
        !queuedKeys.has(normalizeStreamCandidateKey(item)),
    )
    .slice(0, Math.max(0, limit - remaining.length))
  attempts.splice(
    fromIndex,
    attempts.length - fromIndex,
    ...remaining,
    ...extraSoundCloud,
  )
}

/** Remove da fila (a partir de `fromIndex`) os YouTube restantes — inclusive em recovery. */
function dropRemainingYoutubeAttempts(
  attempts: ResolvedStream[],
  fromIndex: number,
): void {
  const remaining = attempts
    .slice(fromIndex)
    .filter((item) => item.source !== 'youtube')
  attempts.splice(fromIndex, attempts.length - fromIndex, ...remaining)
}

/** Args YouTube para yt-dlp: player_client + cookies opcionais (ver ytDlpCookieArgs). */
function ytDlpYoutubeExtraArgs(): string[] {
  return [
    '--extractor-args',
    'youtube:player_client=default,-android_sdkless',
    ...ytDlpCookieArgs(),
  ]
}
const SC_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
}

/** Preferir resolução panorâmica do banner SoundCloud. */
function upgradeSoundCloudVisual(url: string): string {
  return url
    .replace(/-t\d+x\d+\./, '-t2000x500.')
    .replace(/-original\./, '-t2000x500.')
}

/**
 * Limpa visual_url do SoundCloud: https limpo, sem escapes/aspas,
 * e null quando for placeholder/padrão/inválido.
 */
function sanitizeBannerUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null

  let url = raw.trim().replace(/^["']+|["']+$/g, '')

  if (url.includes('\\')) {
    url = unescapeJsonString(url)
  }

  url = url
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .trim()
    .replace(/^["']+|["']+$/g, '')

  if (/^http:\/\//i.test(url)) {
    url = url.replace(/^http:/i, 'https:')
  }

  if (!/^https:\/\//i.test(url)) return null

  // Residuos de escape/aspas → inválido
  if (url.includes('\\') || url.includes('"') || url.includes("'")) {
    return null
  }

  // Placeholders / banners padrão do SoundCloud → null
  if (
    /default_avatar|default_visual|placeholder|transparent|null|undefined/i.test(
      url,
    )
  ) {
    return null
  }

  return upgradeSoundCloudVisual(url)
}

function extractVisualUrl(html: string): string | null {
  const patterns = [
    /"visual_url"\s*:\s*"(https:\\\/\\\/[^"]+|https:\/\/[^"]+)"/i,
    /"visual_url"\s*:\s*"(https?:[^"]+)"/i,
    /visual_url\\?":\\?"(https?:[^"\\]+)/i,
    /"visual_url"\s*:\s*"(https?:(?:\\u002F|\\\/|\/)[^"]+)"/i,
  ]

  for (const pattern of patterns) {
    const match = html.match(pattern)
    if (match?.[1]) {
      const cleaned = sanitizeBannerUrl(match[1])
      if (cleaned) return cleaned
    }
  }

  // Meta og:image em páginas de perfil (às vezes é o banner)
  const ogMatch = html.match(
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
  )
  if (ogMatch?.[1]?.includes('sndcdn.com') && ogMatch[1].includes('visual')) {
    return sanitizeBannerUrl(ogMatch[1])
  }

  return null
}

function extractFirstUserPermalink(html: string): string | null {
  const patterns = [
    /"permalink_url"\s*:\s*"(https:\\\/\\\/soundcloud\.com\\\/[^"\\]+|https:\/\/soundcloud\.com\/[^"]+)"/i,
    /href="(https:\/\/soundcloud\.com\/[a-zA-Z0-9_-]+)"/i,
  ]

  for (const pattern of patterns) {
    const match = html.match(pattern)
    if (match?.[1]) {
      const url = match[1].replace(/\\\//g, '/')
      // Ignorar rotas de sistema do SoundCloud
      if (
        !/soundcloud\.com\/(search|discover|upload|pages|settings|you|charts|genres|signin|login)/i.test(
          url,
        )
      ) {
        return url.split('?')[0]
      }
    }
  }

  return null
}

function unescapeJsonString(value: string): string {
  return value
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\//g, '/')
    .replace(/\\\\/g, '\\')
}

function extractJsonNumber(html: string, field: string): number | null {
  const match = html.match(new RegExp(`"${field}"\\s*:\\s*(\\d+)`, 'i'))
  if (!match?.[1]) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

function extractJsonString(html: string, field: string): string | null {
  const match = html.match(
    new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, 'i'),
  )
  if (!match?.[1]) return null
  const value = unescapeJsonString(match[1]).trim()
  return value.length > 0 ? value : null
}

function formatArtistLocation(
  city: string | null,
  countryCode: string | null,
): string | null {
  const cityLabel = city?.trim() || null
  let countryLabel: string | null = null

  if (countryCode?.trim()) {
    try {
      const regionNames = new Intl.DisplayNames(['pt'], { type: 'region' })
      countryLabel = regionNames.of(countryCode.trim().toUpperCase()) ?? countryCode.trim()
    } catch {
      countryLabel = countryCode.trim()
    }
  }

  if (cityLabel && countryLabel) return `${cityLabel}, ${countryLabel}`
  return cityLabel || countryLabel || null
}

type ArtistMetaPayload = {
  bannerUrl: string | null
  followersCount: number
  trackCount: number
  location: string | null
  description: string | null
  permalinkUrl: string | null
}

const EMPTY_ARTIST_META: ArtistMetaPayload = {
  bannerUrl: null,
  followersCount: 0,
  trackCount: 0,
  location: null,
  description: null,
  permalinkUrl: null,
}

/** Extrai metadados públicos do HTML hidratado do SoundCloud. */
function extractArtistMetaFromHtml(
  html: string,
  permalinkHint: string | null = null,
): ArtistMetaPayload {
  const bannerUrl = extractVisualUrl(html)
  const followersCount = extractJsonNumber(html, 'followers_count') ?? 0
  const trackCount = extractJsonNumber(html, 'track_count') ?? 0
  const city = extractJsonString(html, 'city')
  const countryCode = extractJsonString(html, 'country_code')
  const description = extractJsonString(html, 'description')
  const permalinkUrl =
    extractJsonString(html, 'permalink_url') ||
    permalinkHint ||
    extractFirstUserPermalink(html)

  return {
    bannerUrl,
    followersCount,
    trackCount,
    location: formatArtistLocation(city, countryCode),
    description,
    permalinkUrl:
      permalinkUrl && permalinkUrl.includes('soundcloud.com')
        ? permalinkUrl.split('?')[0]
        : permalinkHint,
  }
}

type SoundCloudApiUser = {
  id?: number
  username?: string
  permalink_url?: string
  avatar_url?: string | null
  followers_count?: number
  track_count?: number
  city?: string | null
  country_code?: string | null
  description?: string | null
  visuals?: {
    visuals?: Array<{ visual_url?: string | null } | null> | null
  } | null
}

type SoundCloudApiTrack = {
  id?: number
  title?: string
  duration?: number
  artwork_url?: string | null
  permalink_url?: string | null
  user?: {
    id?: number
    username?: string
    avatar_url?: string | null
  } | null
}

type ArtistTrackPayload = {
  id: string
  name: string
  artistName: string
  durationMs: number
  artworkUrl: string | null
  permalinkUrl: string | null
}

let cachedClientId: string | null = null
let cachedClientIdAt = 0
const CLIENT_ID_TTL_MS = 1000 * 60 * 60 * 6

async function fetchHtml(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { headers: SC_HEADERS })
    if (!response.ok) return null
    return await response.text()
  } catch {
    return null
  }
}

/** Obtém client_id público embutido nos assets JS do SoundCloud (com cache). */
async function getSoundCloudClientId(): Promise<string | null> {
  if (cachedClientId && Date.now() - cachedClientIdAt < CLIENT_ID_TTL_MS) {
    return cachedClientId
  }

  try {
    const homeHtml = await fetchHtml('https://soundcloud.com')
    if (!homeHtml) return cachedClientId

    const scriptUrls = [
      ...homeHtml.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
    ].map((m) => m[1])

    for (const scriptUrl of scriptUrls.slice(0, 12)) {
      const js = await fetchHtml(scriptUrl)
      if (!js) continue
      const match = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{16,})"/)
      if (match?.[1]) {
        cachedClientId = match[1]
        cachedClientIdAt = Date.now()
        return cachedClientId
      }
    }
  } catch (error) {
    console.error('Erro ao obter client_id SoundCloud:', error)
  }

  return cachedClientId
}

function mapApiUserToMeta(user: SoundCloudApiUser): ArtistMetaPayload {
  const visual =
    user.visuals?.visuals?.find((v) => v?.visual_url)?.visual_url ?? null

  return {
    bannerUrl: sanitizeBannerUrl(visual),
    followersCount: user.followers_count ?? 0,
    trackCount: user.track_count ?? 0,
    location: formatArtistLocation(user.city ?? null, user.country_code ?? null),
    description: user.description?.trim() || null,
    permalinkUrl: user.permalink_url?.split('?')[0] ?? null,
  }
}

/** Preferência pelo utilizador cujo username/permalink mais se aproxima do nome. */
function pickBestUser(
  users: SoundCloudApiUser[],
  name: string,
): SoundCloudApiUser | null {
  if (users.length === 0) return null
  const normalized = name.trim().toLowerCase()
  const exact = users.find(
    (u) =>
      u.username?.toLowerCase() === normalized ||
      u.permalink_url?.split('/').pop()?.toLowerCase() ===
        normalized.replace(/\s+/g, '-'),
  )
  if (exact) return exact
  return [...users].sort(
    (a, b) => (b.followers_count ?? 0) - (a.followers_count ?? 0),
  )[0]
}

function slugifyArtistName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

async function resolveArtistMetaViaApi(
  name: string,
): Promise<ArtistMetaPayload | null> {
  const clientId = await getSoundCloudClientId()
  if (!clientId) return null

  const url = `https://api-v2.soundcloud.com/search/users?q=${encodeURIComponent(name.trim())}&client_id=${clientId}&limit=5&app_locale=pt`
  const response = await fetch(url, { headers: SC_HEADERS })
  if (!response.ok) return null

  const data = (await response.json()) as {
    collection?: SoundCloudApiUser[] | null
  }
  const best = pickBestUser(data.collection ?? [], name)
  return best ? mapApiUserToMeta(best) : null
}

async function resolveArtistMetaViaSlug(
  name: string,
): Promise<ArtistMetaPayload | null> {
  const slug = slugifyArtistName(name)
  if (!slug) return null

  const permalink = `https://soundcloud.com/${slug}`
  const profileHtml = await fetchHtml(permalink)
  if (!profileHtml) return null

  const meta = extractArtistMetaFromHtml(profileHtml, permalink)
  if (!meta.followersCount && !meta.trackCount && !meta.bannerUrl) return null
  return meta
}

async function resolveArtistMetaViaSearchHtml(
  name: string,
): Promise<ArtistMetaPayload | null> {
  const query = encodeURIComponent(name.trim())
  const searchHtml = await fetchHtml(
    `https://soundcloud.com/search/people?q=${query}`,
  )
  if (!searchHtml) return null

  const permalink = extractFirstUserPermalink(searchHtml)
  const searchBanner = extractVisualUrl(searchHtml)

  if (!permalink) {
    return searchBanner
      ? { ...EMPTY_ARTIST_META, bannerUrl: searchBanner }
      : null
  }

  const profileHtml = await fetchHtml(permalink)
  if (!profileHtml) {
    return {
      ...EMPTY_ARTIST_META,
      bannerUrl: searchBanner,
      permalinkUrl: permalink,
    }
  }

  const meta = extractArtistMetaFromHtml(profileHtml, permalink)
  return {
    ...meta,
    bannerUrl: meta.bannerUrl || searchBanner,
    permalinkUrl: meta.permalinkUrl || permalink,
  }
}

async function resolveArtistMeta(name: string): Promise<ArtistMetaPayload> {
  try {
    const viaApi = await resolveArtistMetaViaApi(name)
    if (viaApi && (viaApi.followersCount > 0 || viaApi.permalinkUrl)) {
      return viaApi
    }
  } catch (error) {
    console.error('Falha api-v2 SoundCloud:', error)
  }

  try {
    const viaSlug = await resolveArtistMetaViaSlug(name)
    if (viaSlug) return viaSlug
  } catch (error) {
    console.error('Falha slug SoundCloud:', error)
  }

  try {
    const viaHtml = await resolveArtistMetaViaSearchHtml(name)
    if (viaHtml) return viaHtml
  } catch (error) {
    console.error('Falha HTML SoundCloud:', error)
  }

  return { ...EMPTY_ARTIST_META }
}

type StreamQuality =
  | 'ai'
  | 'low'
  | 'normal'
  | 'medium'
  | 'high'
  | 'ultra'
  | 'hifi'

function parseStreamQuality(value: unknown): StreamQuality {
  const raw =
    typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (
    raw === 'ai' ||
    raw === 'low' ||
    raw === 'normal' ||
    raw === 'medium' ||
    raw === 'high' ||
    raw === 'ultra' ||
    raw === 'hifi'
  ) {
    return raw
  }
  return 'high'
}

/**
 * Formato flexível — evita "Requested format is not available"
 * (sem filtros rígidos de extensão m4a/webm).
 */
const YT_DLP_BROAD_AUDIO_FORMAT = 'bestaudio/best'

/** Preferência de bitrate + fallback amplo (nunca só filtro de extensão). */
function qualityToYtDlpFormat(quality: StreamQuality): string {
  switch (quality) {
    case 'ai':
      return `bestaudio[abr<=64]/worstaudio/${YT_DLP_BROAD_AUDIO_FORMAT}`
    case 'low':
      return `bestaudio[abr<=96]/bestaudio[abr<=128]/${YT_DLP_BROAD_AUDIO_FORMAT}`
    case 'normal':
    case 'medium':
      return `bestaudio[abr<=160]/${YT_DLP_BROAD_AUDIO_FORMAT}`
    case 'hifi':
    case 'ultra':
    case 'high':
    default:
      return YT_DLP_BROAD_AUDIO_FORMAT
  }
}

function guessMimeFromUrl(url: string): string {
  if (/mime=audio%2Fwebm|mime=audio\/webm|\.webm/i.test(url)) {
    return 'audio/webm'
  }
  if (/mime=audio%2Fmp4|mime=audio\/mp4|\.m4a|\.mp4/i.test(url)) {
    return 'audio/mp4'
  }
  if (/\.ogg/i.test(url)) return 'audio/ogg'
  return 'audio/webm'
}

/**
 * CORS obrigatório para <audio crossorigin> + Web Audio API
 * (createMediaElementSource / AnalyserNode). Sem ACAO + CORP=cross-origin
 * o navegador bloqueia o Equalizador.
 */
function setStreamCorsHeaders(res: express.Response) {
  applyMediaCorsHeaders(res)
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Range, Content-Type, Accept, Origin',
  )
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  )
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
}

/* -------------------------------------------------------------------------- */
/*  Stream match: multi-candidato + score (título / artista / duração)         */
/* -------------------------------------------------------------------------- */

type StreamCandidate = {
  id: string
  title: string
  url: string
  duration: number
  channel?: string
  source: 'youtube' | 'soundcloud'
  /** SoundCloud API: false = só HLS (exige transcode); undefined = desconhecido. */
  progressive?: boolean
  /** URL do transcoding progressive (api-v2) — resolve CDN MP3/AAC sem yt-dlp. */
  progressiveUrl?: string
  trackAuthorization?: string
}

type ResolvedStream = {
  videoId: string
  title: string
  url: string
  duration: number
  source: 'youtube' | 'soundcloud'
  score: number
  progressive?: boolean
  progressiveUrl?: string
  trackAuthorization?: string
  /**
   * Fast-path SoundCloud progressive → mode: 'proxy' + CORS para Equalizador.
   * `fallbackVideoId` = melhor youtubei para o cliente cair no iframe se o proxy falhar.
   */
  streamProxy?: boolean
  fallbackVideoId?: string
  /**
   * Fallback anti-bot: yt-dlp bloqueado no servidor → o cliente toca via
   * YouTube IFrame API. `alternatives` = outros videoIds rankeados (embed bloqueado).
   */
  youtubeEmbed?: { alternatives: string[] }
}

type MediaResolveMode = 'audio' | 'video'

type StreamResolveInput = {
  query: string
  title?: string
  artist?: string
  expectedDuration?: number
  mode: MediaResolveMode
  /** Prioriza candidatos desta fonte ao iterar fallbacks. */
  preferSource?: 'youtube' | 'soundcloud'
  /** Exclui fonte já tentada (ex.: recovery após falha SoundCloud HLS). */
  excludeSource?: 'youtube' | 'soundcloud'
  /** Ignora cache de resolução bem-sucedida. */
  bypassCache?: boolean
  /** Força pipe yt-dlp|ffmpeg→mp3 (recovery SC / sem CDN direto). */
  forceTranscode?: boolean
  /** videoIds YouTube com embed bloqueado no cliente (YT.Player 100/101/150). */
  excludeVideoIds?: string[]
}

function isExcludedVideoId(input: StreamResolveInput, videoId: string): boolean {
  return Boolean(input.excludeVideoIds?.includes(videoId))
}

/** Cache stream: máx. 500, TTL 30 min (RAM estável no Render). */
const STREAM_RESOLVE_CACHE_TTL_MS = MEMORY_CACHE_TTL_MS
/** Cache compartilhado /api/stream/resolve → /api/stream (evita re-busca). */
const STREAM_WINNER_CACHE_TTL_MS = MEMORY_CACHE_TTL_MS
/** Score mínimo para considerar candidato "confiável" (adiar HLS só se houver outro). */
const RELIABLE_STREAM_SCORE = 160
/**
 * Fast-path SoundCloud: busca API v2 + youtubei em paralelo; se SC progressivo
 * com score >= isto e duração ok → mode:proxy (EQ); senão youtube-embed.
 */
const SOUNDCLOUD_DIRECT_MIN_SCORE = 180
/** Orçamento total da resolução paralela SC + youtubei (ms). */
const SOUNDCLOUD_FAST_PATH_BUDGET_MS = 3_500
const STREAM_AUDIO_CACHE_PREFIX = 'azuri_stream_audio_'
const streamResolveCache = new LRUCache<string, ResolvedStream>(
  500,
  STREAM_RESOLVE_CACHE_TTL_MS,
)

type StreamWinnerCacheEntry = {
  at: number
  candidate: ResolvedStream
  candidateUrl: string
  source: 'youtube' | 'soundcloud'
  title: string
  isHls: boolean
  /** streamParamsKey de quem decidiu (reuso em bypassCache da mesma requisição). */
  paramsKey: string
}

const streamWinnerCache = new LRUCache<string, StreamWinnerCacheEntry>(
  500,
  STREAM_WINNER_CACHE_TTL_MS,
)

/** Faixa + opções de recovery (sem quality): resolve e proxy da mesma tentativa. */
function streamParamsKey(input: StreamResolveInput): string {
  return [
    streamCacheKey(input),
    input.preferSource ?? '',
    input.excludeSource ?? '',
    input.bypassCache ? 'bypass' : '',
    input.forceTranscode ? 'transcode' : '',
    input.excludeVideoIds?.join(',') ?? '',
  ].join('::')
}

/**
 * bypassCache: o cliente faz resolve e depois /api/stream com os MESMOS params.
 * Vencedor recém-decidido por essa mesma tentativa é reusado (sem re-busca).
 */
const STREAM_WINNER_BYPASS_REUSE_MS = 20 * 1000

function readWinnerFromSameAttempt(
  input: StreamResolveInput,
): StreamWinnerCacheEntry | null {
  const winner = readStreamWinner(input)
  if (!winner || winner.paramsKey !== streamParamsKey(input)) return null
  return Date.now() - winner.at < STREAM_WINNER_BYPASS_REUSE_MS ? winner : null
}

function rememberStreamWinner(
  input: StreamResolveInput,
  candidate: ResolvedStream,
  isHls: boolean,
): void {
  const key = streamCacheKey(input)
  const entry: StreamWinnerCacheEntry = {
    at: Date.now(),
    candidate,
    candidateUrl: candidate.url,
    source: candidate.source,
    title: candidate.title,
    isHls,
    paramsKey: streamParamsKey(input),
  }
  streamWinnerCache.set(key, entry)
  streamResolveCache.set(key, candidate)
}

function readStreamWinner(
  input: StreamResolveInput,
): StreamWinnerCacheEntry | null {
  const key = streamCacheKey(input)
  return streamWinnerCache.get(key)?.value ?? null
}

function clearStreamWinner(input: StreamResolveInput): void {
  const key = streamCacheKey(input)
  streamWinnerCache.delete(key)
  streamResolveCache.delete(key)
}

/** Outro candidato com score >= 160 ainda não falhou (ignora YT se anti-bot, salvo bypass). */
function hasReliableAlternativeCandidate(
  attempts: ResolvedStream[],
  current: ResolvedStream,
  settledKeys?: Set<string>,
  botLockOpts?: {
    preferSource?: 'youtube' | 'soundcloud'
    excludeSource?: 'youtube' | 'soundcloud'
    hasSoundCloudCandidate?: boolean
  },
): boolean {
  const currentKey = normalizeStreamCandidateKey(current)
  const hasSoundCloudCandidate =
    botLockOpts?.hasSoundCloudCandidate ??
    attempts.some((item) => item.source === 'soundcloud')
  return attempts.some((item) => {
    const key = normalizeStreamCandidateKey(item)
    if (key === currentKey) return false
    if (settledKeys?.has(key)) return false
    if (!(item.score >= RELIABLE_STREAM_SCORE)) return false
    if (
      item.source === 'youtube' &&
      shouldSkipYoutubeDueToBotLock({
        ...botLockOpts,
        hasSoundCloudCandidate,
      })
    ) {
      return false
    }
    return true
  })
}

/** SC forte ainda na fila — não aceitar HTTP fraco (<160) no lugar. */
function hasStrongerSoundCloudCandidate(
  attempts: ResolvedStream[],
  current: ResolvedStream,
  settledKeys?: Set<string>,
): boolean {
  return attempts.some((item) => {
    const key = normalizeStreamCandidateKey(item)
    if (settledKeys?.has(key)) return false
    return (
      item.source === 'soundcloud' &&
      item.score >= RELIABLE_STREAM_SCORE &&
      item.score > current.score
    )
  })
}

/**
 * Adiar HLS só se houver alternativa confiável (score>=160) ainda pendente.
 * Match SC forte sem rival → NÃO adiar (pipe imediato).
 * Com ffmpegPath (ffmpeg-static), HLS nunca é rejeitado — só adiado.
 */
function shouldDeferHlsCandidate(
  candidate: ResolvedStream,
  attempts: ResolvedStream[],
  settledKeys?: Set<string>,
  botLockOpts?: {
    preferSource?: 'youtube' | 'soundcloud'
    excludeSource?: 'youtube' | 'soundcloud'
    hasSoundCloudCandidate?: boolean
    forceTranscode?: boolean
  },
): boolean {
  // Recovery forceTranscode: SC deve tocar via pipe agora (não adiar)
  if (botLockOpts?.forceTranscode && candidate.source === 'soundcloud') {
    return false
  }
  return hasReliableAlternativeCandidate(
    attempts,
    candidate,
    settledKeys,
    botLockOpts,
  )
}

/**
 * Contexto indesejado no mode=audio — NÃO inclui MV / official video / live
 * (VTubers/J-Pop usam 【MV】; "live" quebrava "hololive").
 * Instrumental/karaoke → NON_VOCAL_STREAM_TERMS (-1000).
 */
const AUDIO_CONTEXT_PENALTY_TERMS = [
  'cover',
  'remix',
  'slowed',
  'reverb',
  'nightcore',
  'sped up',
  'speed up',
  'reaction',
  'gameplay',
  'bass boosted',
  'bassboost',
  '8d',
  'mashup',
  'bootleg',
  'full album',
  'full mixtape',
  'tracklist',
  'compilation',
  'cypher',
] as const

/**
 * Remove hífens (negação no YouTube) e pontuação isolada no título
 * (ex.: "get back !" → "get back") antes de montar a query.
 */
function sanitizeYtSearchText(value: string): string {
  return value
    .replace(/[【】\[\]()（）]/g, ' ')
    .replace(/(^|\s)-+/g, ' ')
    .replace(/-+/g, ' ')
    // Tokens só de pontuação: "get back !" / "song ?"
    .replace(/(^|\s)[!?！？~〜～.。…]+(?=\s|$)/g, ' ')
    // Pontuação solta no fim do título: "get back!"
    .replace(/[!?！？~〜～.。…]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Título base para a query secundária: corta sufixos longos após " - "
 * (ex.: "Song - kusozako Rish Remix") e remove !, ?, ~ e blocos entre colchetes.
 */
function relaxStreamTitle(title: string): string {
  let base = title.trim()
  const dash = base.match(/\s[-–—]\s/)
  if (dash?.index && dash.index > 0) {
    const head = base.slice(0, dash.index).trim()
    const tail = base.slice(dash.index + dash[0].length).trim()
    if (head && (tail.split(/\s+/).length >= 2 || tail.length >= 10)) {
      base = head
    }
  }
  return base
    .replace(/[[【][^\]】]*[\]】]/g, ' ')
    .replace(/[!?！？~〜～[\]【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const EMBEDDED_TITLE_VERSION_RE =
  /\b(remix|mix|edit|version|ver|cover|live|ao\s*vivo|instrumental|karaoke|acoustic|ac[uú]stico|remaster(?:ed)?|bootleg|flip|vip|extended|radio|sped(?:\s*up)?|speed(?:\s*up)?|slowed|nightcore|reverb|feat|ft|prod|official\s*audio)\b/i

/** Segunda parte após " - " é só sufixo de versão (não é nome de faixa/artista). */
function isTitleVersionSuffixPart(part: string): boolean {
  const trimmed = part.trim()
  if (!trimmed) return false
  if (EMBEDDED_TITLE_VERSION_RE.test(trimmed)) return true
  // Ex.: "Ao Vivo", "Official Audio", "Speed Up" como parte inteira
  return /^(ao\s*vivo|live|remix|acoustic|ac[uú]stico|extended|slowed|sped\s*up|speed\s*up|official\s*audio)(\s*[([].*[)\]])?$/i.test(
    trimmed,
  )
}

/**
 * Upload SoundCloud de terceiro: title "ArtistaReal - Faixa" com uploader em
 * `artist` (ex.: "Usada Pekora - Peko Rap" / "Kusozako"). Separa o artista
 * embutido e o põe como principal; o uploader segue como crédito secundário.
 * Não divide quando a 2ª parte é sufixo de versão ("OLHA A MORAL - Ao Vivo").
 */
function withEmbeddedArtistFromTitle(
  input: StreamResolveInput,
): StreamResolveInput {
  const rawTitle = (input.title ?? '').trim()
  const match = rawTitle.match(/^(.+?)\s+[-–—]\s+(.+)$/)
  if (!match) return input
  const embeddedArtist = match[1].trim()
  const trackTitle = match[2].trim()
  const uploader = (input.artist ?? '').trim()
  if (
    !embeddedArtist ||
    !trackTitle ||
    embeddedArtist.length > 60 ||
    embeddedArtist.split(/\s+/).length > 5 ||
    isTitleVersionSuffixPart(trackTitle)
  ) {
    return input
  }
  if (uploader) {
    const a = uploader.toLowerCase()
    const b = embeddedArtist.toLowerCase()
    if (
      a === b ||
      a.includes(b) ||
      b.includes(a) ||
      isArtistMatch(uploader, embeddedArtist) ||
      trackTitle.toLowerCase().includes(a)
    ) {
      return input
    }
  }
  console.log(
    `[stream] Título "${rawTitle}" → artista alternativo "${embeddedArtist}" + faixa "${trackTitle}" (uploader "${uploader || 'n/a'}")`,
  )
  const artist = uploader ? `${embeddedArtist}, ${uploader}` : embeddedArtist
  return {
    ...input,
    title: trackTitle,
    artist,
    query: `${embeddedArtist} ${trackTitle}`,
  }
}

/**
 * Divide colaboradores (vírgula, &, feat.) → artista principal + grupo/último
 * (ex.: "... FUWAMOCO, hololive -Advent-" → primary=Shiori Novella, group=hololive Advent).
 */
function parseStreamArtistParts(rawArtist: string): {
  primary: string
  groupOrLast: string
  parts: string[]
} {
  const parts = rawArtist
    .split(/\s*(?:,|&| feat\.?| ft\.?| featuring)\s+/i)
    .map((part) => part.trim())
    .filter(Boolean)
  const cleaned = parts.map((part) => sanitizeYtSearchText(part)).filter(Boolean)
  const primary = cleaned[0] ?? ''
  const groupOrLast =
    cleaned.length > 1 ? cleaned[cleaned.length - 1] : primary
  return { primary, groupOrLast, parts: cleaned }
}

/**
 * Frase do título como tokens consecutivos (palavras inteiras).
 * Evita "ain"⊂"AinNunNice" — só casa "it ain nun" em "... it ain nun ...".
 */
function titlePhraseAsWholeWords(
  expectedTitle: string,
  candidateTitle: string,
): boolean {
  const needle = streamTitleTokens(expectedTitle)
  if (needle.length === 0) return false
  const haystack = streamTitleTokens(candidateTitle)
  if (needle.length > haystack.length) return false
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let ok = true
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  return false
}

/** Título da faixa aparece completo no título do vídeo (palavras inteiras). */
function titleFullyPresentInCandidate(
  expectedTitle: string,
  candidateTitle: string,
): boolean {
  const expected = normalizeStreamText(expectedTitle)
  if (!expected || expected.length < 2) return false
  if (titlePhraseAsWholeWords(expectedTitle, candidateTitle)) return true
  return titleKeywordsPresent(expectedTitle, candidateTitle, 1)
}

/** react / reacts / reacting / reaction / reagindo no título ou canal. */
const REACTION_STREAM_RE =
  /\b(reacts?|reacting|reaction|reagindo)\b/i

function textHasReactionMarker(value: string): boolean {
  if (!value?.trim()) return false
  return REACTION_STREAM_RE.test(value)
}

/**
 * Tolerância estrita de duração (soft: false):
 * ±25s, ou ±15% em faixas longas (quando 15% > 25s).
 */
function strictDurationToleranceSec(expectedDuration: number): number {
  if (!(expectedDuration > 0)) return 25
  return Math.max(25, expectedDuration * 0.15)
}

function durationWithinStrictTolerance(
  candidateDuration: number,
  expectedDuration: number,
): boolean {
  if (!(expectedDuration > 0) || !(candidateDuration > 0)) return true
  const diff = Math.abs(candidateDuration - expectedDuration)
  return diff <= strictDurationToleranceSec(expectedDuration)
}

function durationWithinSeconds(
  candidateDuration: number,
  expectedDuration: number,
  toleranceSec: number,
): boolean {
  if (
    isEstimatedExpectedDuration(expectedDuration) ||
    expectedDuration <= 0 ||
    !Number.isFinite(candidateDuration) ||
    candidateDuration <= 0
  ) {
    return false
  }
  return Math.abs(candidateDuration - expectedDuration) <= toleranceSec
}

/**
 * Versões sem voz cantada — bloqueio / penalidade máxima (-1000),
 * salvo se o título original da faixa também pedir instrumental/karaoke.
 */
const NON_VOCAL_STREAM_TERMS = [
  'instrumental',
  'off vocal',
  'off-vocal',
  'offvocal',
  'karaoke',
  'karaokê',
  'inst.',
  'no vocals',
  'no vocal',
  'backing track',
  'bgm',
] as const

function normalizeForNonVocalMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
}

function textHasNonVocalMarker(value: string): boolean {
  if (!value?.trim()) return false
  const normalized = normalizeForNonVocalMatch(value)
  return NON_VOCAL_STREAM_TERMS.some((term) =>
    normalized.includes(normalizeForNonVocalMatch(term)),
  )
}

/**
 * Termos de versão alternativa usados na busca/pontuação.
 * Inclui non-vocal + nightcore/slowed/cover (AUDIO_CONTEXT).
 */
const REQUESTED_VERSION_SEARCH_TERMS = [
  ...NON_VOCAL_STREAM_TERMS,
  'nightcore',
  'slowed',
  'cover',
  'sped up',
  'speed up',
] as const

function extractRequestedVersionTerms(title: string): string[] {
  if (!title?.trim()) return []
  const normalized = normalizeForNonVocalMatch(title)
  const found: string[] = []
  for (const term of REQUESTED_VERSION_SEARCH_TERMS) {
    const needle = normalizeForNonVocalMatch(term)
    if (needle && normalized.includes(needle)) {
      found.push(term)
    }
  }
  return found
}

/**
 * -1000 se título/canal tiver marcador non-vocal cuja MESMA palavra
 * NÃO aparece no título original pedido (faixa cantada ≠ karaoke).
 * Se a faixa pedida já for karaoke/instrumental, permite o match.
 */
function nonVocalStreamPenalty(
  candidateTitle: string,
  candidateChannel: string | undefined,
  expectedTitle: string,
): number {
  const haystack = normalizeForNonVocalMatch(
    `${candidateTitle} ${candidateChannel ?? ''}`,
  )
  const expected = normalizeForNonVocalMatch(expectedTitle ?? '')
  for (const term of NON_VOCAL_STREAM_TERMS) {
    const needle = normalizeForNonVocalMatch(term)
    if (!needle) continue
    if (haystack.includes(needle) && !expected.includes(needle)) {
      return -1000
    }
  }
  return 0
}

/** Bônus quando candidato e título pedido compartilham o mesmo marcador de versão. */
function requestedVersionMatchBonus(
  candidateTitle: string,
  expectedTitle: string,
): number {
  const requested = extractRequestedVersionTerms(expectedTitle)
  if (requested.length === 0) return 0
  const candidate = normalizeForNonVocalMatch(candidateTitle)
  let hits = 0
  for (const term of requested) {
    const needle = normalizeForNonVocalMatch(term)
    if (needle && candidate.includes(needle)) hits += 1
  }
  if (hits === 0) return -40
  return 55 + hits * 15
}

/**
 * Bônus para versões oficiais cantadas (áudio/MV/lyric + Topic/canal oficial).
 * Topic com sufixo instrumental não recebe bônus.
 */
function sungOfficialBonus(
  candidateTitle: string,
  candidateChannel: string | undefined,
  expectedArtist: string,
): number {
  const titleLower = candidateTitle.toLowerCase()
  const channel = candidateChannel ?? ''
  let bonus = 0

  if (/official\s*audio|\bprovided to youtube\b/.test(titleLower)) {
    bonus += 45
  }
  if (
    /official\s*(mv|music\s*video)|\bofficial\s*video\b|lyric\s*video|official\s*lyric/.test(
      titleLower,
    )
  ) {
    bonus += 30
  }

  const topic = isTopicChannel(channel)
  const nonVocal = textHasNonVocalMarker(`${candidateTitle} ${channel}`)
  if (topic && !nonVocal) {
    bonus += 40
  }

  if (
    expectedArtist &&
    channel &&
    !topic &&
    isArtistMatch(expectedArtist, channel) &&
    !nonVocal
  ) {
    bonus += 25
  }

  return bonus
}

function normalizeStreamText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(
      /\b(official\s*(audio|video|music\s*video|lyric\s*video)?|lyrics?|audio|visuali[sz]er|topic|hd|4k|mv|prod\.?|produced by|prod by|feat\.?|ft\.?|featuring|w\/|with)\b/gi,
      ' ',
    )
    .replace(/[([{][^)\]}]*[)\]}]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Sufixo de canal/arquivo: "suwako archive" → "suwako". */
const ARTIST_CATALOG_SUFFIX_RE =
  /\s*(?:-\s*)?(archive|records|official|topic|tema)\s*$/i

function stripArtistCatalogSuffix(artist: string): string {
  const trimmed = artist.trim()
  if (!trimmed) return ''
  const stripped = trimmed.replace(ARTIST_CATALOG_SUFFIX_RE, '').trim()
  return stripped || trimmed
}

/** Bases de busca: nome completo + sem sufixo archive/records/official/topic. */
function artistSearchBases(artist: string): string[] {
  const trimmed = artist.trim()
  if (!trimmed) return []
  const bases = [trimmed]
  const stripped = stripArtistCatalogSuffix(trimmed)
  if (stripped && stripped.toLowerCase() !== trimmed.toLowerCase()) {
    bases.push(stripped)
  }
  return bases
}

/** Identidade de artista/canal: remove Topic/VEVO/Official/Archive, acentos e pontuação. */
function normalizeArtistIdentity(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s*-\s*(topic|tema|archive|records|official)\s*$/i, '')
    .replace(/\b(vevo|official|topic|tema|archive|records)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Canal === artista ou "Artista - Topic" (após normalização). */
function channelExactArtistMatch(
  channel: string | undefined,
  artist: string,
): boolean {
  if (!channel?.trim() || !artist?.trim()) return false
  const channelRaw = channel.trim()
  const artistRaw = artist.trim()
  if (
    channelRaw === artistRaw ||
    channelRaw === `${artistRaw} - Topic` ||
    channelRaw === `${artistRaw} - Tema`
  ) {
    return true
  }
  const ch = normalizeArtistIdentity(channelRaw)
  const art = normalizeArtistIdentity(artistRaw)
  return Boolean(ch && art && ch === art)
}

/** Algum artista creditado aparece no título ou no canal/uploader. */
function anyCreditedArtistInCandidate(
  expectedArtist: string,
  candidateTitle: string,
  candidateChannel: string | undefined,
): boolean {
  const parts = parseStreamArtistParts(expectedArtist)
  const artists =
    parts.parts.length > 0
      ? parts.parts
      : expectedArtist.trim()
        ? [expectedArtist.trim()]
        : []
  for (const artist of artists) {
    if (!artist) continue
    if (isArtistMatch(artist, candidateTitle)) return true
    if (candidateChannel && isArtistMatch(artist, candidateChannel)) return true
    if (channelExactArtistMatch(candidateChannel, artist)) return true
  }
  return false
}

function streamTitleTokens(value: string): string[] {
  return normalizeStreamText(value)
    .split(/\s+/)
    .filter((token) => token.length >= 2)
}

function looksPortugueseText(...parts: string[]): boolean {
  return parts.some((part) => /[áàâãäéèêëíìîïóòôõöúùûüçñ]/i.test(part))
}

function isTopicChannel(channel?: string): boolean {
  if (!channel?.trim()) return false
  return /\s-\s(Topic|Tema)\s*$/i.test(channel.trim())
}

function isVevoChannel(channel?: string): boolean {
  if (!channel?.trim()) return false
  return /vevo/i.test(channel)
}

/** -150 se remix/cover/nightcore/etc. e o título da faixa não pede isso. */
function audioContextPenalty(
  candidateTitle: string,
  expectedTitle: string,
): number {
  const candidate = normalizeForNonVocalMatch(candidateTitle)
  const expected = normalizeForNonVocalMatch(expectedTitle)
  for (const phrase of AUDIO_CONTEXT_PENALTY_TERMS) {
    const needle = normalizeForNonVocalMatch(phrase)
    if (!needle) continue
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Boundary evita "live"⊂"hololive" e falsos positivos em substrings
    const matched = new RegExp(
      `(?:^|[^\\p{L}\\p{N}])${escaped}(?:[^\\p{L}\\p{N}]|$)`,
      'u',
    ).test(candidate)
    if (matched && !expected.includes(needle)) {
      return -150
    }
  }
  return 0
}

function titleKeywordsPresent(
  expectedTitle: string,
  candidateTitle: string,
  ratio = 0.7,
): boolean {
  const expectedTokens = streamTitleTokens(expectedTitle)
  if (expectedTokens.length === 0) return true
  // Só tokens inteiros — NUNCA substring ("ain" ⊄ "ainnunnice")
  const candidateSet = new Set(streamTitleTokens(candidateTitle))
  const significant = expectedTokens.filter(
    (token) => token.length >= 3 || expectedTokens.length <= 2,
  )
  if (significant.length === 0) return true
  const hits = significant.filter((token) => candidateSet.has(token))
  return hits.length >= Math.ceil(significant.length * ratio)
}

/**
 * Duração padrão/placeholder (ex.: 120s do cliente) ou ausente:
 * não usar como filtro rígido de diferença em segundos.
 */
function isEstimatedExpectedDuration(expectedDuration: number): boolean {
  return (
    !Number.isFinite(expectedDuration) ||
    expectedDuration <= 0 ||
    expectedDuration === 120
  )
}

/** Artista com escrita japonesa / cirílica / hangul / etc. (não só latino). */
function hasNonLatinScript(value: string): boolean {
  return /[^\u0000-\u024F\u1E00-\u1EFF\s\d\p{P}\p{S}]/u.test(value.trim())
}

/**
 * Aceita repost/archive/prod. de terceiros quando artista + título
 * aparecem no título completo (ignora case, pontuação e tags ()/[]).
 */
function artistAndTitleAppearInFullTitle(
  expectedArtist: string,
  expectedTitle: string,
  candidateTitle: string,
): boolean {
  const artist = expectedArtist.trim()
  const title = expectedTitle.trim()
  if (!artist || !title || !candidateTitle.trim()) return false

  const artistOk =
    isArtistMatch(artist, candidateTitle) ||
    titleKeywordsPresent(artist, candidateTitle, 1)
  const titleOk = titleKeywordsPresent(title, candidateTitle, 0.55)
  return artistOk && titleOk
}

type StreamScoreResult = {
  score: number
  discardReason?: string
}

/**
 * Pontua candidato YouTube/SoundCloud para mode=audio (áudio oficial).
 * soft=true: relaxa título/contexto (prod., repost); reação e duração
 * (±25s / ±15%) continuam soft:false e descartam antes do score.
 */
function evaluateStreamCandidate(
  candidate: StreamCandidate,
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
  soft = false,
): StreamScoreResult {
  if (!candidate.title?.trim() || !candidate.url) {
    return {
      score: Number.NEGATIVE_INFINITY,
      discardReason: 'sem título ou URL',
    }
  }

  // Reações: soft:false — descarte antes de pontuar (salvo se a faixa pedir reaction)
  if (!textHasReactionMarker(expectedTitle)) {
    const reactionHaystack = `${candidate.title} ${candidate.channel ?? ''}`
    if (textHasReactionMarker(reactionHaystack)) {
      return {
        score: Number.NEGATIVE_INFINITY,
        discardReason:
          'vídeo de reação bloqueado (soft:false — react/reaction/reagindo)',
      }
    }
  }

  // Duração estrita: soft:false — ±25s (ou ±15% em faixas longas) para TODOS
  if (
    expectedDuration > 0 &&
    !isEstimatedExpectedDuration(expectedDuration) &&
    candidate.duration > 0 &&
    !durationWithinStrictTolerance(candidate.duration, expectedDuration)
  ) {
    const diff = Math.abs(candidate.duration - expectedDuration)
    const tol = strictDurationToleranceSec(expectedDuration)
    return {
      score: Number.NEGATIVE_INFINITY,
      discardReason: `duração estrita fora (±${Math.round(tol)}s / ±15%): cand=${candidate.duration}s expected=${expectedDuration}s diff=${diff}s`,
    }
  }

  // Falso positivo: sem artista no título/canal E título sem frase exata (tokens)
  // — descarte soft:false ANTES de bônus de duração / Official Audio
  if (expectedTitle.trim() || expectedArtist.trim()) {
    const artistPresent = expectedArtist.trim()
      ? anyCreditedArtistInCandidate(
          expectedArtist,
          candidate.title,
          candidate.channel,
        )
      : false
    const titlePhraseOk = expectedTitle.trim()
      ? titlePhraseAsWholeWords(expectedTitle, candidate.title)
      : false
    if (!artistPresent && !titlePhraseOk) {
      return {
        score: Number.NEGATIVE_INFINITY,
        discardReason:
          'artista ausente no título/canal e título sem frase exata (palavras inteiras)',
      }
    }
  }

  const identityInTitle = artistAndTitleAppearInFullTitle(
    expectedArtist,
    expectedTitle,
    candidate.title,
  )

  // Similaridade de TÍTULO separada do artista: se o título completo aparece
  // e a duração está em ±12s, não descartar por co-artistas ausentes / título fraco.
  const titleComplete = expectedTitle
    ? titleFullyPresentInCandidate(expectedTitle, candidate.title)
    : false
  const durationClose12 = durationWithinSeconds(
    candidate.duration,
    expectedDuration,
    12,
  )
  const titleDurationRescue = titleComplete && durationClose12

  // Match cedo de uploader/canal (SoundCloud FlandreXO, Topic, etc.)
  // para não descartar SC só porque o título omite o artista.
  const earlyArtistParts = parseStreamArtistParts(expectedArtist)
  const earlyPrimary = earlyArtistParts.primary || expectedArtist
  const earlyChannelMatch =
    Boolean(earlyPrimary) &&
    Boolean(candidate.channel) &&
    (isArtistMatch(earlyPrimary, candidate.channel as string) ||
      (earlyArtistParts.groupOrLast
        ? isArtistMatch(earlyArtistParts.groupOrLast, candidate.channel as string)
        : false) ||
      (isTopicChannel(candidate.channel) &&
        isArtistMatch(
          earlyPrimary,
          (candidate.channel as string).replace(/\s-\s(Topic|Tema)\s*$/i, ''),
        )))
  const uploaderTitleRescue =
    earlyChannelMatch &&
    Boolean(expectedTitle) &&
    titleKeywordsPresent(expectedTitle, candidate.title, 0.4)

  if (expectedTitle) {
    if (soft) {
      const sim = tokenSimilarity(expectedTitle, candidate.title)
      const looseOk = titleKeywordsPresent(expectedTitle, candidate.title, 0.4)
      if (
        !looseOk &&
        sim < 0.35 &&
        !identityInTitle &&
        !titleDurationRescue &&
        !uploaderTitleRescue
      ) {
        return {
          score: Number.NEGATIVE_INFINITY,
          discardReason: `título fraco (sim=${sim.toFixed(2)})`,
        }
      }
    } else if (
      !titleKeywordsPresent(expectedTitle, candidate.title) &&
      !identityInTitle &&
      !titleDurationRescue &&
      !uploaderTitleRescue
    ) {
      return {
        score: Number.NEGATIVE_INFINITY,
        discardReason: 'título sem keywords da faixa',
      }
    }
  }

  // Instrumental / off-vocal / karaoke: bloqueio duro (-1000) salvo pedido explícito
  const nonVocalPenalty = nonVocalStreamPenalty(
    candidate.title,
    candidate.channel,
    expectedTitle,
  )
  if (nonVocalPenalty <= -1000) {
    return {
      score: Number.NEGATIVE_INFINITY,
      discardReason:
        'versão instrumental/off-vocal/karaoke bloqueada (faixa pedida é cantada)',
    }
  }

  const penalty = expectedTitle
    ? audioContextPenalty(candidate.title, expectedTitle)
    : 0
  // Descarte duro se remix/cover/etc. e o match de título for fraco
  // (MV / Official Video NÃO entram mais nesta penalidade)
  // Se o título pedido JÁ contém cover/nightcore/slowed, a penalty é 0.
  if (
    penalty <= -150 &&
    expectedTitle &&
    !identityInTitle &&
    !titleDurationRescue
  ) {
    const sim = tokenSimilarity(expectedTitle, candidate.title)
    const minSim = soft ? 0.35 : 0.55
    if (sim < minSim) {
      return {
        score: Number.NEGATIVE_INFINITY,
        discardReason: `contexto indesejado (clipe/remix) + título fraco (sim=${sim.toFixed(2)})`,
      }
    }
  }

  let score = 0
  if (penalty !== 0) score += soft ? penalty * 0.55 : penalty
  if (expectedTitle) {
    score += requestedVersionMatchBonus(candidate.title, expectedTitle)
  }
  // Oficial cantada só rende bônus quando a faixa pedida NÃO é non-vocal
  if (!textHasNonVocalMarker(expectedTitle)) {
    score += sungOfficialBonus(
      candidate.title,
      candidate.channel,
      expectedArtist,
    )
  }

  // Score de título isolado (não mistura com string longa de co-artistas)
  if (expectedTitle) {
    const titleSim = titleComplete
      ? Math.max(0.85, tokenSimilarity(expectedTitle, candidate.title))
      : tokenSimilarity(expectedTitle, candidate.title)
    score += titleSim * 40
    if (titleDurationRescue) score += 35
  }

  const artistParts = parseStreamArtistParts(expectedArtist)
  const primaryArtist = artistParts.primary || expectedArtist
  const creditedArtists =
    artistParts.parts.length > 0
      ? artistParts.parts
      : primaryArtist
        ? [primaryArtist]
        : []
  const inTitle = creditedArtists.some(
    (artist) =>
      Boolean(artist) && isArtistMatch(artist, candidate.title),
  )
  const topicChannelArtist =
    primaryArtist && candidate.channel && isTopicChannel(candidate.channel)
      ? isArtistMatch(
          primaryArtist,
          candidate.channel.replace(/\s-\s(Topic|Tema)\s*$/i, ''),
        )
      : false
  const inChannel =
    Boolean(candidate.channel) &&
    (creditedArtists.some((artist) =>
      isArtistMatch(artist, candidate.channel as string),
    ) ||
      topicChannelArtist ||
      channelExactArtistMatch(candidate.channel, primaryArtist))
  // Canal/uploader = artista: título pode omitir o nome (ex.: "Ghost Hunta Prod. X")
  const titleOkWithChannelArtist =
    Boolean(inChannel) &&
    Boolean(expectedTitle) &&
    titleKeywordsPresent(expectedTitle, candidate.title, soft ? 0.4 : 0.55)
  // Artista: prioridade (+80) / penalidade (-40) — sem descarte absoluto
  // quando título + duração (±25s) coincidem (contas coletivas SC/YT).
  const artistMatched =
    Boolean(expectedArtist) &&
    (anyCreditedArtistInCandidate(
      expectedArtist,
      candidate.title,
      candidate.channel,
    ) ||
      identityInTitle)

  if (expectedArtist) {
    const titleMatched =
      Boolean(expectedTitle) &&
      (titleKeywordsPresent(expectedTitle, candidate.title, soft ? 0.4 : 0.55) ||
        titleComplete ||
        identityInTitle ||
        titleOkWithChannelArtist)
    const durationMatched =
      expectedDuration > 0 &&
      candidate.duration > 0 &&
      durationWithinSeconds(candidate.duration, expectedDuration, 25)

    if (artistMatched) {
      // Prioridade alta quando o artista também aparece
      score += 80
      if (inTitle && inChannel) score += 10
      else if (inChannel && titleOkWithChannelArtist) score += 6
    } else if (titleMatched && durationMatched) {
      // Título+duração ok, canal/uploader diferente — não descarta.
      // Títulos longos exatos (3+ palavras) no SoundCloud: penalidade suave
      // para uploads completos em canais secundários não caírem abaixo do minScore.
      const expectedWords = streamTitleTokens(expectedTitle)
      const candidateWordSet = new Set(streamTitleTokens(candidate.title))
      const longExactTitle =
        candidate.source === 'soundcloud' &&
        expectedWords.length >= 3 &&
        expectedWords.every((word) => candidateWordSet.has(word)) &&
        durationWithinSeconds(candidate.duration, expectedDuration, 20)
      score -= longExactTitle ? 15 : 50
    } else if (titleMatched) {
      // Título ok sem duração conhecida/próxima — penalidade leve
      score -= 40
    } else {
      // Sem keywords de título: já teria sido descartado acima;
      // defesa extra se soft/uploader rescue passou sem artista.
      score -= 40
    }
  }

  const titleLower = candidate.title.toLowerCase()
  const hasOfficialAudio =
    /official\s*audio/.test(titleLower) ||
    /\bprovided to youtube\b/.test(titleLower)
  const hasAudioMarker =
    hasOfficialAudio ||
    /(?:^|[\s\-–—(])audio(?:$|[\s\-–—)])/.test(titleLower) ||
    /\baudio only\b/.test(titleLower) ||
    /\bprod\.?\b/i.test(titleLower)
  const topic = isTopicChannel(candidate.channel)
  const vevo = isVevoChannel(candidate.channel)
  const hasMvMarker =
    /【\s*mv\s*】|\bofficial\s*(mv|music\s*video|video)\b|\bmv\b/i.test(
      titleLower,
    )

  // +100: Topic / VEVO / canal do artista com Official Audio; MV oficial também conta
  if (topic || (vevo && hasAudioMarker) || (inChannel && hasAudioMarker)) {
    score += 100
  } else if (hasOfficialAudio) {
    score += 55
  } else if (hasMvMarker && (inChannel || inTitle || titleDurationRescue)) {
    score += 40
  } else if (hasAudioMarker) {
    score += 30
  } else if (
    identityInTitle &&
    /\b(archive|reupload|repost|prod\.?)\b/i.test(
      `${candidate.title} ${candidate.channel ?? ''}`,
    )
  ) {
    score += soft ? 18 : 10
  }

  const estimatedDuration = isEstimatedExpectedDuration(expectedDuration)
  if (estimatedDuration) {
    // Placeholder (120s) / desconhecida: janela ampla de faixa musical
    const candDur = candidate.duration > 0 ? candidate.duration : 0
    if (candDur <= 0) {
      score += 2
    } else if (candDur >= 45 && candDur <= 420) {
      score += 10
    } else {
      return {
        score: Number.NEGATIVE_INFINITY,
        discardReason: `duração fora da janela 45–420s (cand=${candDur}s, expected estimada=${expectedDuration || 'n/a'})`,
      }
    }
  } else if (expectedDuration > 0) {
    const candDur = candidate.duration > 0 ? candidate.duration : 0
    if (candDur <= 0) {
      score -= soft ? 4 : 8
    } else {
      // Fora da tolerância estrita já foi descartado acima (soft:false).
      // Aqui só pontua proximidade (±25s / ±15%).
      const diff = Math.abs(candDur - expectedDuration)
      const tol = strictDurationToleranceSec(expectedDuration)
      if (diff <= 6) score += 45
      else if (diff <= 10) score += 20
      else if (diff <= 15) score += 6
      else if (diff <= tol) score -= 30
    }
  }

  if (estimatedDuration && candidate.duration > 0) {
    if (candidate.duration > 60 * 12) score -= 30
    else if (candidate.duration <= 60 * 8) score += 4
  }

  if (candidate.source === 'soundcloud') score += soft ? 6 : 2

  return { score }
}

function streamCacheKey(input: StreamResolveInput): string {
  const artistParts = parseStreamArtistParts(input.artist ?? '')
  const artistNorm = normalizeArtistIdentity(
    artistParts.primary || input.artist || '',
  )
  const titleNorm = normalizeStreamText(input.title ?? input.query)
  const duration =
    input.expectedDuration && input.expectedDuration > 0
      ? Math.round(input.expectedDuration)
      : 0
  const mode = input.mode === 'video' ? 'video' : 'audio'
  // Inclui artista normalizado para evitar colisão entre faixas homônimas
  return `${STREAM_AUDIO_CACHE_PREFIX}${mode}::${artistNorm}::${titleNorm}::${duration}`
}

function parseExpectedDuration(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

function parseMediaResolveMode(value: unknown): MediaResolveMode {
  if (typeof value === 'string' && value.trim().toLowerCase() === 'video') {
    return 'video'
  }
  return 'audio'
}

function parsePreferSource(
  value: unknown,
): 'youtube' | 'soundcloud' | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'youtube' || normalized === 'soundcloud') return normalized
  return undefined
}

function parseExcludeSource(
  value: unknown,
): 'youtube' | 'soundcloud' | undefined {
  return parsePreferSource(value)
}

function parseBypassCache(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

const MAX_EXCLUDED_VIDEO_IDS = 20

/** `excludeVideoIds=a,b,c` (ou repetido) → videoIds YouTube válidos, sem duplicatas. */
function parseExcludeVideoIds(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : [value]
  const ids = raw
    .filter((item): item is string => typeof item === 'string')
    .flatMap((item) => item.split(','))
    .map((item) => item.trim())
    .filter((item) => /^[A-Za-z0-9_-]{11}$/.test(item))
  return [...new Set(ids)].slice(0, MAX_EXCLUDED_VIDEO_IDS)
}

function readStreamQueryInput(req: express.Request): StreamResolveInput | null {
  const title = sanitizeSearchText(req.query.title)
  const artist = sanitizeSearchText(req.query.artist)
  const query =
    sanitizeSearchText(req.query.query) ||
    sanitizeSearchText([artist, title].filter(Boolean).join(' - '))

  if (!query) return null

  const preferSource = parsePreferSource(req.query.preferSource)
  const excludeSource = parseExcludeSource(req.query.excludeSource)
  // Evita preferir uma fonte que o cliente pediu para excluir
  const safePrefer =
    preferSource && preferSource === excludeSource ? undefined : preferSource

  const forceTranscode = parseBypassCache(req.query.forceTranscode)
  const excludeVideoIds = parseExcludeVideoIds(req.query.excludeVideoIds)
  return {
    query,
    title: title || undefined,
    artist: artist || undefined,
    expectedDuration: parseExpectedDuration(req.query.duration),
    mode: parseMediaResolveMode(req.query.mode),
    preferSource: safePrefer,
    excludeSource,
    // forceTranscode implica revalidar (sem winner cache CDN/progressivo)
    bypassCache: forceTranscode || parseBypassCache(req.query.bypassCache),
    forceTranscode,
    ...(excludeVideoIds.length > 0 ? { excludeVideoIds } : {}),
  }
}

/** Normaliza ID/URL para deduplicar candidatos (evita testar o mesmo SC 4x). */
function normalizeStreamCandidateKey(candidate: {
  videoId?: string
  url?: string
  source: string
}): string {
  const id = candidate.videoId?.trim().toLowerCase()
  if (id) return `${candidate.source}:${id}`
  const raw = candidate.url?.trim() || ''
  try {
    const parsed = new URL(raw)
    parsed.hash = ''
    parsed.search = ''
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase()
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase()
    return `${candidate.source}:${host}${path}`
  } catch {
    return `${candidate.source}:${raw.toLowerCase()}`
  }
}

function dedupeResolvedStreams(ranked: ResolvedStream[]): ResolvedStream[] {
  const seen = new Set<string>()
  const out: ResolvedStream[] = []
  for (const item of ranked) {
    const key = normalizeStreamCandidateKey(item)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * Dedupa + reordena os N melhores.
 * - Anti-bot YouTube ativo: SoundCloud antes
 *   (salvo excludeSource=soundcloud ou preferSource=youtube)
 * - preferSource explícito: essa fonte primeiro
 * - senão: YouTube (HTTP progressivo) antes de SoundCloud (muitas vezes só HLS)
 * HLS pipe continua sendo adiado no loop de resolve/proxy.
 */
function orderStreamAttempts(
  ranked: ResolvedStream[],
  preferSource?: 'youtube' | 'soundcloud',
  limit = 4,
  excludeSource?: 'youtube' | 'soundcloud',
): ResolvedStream[] {
  const deduped = dedupeResolvedStreams(ranked).filter((item) =>
    excludeSource ? item.source !== excludeSource : true,
  )
  const top = deduped.slice(0, Math.max(1, limit))

  // Bloqueio anti-bot: só SoundCloud (melhores do ranked) — NÃO aplica em recovery YouTube
  if (
    shouldSkipYoutubeDueToBotLock({ preferSource, excludeSource })
  ) {
    const soundCloudOnly = deduped
      .filter((item) => item.source === 'soundcloud')
      .slice(0, Math.max(1, limit))
    if (soundCloudOnly.length > 0) return soundCloudOnly
  }

  if (preferSource === 'soundcloud' || preferSource === 'youtube') {
    return [
      ...top.filter((item) => item.source === preferSource),
      ...top.filter((item) => item.source !== preferSource),
    ]
  }
  // Default: HTTP direto YouTube antes de SoundCloud HLS
  return [
    ...top.filter((item) => item.source === 'youtube'),
    ...top.filter((item) => item.source !== 'youtube'),
  ]
}

type YoutubeSearchResult = {
  candidates: StreamCandidate[]
  failed: boolean
}

/** play-dl desativado no fluxo de busca (browseId quebrado) — use youtubei. */
async function searchYoutubeCandidates(
  _searchQuery: string,
  _options?: { allowDuringBotLock?: boolean },
): Promise<YoutubeSearchResult> {
  return { candidates: [], failed: true }
}

/** Timeout curto do POST youtubei/v1/search (WEB → ANDROID fallback). */
const YOUTUBE_HTTP_FALLBACK_TIMEOUT_MS = 4_000
/** Única chamada yt-dlp flat-playlist quando youtubei zera. */
const YTDLP_LIGHT_SEARCH_TIMEOUT_MS = 4_500
/** Score mínimo para aceitar candidato youtubei → youtube-embed imediato. */
const LIGHT_MIN_ACCEPT_SCORE = 80

const YOUTUBE_INNERTUBE_SEARCH_URL =
  'https://www.youtube.com/youtubei/v1/search?prettyPrint=false'

type YoutubeInnertubeClient = {
  clientName: string
  clientVersion: string
  hl: string
  gl: string
  androidSdkVersion?: number
}

const YOUTUBE_INNERTUBE_ANDROID: YoutubeInnertubeClient = {
  clientName: 'ANDROID',
  clientVersion: '19.45.38',
  androidSdkVersion: 34,
  hl: 'en',
  gl: 'US',
}

const YOUTUBE_INNERTUBE_WEB: YoutubeInnertubeClient = {
  clientName: 'WEB',
  clientVersion: '2.20241126.01.00',
  hl: 'en',
  gl: 'US',
}

function parseClockDuration(text: string | undefined): number {
  if (!text) return 0
  const parts = text.trim().split(':').map((part) => Number(part))
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return 0
  return parts.reduce((total, n) => total * 60 + n, 0)
}

type YoutubeVideoRenderer = {
  videoId?: string
  title?: { runs?: Array<{ text?: string }>; simpleText?: string }
  lengthText?: { simpleText?: string }
  ownerText?: { runs?: Array<{ text?: string }> }
  shortBylineText?: { runs?: Array<{ text?: string }> }
}

function readRendererTitle(item: YoutubeVideoRenderer): string {
  return (
    item.title?.runs?.map((run) => run.text ?? '').join('').trim() ||
    item.title?.runs?.[0]?.text?.trim() ||
    item.title?.simpleText?.trim() ||
    ''
  )
}

function readRendererChannel(item: YoutubeVideoRenderer): string | undefined {
  return (
    item.ownerText?.runs?.[0]?.text?.trim() ||
    item.shortBylineText?.runs?.[0]?.text?.trim() ||
    undefined
  )
}

function collectVideoRenderers(
  node: unknown,
  out: YoutubeVideoRenderer[],
  limit: number,
): void {
  if (out.length >= limit || !node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectVideoRenderers(item, out, limit)
    return
  }
  const record = node as Record<string, unknown>
  const video = record.videoRenderer as YoutubeVideoRenderer | undefined
  if (video?.videoId) {
    out.push(video)
    if (out.length >= limit) return
  }
  const compact = record.compactVideoRenderer as YoutubeVideoRenderer | undefined
  if (compact?.videoId) {
    out.push(compact)
    if (out.length >= limit) return
  }
  for (const value of Object.values(record)) {
    collectVideoRenderers(value, out, limit)
    if (out.length >= limit) return
  }
}

function mapVideoRenderersToCandidates(
  renderers: YoutubeVideoRenderer[],
): StreamCandidate[] {
  const seen = new Set<string>()
  const out: StreamCandidate[] = []
  for (const item of renderers) {
    if (!item.videoId || !YOUTUBE_EMBED_ID_RE.test(item.videoId)) continue
    if (seen.has(item.videoId)) continue
    seen.add(item.videoId)
    out.push({
      id: item.videoId,
      title: readRendererTitle(item),
      url: `https://www.youtube.com/watch?v=${item.videoId}`,
      duration: parseClockDuration(item.lengthText?.simpleText),
      channel: readRendererChannel(item),
      source: 'youtube' as const,
    })
  }
  return out
}

async function postYoutubeInnertubeSearch(
  searchQuery: string,
  client: YoutubeInnertubeClient,
  limit: number,
  timeoutMs: number,
  logTag = 'stream.youtubei',
): Promise<{ status: number; candidates: StreamCandidate[] }> {
  const trimmed = searchQuery.trim()
  if (!trimmed) return { status: 0, candidates: [] }
  try {
    const res = await fetch(YOUTUBE_INNERTUBE_SEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': SC_HEADERS['User-Agent'],
        Accept: 'application/json',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      body: JSON.stringify({
        context: { client: { ...client } },
        query: trimmed,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      console.log(
        `[${logTag}] status=${res.status} count=0 query="${trimmed}"`,
      )
      return { status: res.status, candidates: [] }
    }
    const json = (await res.json()) as unknown
    const renderers: YoutubeVideoRenderer[] = []
    collectVideoRenderers(json, renderers, limit)
    const candidates = mapVideoRenderersToCandidates(renderers)
    console.log(
      `[${logTag}] status=${res.status} count=${candidates.length} query="${trimmed}"`,
    )
    return { status: res.status, candidates }
  } catch (error) {
    const name = (error as { name?: string })?.name
    if (name === 'TimeoutError' || name === 'AbortError') {
      console.log(
        `[${logTag}] status=0 count=0 query="${trimmed}" (timeout)`,
      )
    } else {
      console.warn(
        `[${logTag}] status=0 count=0 query="${trimmed}":`,
        error instanceof Error ? error.message : error,
      )
    }
    return { status: 0, candidates: [] }
  }
}

/**
 * Busca YouTube via InnerTube POST /youtubei/v1/search (sem play-dl / yt-dlp).
 * WEB primeiro (status 200 estável); se 0 vídeos, ANDROID como fallback.
 */
async function searchYoutubeWebLight(
  searchQuery: string,
  limit = 8,
  timeoutMs = YOUTUBE_HTTP_FALLBACK_TIMEOUT_MS,
  logTag = 'stream.youtubei',
): Promise<StreamCandidate[]> {
  const trimmed = searchQuery.trim()
  if (!trimmed) return []
  const web = await postYoutubeInnertubeSearch(
    trimmed,
    YOUTUBE_INNERTUBE_WEB,
    limit,
    timeoutMs,
    logTag,
  )
  if (web.candidates.length > 0) return web.candidates
  const android = await postYoutubeInnertubeSearch(
    trimmed,
    YOUTUBE_INNERTUBE_ANDROID,
    limit,
    timeoutMs,
    logTag,
  )
  return android.candidates
}

/**
 * Candidato youtubei compatível → youtube-embed imediato.
 * Aceita score >= 80, ou o melhor artista/título quando duration esperada = 0.
 */
function pickYoutubeiEmbedCandidate(
  candidates: StreamCandidate[],
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
): ResolvedStream | null {
  const youtubeOnly = candidates.filter((c) => c.source === 'youtube')
  if (youtubeOnly.length === 0) return null

  let ranked = rankStreamCandidates(
    youtubeOnly,
    expectedTitle,
    expectedArtist,
    expectedDuration,
    false,
  )
  if (ranked.length === 0) {
    ranked = rankStreamCandidates(
      youtubeOnly,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      true,
    )
  }
  const best = ranked.find(
    (item) =>
      item.source === 'youtube' && YOUTUBE_EMBED_ID_RE.test(item.videoId),
  )
  if (!best) return null

  const durationUnknown = !expectedDuration || expectedDuration <= 0
  if (best.score >= LIGHT_MIN_ACCEPT_SCORE || durationUnknown) {
    return buildYoutubeEmbedFallback(ranked)
  }
  return null
}

/** Resolve com fallback após `ms` — nunca rejeita. */
function withBudget<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const budget = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
  })
  return Promise.race([promise.catch(() => fallback), budget]).finally(() =>
    clearTimeout(timer),
  )
}

/**
 * Timeout rígido: encerra a espera após `ms` (a Promise interna pode continuar,
 * mas o caller e o mapa inFlight não ficam presos).
 */
function withHardTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => T,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  let timedOut = false
  const budget = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve(onTimeout())
    }, ms)
  })
  // Engole rejeição tardia após timeout (evita unhandledRejection)
  const guarded = promise.catch((error) => {
    if (timedOut) return onTimeout()
    throw error
  })
  return Promise.race([guarded, budget]).finally(() => clearTimeout(timer))
}

/** Teto global de /api/stream/resolve (evita inFlight preso 60–70s). */
const STREAM_RESOLVE_HARD_TIMEOUT_MS = 12_000
/**
 * Sem stream direto até aqui, mas com YouTube já ranqueado na requisição →
 * devolve youtube-embed em vez de esperar o 404 do timeout de 12s.
 */
const STREAM_RESOLVE_EMBED_FALLBACK_MS = 8_000
/**
 * bypassCache=1 não invalida resolução fresca (evita re-spawn yt-dlp no anti-bot).
 */
const BYPASS_CACHE_RESPECT_FRESH_MS = 10 * 60 * 1000
/** Teto global de /api/video (busca de videoclipe). */
const VIDEO_RESOLVE_HARD_TIMEOUT_MS = 8_000

/**
 * Busca leve de metadados via yt-dlp (--flat-playlist / ytsearch / scsearch).
 * NÃO passa pelo semáforo de tarefas pesadas: load-shed vale só para
 * download/extração de áudio e ffmpeg (mediaPipeLimiter).
 * Timeout curto: mata o filho para não estourar o hard timeout de 12s.
 */
function searchYtDlpCandidates(
  searchQuery: string,
  source: 'youtube' | 'soundcloud',
  limit = 5,
  timeoutMs = YTDLP_LIGHT_SEARCH_TIMEOUT_MS,
): Promise<StreamCandidate[]> {
  const trimmed = searchQuery.trim()
  if (!trimmed) return Promise.resolve([])
  return searchYtDlpCandidatesHeavy(trimmed, source, limit, timeoutMs)
}

function searchYtDlpCandidatesHeavy(
  trimmed: string,
  source: 'youtube' | 'soundcloud',
  limit: number,
  timeoutMs = YTDLP_LIGHT_SEARCH_TIMEOUT_MS,
): Promise<StreamCandidate[]> {
  const safeLimit = Math.max(1, Math.min(Math.round(limit) || 5, 20))
  const prefix =
    source === 'soundcloud' ? `scsearch${safeLimit}` : `ytsearch${safeLimit}`

  return new Promise((resolve) => {
    const args = [
      '-m',
      'yt_dlp',
      '--flat-playlist',
      '--dump-json',
      '--no-warnings',
      ...ytDlpIsolationArgs(),
      ...(source === 'youtube' ? ytDlpYoutubeExtraArgs() : []),
      `${prefix}:${trimmed}`,
    ]

    const child = spawn('python', args, ytDlpSpawnOptions())
    let settled = false
    let timedOut = false
    let stdout = ''
    let stderr = ''

    const finish = (results: StreamCandidate[]) => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      resolve(results)
    }

    const killTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            try {
              child.kill('SIGKILL')
            } catch {
              // processo já encerrado
            }
            console.warn(
              `[stream] yt-dlp ${prefix} timeout ${timeoutMs}ms → "${trimmed}"`,
            )
            finish([])
          }, timeoutMs)
        : undefined

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      console.warn(
        `[stream] yt-dlp ${prefix} spawn falhou para "${trimmed}":`,
        error,
      )
      finish([])
    })
    child.on('close', (code) => {
      if (timedOut) {
        finish([])
        return
      }
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)

      if (lines.length === 0) {
        if (code !== 0) {
          console.warn(
            `[stream] yt-dlp ${prefix} vazio para "${trimmed}" (code=${code}): ${stderr.trim().slice(0, 200)}`,
          )
        }
        finish([])
        return
      }

      const results: StreamCandidate[] = []
      for (const line of lines) {
        try {
          const item = JSON.parse(line) as {
            id?: string | number
            title?: string
            duration?: number
            uploader?: string
            channel?: string
            creator?: string
            webpage_url?: string
            url?: string
            original_url?: string
          }
          const rawId = item.id != null ? String(item.id) : ''
          if (!rawId && !item.webpage_url && !item.url) continue

          const duration =
            typeof item.duration === 'number' && item.duration > 0
              ? Math.round(item.duration)
              : 0
          const channel = item.uploader || item.channel || item.creator

          if (source === 'soundcloud') {
            const url =
              item.webpage_url || item.url || item.original_url || ''
            if (!url) continue
            results.push({
              id: `sc-${rawId || url}`,
              title: item.title ?? '',
              url,
              duration,
              channel,
              source: 'soundcloud',
            })
          } else {
            const url =
              item.webpage_url ||
              (rawId ? `https://www.youtube.com/watch?v=${rawId}` : '') ||
              item.url ||
              ''
            if (!rawId && !url) continue
            results.push({
              id: rawId || url,
              title: item.title ?? '',
              url,
              duration,
              channel,
              source: 'youtube',
            })
          }
        } catch {
          // linha JSON inválida — ignora
        }
      }

      finish(results)
    })
  })
}

/** Descarta preview (SNIP), DRM/BLOCK e faixas não streamáveis antes do yt-dlp. */
function isPlayableSoundCloudTrack(track: {
  title?: string
  permalink_url?: string
  duration?: number
  policy?: string
  streamable?: boolean
  media?: { transcodings?: unknown[] }
}): boolean {
  if (!track.permalink_url || !track.title) return false
  if (track.streamable === false) return false

  const policy = String(track.policy ?? '').toUpperCase()
  if (policy === 'SNIP' || policy === 'BLOCK' || policy === 'DRM') {
    return false
  }

  if (/\b(preview|snippet|drm)\b/i.test(track.title)) return false

  // SNIP/preview costuma vir com ~30s mesmo quando policy falta
  if (
    typeof track.duration === 'number' &&
    track.duration > 0 &&
    track.duration <= 35_000 &&
    (!track.media?.transcodings || track.media.transcodings.length === 0)
  ) {
    return false
  }

  return true
}

async function searchSoundCloudCandidates(
  searchQuery: string,
): Promise<StreamCandidate[]> {
  try {
    const clientId = await getSoundCloudClientId()
    if (!clientId) return []
    const apiUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(searchQuery)}&client_id=${clientId}&limit=5&app_locale=en`
    const res = await fetch(apiUrl, { headers: SC_HEADERS })
    if (!res.ok) return []
    const data = (await res.json()) as {
      collection?: Array<{
        id?: number
        title?: string
        duration?: number
        permalink_url?: string
        policy?: string
        streamable?: boolean
        track_authorization?: string
        media?: {
          transcodings?: Array<{
            url?: string
            format?: { protocol?: string; mime_type?: string }
          }>
        }
        user?: { username?: string }
      }> | null
    }
    return (data.collection ?? [])
      .filter((track) => isPlayableSoundCloudTrack(track))
      .map((track) => {
        const transcodings = track.media?.transcodings ?? []
        const progressiveTc = transcodings.find((t) => {
          if (t?.format?.protocol !== 'progressive' || !t.url) return false
          const mime = String(t.format?.mime_type ?? '').toLowerCase()
          // Prefer MP3/AAC; aceita progressive sem mime conhecido
          return (
            !mime ||
            mime.includes('mpeg') ||
            mime.includes('mp3') ||
            mime.includes('aac') ||
            mime.includes('mp4') ||
            mime.includes('m4a')
          )
        })
        return {
          id: `sc-${track.id ?? track.permalink_url}`,
          title: track.title ?? '',
          url: track.permalink_url as string,
          duration:
            typeof track.duration === 'number' && track.duration > 0
              ? Math.round(track.duration / 1000)
              : 0,
          channel: track.user?.username,
          source: 'soundcloud' as const,
          progressive:
            transcodings.length > 0 ? Boolean(progressiveTc) : undefined,
          ...(progressiveTc?.url
            ? { progressiveUrl: progressiveTc.url }
            : {}),
          ...(track.track_authorization
            ? { trackAuthorization: track.track_authorization }
            : {}),
        }
      })
  } catch (error) {
    console.warn(`[stream] SoundCloud search falhou para "${searchQuery}":`, error)
    return []
  }
}

/**
 * Melhor SoundCloud progressivo com score alto + duração na tolerância.
 * Exige progressive===true (API listou MP3/AAC HTTP).
 */
function pickSoundCloudDirectCandidate(
  candidates: StreamCandidate[],
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
): ResolvedStream | null {
  const scOnly = candidates.filter(
    (c) =>
      c.source === 'soundcloud' &&
      c.progressive === true &&
      Boolean(c.progressiveUrl) &&
      !(c.duration > 0 && c.duration <= 35),
  )
  if (scOnly.length === 0) return null

  let ranked = rankStreamCandidates(
    scOnly,
    expectedTitle,
    expectedArtist,
    expectedDuration,
    false,
  )
  if (ranked.length === 0) {
    ranked = rankStreamCandidates(
      scOnly,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      true,
    )
  }

  const best = ranked.find((item) => {
    if (item.score < SOUNDCLOUD_DIRECT_MIN_SCORE) return false
    if (
      expectedDuration > 0 &&
      !isEstimatedExpectedDuration(expectedDuration) &&
      item.duration > 0 &&
      !durationWithinStrictTolerance(item.duration, expectedDuration)
    ) {
      return false
    }
    return true
  })
  if (!best) return null

  const raw = scOnly.find((c) => c.id === best.videoId)
  return {
    ...best,
    progressive: true,
    ...(raw?.progressiveUrl ? { progressiveUrl: raw.progressiveUrl } : {}),
    ...(raw?.trackAuthorization
      ? { trackAuthorization: raw.trackAuthorization }
      : {}),
  }
}

function toResolvedStream(
  candidate: StreamCandidate,
  score: number,
): ResolvedStream {
  return {
    videoId: candidate.id,
    title: candidate.title,
    url: candidate.url,
    duration: candidate.duration,
    source: candidate.source,
    score,
    ...(candidate.progressive !== undefined
      ? { progressive: candidate.progressive }
      : {}),
    ...(candidate.progressiveUrl
      ? { progressiveUrl: candidate.progressiveUrl }
      : {}),
    ...(candidate.trackAuthorization
      ? { trackAuthorization: candidate.trackAuthorization }
      : {}),
  }
}

type StreamDiscardNote = {
  soft: boolean
  title: string
  duration: number
  source: string
  channel: string | null
  reason: string
}

function rankStreamCandidates(
  candidates: StreamCandidate[],
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
  soft = false,
  logDiscards = false,
  discardSink?: StreamDiscardNote[],
): ResolvedStream[] {
  const scored: ResolvedStream[] = []
  const durationKnown = !isEstimatedExpectedDuration(expectedDuration)
  const minScore = soft
    ? durationKnown
      ? 4
      : 0
    : durationKnown
      ? 20
      : 5

  for (const candidate of candidates) {
    const { score, discardReason } = evaluateStreamCandidate(
      candidate,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      soft,
    )
    if (!Number.isFinite(score) || score === Number.NEGATIVE_INFINITY) {
      const note: StreamDiscardNote = {
        soft,
        title: candidate.title,
        duration: candidate.duration,
        source: candidate.source,
        channel: candidate.channel ?? null,
        reason: discardReason ?? 'score inválido',
      }
      discardSink?.push(note)
      if (logDiscards) {
        console.log('[stream.debug]', { event: 'discard', ...note })
      }
      continue
    }
    if (score < minScore) {
      const note: StreamDiscardNote = {
        soft,
        title: candidate.title,
        duration: candidate.duration,
        source: candidate.source,
        channel: candidate.channel ?? null,
        reason: `score ${score.toFixed(1)} < minScore ${minScore}`,
      }
      discardSink?.push(note)
      if (logDiscards) {
        console.log('[stream.debug]', { event: 'discard', ...note })
      }
      continue
    }
    scored.push(toResolvedStream(candidate, score))
  }

  scored.sort((a, b) => b.score - a.score)
  return scored
}

function pickBestStreamCandidate(
  candidates: StreamCandidate[],
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
): ResolvedStream | null {
  const strict = rankStreamCandidates(
    candidates,
    expectedTitle,
    expectedArtist,
    expectedDuration,
    false,
  )
  if (strict[0]) return strict[0]
  return (
    rankStreamCandidates(
      candidates,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      true,
    )[0] ?? null
  )
}

function pushUniqueCandidates(
  target: StreamCandidate[],
  seenIds: Set<string>,
  incoming: StreamCandidate[],
) {
  for (const candidate of incoming) {
    if (seenIds.has(candidate.id)) continue
    seenIds.add(candidate.id)
    target.push(candidate)
  }
}

type CollectedStreamCandidates = {
  primaryQuery: string
  expectedDuration: number
  ranked: ResolvedStream[]
  rawCount: number
  discardReasons: StreamDiscardNote[]
  /** Brutos (antes do ranking) — base do fallback relaxado título + duração. */
  candidates: StreamCandidate[]
}

/** Primeira busca com o título original; se zerar, repete com o título base. */
async function collectStreamCandidates(
  rawInput: StreamResolveInput,
): Promise<CollectedStreamCandidates> {
  const input = withEmbeddedArtistFromTitle(rawInput)
  const first = await collectStreamCandidatesOnce(input)
  // No cooldown a busca leve já tem seu próprio fallback (só título) — resposta < 1s
  if (first.ranked.length > 0 || isYoutubeBotBlocked()) return first

  const originalTitle = (input.title ?? input.query).trim()
  const relaxedTitle = relaxStreamTitle(originalTitle)
  if (
    !relaxedTitle ||
    relaxedTitle.toLowerCase() === originalTitle.toLowerCase()
  ) {
    return first
  }

  const artist = (input.artist ?? '').trim()
  console.log(
    `[stream] Query secundária com título base "${relaxedTitle}" (original "${originalTitle}")`,
  )
  const second = await collectStreamCandidatesOnce({
    ...input,
    title: relaxedTitle,
    query: artist ? `${relaxedTitle} ${artist}` : relaxedTitle,
  })
  return {
    ...second,
    rawCount: first.rawCount + second.rawCount,
    discardReasons: [...first.discardReasons, ...second.discardReasons],
    candidates: [...first.candidates, ...second.candidates],
  }
}

async function collectStreamCandidatesOnce(
  input: StreamResolveInput,
): Promise<CollectedStreamCandidates> {
  // Render sem cookies: anti-bot é inevitável — busca leve desde o 1º tick
  if (isRenderWithoutYoutubeCookies() && !isYoutubeBotBlocked()) {
    markYoutubeBotBlocked('render-sem-cookies')
  }

  const discardReasons: StreamDiscardNote[] = []
  const expectedTitle = (input.title ?? input.query).trim()
  const expectedArtist = (input.artist ?? '').trim()
  const expectedDuration =
    input.expectedDuration && input.expectedDuration > 0
      ? input.expectedDuration
      : 0

  const artistParts = parseStreamArtistParts(expectedArtist)
  const primaryArtist = artistParts.primary
  const requestedVersionTerms = extractRequestedVersionTerms(expectedTitle)
  // cleanLyricsTitle remove (Karaoke)/(Instrumental) — reinsere se a faixa pedir
  let cleanTitle =
    sanitizeYtSearchText(cleanLyricsTitle(expectedTitle) || expectedTitle) ||
    expectedTitle.trim()
  for (const term of requestedVersionTerms) {
    const needle = normalizeForNonVocalMatch(term)
    if (
      needle &&
      !normalizeForNonVocalMatch(cleanTitle).includes(needle)
    ) {
      cleanTitle = `${cleanTitle} ${term}`.trim()
    }
  }

  const primaryQuery =
    primaryArtist && cleanTitle
      ? `${primaryArtist} ${cleanTitle}`
      : cleanTitle || input.query.trim()

  // play-dl desativado (browseId quebrado). Fluxo leve:
  // 1) youtubei WEB→ANDROID + SoundCloud em paralelo
  // 2) yt-dlp ytsearch3 uma única vez só se youtubei zerar (≤4.5s)
  const seenIds = new Set<string>(input.excludeVideoIds ?? [])
  const candidates: StreamCandidate[] = []
  let youtubeiCount = 0
  let soundCloudApiCount = 0
  let ytDlpYoutubeCount = 0
  let earlyEmbed: ResolvedStream | null = null

  const rankAll = (): ResolvedStream[] => {
    let pool = rankStreamCandidates(
      candidates,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      false,
      true,
      discardReasons,
    )
    if (pool.length === 0 && candidates.length > 0) {
      pool = rankStreamCandidates(
        candidates,
        expectedTitle,
        expectedArtist,
        expectedDuration,
        true,
        true,
        discardReasons,
      )
    }
    return pool
  }

  // Paralelo (≤3.5s): SoundCloud API v2 + youtubei WEB — prioridade ao stream direto SC
  const youtubeiPromise = withBudget(
    searchYoutubeWebLight(
      primaryQuery,
      8,
      Math.min(YOUTUBE_HTTP_FALLBACK_TIMEOUT_MS, SOUNDCLOUD_FAST_PATH_BUDGET_MS),
    ),
    SOUNDCLOUD_FAST_PATH_BUDGET_MS,
    [] as StreamCandidate[],
  )
  const soundCloudPromise =
    input.excludeSource === 'soundcloud'
      ? Promise.resolve([] as StreamCandidate[])
      : withBudget(
          searchSoundCloudCandidates(primaryQuery),
          SOUNDCLOUD_FAST_PATH_BUDGET_MS,
          [] as StreamCandidate[],
        )

  const fastPathStarted = Date.now()
  const [youtubeiBatch, soundCloudBatch] = await Promise.all([
    youtubeiPromise,
    soundCloudPromise,
  ])
  youtubeiCount = youtubeiBatch.length
  soundCloudApiCount = soundCloudBatch.length
  pushUniqueCandidates(candidates, seenIds, youtubeiBatch)
  pushUniqueCandidates(candidates, seenIds, soundCloudBatch)

  earlyEmbed = pickYoutubeiEmbedCandidate(
    youtubeiBatch,
    expectedTitle,
    expectedArtist,
    expectedDuration,
  )
  const fallbackVideoId =
    earlyEmbed && YOUTUBE_EMBED_ID_RE.test(earlyEmbed.videoId)
      ? earlyEmbed.videoId
      : undefined

  // Prioridade: SC progressivo (score≥180, duração ok) → mode:proxy + EQ
  if (input.excludeSource !== 'soundcloud') {
    const scDirect = pickSoundCloudDirectCandidate(
      soundCloudBatch,
      expectedTitle,
      expectedArtist,
      expectedDuration,
    )
    if (scDirect?.progressiveUrl) {
      const remainingMs = Math.max(
        200,
        SOUNDCLOUD_FAST_PATH_BUDGET_MS - (Date.now() - fastPathStarted),
      )
      const cdnUrl = await withBudget(
        resolveSoundCloudProgressiveHttp(
          scDirect.progressiveUrl,
          scDirect.trackAuthorization,
          scDirect.url,
        ),
        remainingMs,
        null,
      )
      if (cdnUrl) {
        const proxyWinner: ResolvedStream = {
          ...scDirect,
          streamProxy: true,
          ...(fallbackVideoId ? { fallbackVideoId } : {}),
        }
        console.log(
          `[stream] SoundCloud progressive score=${proxyWinner.score.toFixed(1)} → mode:proxy "${proxyWinner.title}"` +
            (fallbackVideoId ? ` (fallbackVideoId=${fallbackVideoId})` : ''),
        )
        console.log('[stream.debug]', {
          event: 'soundcloud_direct_proxy',
          query: primaryQuery,
          youtubeiCount,
          soundCloudApiCount,
          score: proxyWinner.score,
          videoId: proxyWinner.videoId,
          fallbackVideoId: fallbackVideoId ?? null,
          budgetMs: SOUNDCLOUD_FAST_PATH_BUDGET_MS,
        })
        return {
          primaryQuery,
          expectedDuration,
          ranked: [
            proxyWinner,
            ...rankAll().filter((r) => r.videoId !== proxyWinner.videoId),
          ],
          rawCount: candidates.length,
          discardReasons,
          candidates,
        }
      }
    }
  }

  // SC ausente / timeout / sem progressive → youtube-embed imediato (como hoje)
  if (earlyEmbed && input.excludeSource !== 'youtube') {
    console.log(
      `[stream] youtubei hit imediato score=${earlyEmbed.score.toFixed(1)} → youtube-embed "${earlyEmbed.title}" (${earlyEmbed.videoId})`,
    )
    console.log('[stream.debug]', {
      event: 'youtubei_early_embed',
      query: primaryQuery,
      youtubeiCount,
      soundCloudApiCount,
      score: earlyEmbed.score,
      videoId: earlyEmbed.videoId,
      soundCloudSkipped:
        soundCloudApiCount === 0
          ? 'empty_or_timeout'
          : 'no_progressive_match',
    })
    return {
      primaryQuery,
      expectedDuration,
      ranked: [earlyEmbed, ...rankAll().filter((r) => r.videoId !== earlyEmbed!.videoId)],
      rawCount: candidates.length,
      discardReasons,
      candidates,
    }
  }

  // youtubei zerou → uma única chamada yt-dlp ytsearch3 (timeout 4.5s)
  if (youtubeiCount === 0 && input.excludeSource !== 'youtube') {
    const ytDlpQuery =
      primaryArtist && cleanTitle
        ? `${primaryArtist} ${cleanTitle}`
        : primaryQuery
    console.log(
      `[stream] youtubei=0 — yt-dlp único ytsearch3:"${ytDlpQuery}" (≤${YTDLP_LIGHT_SEARCH_TIMEOUT_MS}ms)`,
    )
    const ytDlpBatch = await searchYtDlpCandidates(
      ytDlpQuery,
      'youtube',
      3,
      YTDLP_LIGHT_SEARCH_TIMEOUT_MS,
    )
    ytDlpYoutubeCount = ytDlpBatch.length
    pushUniqueCandidates(candidates, seenIds, ytDlpBatch)

    earlyEmbed = pickYoutubeiEmbedCandidate(
      ytDlpBatch,
      expectedTitle,
      expectedArtist,
      expectedDuration,
    )
    if (earlyEmbed) {
      console.log(
        `[stream] yt-dlp flat hit score=${earlyEmbed.score.toFixed(1)} → youtube-embed "${earlyEmbed.title}" (${earlyEmbed.videoId})`,
      )
      return {
        primaryQuery,
        expectedDuration,
        ranked: [
          earlyEmbed,
          ...rankAll().filter((r) => r.videoId !== earlyEmbed!.videoId),
        ],
        rawCount: candidates.length,
        discardReasons,
        candidates,
      }
    }
  }

  // Artista não-latino sem hits: reforço youtubei só pelo título (sem play-dl)
  if (
    candidates.length === 0 &&
    expectedTitle &&
    expectedArtist &&
    hasNonLatinScript(expectedArtist)
  ) {
    console.log(
      `[stream] Fallback título-only (artista não-latino) youtubei → "${expectedTitle}"`,
    )
    const titleOnly = await searchYoutubeWebLight(
      expectedTitle,
      8,
      YOUTUBE_HTTP_FALLBACK_TIMEOUT_MS,
    )
    youtubeiCount += titleOnly.length
    pushUniqueCandidates(candidates, seenIds, titleOnly)
  }

  let ranked = rankAll()

  console.log('[stream.debug]', {
    event: 'light_candidates',
    query: primaryQuery,
    youtubeiCount,
    soundCloudApiCount,
    ytDlpYoutubeCount,
    playDlDisabled: true,
    minScore: LIGHT_MIN_ACCEPT_SCORE,
    uniqueTotal: candidates.length,
    rankedCount: ranked.length,
    top: ranked.slice(0, 5).map((r) => ({
      title: r.title,
      duration: r.duration,
      source: r.source,
      score: Number(r.score.toFixed(1)),
    })),
  })

  return {
    primaryQuery,
    expectedDuration,
    ranked,
    rawCount: candidates.length,
    discardReasons,
    candidates,
  }
}

/**
 * Lock in-flight: requisições simultâneas com a mesma chave (query/title/artist)
 * aguardam a mesma Promise em vez de abrir outro pipe yt-dlp/ffmpeg em paralelo.
 * Sempre liberado no finally — inclusive após timeout rígido de 12s.
 */
const streamResolveInFlight = new Map<
  string,
  { promise: Promise<ResolvedStream | null>; prefetch: boolean }
>()

function streamResolveInFlightKey(
  input: StreamResolveInput,
  quality: StreamQuality,
): string {
  return [
    streamCacheKey(input),
    quality,
    input.preferSource ?? '',
    input.excludeSource ?? '',
    input.bypassCache ? 'bypass' : '',
    input.forceTranscode ? 'transcode' : '',
    input.excludeVideoIds?.join(',') ?? '',
  ].join('::')
}

async function resolveStreamResult(
  input: StreamResolveInput,
  quality: StreamQuality = 'high',
  clientKey = 'resolve',
  prefetch = false,
): Promise<ResolvedStream | null> {
  // /api/stream (proxy) da mesma faixa decidindo: aguarda e reusa o vencedor
  const proxyDecision = streamProxyDecisions.get(streamCacheKey(input))
  if (proxyDecision) {
    console.log(
      `[stream.resolve] aguardando /api/stream (proxy) em andamento → ${streamCacheKey(input).slice(0, 100)}`,
    )
    await waitWithCap(proxyDecision, STREAM_DEDUPE_WAIT_MS)
  }

  const key = streamResolveInFlightKey(input, quality)
  const pending = streamResolveInFlight.get(key)
  if (pending) {
    console.log(`[stream.resolve] reutilizando resolução em andamento → ${key.slice(0, 120)}`)
    const result = await pending.promise
    // Reprodução pegou carona num prefetch (sem aquecimento garantido): aquece agora
    if (!prefetch && pending.prefetch && result) {
      const isHls = readStreamWinner(input)?.isHls ?? result.source === 'soundcloud'
      if (
        isHls &&
        !result.youtubeEmbed &&
        !(shouldSkipSoundCloudTranscode(input) && !isHlsMp3AlreadyWarm(result))
      ) {
        try {
          await prewarmHlsCandidate(result, clientKey)
        } catch (error) {
          console.warn(
            '[stream.resolve] HLS do prefetch não aqueceu — re-resolvendo:',
            error instanceof Error ? error.message : error,
          )
          clearStreamWinner(input)
          return resolveStreamResult(input, quality, clientKey)
        }
      }
    }
    return result
  }

  // Timeout 12s + fallback embed 8s + finally: libera inFlight mesmo se yt-dlp continuar
  const progress: { bestYoutubeEmbed: ResolvedStream | null } = {
    bestYoutubeEmbed: null,
  }
  let promise!: Promise<ResolvedStream | null>
  promise = (async (): Promise<ResolvedStream | null> => {
    try {
      const work = resolveStreamResultUncached(
        input,
        quality,
        clientKey,
        prefetch,
        progress,
      )
      return await withHardTimeout(
        (async (): Promise<ResolvedStream | null> => {
          const softDeadline = new Promise<'soft'>((resolve) => {
            setTimeout(() => resolve('soft'), STREAM_RESOLVE_EMBED_FALLBACK_MS)
          })
          const first = await Promise.race([
            work.then((result) => ({ tag: 'work' as const, result })),
            softDeadline.then(() => ({ tag: 'soft' as const })),
          ])
          if (first.tag === 'work') return first.result

          const embed = progress.bestYoutubeEmbed
          if (embed && input.excludeSource !== 'youtube') {
            console.warn(
              `[stream.resolve] fallback emergência ${STREAM_RESOLVE_EMBED_FALLBACK_MS}ms → youtube-embed "${embed.title}" (${embed.videoId})`,
            )
            // Embed já resolve a requisição — engole erro tardio do yt-dlp
            void work.catch(() => undefined)
            return embed
          }
          // Sem videoId ainda: continua até o hard timeout de 12s
          return await work
        })(),
        STREAM_RESOLVE_HARD_TIMEOUT_MS,
        () => {
          const embed = progress.bestYoutubeEmbed
          if (embed && input.excludeSource !== 'youtube') {
            console.warn(
              `[stream.resolve] timeout global ${STREAM_RESOLVE_HARD_TIMEOUT_MS}ms → youtube-embed "${embed.title}" (${embed.videoId})`,
            )
            void work.catch(() => undefined)
            return embed
          }
          console.warn(
            `[stream.resolve] timeout global ${STREAM_RESOLVE_HARD_TIMEOUT_MS}ms → ${key.slice(0, 120)}`,
          )
          void work.catch(() => undefined)
          return null
        },
      )
    } finally {
      if (streamResolveInFlight.get(key)?.promise === promise) {
        streamResolveInFlight.delete(key)
      }
    }
  })()
  streamResolveInFlight.set(key, { promise, prefetch })
  return promise
}

function rememberBestYoutubeEmbed(
  progress: { bestYoutubeEmbed: ResolvedStream | null } | undefined,
  ranked: ResolvedStream[],
): void {
  if (!progress) return
  const embed = buildYoutubeEmbedFallback(ranked)
  if (
    embed &&
    (!progress.bestYoutubeEmbed ||
      embed.score > progress.bestYoutubeEmbed.score)
  ) {
    progress.bestYoutubeEmbed = embed
  }
}

/** Cache fresco (<10min): bypassCache=1 não deve reexecutar yt-dlp. */
function readFreshStreamCacheDespiteBypass(
  input: StreamResolveInput,
): { candidate: ResolvedStream; ageMs: number; isHls: boolean } | null {
  const cacheKey = streamCacheKey(input)
  const winnerHit = streamWinnerCache.get(cacheKey)
  if (winnerHit && winnerHit.ageMs < BYPASS_CACHE_RESPECT_FRESH_MS) {
    return {
      candidate: winnerHit.value.candidate,
      ageMs: winnerHit.ageMs,
      isHls: winnerHit.value.isHls,
    }
  }
  const resolveHit = streamResolveCache.get(cacheKey)
  if (resolveHit && resolveHit.ageMs < BYPASS_CACHE_RESPECT_FRESH_MS) {
    return {
      candidate: resolveHit.value,
      ageMs: resolveHit.ageMs,
      isHls: resolveHit.value.source === 'soundcloud',
    }
  }
  return null
}

async function resolveStreamResultUncached(
  input: StreamResolveInput,
  quality: StreamQuality,
  clientKey: string,
  prefetch: boolean,
  progress?: { bestYoutubeEmbed: ResolvedStream | null },
): Promise<ResolvedStream | null> {
  const startedAt = Date.now()
  if (isRenderWithoutYoutubeCookies() && !isYoutubeBotBlocked()) {
    markYoutubeBotBlocked('render-sem-cookies')
  }

  const sameAttempt = readWinnerFromSameAttempt(input)
  const freshDespiteBypass =
    input.bypassCache && !sameAttempt
      ? readFreshStreamCacheDespiteBypass(input)
      : null
  if (freshDespiteBypass) {
    console.log(
      `[stream] Ignorando bypassCache=1 — cache válido há ${Math.round(freshDespiteBypass.ageMs / 1000)}s (<10min)`,
    )
  }

  if (input.bypassCache && !sameAttempt && !freshDespiteBypass) {
    clearStreamWinner(input)
  } else {
    const cacheKey = streamCacheKey(input)
    const winner = readStreamWinner(input)
    const cached = winner
      ? winner.candidate
      : (freshDespiteBypass?.candidate ??
        streamResolveCache.get(cacheKey)?.value ??
        null)
    if (cached && isExcludedVideoId(input, cached.videoId)) {
      // Embed bloqueado no cliente: o vencedor em cache não serve mais
      clearStreamWinner(input)
    } else if (cached?.source === 'youtube' && isYoutubeBotBlocked()) {
      // yt-dlp bloqueado: winner YouTube não toca como áudio
      clearStreamWinner(input)
      if (
        !shouldSkipYoutubeDueToBotLock(input) &&
        input.excludeSource !== 'youtube' &&
        YOUTUBE_EMBED_ID_RE.test(cached.videoId)
      ) {
        console.warn(
          `[stream] Fallback youtube-embed (anti-bot, cache) → "${cached.title}" (${cached.videoId})`,
        )
        const embed = { ...cached, youtubeEmbed: { alternatives: [] } }
        rememberBestYoutubeEmbed(progress, [embed])
        return embed
      }
    } else if (cached) {
      const cachedIsHls = winner
        ? winner.isHls
        : (freshDespiteBypass?.isHls ?? cached.source === 'soundcloud')
      if (!cachedIsHls) return cached
      if (shouldSkipSoundCloudTranscode(input) && !isHlsMp3AlreadyWarm(cached)) {
        console.warn(
          `[stream] Anti-bot: winner HLS SoundCloud sem MP3 pronto — sem transcode, re-resolvendo → "${cached.title}"`,
        )
      } else {
        try {
          await prewarmHlsCandidate(cached, clientKey, prefetch)
          return cached
        } catch (error) {
          console.warn(
            `[stream.resolve] HLS em cache não aqueceu — re-resolvendo:`,
            error instanceof Error ? error.message : error,
          )
          clearStreamWinner(input)
        }
      }
    }
  }

  const collected = withoutExcludedVideoIds(
    await collectStreamCandidates(input),
    input,
  )
  const { primaryQuery, expectedDuration, ranked, rawCount, discardReasons } =
    collected
  rememberBestYoutubeEmbed(progress, ranked)
  rememberBestYoutubeEmbed(
    progress,
    rankYoutubeByTitleAndDuration(collected, input),
  )

  // Fast-path SoundCloud progressive (já validado no collect ≤3.5s)
  const proxyHit = ranked.find(
    (item) =>
      item.streamProxy &&
      item.source === 'soundcloud' &&
      item.progressive === true,
  )
  if (proxyHit && input.excludeSource !== 'soundcloud') {
    rememberStreamWinner(input, proxyHit, false)
    streamResolveCache.set(streamCacheKey(input), proxyHit)
    console.log(
      `[stream] mode:proxy imediato score=${proxyHit.score.toFixed(1)} → "${proxyHit.title}"` +
        (proxyHit.fallbackVideoId
          ? ` (fallbackVideoId=${proxyHit.fallbackVideoId})`
          : ''),
    )
    return proxyHit
  }

  // youtubei/ytsearch3 já achou match compatível → embed sem rodadas de extração
  const earlyEmbedHit = ranked.find(
    (item) =>
      item.youtubeEmbed &&
      item.source === 'youtube' &&
      YOUTUBE_EMBED_ID_RE.test(item.videoId) &&
      (item.score >= LIGHT_MIN_ACCEPT_SCORE ||
        !expectedDuration ||
        expectedDuration <= 0),
  )
  if (earlyEmbedHit && input.excludeSource !== 'youtube') {
    console.warn(
      `[stream] Fallback youtube-embed imediato (youtubei/light) score=${earlyEmbedHit.score.toFixed(1)} → "${earlyEmbedHit.title}" (${earlyEmbedHit.videoId})`,
    )
    return earlyEmbedHit
  }

  // excludeSource=soundcloud sem YouTube no ranking (ex.: canal ≠ uploader SC):
  // ranking secundário só título + duração para o embed em vez de 404
  if (
    input.excludeSource === 'soundcloud' &&
    !ranked.some((item) => item.source === 'youtube')
  ) {
    const embed = buildYoutubeEmbedFallback(
      rankYoutubeByTitleAndDuration(collected, input),
    )
    if (embed) {
      console.warn(
        `[stream] Fallback youtube-embed (título+duração, excludeSource=soundcloud) score=${embed.score.toFixed(1)} → "${embed.title}" (${embed.videoId})`,
      )
      return embed
    }
  }

  if (ranked.length === 0) {
    // raw=0 / ranking vazio: ranking frouxo só YT + HTTP results (sem filho)
    if (input.excludeSource !== 'youtube') {
      const looseEmbed = buildYoutubeEmbedFallback(
        rankYoutubeByTitleAndDuration(collected, input),
      )
      if (looseEmbed) {
        console.warn(
          `[stream] Fallback youtube-embed (título+duração, ranked vazio) score=${looseEmbed.score.toFixed(1)} → "${looseEmbed.title}" (${looseEmbed.videoId})`,
        )
        return looseEmbed
      }
      const httpEmbed = await resolveYoutubeEmbedViaHttpFallback(
        input,
        collected,
      )
      if (httpEmbed) return httpEmbed
    }

    const reasonCounts = new Map<string, number>()
    for (const note of discardReasons) {
      reasonCounts.set(note.reason, (reasonCounts.get(note.reason) ?? 0) + 1)
    }
    console.warn('[stream.resolve] 404', {
      query: primaryQuery,
      rawCount,
      discardReasons: [...reasonCounts.entries()].map(([reason, count]) => ({
        reason,
        count,
      })),
      samples: discardReasons.slice(0, 12).map((n) => ({
        title: n.title,
        duration: n.duration,
        source: n.source,
        reason: n.reason,
      })),
    })
    console.warn(
      `[stream] Nenhum candidato válido para "${primaryQuery}" (duration=${expectedDuration || 'n/a'}, raw=${rawCount})`,
    )
    return null
  }

  // HTTP confiável primeiro; HLS forte só adiado se houver rival score>=160
  const hasSoundCloudCandidate = ranked.some(
    (item) => item.source === 'soundcloud',
  )

  // Load shedding: fila de yt-dlp/ffmpeg cheia → youtube-embed imediato (sem pendurar)
  if (isHeavyTaskOverloaded() && input.excludeSource !== 'youtube') {
    const embed =
      buildYoutubeEmbedFallback(ranked) ??
      buildYoutubeEmbedFallback(rankYoutubeByTitleAndDuration(collected, input))
    if (embed) {
      console.warn(
        `[stream] load-shed: fila pesada cheia → youtube-embed "${embed.title}" (${embed.videoId})`,
      )
      return embed
    }
  }

  // Anti-bot (cooldown ou render-sem-cookies): YouTube score>=120 → embed
  // imediato, sem extrair stream direto nem esperar o loop/timeout de 12s.
  if (isYoutubeBotBlocked() && input.excludeSource !== 'youtube') {
    const bestYoutube = ranked.find(
      (item) =>
        item.source === 'youtube' &&
        YOUTUBE_EMBED_ID_RE.test(item.videoId) &&
        item.score >= LIGHT_MIN_ACCEPT_SCORE,
    )
    if (bestYoutube) {
      const embed =
        buildYoutubeEmbedFallback(ranked) ??
        buildYoutubeEmbedFallback(
          rankYoutubeByTitleAndDuration(collected, input),
        )
      if (embed) {
        console.warn(
          `[stream] Fallback youtube-embed imediato (anti-bot ativo) score=${embed.score.toFixed(1)} → "${embed.title}" (${embed.videoId})`,
        )
        return embed
      }
    }
  }

  // Anti-bot ativo sem YT score>=120: tenta MP3 direto SC no orçamento; senão embed fraco
  if (shouldSkipSoundCloudTranscode(input)) {
    const scUsable = hasSoundCloudCandidate && input.excludeSource !== 'soundcloud'
    const embed =
      buildYoutubeEmbedFallback(ranked) ??
      buildYoutubeEmbedFallback(rankYoutubeByTitleAndDuration(collected, input))
    // Sem embed possível, o MP3 direto SC é a única saída: dá o prazo inteiro do `-g`
    const probeBudget = embed
      ? BOT_LOCK_RESPONSE_BUDGET_MS - (Date.now() - startedAt)
      : SOUNDCLOUD_EXTRACT_TIMEOUT_MS
    const scDirect =
      scUsable && probeBudget >= BOT_LOCK_MIN_PROBE_MS
        ? await probeDirectSoundCloudMp3(ranked, quality, probeBudget)
        : null
    if (scDirect) {
      rememberStreamWinner(input, scDirect, false)
      console.log(
        `[stream] Anti-bot: MP3 direto SoundCloud score=${scDirect.score.toFixed(1)} → "${scDirect.title}"`,
      )
      return scDirect
    }
    if (embed) {
      console.warn(
        `[stream] Fallback youtube-embed (anti-bot, score baixo) score=${embed.score.toFixed(1)} → "${embed.title}" (${embed.videoId})`,
      )
      return embed
    }
    console.warn(
      `[stream] Anti-bot: sem YouTube para embed nem MP3 direto SoundCloud — transcode pulado para "${primaryQuery}"`,
    )
    return null
  }

  const attempts = orderStreamAttempts(
    ranked,
    input.preferSource,
    4,
    input.excludeSource,
  )
  const deferredHls: ResolvedStream[] = []
  const settledKeys = new Set<string>()
  const botLockOpts = {
    preferSource: input.preferSource,
    excludeSource: input.excludeSource,
    hasSoundCloudCandidate,
  }
  let youtubeBotFailure = false

  // Anti-bot num candidato YouTube = todos os demais também falhariam (mesmo IP):
  // aborta a fila e devolve o embed do YouTube de maior score
  const abortYoutubeAfterBotFailure = (index: number): ResolvedStream | null => {
    youtubeBotFailure = true
    if (input.excludeSource !== 'youtube') {
      const embed =
        buildYoutubeEmbedFallback(ranked) ??
        buildYoutubeEmbedFallback(rankYoutubeByTitleAndDuration(collected, input))
      if (embed) {
        console.warn(
          `[stream] Anti-bot no YouTube — loop interrompido, youtube-embed score=${embed.score.toFixed(1)} → "${embed.title}" (${embed.videoId})`,
        )
        return embed
      }
    }
    dropRemainingYoutubeAttempts(attempts, index + 1)
    return null
  }

  for (let i = 0; i < attempts.length; i += 1) {
    applyBotLockToAttemptQueue(attempts, i, ranked, botLockOpts)
    const candidate = attempts[i]
    if (!candidate) break
    const attemptSource = candidate.source
    const attemptUrl = candidate.url
    const attemptTitle = candidate.title
    const attemptScore = candidate.score
    const attemptKey = normalizeStreamCandidateKey(candidate)
    if (
      attemptSource === 'youtube' &&
      shouldSkipYoutubeDueToBotLock({
        preferSource: input.preferSource,
        excludeSource: input.excludeSource,
        hasSoundCloudCandidate,
      })
    ) {
      console.warn(
        `[stream] Resolve pulando YouTube (anti-bot) → "${attemptTitle}"`,
      )
      youtubeBotFailure = true
      settledKeys.add(attemptKey)
      continue
    }
    if (attemptSource === 'youtube' && isRenderWithoutYoutubeCookies()) {
      markYoutubeBotBlocked('render-sem-cookies')
      settledKeys.add(attemptKey)
      const embed = abortYoutubeAfterBotFailure(i)
      if (embed) return embed
      continue
    }
    try {
      console.log(
        `[stream] Resolve tentando score=${attemptScore.toFixed(1)} source=${attemptSource} → "${attemptTitle}"`,
      )
      const resolved = await resolveDirectAudioSource(
        attemptUrl,
        quality,
        attemptSource,
      )
      if (resolved.kind === 'pipe') {
        // ffmpegPath (ffmpeg-static) disponível → HLS SoundCloud é aprovado
        if (
          shouldDeferHlsCandidate(candidate, attempts, settledKeys, {
            preferSource: input.preferSource,
            excludeSource: input.excludeSource,
            hasSoundCloudCandidate,
            forceTranscode: input.forceTranscode,
          })
        ) {
          console.warn(
            `[stream] Resolve HLS adiado (${attemptSource} score=${attemptScore.toFixed(1)}) — há rival score>=${RELIABLE_STREAM_SCORE} → "${attemptTitle}"`,
          )
          deferredHls.push(candidate)
          settledKeys.add(attemptKey)
          continue
        }
        // Match SC forte sem rival confiável — só vence com o MP3 já gerando bytes
        await prewarmHlsCandidate(candidate, clientKey, prefetch)
        rememberStreamWinner(input, candidate, true)
        console.log(
          `[stream] Match HLS imediato score=${attemptScore.toFixed(1)} source=${attemptSource} → "${attemptTitle}"`,
        )
        return candidate
      }
      if (!resolved.url?.trim()) {
        console.warn(
          `[stream] Resolve URL vazia (${attemptSource}) — próximo candidato`,
        )
        settledKeys.add(attemptKey)
        continue
      }
      // Não trocar match SC forte por HTTP fraco (<160)
      if (
        attemptScore < RELIABLE_STREAM_SCORE &&
        hasStrongerSoundCloudCandidate(attempts, candidate, settledKeys)
      ) {
        console.warn(
          `[stream] Resolve HTTP fraco score=${attemptScore.toFixed(1)} — priorizando SC forte → "${attemptTitle}"`,
        )
        settledKeys.add(attemptKey)
        continue
      }
      rememberStreamWinner(input, candidate, false)
      console.log(
        `[stream] Match score=${attemptScore.toFixed(1)} source=${attemptSource} dur=${candidate.duration}s → "${attemptTitle}"`,
      )
      return candidate
    } catch (error) {
      settledKeys.add(attemptKey)
      console.warn(
        `[stream] Resolve candidato falhou (${attemptSource}):`,
        error instanceof Error ? error.message : error,
      )
      if (error instanceof HeavyTaskOverloadedError) {
        const embed =
          buildYoutubeEmbedFallback(ranked) ??
          buildYoutubeEmbedFallback(
            rankYoutubeByTitleAndDuration(collected, input),
          )
        if (embed) {
          console.warn(
            `[stream] load-shed: pipe/ffmpeg sobrecarregado → youtube-embed "${embed.title}"`,
          )
          return embed
        }
      }
      if (attemptSource === 'youtube' && isYoutubeBotBlockError(error)) {
        markYoutubeBotBlocked('resolve')
        const embed = abortYoutubeAfterBotFailure(i)
        if (embed) return embed
      }
    }
  }

  // Último recurso: candidato HLS adiado (tocável via /api/stream + ffmpeg→mp3)
  for (const candidate of deferredHls) {
    try {
      await prewarmHlsCandidate(candidate, clientKey, prefetch)
    } catch (error) {
      console.warn(
        `[stream] HLS adiado não aqueceu (${candidate.source}) — próximo:`,
        error instanceof Error ? error.message : error,
      )
      continue
    }
    rememberStreamWinner(input, candidate, true)
    console.log(
      `[stream] Match HLS (último recurso) score=${candidate.score.toFixed(1)} source=${candidate.source} → "${candidate.title}"`,
    )
    return candidate
  }

  // yt-dlp bloqueado (anti-bot/429) mas há YouTube rankeado → embed no cliente
  if (
    (youtubeBotFailure || isYoutubeBotBlocked()) &&
    input.excludeSource !== 'youtube'
  ) {
    const embed =
      buildYoutubeEmbedFallback(ranked) ??
      buildYoutubeEmbedFallback(rankYoutubeByTitleAndDuration(collected, input))
    if (embed) {
      console.warn(
        `[stream] Fallback youtube-embed (anti-bot) score=${embed.score.toFixed(1)} → "${embed.title}" (${embed.videoId})`,
      )
      return embed
    }
  }

  console.warn(
    `[stream] Todos os ${attempts.length} candidatos falharam no resolve para "${primaryQuery}"`,
  )
  return null
}

const YOUTUBE_EMBED_ID_RE = /^[A-Za-z0-9_-]{11}$/

/** Remove do ranking e dos brutos os videoIds YouTube vetados pelo cliente. */
function withoutExcludedVideoIds(
  collected: CollectedStreamCandidates,
  input: StreamResolveInput,
): CollectedStreamCandidates {
  if (!input.excludeVideoIds?.length) return collected
  const ranked = collected.ranked.filter(
    (item) => !(item.source === 'youtube' && isExcludedVideoId(input, item.videoId)),
  )
  const candidates = collected.candidates.filter(
    (item) => !(item.source === 'youtube' && isExcludedVideoId(input, item.id)),
  )
  console.log(
    `[stream] excludeVideoIds=${input.excludeVideoIds.join(',')} — ranking ${collected.ranked.length}→${ranked.length}`,
  )
  return { ...collected, ranked, candidates }
}

/** Melhor YouTube rankeado com videoId válido + até 3 alternativas. */
function buildYoutubeEmbedFallback(
  ranked: ResolvedStream[],
): ResolvedStream | null {
  const youtube = dedupeResolvedStreams(ranked).filter(
    (item) => item.source === 'youtube' && YOUTUBE_EMBED_ID_RE.test(item.videoId),
  )
  const [best, ...rest] = youtube
  if (!best) return null
  return {
    ...best,
    youtubeEmbed: { alternatives: rest.slice(0, 3).map((item) => item.videoId) },
  }
}

/**
 * raw=0 / SC+yt-dlp vazios: POST youtubei/v1/search (WEB→ANDROID),
 * sem spawn de processo. Timeout 4s → youtube-embed em vez de 404.
 */
async function resolveYoutubeEmbedViaHttpFallback(
  input: StreamResolveInput,
  collected: CollectedStreamCandidates,
): Promise<ResolvedStream | null> {
  if (input.excludeSource === 'youtube') return null

  const identity = withEmbeddedArtistFromTitle(input)
  const expectedTitle = sanitizeYtSearchText(
    (identity.title ?? identity.query).trim(),
  )
  const expectedArtist = sanitizeYtSearchText((identity.artist ?? '').trim())
  const primary = sanitizeYtSearchText(collected.primaryQuery)
  const queries = [
    ...new Set(
      [
        [expectedArtist, expectedTitle].filter(Boolean).join(' ').trim(),
        primary,
        expectedTitle,
      ].filter((q): q is string => Boolean(q?.trim())),
    ),
  ]
  if (queries.length === 0) return null

  console.warn(
    `[stream] raw=${collected.rawCount} — fallback youtubei/v1/search (4s) → "${queries[0]}"`,
  )

  const seenIds = new Set<string>()
  const pool: StreamCandidate[] = []
  pushUniqueCandidates(
    pool,
    seenIds,
    collected.candidates.filter((item) => item.source === 'youtube'),
  )

  for (const query of queries) {
    if (pool.length >= 8) break
    pushUniqueCandidates(
      pool,
      seenIds,
      await searchYoutubeWebLight(
        query,
        12,
        YOUTUBE_HTTP_FALLBACK_TIMEOUT_MS,
      ),
    )
  }

  if (pool.length === 0) {
    console.warn(
      `[stream] Fallback youtubei sem videoRenderer para "${queries[0]}"`,
    )
    return null
  }

  let ranked = rankStreamCandidates(
    pool,
    expectedTitle || primary || queries[0],
    expectedArtist,
    collected.expectedDuration,
    false,
  )
  if (ranked.length === 0) {
    ranked = rankStreamCandidates(
      pool,
      expectedTitle || primary || queries[0],
      expectedArtist,
      collected.expectedDuration,
      true,
    )
  }

  const embed =
    buildYoutubeEmbedFallback(ranked) ??
    buildYoutubeEmbedFallback(
      rankYoutubeByTitleAndDuration(
        {
          ...collected,
          candidates: [...collected.candidates, ...pool],
          ranked,
          rawCount: collected.rawCount + pool.length,
        },
        input,
      ),
    )

  if (!embed) return null

  console.warn(
    `[stream] Fallback HTTP youtube-embed score=${embed.score.toFixed(1)} → "${embed.title}" (${embed.videoId})`,
  )
  return embed
}

/**
 * Cooldown anti-bot do YouTube: sem pipes SoundCloud yt-dlp|ffmpeg — só HTTP
 * direto ou youtube-embed. Exceções: embed vetado pelo cliente / transcode forçado.
 */
function shouldSkipSoundCloudTranscode(input: StreamResolveInput): boolean {
  return (
    isYoutubeBotBlocked() &&
    input.excludeSource !== 'youtube' &&
    !input.forceTranscode
  )
}

/** Resposta total no anti-bot (busca leve + probe SC) precisa sair em < 1s. */
const BOT_LOCK_RESPONSE_BUDGET_MS = 950
/** Abaixo disso o probe SC nem é iniciado (não abre yt-dlp à toa). */
const BOT_LOCK_MIN_PROBE_MS = 150

/**
 * Melhor SoundCloud (sem preview) só se `yt-dlp -g` devolver MP3 direto sem DRM
 * dentro do orçamento. O probe segue em background e aquece o cache de URL.
 */
async function probeDirectSoundCloudMp3(
  ranked: ResolvedStream[],
  quality: StreamQuality,
  budgetMs: number,
): Promise<ResolvedStream | null> {
  // progressive=false (API só lista HLS) nem abre o yt-dlp: daria transcode
  const candidate = dedupeResolvedStreams(ranked).find(
    (item) =>
      item.source === 'soundcloud' &&
      item.progressive !== false &&
      !(item.duration > 0 && item.duration <= 35),
  )
  if (!candidate) return null
  const probe = resolveDirectAudioSource(candidate.url, quality, 'soundcloud')
    .then((resolved) => (resolved.kind === 'url' ? candidate : null))
    .catch(() => null)
  let timer: NodeJS.Timeout | undefined
  const budget = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs)
  })
  try {
    return await Promise.race([probe, budget])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Ranking secundário só YouTube: título + duração, sem exigir artista no
 * canal/uploader (canal do YouTube costuma divergir do uploader SoundCloud).
 */
function rankYoutubeByTitleAndDuration(
  collected: CollectedStreamCandidates,
  input: StreamResolveInput,
): ResolvedStream[] {
  const identity = withEmbeddedArtistFromTitle(input)
  const expectedTitle = (identity.title ?? identity.query).trim()
  if (!expectedTitle) return []
  const seenIds = new Set<string>()
  const youtube: StreamCandidate[] = []
  pushUniqueCandidates(
    youtube,
    seenIds,
    collected.candidates.filter((item) => item.source === 'youtube'),
  )
  if (youtube.length === 0) return []
  const strict = rankStreamCandidates(
    youtube,
    expectedTitle,
    '',
    collected.expectedDuration,
    false,
  )
  if (strict.length > 0) return strict
  return rankStreamCandidates(
    youtube,
    expectedTitle,
    '',
    collected.expectedDuration,
    true,
  )
}

/** JSON de /api/stream/resolve (e /api/stream?resolve=1). */
function buildStreamResolveResponse(
  resolved: ResolvedStream,
  input: StreamResolveInput,
  quality: StreamQuality,
) {
  if (resolved.youtubeEmbed) {
    const embedUrl = `youtube-embed://${resolved.videoId}`
    return {
      url: embedUrl,
      streamUrl: embedUrl,
      mode: 'youtube-embed' as const,
      videoId: resolved.videoId,
      title: resolved.title,
      artist: input.artist ?? null,
      duration: resolved.duration,
      source: 'youtube' as const,
      score: resolved.score,
      quality,
      alternatives: resolved.youtubeEmbed.alternatives,
    }
  }
  // SoundCloud progressive fast-path → proxy CORS (Web Audio / Equalizador)
  if (resolved.streamProxy) {
    const proxyInput: StreamResolveInput = {
      ...input,
      preferSource: input.preferSource ?? 'soundcloud',
    }
    return {
      videoId: resolved.videoId,
      title: resolved.title,
      duration: resolved.duration,
      source: resolved.source,
      score: resolved.score,
      quality,
      mode: 'proxy' as const,
      streamUrl: buildCorsStreamProxyPath(proxyInput, quality),
      ...(resolved.fallbackVideoId
        ? { fallbackVideoId: resolved.fallbackVideoId }
        : {}),
    }
  }
  return {
    videoId: resolved.videoId,
    title: resolved.title,
    duration: resolved.duration,
    source: resolved.source,
    score: resolved.score,
    quality,
    mode: 'audio' as const,
    streamUrl: buildStreamProxyPath(input, quality),
  }
}

/**
 * Tenta os melhores candidatos até obter URL direta tocável.
 * Evita travar em SoundCloud DRM / fontes quebradas.
 */
async function resolvePlayableStream(
  input: StreamResolveInput,
  quality: StreamQuality,
): Promise<{ resolved: ResolvedStream; directUrl: string } | null> {
  if (input.bypassCache) {
    clearStreamWinner(input)
  } else {
    const winner = readStreamWinner(input)
    if (
      winner &&
      !winner.isHls &&
      !(winner.source === 'youtube' && shouldSkipYoutubeDueToBotLock(input))
    ) {
      try {
        const directUrl = await resolveDirectAudioUrl(
          winner.candidateUrl,
          quality,
        )
        return { resolved: winner.candidate, directUrl }
      } catch (error) {
        console.warn(
          `[stream] Winner cache inválido (${winner.source}) — re-resolvendo:`,
          error instanceof Error ? error.message : error,
        )
        clearStreamWinner(input)
      }
    }
  }

  const { primaryQuery, ranked } = await collectStreamCandidates(input)
  if (ranked.length === 0) {
    console.warn(`[stream] Sem candidatos para "${primaryQuery}"`)
    return null
  }

  const attempts = orderStreamAttempts(
    ranked,
    input.preferSource,
    4,
    input.excludeSource,
  )
  const botLockOpts = {
    preferSource: input.preferSource,
    excludeSource: input.excludeSource,
    hasSoundCloudCandidate: ranked.some((item) => item.source === 'soundcloud'),
  }
  for (let i = 0; i < attempts.length; i += 1) {
    applyBotLockToAttemptQueue(attempts, i, ranked, botLockOpts)
    const candidate = attempts[i]
    if (!candidate) break
    const attemptSource = candidate.source
    const attemptUrl = candidate.url
    const attemptTitle = candidate.title
    const attemptScore = candidate.score
    try {
      console.log(
        `[stream] Tentando score=${attemptScore.toFixed(1)} source=${attemptSource} → "${attemptTitle}"`,
      )
      const resolved = await resolveDirectAudioSource(
        attemptUrl,
        quality,
        attemptSource,
      )
      if (resolved.kind === 'pipe') {
        // resolvePlayableStream precisa de URL HTTP; pipe fica para /api/stream
        console.warn(
          `[stream] SoundCloud HLS (${attemptTitle}) — requer proxy pipe; pulando no resolvePlayable`,
        )
        continue
      }
      if (!resolved.url?.trim()) {
        console.warn(
          `[stream] URL vazia (${attemptSource}) — próximo candidato`,
        )
        continue
      }
      if (
        attemptScore < RELIABLE_STREAM_SCORE &&
        hasStrongerSoundCloudCandidate(attempts, candidate)
      ) {
        continue
      }
      rememberStreamWinner(input, candidate, false)
      return { resolved: candidate, directUrl: resolved.url }
    } catch (error) {
      console.warn(
        `[stream] Candidato falhou (${attemptSource}):`,
        error instanceof Error ? error.message : error,
      )
    }
  }

  console.warn(
    `[stream] Todos os ${attempts.length} candidatos falharam para "${primaryQuery}"`,
  )
  return null
}

/**
 * Resolve + proxy com fallback imediato no próximo candidato (e SoundCloud)
 * quando o googlevideo devolve HTTP 403 — evita atrasar o início da reprodução.
 */
/**
 * /api/stream (proxy) em andamento por faixa: resolve só quando o vencedor foi
 * decidido (headers enviados) ou o proxy terminou — /api/stream/resolve aguarda.
 */
const streamProxyDecisions = new Map<string, Promise<void>>()
/** Teto de espera mútua resolve↔proxy (nunca trava a requisição para sempre). */
const STREAM_DEDUPE_WAIT_MS = 30 * 1000

function waitWithCap(promise: Promise<unknown>, capMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, capMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

function findPendingStreamResolve(
  input: StreamResolveInput,
): Promise<ResolvedStream | null> | null {
  const prefix = `${streamCacheKey(input)}::`
  for (const [key, entry] of streamResolveInFlight) {
    if (key.startsWith(prefix)) return entry.promise
  }
  return null
}

async function resolveAndProxyPlayableStream(
  req: express.Request,
  res: express.Response,
  input: StreamResolveInput,
  quality: StreamQuality,
): Promise<boolean> {
  const trackKey = streamCacheKey(input)
  // Resolve da mesma faixa em voo: aguarda e reusa o vencedor (sem busca paralela)
  const pendingResolve = findPendingStreamResolve(input)
  if (pendingResolve) {
    console.log(
      `[stream] Proxy aguardando /api/stream/resolve em andamento → ${trackKey.slice(0, 100)}`,
    )
    await waitWithCap(pendingResolve, STREAM_DEDUPE_WAIT_MS)
  }

  let settleDecision!: () => void
  const decision = new Promise<void>((resolve) => {
    settleDecision = resolve
  })
  streamProxyDecisions.set(trackKey, decision)
  try {
    return await resolveAndProxyPlayableStreamInner(
      req,
      res,
      input,
      quality,
      settleDecision,
    )
  } finally {
    settleDecision()
    if (streamProxyDecisions.get(trackKey) === decision) {
      streamProxyDecisions.delete(trackKey)
    }
  }
}

async function resolveAndProxyPlayableStreamInner(
  req: express.Request,
  res: express.Response,
  input: StreamResolveInput,
  quality: StreamQuality,
  settleDecision: () => void,
): Promise<boolean> {
  const cacheKey = streamCacheKey(input)

  const tryProxyCandidate = async (
    candidate: ResolvedStream,
  ): Promise<'ok' | 'forbidden' | 'failed'> => {
    // Cópia local — evita vazamento de estado entre iterações / requests paralelos
    const attemptSource = candidate.source
    const attemptUrl = candidate.url
    const attemptTitle = candidate.title
    const attemptScore = candidate.score

    try {
      console.log(
        `[stream] Tentando score=${attemptScore.toFixed(1)} source=${attemptSource} → "${attemptTitle}"`,
      )

      const resolved = await resolveDirectAudioSource(
        attemptUrl,
        quality,
        attemptSource,
      )

      if (
        resolved.kind === 'pipe' &&
        shouldSkipSoundCloudTranscode(input) &&
        !isHlsMp3AlreadyWarm(candidate)
      ) {
        console.warn(
          `[stream] Proxy: anti-bot ativo — transcode ${attemptSource} pulado → "${attemptTitle}"`,
        )
        return 'failed'
      }

      try {
        if (resolved.kind === 'pipe') {
          await proxyAudioViaYtDlpPipe(
            req,
            res,
            resolved.mediaUrl,
            attemptSource === 'soundcloud' ? 'soundcloud' : 'youtube',
          )
        } else {
          await proxyAudioFromUrl(req, res, resolved.url, () => {
            rememberStreamWinner(input, candidate, false)
            settleDecision()
          })
        }
        rememberStreamWinner(input, candidate, resolved.kind === 'pipe')
        return 'ok'
      } catch (proxyError) {
        if (isUpstreamForbiddenError(proxyError) && !res.headersSent) {
          // YouTube: URL assinada do googlevideo expirou/403 → pipe direto yt-dlp
          if (attemptSource === 'youtube') {
            try {
              console.warn(
                `[stream] Upstream 403 (youtube) — pipe direto yt-dlp → "${attemptTitle}"`,
              )
              await proxyYoutubeAudioViaYtDlp(req, res, attemptUrl)
              rememberStreamWinner(input, candidate, false)
              return 'ok'
            } catch (pipeError) {
              if (pipeError instanceof MediaPipeBusyError) throw pipeError
              console.warn(
                `[stream] Pipe yt-dlp YouTube falhou:`,
                pipeError instanceof Error ? pipeError.message : pipeError,
              )
              return 'forbidden'
            }
          }
          soundCloudStreamUrlCache.delete(attemptUrl)
          console.warn(
            `[stream] Upstream 403 (${attemptSource}) — fallback imediato para próximo candidato`,
          )
          return 'forbidden'
        }
        throw proxyError
      }
    } catch (error) {
      // Prefetch recusado por pipe ocupado não é falha da fonte (não limpa vencedor)
      if (error instanceof MediaPipeBusyError) throw error
      console.warn(
        `[stream] Candidato falhou (${attemptSource}):`,
        error instanceof Error ? error.message : error,
      )
      return 'failed'
    }
  }

  if (input.bypassCache && !readWinnerFromSameAttempt(input)) {
    clearStreamWinner(input)
  } else {
    // Reusa vencedor de /api/stream/resolve — sem play-dl / ytsearch / scsearch
    const winner = readStreamWinner(input)
    if (winner?.source === 'youtube' && shouldSkipYoutubeDueToBotLock(input)) {
      console.warn(
        `[stream] Ignorando vencedor YouTube em cache (anti-bot) → "${winner.title}"`,
      )
      clearStreamWinner(input)
    } else if (winner) {
      console.log(
        `[stream] Reusando vencedor do resolve (${winner.source} hls=${winner.isHls}) → "${winner.title}"`,
      )
      const cachedResult = await tryProxyCandidate(winner.candidate)
      if (cachedResult === 'ok') return true
      if (cachedResult === 'forbidden' || cachedResult === 'failed') {
        clearStreamWinner(input)
        if (res.headersSent) return false
      }
    } else {
      const legacy = streamResolveCache.get(cacheKey)?.value
      if (
        legacy &&
        !(
          legacy.source === 'youtube' &&
          shouldSkipYoutubeDueToBotLock(input)
        )
      ) {
        const cachedResult = await tryProxyCandidate(legacy)
        if (cachedResult === 'ok') return true
        if (cachedResult === 'forbidden' || cachedResult === 'failed') {
          clearStreamWinner(input)
          if (res.headersSent) return false
        }
      }
    }
  }

  const collected = await collectStreamCandidates(input)
  const { primaryQuery } = collected
  // Proxy abre yt-dlp/ffmpeg: só candidatos confiáveis (evita faixa errada)
  const ranked = collected.ranked.filter(
    (item) => item.score >= RELIABLE_STREAM_SCORE,
  )
  if (ranked.length === 0) {
    console.warn(
      `[stream] Sem candidatos score>=${RELIABLE_STREAM_SCORE} para "${primaryQuery}" (descartados ${collected.ranked.length})`,
    )
    return false
  }

  const hasSoundCloudCandidate = ranked.some(
    (item) => item.source === 'soundcloud',
  )
  const attempts = orderStreamAttempts(
    ranked,
    input.preferSource,
    4,
    input.excludeSource,
  )
  const deferredHls: ResolvedStream[] = []
  const settledKeys = new Set<string>()

  for (let i = 0; i < attempts.length; i += 1) {
    if (res.headersSent) return false
    applyBotLockToAttemptQueue(attempts, i, ranked, {
      preferSource: input.preferSource,
      excludeSource: input.excludeSource,
      hasSoundCloudCandidate,
    })
    if (!attempts[i]) break
    // Snapshot imutável por iteração (sem compartilhar refs mutáveis)
    const attempt = { ...attempts[i]! }
    const attemptKey = normalizeStreamCandidateKey(attempt)
    if (
      attempt.source === 'youtube' &&
      shouldSkipYoutubeDueToBotLock({
        preferSource: input.preferSource,
        excludeSource: input.excludeSource,
        hasSoundCloudCandidate,
      })
    ) {
      console.warn(
        `[stream] Proxy pulando YouTube (anti-bot) → "${attempt.title}"`,
      )
      settledKeys.add(attemptKey)
      continue
    }
    if (attempt.source === 'youtube' && isRenderWithoutYoutubeCookies()) {
      markYoutubeBotBlocked('render-sem-cookies')
      console.warn(
        `[stream] Proxy: Render sem cookies — YouTube descartado da fila → "${attempt.title}"`,
      )
      settledKeys.add(attemptKey)
      dropRemainingYoutubeAttempts(attempts, i + 1)
      continue
    }
    if (
      attempt.source === 'soundcloud' &&
      attempt.duration > 0 &&
      attempt.duration <= 35
    ) {
      console.warn(
        `[stream] Ignorando SoundCloud preview/DRM (${attempt.duration}s) → "${attempt.title}"`,
      )
      settledKeys.add(attemptKey)
      continue
    }

    try {
      const probed = await resolveDirectAudioSource(
        attempt.url,
        quality,
        attempt.source,
      )
      if (probed.kind === 'pipe') {
        if (
          shouldDeferHlsCandidate(attempt, attempts, settledKeys, {
            preferSource: input.preferSource,
            excludeSource: input.excludeSource,
            hasSoundCloudCandidate,
            forceTranscode: input.forceTranscode,
          })
        ) {
          console.warn(
            `[stream] Proxy HLS adiado (${attempt.source} score=${attempt.score.toFixed(1)}) — há rival score>=${RELIABLE_STREAM_SCORE} → "${attempt.title}"`,
          )
          deferredHls.push(attempt)
          settledKeys.add(attemptKey)
          continue
        }
        // SC forte sem rival: pipe yt-dlp|ffmpeg imediato
        console.log(
          `[stream] Proxy HLS imediato score=${attempt.score.toFixed(1)} source=${attempt.source} → "${attempt.title}"`,
        )
        const pipeResult = await tryProxyCandidate(attempt)
        if (pipeResult === 'ok') return true
        settledKeys.add(attemptKey)
        continue
      }
      // Não aceitar HTTP fraco se existe SC forte na fila
      if (
        attempt.score < RELIABLE_STREAM_SCORE &&
        hasStrongerSoundCloudCandidate(attempts, attempt, settledKeys)
      ) {
        console.warn(
          `[stream] Proxy HTTP fraco score=${attempt.score.toFixed(1)} — priorizando SC forte → "${attempt.title}"`,
        )
        settledKeys.add(attemptKey)
        continue
      }
      try {
        await proxyAudioFromUrl(req, res, probed.url, () => {
          rememberStreamWinner(input, attempt, false)
          settleDecision()
        })
        rememberStreamWinner(input, attempt, false)
        return true
      } catch (proxyError) {
        if (isUpstreamForbiddenError(proxyError) && !res.headersSent) {
          if (attempt.source === 'youtube') {
            try {
              console.warn(
                `[stream] Upstream 403 (youtube) — pipe direto yt-dlp → "${attempt.title}"`,
              )
              await proxyYoutubeAudioViaYtDlp(req, res, attempt.url)
              rememberStreamWinner(input, attempt, false)
              return true
            } catch (pipeError) {
              if (pipeError instanceof MediaPipeBusyError) throw pipeError
              console.warn(
                `[stream] Pipe yt-dlp YouTube falhou:`,
                pipeError instanceof Error ? pipeError.message : pipeError,
              )
              settledKeys.add(attemptKey)
              continue
            }
          }
          soundCloudStreamUrlCache.delete(attempt.url)
          console.warn(
            `[stream] Upstream 403 (${attempt.source}) — próximo candidato direto`,
          )
          settledKeys.add(attemptKey)
          continue
        }
        throw proxyError
      }
    } catch (error) {
      if (error instanceof MediaPipeBusyError) throw error
      settledKeys.add(attemptKey)
      console.warn(
        `[stream] Candidato direto falhou (${attempt.source}):`,
        error instanceof Error ? error.message : error,
      )
      if (attempt.source === 'youtube' && isYoutubeBotBlockError(error)) {
        markYoutubeBotBlocked('proxy')
        dropRemainingYoutubeAttempts(attempts, i + 1)
      }
    }
  }

  // Último recurso: pipe HLS→MP3 (ffmpeg). Falha rápida se ffmpeg ausente.
  for (const attempt of deferredHls) {
    if (res.headersSent) return false
    const result = await tryProxyCandidate(attempt)
    if (result === 'ok') return true
  }

  console.warn(
    `[stream] Todos os ${attempts.length} candidatos falharam no proxy para "${primaryQuery}"`,
  )
  return false
}

/** @deprecated nome legado — usa resolveStreamResult com score multi-candidato. */
async function resolveYoutubeResult(query: string) {
  return resolveStreamResult({ query, mode: 'audio' })
}

function isUpstreamForbiddenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /\bUpstream HTTP 403\b/i.test(error.message) || /\bHTTP 403\b/i.test(error.message)
}

function isYoutubeMediaUrl(url: string): boolean {
  return isYoutubeHostUrl(url)
}

function isSoundCloudMediaUrl(url: string): boolean {
  return isSoundCloudHostUrl(url)
}

/** Progressivo HTTP direto — se só houver HLS, o proxy faz pipe yt-dlp. */
const SOUNDCLOUD_PROGRESSIVE_FORMAT =
  'http_mp3_1_0/http_aac_1_0/bestaudio[protocol^=http][ext!=m3u8]/bestaudio/best'

/** SoundCloud: timeout do `yt-dlp -g` (URL direta MP3 ou playlist HLS). */
const SOUNDCLOUD_EXTRACT_TIMEOUT_MS = 8000
/** URLs assinadas do SoundCloud expiram — reaproveita só por pouco tempo. */
const SOUNDCLOUD_STREAM_URL_TTL_MS = 60 * 1000
const soundCloudStreamUrlCache = new Map<string, { at: number; url: string }>()
const soundCloudStreamUrlInFlight = new Map<string, Promise<string>>()

/**
 * Resolve CDN progressivo (MP3/AAC) via api-v2 sem yt-dlp.
 * Aquece soundCloudStreamUrlCache para o /api/stream[/proxy] seguinte.
 */
async function resolveSoundCloudProgressiveHttp(
  progressiveUrl: string,
  trackAuthorization?: string,
  webpageUrl?: string,
): Promise<string | null> {
  try {
    const clientId = await getSoundCloudClientId()
    if (!clientId) return null
    const url = new URL(progressiveUrl)
    url.searchParams.set('client_id', clientId)
    if (trackAuthorization) {
      url.searchParams.set('track_authorization', trackAuthorization)
    }
    const res = await fetch(url.toString(), { headers: SC_HEADERS })
    if (!res.ok) return null
    const data = (await res.json()) as { url?: string }
    const cdnUrl = typeof data.url === 'string' ? data.url.trim() : ''
    if (!cdnUrl || !isPlayableHttpAudioUrl(cdnUrl)) return null
    assertTrustedMediaUrl(cdnUrl, 'soundcloud progressive')
    if (webpageUrl) {
      soundCloudStreamUrlCache.set(webpageUrl, { at: Date.now(), url: cdnUrl })
    }
    return cdnUrl
  } catch (error) {
    console.warn(
      '[stream] SoundCloud progressive resolve falhou:',
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

/**
 * URL direta do stream SoundCloud (`yt-dlp -g`): MP3 progressivo se houver,
 * senão playlist HLS para o ffmpeg ler via `-i <url>`. Rejeita faixas DRM.
 */
function resolveSoundCloudStreamUrl(webpageUrl: string): Promise<string> {
  const cached = soundCloudStreamUrlCache.get(webpageUrl)
  if (cached && Date.now() - cached.at < SOUNDCLOUD_STREAM_URL_TTL_MS) {
    return Promise.resolve(cached.url)
  }
  const pending = soundCloudStreamUrlInFlight.get(webpageUrl)
  if (pending) return pending
  const job = runYtDlpGetAudioUrl(webpageUrl, SOUNDCLOUD_PROGRESSIVE_FORMAT, {
    timeoutMs: SOUNDCLOUD_EXTRACT_TIMEOUT_MS,
  })
    .then((url) => {
      assertTrustedMediaUrl(url, 'yt-dlp -g soundcloud')
      soundCloudStreamUrlCache.set(webpageUrl, { at: Date.now(), url })
      return url
    })
    .finally(() => {
      if (soundCloudStreamUrlInFlight.get(webpageUrl) === job) {
        soundCloudStreamUrlInFlight.delete(webpageUrl)
      }
    })
  soundCloudStreamUrlInFlight.set(webpageUrl, job)
  return job
}

function isDirectMp3Url(url: string): boolean {
  if (!isPlayableHttpAudioUrl(url)) return false
  try {
    return /\.mp3$/i.test(new URL(url).pathname)
  } catch {
    return false
  }
}

/** URL que o ffmpeg lê direto: SoundCloud via `-g`; YouTube via `-g` bestaudio. */
async function resolveFfmpegInputUrl(
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
): Promise<string> {
  if (source === 'soundcloud' || isSoundCloudMediaUrl(mediaUrl)) {
    return resolveSoundCloudStreamUrl(mediaUrl)
  }
  return runYtDlpGetAudioUrl(mediaUrl, YT_DLP_BROAD_AUDIO_FORMAT)
}

function isHlsAudioUrl(url: string): boolean {
  return (
    /\.m3u8?(\?|$)/i.test(url) ||
    /\/playlist\.m3u/i.test(url) ||
    /\/playlist|\bhls\b|manifest/i.test(url)
  )
}

function isPlayableHttpAudioUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false
  if (isHlsAudioUrl(url)) return false
  return true
}

type DirectAudioResolve =
  | { kind: 'url'; url: string; source: 'youtube' | 'soundcloud' }
  | { kind: 'pipe'; mediaUrl: string; source: 'soundcloud' | 'youtube' }

function runYtDlpGetAudioUrl(
  mediaUrl: string,
  format: string,
  options?: { timeoutMs?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      assertTrustedMediaUrl(mediaUrl, 'yt-dlp -g')
    } catch (error) {
      reject(error)
      return
    }
    const isYoutube = isYoutubeMediaUrl(mediaUrl)
    const args = [
      '-m',
      'yt_dlp',
      '-f',
      format,
      '-g',
      '--no-playlist',
      '--no-warnings',
      ...ytDlpIsolationArgs(),
      ...(isYoutube ? ytDlpYoutubeExtraArgs() : []),
      mediaUrl,
    ]

    const child = spawn('python', args, ytDlpSpawnOptions())

    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      if (timeoutId != null) clearTimeout(timeoutId)
      fn()
    }

    const timeoutMs = options?.timeoutMs
    const timeoutId =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            finish(() => {
              try {
                child.kill('SIGTERM')
              } catch {
                // ignore
              }
              reject(
                new Error(
                  `yt-dlp timeout (${timeoutMs}ms) sem URL HTTP reproduzível`,
                ),
              )
            })
          }, timeoutMs)
        : null

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      finish(() => reject(error))
    })
    child.on('close', (code) => {
      finish(() => {
        const combined = `${stderr}\n${stdout}`
        if (isYoutube && isYoutubeBotBlockMessage(combined)) {
          markYoutubeBotBlocked()
          reject(new YoutubeBotBlockError(stderr.trim() || stdout.trim()))
          return
        }
        if (/DRM protected/i.test(combined)) {
          reject(new Error(`DRM protected: ${mediaUrl.slice(0, 80)}`))
          return
        }

        const url = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => /^https?:\/\//i.test(line))

        if (url) {
          resolve(url)
          return
        }

        reject(
          new Error(
            `yt-dlp falhou (code=${code}): ${stderr.trim() || 'sem URL'}`,
          ),
        )
      })
    })
  })
}

/**
 * Resolve fonte de áudio com yt-dlp.
 * YouTube: bestaudio/best + player_client=default,-android_sdkless.
 * SoundCloud: `yt-dlp -g` (DRM → rejeita). MP3 progressivo → proxy HTTP direto;
 * HLS/AAC/Opus → ffmpeg -i <url>→mp3 (nunca CDN .opus/.m3u8/.aac no <audio>).
 */
async function resolveDirectAudioSource(
  mediaUrl: string,
  quality: StreamQuality,
  source: 'youtube' | 'soundcloud',
): Promise<DirectAudioResolve> {
  // Isolamento explícito por fonte — YouTube nunca entra no ramo SoundCloud
  if (source === 'soundcloud') {
    if (!isSoundCloudMediaUrl(mediaUrl)) {
      throw new Error(`Candidato soundcloud com URL inválida: ${mediaUrl.slice(0, 80)}`)
    }
    const streamUrl = await resolveSoundCloudStreamUrl(mediaUrl)
    if (isDirectMp3Url(streamUrl)) {
      console.log(
        `[stream] SoundCloud → MP3 direto (proxy HTTP) (${mediaUrl.slice(0, 100)})`,
      )
      return { kind: 'url', url: streamUrl, source: 'soundcloud' }
    }
    // webpageUrl canônica (chave do cache MP3) → ffmpeg -i <streamUrl>
    console.log(
      `[stream] SoundCloud → transcode ffmpeg -i <url direta> (${mediaUrl.slice(0, 100)})`,
    )
    return { kind: 'pipe', mediaUrl, source: 'soundcloud' }
  }

  // ——— YouTube only ———
  if (!isYoutubeMediaUrl(mediaUrl)) {
    throw new Error(`Candidato youtube com URL inválida: ${mediaUrl.slice(0, 80)}`)
  }

  const primaryFormat = qualityToYtDlpFormat(quality) || YT_DLP_BROAD_AUDIO_FORMAT
  try {
    const url = await runYtDlpGetAudioUrl(mediaUrl, primaryFormat)
    return { kind: 'url', url, source: 'youtube' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Anti-bot/429: sem play-dl — o caller pula direto para SoundCloud
    if (isYoutubeBotBlockError(error)) {
      markYoutubeBotBlocked()
      console.warn(
        `[stream] YouTube anti-bot/429 — abortando candidato: ${message.slice(0, 160)}`,
      )
      throw error instanceof YoutubeBotBlockError
        ? error
        : new YoutubeBotBlockError(message)
    }
    if (/Requested format is not available/i.test(message)) {
      console.warn(
        `[stream] YouTube format indisponível — retry -f "${YT_DLP_BROAD_AUDIO_FORMAT}"`,
      )
      const url = await runYtDlpGetAudioUrl(mediaUrl, YT_DLP_BROAD_AUDIO_FORMAT)
      return { kind: 'url', url, source: 'youtube' }
    }
    throw error
  }
}

/** Compat: devolve só URL HTTP (pipe SoundCloud HLS lança para o caller tratar). */
async function resolveDirectAudioUrl(
  videoUrl: string,
  quality: StreamQuality,
): Promise<string> {
  const source: 'youtube' | 'soundcloud' = isSoundCloudMediaUrl(videoUrl)
    ? 'soundcloud'
    : 'youtube'
  const resolved = await resolveDirectAudioSource(videoUrl, quality, source)
  if (resolved.kind === 'url') return resolved.url
  throw new Error(
    `SoundCloud retornou HLS/não-HTTP (pipe necessário para ${resolved.mediaUrl.slice(0, 80)})`,
  )
}

/** Cache HLS→MP3 em os.tmpdir(); TTL 15 min; lock in-flight por trackKey. */
const HLS_MP3_TTL_MS = 15 * 60 * 1000
/** Sem primeiros bytes MP3 neste prazo → aborta e passa ao próximo candidato. */
const HLS_FIRST_BYTE_TIMEOUT_MS = 18000
const hlsMp3InFlight = new Map<string, Promise<string>>()
const hlsMp3Ready = new Map<string, { path: string; at: number }>()

let ffmpegAvailableCache: boolean | null = null

function isFfmpegAvailable(): boolean {
  if (ffmpegAvailableCache != null) return ffmpegAvailableCache
  try {
    const result = spawnSync(ffmpegPath, ['-version'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 4000,
    })
    ffmpegAvailableCache = result.status === 0
  } catch {
    ffmpegAvailableCache = false
  }
  if (!ffmpegAvailableCache) {
    console.warn(
      `[stream] ffmpeg indisponível (${ffmpegPath}) — SoundCloud HLS será pulado (só HTTP direto / YouTube)`,
    )
  } else {
    console.log(`[stream] ffmpeg pronto: ${ffmpegPath}`)
  }
  return ffmpegAvailableCache
}

function hlsTrackKey(mediaUrl: string, source: string): string {
  return createHash('sha1').update(`${source}::${mediaUrl}`).digest('hex')
}

function hlsMp3OutPath(trackKey: string): string {
  return join(YT_DLP_TMP_DIR, `azuri-hls-${trackKey}.mp3`)
}

/** Fila do slot (até 4s) + primeiro byte do ffmpeg + folga. */
const HLS_PREWARM_TIMEOUT_MS = HLS_FIRST_BYTE_TIMEOUT_MS + 6000

function hasMp3Bytes(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).size > 0
  } catch {
    return false
  }
}

/**
 * Aguarda o pipe HLS→MP3 em andamento gravar os primeiros bytes em disco.
 * 'bytes' = arquivo já tem áudio (ainda crescendo); 'done' = MP3 completo.
 * Rejeita se o pipe falhar ou não produzir áudio dentro do prazo.
 */
function waitForHlsMp3FirstBytes(
  outPath: string,
  job: Promise<string>,
  timeoutMs = HLS_PREWARM_TIMEOUT_MS,
): Promise<'bytes' | 'done'> {
  return new Promise((resolve, reject) => {
    let finished = false
    const stop = () => {
      finished = true
      clearInterval(poll)
      clearTimeout(timer)
    }
    const poll = setInterval(() => {
      if (finished || !hasMp3Bytes(outPath)) return
      stop()
      resolve('bytes')
    }, 100)
    const timer = setTimeout(() => {
      if (finished) return
      stop()
      reject(new Error(`pipe HLS sem bytes MP3 em ${timeoutMs}ms`))
    }, timeoutMs)
    job.then(
      () => {
        if (finished) return
        stop()
        resolve('done')
      },
      (error: unknown) => {
        if (finished) return
        stop()
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** MP3 HLS já pronto ou em gravação — servir não exige abrir novo pipe. */
function isHlsMp3AlreadyWarm(candidate: ResolvedStream): boolean {
  const trackKey = hlsTrackKey(candidate.url, candidate.source)
  return hlsMp3InFlight.has(trackKey) || hasMp3Bytes(hlsMp3OutPath(trackKey))
}

/**
 * Pré-aquece o pipe yt-dlp|ffmpeg de um vencedor HLS e só retorna quando o MP3
 * já tem os primeiros bytes — o /api/stream seguinte serve o arquivo crescendo.
 */
async function prewarmHlsCandidate(
  candidate: ResolvedStream,
  clientKey: string,
  prefetch = false,
): Promise<void> {
  const trackKey = hlsTrackKey(candidate.url, candidate.source)

  // Prefetch: aquece em background só com slot livre; nunca bloqueia nem despeja
  if (prefetch) {
    if (hasActiveMediaPipes()) {
      console.log(
        `[stream.resolve] prefetch sem aquecimento (pipe ativo) → "${candidate.title}"`,
      )
      return
    }
    void ensureHlsMp3Cached(candidate.url, candidate.source, clientKey, true).catch(
      (error: unknown) => {
        if (error instanceof MediaPipeBusyError) return
        console.warn(
          `[stream.resolve] prefetch HLS falhou → "${candidate.title}":`,
          error instanceof Error ? error.message : error,
        )
      },
    )
    return
  }

  const job = ensureHlsMp3Cached(candidate.url, candidate.source, clientKey)
  const state = await waitForHlsMp3FirstBytes(hlsMp3OutPath(trackKey), job)
  console.log(
    `[stream.resolve] HLS pronto (${state}) key=${trackKey.slice(0, 10)} → "${candidate.title}"`,
  )
}

/**
 * Serve o MP3 enquanto o pipe ainda grava (tail do arquivo), sem esperar o
 * encode completo. Range no meio do arquivo continua aguardando o MP3 inteiro.
 */
async function serveGrowingMp3(
  req: express.Request,
  res: express.Response,
  filePath: string,
  job: Promise<string>,
): Promise<void> {
  setStreamCorsHeaders(res)
  res.status(200)
  res.setHeader('Content-Type', 'audio/mpeg')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Accept-Ranges', 'bytes')
  if (req.method === 'HEAD') {
    res.end()
    return
  }

  let jobSettled = false
  job.then(
    () => {
      jobSettled = true
    },
    () => {
      jobSettled = true
    },
  )

  let clientGone = false
  const markGone = () => {
    clientGone = true
  }
  req.on('close', markGone)
  res.on('close', markGone)

  const handle = await openFile(filePath, 'r')
  let offset = 0
  try {
    while (!clientGone) {
      const settledBeforeRead = jobSettled
      const chunk = Buffer.alloc(64 * 1024)
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
      if (bytesRead > 0) {
        offset += bytesRead
        if (!res.write(chunk.subarray(0, bytesRead))) {
          await new Promise<void>((resolve) => {
            res.once('drain', resolve)
            res.once('close', resolve)
          })
        }
        continue
      }
      if (settledBeforeRead) break
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  } finally {
    await handle.close().catch(() => undefined)
    res.end()
  }
}

function cleanupExpiredHlsMp3Files() {
  const now = Date.now()
  for (const [key, entry] of hlsMp3Ready) {
    if (now - entry.at <= HLS_MP3_TTL_MS) continue
    hlsMp3Ready.delete(key)
    try {
      if (existsSync(entry.path)) unlinkSync(entry.path)
    } catch {
      // ignore
    }
  }
  // Limpa órfãos azuri-hls-*.mp3 com mtime > 15 min
  try {
    for (const name of readdirSync(YT_DLP_TMP_DIR)) {
      if (!/^azuri-hls-[a-f0-9]+\.mp3$/i.test(name)) continue
      const full = join(YT_DLP_TMP_DIR, name)
      try {
        const st = statSync(full)
        if (now - st.mtimeMs > HLS_MP3_TTL_MS) unlinkSync(full)
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function guessAudioMimeFromChunk(buf: Buffer): string {
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return 'audio/webm'
  }
  if (buf.length >= 8 && buf.slice(4, 8).toString('ascii') === 'ftyp') {
    return 'audio/mp4'
  }
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    return 'audio/mpeg'
  }
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) {
    return 'audio/mpeg'
  }
  return 'audio/webm'
}

/**
 * YouTube: pipe direto yt-dlp → res (evita fetch 403 em googlevideo assinado).
 * Resolve assim que os primeiros bytes fluem (não espera o download inteiro).
 */
function mediaPipeClientKey(req: express.Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown'
}

function isPrefetchRequest(req?: express.Request): boolean {
  const value = req?.query.prefetch
  return value === '1' || value === 'true'
}

/**
 * Slot de pipe (limite de memória); aborta se o cliente sumiu durante a fila.
 * Prefetch (explícito ou ?prefetch=1) nunca despeja reprodução — lança MediaPipeBusyError.
 */
async function withMediaPipeSlot<T>(
  clientKey: string,
  mediaKey: string,
  run: (lease: MediaPipeLease) => Promise<T>,
  req?: express.Request,
  prefetch = isPrefetchRequest(req),
): Promise<T> {
  const lease = await acquireMediaPipeSlot(clientKey, mediaKey, { prefetch })
  if (req && (req.destroyed || req.socket.destroyed)) {
    lease.release()
    throw new Error('Cliente desconectou enquanto aguardava slot de pipe')
  }
  try {
    return await run(lease)
  } catch (error) {
    lease.release()
    throw error
  }
}

async function proxyYoutubeAudioViaYtDlp(
  req: express.Request,
  res: express.Response,
  webpageUrl: string,
): Promise<void> {
  assertTrustedMediaUrl(webpageUrl, 'yt-dlp youtube pipe')
  await withMediaPipeSlot(
    mediaPipeClientKey(req),
    webpageUrl,
    (lease) => runYoutubeAudioPipe(req, res, webpageUrl, lease),
    req,
  )
}

function runYoutubeAudioPipe(
  req: express.Request,
  res: express.Response,
  webpageUrl: string,
  lease: MediaPipeLease,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ytArgs = [
      '-m',
      'yt_dlp',
      '--no-part',
      '-f',
      'bestaudio/best',
      '-o',
      '-',
      '--no-playlist',
      '--no-warnings',
      ...ytDlpIsolationArgs(),
      ...ytDlpYoutubeExtraArgs(),
      webpageUrl,
    ]

    console.log(
      `[stream] YouTube pipe yt-dlp → ${webpageUrl.slice(0, 100)}`,
    )

    const yt = spawn('python', ytArgs, {
      ...ytDlpSpawnOptions(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let settled = false
    let gotBytes = false
    let stderr = ''
    let clientGone = false

    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(firstByteTimer)
      if (error) {
        try {
          yt.kill('SIGTERM')
        } catch {
          // ignore
        }
        if (!res.headersSent) reject(error)
        else {
          try {
            res.end()
          } catch {
            // ignore
          }
          resolve()
        }
        return
      }
      resolve()
    }

    const firstByteTimer = setTimeout(() => {
      if (!gotBytes) {
        finish(
          new Error(
            `yt-dlp YouTube pipe sem bytes em ${HLS_FIRST_BYTE_TIMEOUT_MS}ms`,
          ),
        )
      }
    }, HLS_FIRST_BYTE_TIMEOUT_MS)

    req.on('close', () => {
      clientGone = true
      try {
        yt.kill('SIGTERM')
      } catch {
        // ignore
      }
    })

    lease.onAbort((error) => {
      try {
        yt.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(error)
    })

    yt.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderr += text
      const line = text.trim()
      if (line) {
        console.warn(`[stream] yt-dlp youtube stderr: ${line.slice(0, 300)}`)
      }
      if (isYoutubeBotBlockMessage(text)) markYoutubeBotBlocked()
    })

    yt.stdout?.on('data', (chunk: Buffer) => {
      if (!chunk.length) return
      if (!gotBytes) {
        gotBytes = true
        clearTimeout(firstByteTimer)
        if (!res.headersSent) {
          setStreamCorsHeaders(res)
          res.status(200)
          res.setHeader('Content-Type', guessAudioMimeFromChunk(chunk))
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('Accept-Ranges', 'none')
        }
        if (req.method === 'HEAD') {
          res.end()
          try {
            yt.kill('SIGTERM')
          } catch {
            // ignore
          }
          finish()
          return
        }
        // Primeiros bytes OK — libera o handler (stream continua em background)
        finish()
      }
      if (clientGone || res.writableEnded || req.method === 'HEAD') return
      const ok = res.write(chunk)
      if (!ok) yt.stdout?.pause()
    })

    res.on('drain', () => {
      yt.stdout?.resume()
    })

    yt.on('error', (error) => {
      lease.release()
      finish(error)
    })
    yt.on('close', (code) => {
      lease.release()
      if (!gotBytes) {
        finish(
          new Error(
            `yt-dlp YouTube pipe falhou (code=${code}): ${stderr.trim().slice(0, 160) || 'sem saída'}`,
          ),
        )
        return
      }
      if (!res.writableEnded && !clientGone) {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
    })
  })
}

const FFMPEG_HTTP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

/** ffmpeg lendo a URL direta (MP3/HLS/AAC) e emitindo MP3 no stdout. */
function spawnFfmpegMp3FromUrl(inputUrl: string) {
  return spawn(
    ffmpegPath,
    [
      '-loglevel',
      'error',
      '-user_agent',
      FFMPEG_HTTP_USER_AGENT,
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '5',
      '-i',
      inputUrl,
      '-vn',
      '-acodec',
      'libmp3lame',
      '-b:a',
      '192k',
      '-f',
      'mp3',
      'pipe:1',
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
}

/**
 * URL direta (yt-dlp -g) → ffmpeg -i <url> → MP3 em disco (para Range / waiters).
 * Abort se ffmpeg ausente ou sem bytes em HLS_FIRST_BYTE_TIMEOUT_MS.
 */
function runYtDlpFfmpegPipeToMp3(
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
  outPath: string,
  clientKey: string,
  prefetch = false,
): Promise<string> {
  return withMediaPipeSlot(
    clientKey,
    mediaUrl,
    (lease) => runYtDlpFfmpegPipeToMp3WithLease(mediaUrl, source, outPath, lease),
    undefined,
    prefetch,
  )
}

async function runYtDlpFfmpegPipeToMp3WithLease(
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
  outPath: string,
  lease: MediaPipeLease,
): Promise<string> {
  if (!isFfmpegAvailable()) {
    throw new Error(`ffmpeg não disponível (${ffmpegPath})`)
  }
  assertTrustedMediaUrl(mediaUrl, 'ffmpeg mp3')
  const inputUrl = await resolveFfmpegInputUrl(mediaUrl, source)

  return new Promise((resolve, reject) => {
    const ff = spawnFfmpegMp3FromUrl(inputUrl)

    const out = createWriteStream(outPath)
    let settled = false
    let gotBytes = false
    let totalBytes = 0
    let ffStderr = ''

    const killChildren = () => {
      try {
        ff.kill('SIGTERM')
      } catch {
        // ignore
      }
      try {
        out.destroy()
      } catch {
        // ignore
      }
    }

    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(firstByteTimer)
      killChildren()
      lease.release()
      if (error) {
        try {
          if (existsSync(outPath)) unlinkSync(outPath)
        } catch {
          // ignore
        }
        reject(error)
        return
      }
      if (!existsSync(outPath) || statSync(outPath).size <= 0) {
        reject(new Error('ffmpeg gerou arquivo MP3 vazio'))
        return
      }
      resolve(outPath)
    }

    const firstByteTimer = setTimeout(() => {
      if (!gotBytes) {
        finish(
          new Error(
            `yt-dlp|ffmpeg sem bytes MP3 em ${HLS_FIRST_BYTE_TIMEOUT_MS}ms`,
          ),
        )
      }
    }, HLS_FIRST_BYTE_TIMEOUT_MS)

    lease.onAbort((error) => finish(error))

    ff.stdout.pipe(out)

    ff.stdout.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        gotBytes = true
        totalBytes += chunk.length
      }
    })

    ff.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      ffStderr += text
      const line = text.trim()
      if (line) console.warn(`[stream] ffmpeg stderr: ${line.slice(0, 300)}`)
    })

    ff.on('error', (error) => finish(error))
    out.on('error', (error) => finish(error))

    ff.on('close', (code) => {
      if (settled) return
      if (code !== 0 && code !== null) {
        try {
          out.destroy()
        } catch {
          // ignore
        }
        finish(
          new Error(
            `ffmpeg falhou (code=${code}): ${ffStderr.trim().slice(0, 160) || 'sem saída'}`,
          ),
        )
        return
      }
      const settleOk = () => {
        if (totalBytes > 0 || (existsSync(outPath) && statSync(outPath).size > 0)) {
          finish()
        } else {
          finish(new Error('ffmpeg gerou arquivo MP3 vazio'))
        }
      }
      out.once('finish', settleOk)
      try {
        out.end()
      } catch {
        settleOk()
      }
    })
  })
}

async function downloadHlsToMp3File(
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
  trackKey: string,
  clientKey: string,
  prefetch = false,
): Promise<string> {
  const outPath = hlsMp3OutPath(trackKey)
  console.log(
    `[stream] HLS→mp3 (yt-dlp|ffmpeg)${prefetch ? ' [prefetch]' : ''} source=${source} key=${trackKey.slice(0, 10)} → ${mediaUrl.slice(0, 100)}`,
  )
  // Sem ffmpeg / sem bytes: rejeita — NÃO envia AAC/TS cru ao <audio>
  return runYtDlpFfmpegPipeToMp3(mediaUrl, source, outPath, clientKey, prefetch)
}

async function ensureHlsMp3Cached(
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
  clientKey: string,
  prefetch = false,
): Promise<string> {
  cleanupExpiredHlsMp3Files()
  const trackKey = hlsTrackKey(mediaUrl, source)

  if (!isFfmpegAvailable()) {
    throw new Error(`ffmpeg não disponível (${ffmpegPath}) — pulando candidato HLS`)
  }

  const ready = hlsMp3Ready.get(trackKey)
  if (ready && existsSync(ready.path) && statSync(ready.path).size > 0) {
    ready.at = Date.now()
    return ready.path
  }

  const inflight = hlsMp3InFlight.get(trackKey)
  if (inflight) {
    if (!prefetch) promoteMediaPipe(mediaUrl)
    return inflight
  }

  const job = downloadHlsToMp3File(mediaUrl, source, trackKey, clientKey, prefetch)
    .then((filePath) => {
      hlsMp3Ready.set(trackKey, { path: filePath, at: Date.now() })
      return filePath
    })
    .finally(() => {
      if (hlsMp3InFlight.get(trackKey) === job) {
        hlsMp3InFlight.delete(trackKey)
      }
    })

  hlsMp3InFlight.set(trackKey, job)
  return job
}

/**
 * Stream progressivo: responde 200 audio/mpeg no primeiro byte do ffmpeg,
 * faz pipe simultâneo para res + arquivo tmp (Range subsequentes).
 * Se o processo sair sem bytes → rejeita (próximo candidato).
 */
function streamHlsMp3Progressive(
  req: express.Request,
  res: express.Response,
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
  trackKey: string,
): Promise<void> {
  return withMediaPipeSlot(
    mediaPipeClientKey(req),
    mediaUrl,
    (lease) =>
      streamHlsMp3ProgressiveWithLease(req, res, mediaUrl, source, trackKey, lease),
    req,
  )
}

async function streamHlsMp3ProgressiveWithLease(
  req: express.Request,
  res: express.Response,
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
  trackKey: string,
  lease: MediaPipeLease,
): Promise<void> {
  if (!isFfmpegAvailable()) {
    throw new Error(`ffmpeg não disponível (${ffmpegPath})`)
  }
  assertTrustedMediaUrl(mediaUrl, 'ffmpeg hls')
  const inputUrl = await resolveFfmpegInputUrl(mediaUrl, source)

  return new Promise((resolve, reject) => {
    const outPath = hlsMp3OutPath(trackKey)
    console.log(
      `[stream] HLS→mp3 progressivo (ffmpeg -i url) source=${source} key=${trackKey.slice(0, 10)} → ${mediaUrl.slice(0, 100)}`,
    )

    const ff = spawnFfmpegMp3FromUrl(inputUrl)

    const out = createWriteStream(outPath)
    let gotBytes = false
    let streamResolved = false
    let fileSettled = false
    let totalBytes = 0
    let ffStderr = ''
    let clientGone = false
    let resolveFile!: (path: string) => void
    let rejectFile!: (error: Error) => void

    const filePromise = new Promise<string>((resFile, rejFile) => {
      resolveFile = resFile
      rejectFile = rejFile
    })

    const job = filePromise.finally(() => {
      if (hlsMp3InFlight.get(trackKey) === job) {
        hlsMp3InFlight.delete(trackKey)
      }
    })
    hlsMp3InFlight.set(trackKey, job)

    const killChildren = () => {
      try {
        ff.kill('SIGTERM')
      } catch {
        // ignore
      }
    }

    const settleFileOk = () => {
      if (fileSettled) return
      fileSettled = true
      if (existsSync(outPath) && statSync(outPath).size > 0) {
        hlsMp3Ready.set(trackKey, { path: outPath, at: Date.now() })
        resolveFile(outPath)
      } else {
        try {
          if (existsSync(outPath)) unlinkSync(outPath)
        } catch {
          // ignore
        }
        rejectFile(new Error('ffmpeg gerou arquivo MP3 vazio'))
      }
    }

    const settleFileErr = (error: Error) => {
      if (fileSettled) return
      fileSettled = true
      try {
        if (existsSync(outPath)) unlinkSync(outPath)
      } catch {
        // ignore
      }
      rejectFile(error)
    }

    const failBeforeBytes = (error: Error) => {
      clearTimeout(firstByteTimer)
      killChildren()
      lease.release()
      try {
        out.destroy()
      } catch {
        // ignore
      }
      settleFileErr(error)
      if (!streamResolved) {
        streamResolved = true
        reject(error)
      }
    }

    const firstByteTimer = setTimeout(() => {
      if (!gotBytes) {
        failBeforeBytes(
          new Error(
            `yt-dlp|ffmpeg sem bytes MP3 em ${HLS_FIRST_BYTE_TIMEOUT_MS}ms`,
          ),
        )
      }
    }, HLS_FIRST_BYTE_TIMEOUT_MS)

    req.on('close', () => {
      clientGone = true
      // Mantém encode → arquivo para Ranges posteriores (despejável se faltar slot)
      lease.markIdle()
    })

    lease.onAbort((error) => {
      if (!gotBytes) {
        failBeforeBytes(error)
        return
      }
      killChildren()
      try {
        out.destroy()
      } catch {
        // ignore
      }
      settleFileErr(error)
      if (!clientGone && !res.writableEnded) {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
    })

    ff.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      ffStderr += text
      const line = text.trim()
      if (line) console.warn(`[stream] ffmpeg stderr: ${line.slice(0, 300)}`)
    })

    ff.stdout.on('data', (chunk: Buffer) => {
      if (!chunk.length) return
      totalBytes += chunk.length
      if (!gotBytes) {
        gotBytes = true
        clearTimeout(firstByteTimer)
        if (!res.headersSent) {
          setStreamCorsHeaders(res)
          res.status(200)
          res.setHeader('Content-Type', 'audio/mpeg')
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('Accept-Ranges', 'bytes')
        }
        if (req.method === 'HEAD') {
          res.end()
        }
        if (!streamResolved) {
          streamResolved = true
          resolve()
        }
      }
      try {
        out.write(chunk)
      } catch {
        // ignore
      }
      if (
        req.method !== 'HEAD' &&
        !clientGone &&
        !res.writableEnded &&
        res.headersSent
      ) {
        const ok = res.write(chunk)
        if (!ok) ff.stdout.pause()
      }
    })

    res.on('drain', () => {
      ff.stdout.resume()
    })

    out.on('error', (error) => {
      if (!gotBytes) failBeforeBytes(error)
      else settleFileErr(error)
    })

    ff.on('error', (error) => {
      if (!gotBytes) failBeforeBytes(error)
      else settleFileErr(error)
    })

    ff.on('close', (code) => {
      lease.release()
      if (code !== 0 && code !== null) {
        const err = new Error(
          `ffmpeg falhou (code=${code}): ${ffStderr.trim().slice(0, 160) || 'sem saída'}`,
        )
        if (!gotBytes) failBeforeBytes(err)
        else {
          try {
            out.destroy()
          } catch {
            // ignore
          }
          settleFileErr(err)
        }
        return
      }
      const onFinish = () => {
        if (totalBytes > 0) settleFileOk()
        else {
          const err = new Error('ffmpeg gerou arquivo MP3 vazio')
          if (!gotBytes) failBeforeBytes(err)
          else settleFileErr(err)
        }
      }
      out.once('finish', onFinish)
      try {
        out.end()
      } catch {
        onFinish()
      }
      if (!res.writableEnded && !clientGone && gotBytes) {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
    })
  })
}

/** Serve MP3 local com Accept-Ranges / Content-Range reais. */
function serveLocalMp3WithRange(
  req: express.Request,
  res: express.Response,
  filePath: string,
): void {
  const size = statSync(filePath).size
  setStreamCorsHeaders(res)
  res.setHeader('Content-Type', 'audio/mpeg')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'no-store')

  const rangeHeader = req.headers.range
  if (typeof rangeHeader === 'string' && rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
    if (!match) {
      res.status(416)
      res.setHeader('Content-Range', `bytes */${size}`)
      res.end()
      return
    }
    let start = match[1] ? Number(match[1]) : 0
    let end = match[2] ? Number(match[2]) : size - 1
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
      start = 0
    }
    if (end >= size) end = size - 1
    if (start > end || start >= size) {
      res.status(416)
      res.setHeader('Content-Range', `bytes */${size}`)
      res.end()
      return
    }
    const chunkSize = end - start + 1
    res.status(206)
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    res.setHeader('Content-Length', String(chunkSize))
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(filePath, { start, end })
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end()
      else res.end()
    })
    stream.pipe(res)
    return
  }

  res.status(200)
  res.setHeader('Content-Length', String(size))
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(filePath)
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end()
    else res.end()
  })
  stream.pipe(res)
}

/**
 * HLS SoundCloud/YouTube: stream progressivo imediato (ffmpeg stdout → res)
 * + cache em tmpdir para Ranges posteriores (lock in-flight).
 */
async function proxyAudioViaYtDlpPipe(
  req: express.Request,
  res: express.Response,
  mediaUrl: string,
  source: 'youtube' | 'soundcloud',
): Promise<void> {
  cleanupExpiredHlsMp3Files()
  const trackKey = hlsTrackKey(mediaUrl, source)

  if (!isFfmpegAvailable()) {
    throw new Error(
      `ffmpeg não disponível (${ffmpegPath}) — pulando candidato HLS`,
    )
  }

  const ready = hlsMp3Ready.get(trackKey)
  if (ready && existsSync(ready.path) && statSync(ready.path).size > 0) {
    ready.at = Date.now()
    serveLocalMp3WithRange(req, res, ready.path)
    return
  }

  const rangeHeader =
    typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
  const rangeMatch = rangeHeader
    ? /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
    : null
  const rangeStart = rangeMatch?.[1] ? Number(rangeMatch[1]) : 0
  const wantsMidRange =
    Boolean(rangeMatch) && Number.isFinite(rangeStart) && rangeStart > 0

  // Pipe já em andamento (ex.: pré-aquecido pelo /resolve): serve o arquivo crescendo
  const inflight = hlsMp3InFlight.get(trackKey)
  if (inflight && !wantsMidRange) {
    if (!isPrefetchRequest(req)) promoteMediaPipe(mediaUrl)
    const outPath = hlsMp3OutPath(trackKey)
    const state = await waitForHlsMp3FirstBytes(outPath, inflight)
    if (state === 'done') {
      serveLocalMp3WithRange(req, res, await inflight)
    } else {
      await serveGrowingMp3(req, res, outPath, inflight)
    }
    return
  }

  // Range no meio do arquivo: espera o MP3 completar no disco
  if (wantsMidRange || inflight) {
    const filePath = await ensureHlsMp3Cached(
      mediaUrl,
      source,
      mediaPipeClientKey(req),
      isPrefetchRequest(req),
    )
    serveLocalMp3WithRange(req, res, filePath)
    return
  }

  // Primeira requisição: 200 imediato + pipe progressivo
  await streamHlsMp3Progressive(req, res, mediaUrl, source, trackKey)
}

async function proxyAudioFromUrl(
  req: express.Request,
  res: express.Response,
  sourceUrl: string,
  /** Upstream aceitou (headers prestes a sair) — antes de transmitir o corpo. */
  onStart?: () => void,
) {
  // UA desktop padrão; YouTube 403 cai no pipe yt-dlp (player_client=default)
  const headers: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: '*/*',
  }

  if (typeof req.headers.range === 'string' && req.headers.range) {
    headers.Range = req.headers.range
  }

  assertTrustedMediaUrl(sourceUrl, 'proxy de áudio')
  const upstream = await fetch(sourceUrl, { headers })
  if (upstream.url && upstream.url !== sourceUrl) {
    assertTrustedMediaUrl(upstream.url, 'redirect do proxy de áudio')
  }

  if (!upstream.ok && upstream.status !== 206) {
    throw new Error(`Upstream HTTP ${upstream.status}`)
  }

  onStart?.()
  setStreamCorsHeaders(res)
  res.status(upstream.status)

  const contentType =
    upstream.headers.get('content-type') || guessMimeFromUrl(sourceUrl)
  res.setHeader('Content-Type', contentType)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Accept-Ranges', 'bytes')

  const contentLength = upstream.headers.get('content-length')
  if (contentLength) res.setHeader('Content-Length', contentLength)

  const contentRange = upstream.headers.get('content-range')
  if (contentRange) res.setHeader('Content-Range', contentRange)

  if (req.method === 'HEAD' || !upstream.body) {
    res.end()
    return
  }

  const reader = upstream.body.getReader()
  let cancelled = false

  req.on('close', () => {
    cancelled = true
    void reader.cancel().catch(() => undefined)
  })

  try {
    while (!cancelled) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      if (!res.write(Buffer.from(value))) {
        await new Promise<void>((resolve) => res.once('drain', resolve))
      }
    }
    res.end()
  } catch (error) {
    console.error('Erro ao proxyar áudio:', error)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Falha ao transmitir áudio' })
    } else {
      res.end()
    }
  }
}

function buildStreamQueryParams(
  input: StreamResolveInput,
  quality: StreamQuality,
): URLSearchParams {
  const params = new URLSearchParams()
  params.set('query', input.query)
  if (input.title) params.set('title', input.title)
  if (input.artist) params.set('artist', input.artist)
  if (input.expectedDuration && input.expectedDuration > 0) {
    params.set('duration', String(Math.round(input.expectedDuration)))
  }
  params.set('mode', input.mode || 'audio')
  params.set('quality', quality)
  if (input.preferSource) params.set('preferSource', input.preferSource)
  if (input.excludeSource) params.set('excludeSource', input.excludeSource)
  if (input.bypassCache) params.set('bypassCache', '1')
  if (input.forceTranscode) params.set('forceTranscode', '1')
  return params
}

function buildStreamProxyPath(
  input: StreamResolveInput,
  quality: StreamQuality,
): string {
  return `/api/stream?${buildStreamQueryParams(input, quality).toString()}`
}

/** Alias CORS explícito para Web Audio API (Equalizador). */
function buildCorsStreamProxyPath(
  input: StreamResolveInput,
  quality: StreamQuality,
): string {
  return `/api/stream/proxy?${buildStreamQueryParams(input, quality).toString()}`
}

type StreamResolveResponseCacheEntry = {
  body: ReturnType<typeof buildStreamResolveResponse>
  resolved: ResolvedStream
  isHls: boolean
}

const streamResolveResponseCache = new TtlCache<StreamResolveResponseCacheEntry>()

function streamResolveResponseCacheKey(
  input: StreamResolveInput,
  quality: StreamQuality,
): string {
  return [
    streamCacheKey(input),
    quality,
    input.preferSource ?? '',
    input.excludeSource ?? '',
    input.forceTranscode ? 'transcode' : '',
  ].join('::')
}

/** HIT reidrata o vencedor usado pelo proxy /api/stream (sem nova busca). */
function readCachedStreamResolve(
  input: StreamResolveInput,
  quality: StreamQuality,
  clientKey: string,
  prefetch: boolean,
): StreamResolveResponseCacheEntry | null {
  const key = streamResolveResponseCacheKey(input, quality)
  const hit = streamResolveResponseCache.get(key)?.value
  if (!hit) return null
  if (
    hit.resolved.source === 'youtube' &&
    !hit.resolved.youtubeEmbed &&
    isYoutubeBotBlocked()
  ) {
    streamResolveResponseCache.delete(key)
    return null
  }
  if (
    hit.isHls &&
    !hit.resolved.youtubeEmbed &&
    shouldSkipSoundCloudTranscode(input) &&
    !isHlsMp3AlreadyWarm(hit.resolved)
  ) {
    // Servir este HIT abriria o pipe HLS no /api/stream — re-resolve (embed / MP3 direto)
    streamResolveResponseCache.delete(key)
    return null
  }
  if (!hit.resolved.youtubeEmbed) {
    if (!readStreamWinner(input)) {
      rememberStreamWinner(input, hit.resolved, hit.isHls)
    }
    if (hit.isHls && !prefetch) {
      void prewarmHlsCandidate(hit.resolved, clientKey).catch(() => undefined)
    }
  }
  return hit
}

function writeCachedStreamResolve(
  input: StreamResolveInput,
  quality: StreamQuality,
  resolved: ResolvedStream,
  body: StreamResolveResponseCacheEntry['body'],
): void {
  // Embed é estado transitório: expira junto com o cooldown anti-bot
  const ttl = resolved.youtubeEmbed
    ? Math.min(MEMORY_CACHE_TTL_MS, youtubeBotBlockRemainingMs())
    : MEMORY_CACHE_TTL_MS
  const isHls =
    readStreamWinner(input)?.isHls ?? resolved.source === 'soundcloud'
  streamResolveResponseCache.set(
    streamResolveResponseCacheKey(input, quality),
    { body, resolved, isHls },
    ttl,
  )
}

/** Resolve metadados JSON (fallback YouTube / embeds). Sempre mode=audio. */
app.get('/api/stream/resolve', async (req, res) => {
  try {
    const input = readStreamQueryInput(req)
    if (!input) {
      res.status(400).json({
        error: 'Informe query ou title (+ artist opcional)',
      })
      return
    }

    // Fluxo de áudio nunca reutiliza resolução de vídeo
    input.mode = 'audio'

    const quality = parseStreamQuality(req.query.quality)
    const responseCacheKey = streamResolveResponseCacheKey(input, quality)
    const responseHit = streamResolveResponseCache.get(responseCacheKey)
    const ignoreBypassForFreshCache =
      Boolean(input.bypassCache) &&
      Boolean(responseHit) &&
      responseHit!.ageMs < BYPASS_CACHE_RESPECT_FRESH_MS

    if (!input.bypassCache || ignoreBypassForFreshCache) {
      if (ignoreBypassForFreshCache) {
        console.log(
          `[stream.resolve] Ignorando bypassCache=1 — cache válido há ${Math.round(responseHit!.ageMs / 1000)}s (<10min)`,
        )
      }
      const cached = readCachedStreamResolve(
        input,
        quality,
        mediaPipeClientKey(req),
        isPrefetchRequest(req),
      )
      if (cached) {
        setStreamCorsHeaders(res)
        res.setHeader(
          'X-Azuri-Cache',
          ignoreBypassForFreshCache ? 'HIT-BYPASS-IGNORED' : 'HIT',
        )
        res.json(cached.body)
        return
      }
    }

    const resolved = await resolveStreamResult(
      input,
      quality,
      mediaPipeClientKey(req),
      isPrefetchRequest(req),
    )
    if (!resolved) {
      // Log resumo detalhado já emitido em resolveStreamResult ([stream.resolve] 404)
      console.warn('[stream.resolve] HTTP 404', {
        query: input.query,
        title: input.title ?? null,
        artist: input.artist ?? null,
        duration: input.expectedDuration ?? null,
      })
      res.status(404).json({ error: 'Vídeo não encontrado' })
      return
    }

    const body = buildStreamResolveResponse(resolved, input, quality)
    writeCachedStreamResolve(input, quality, resolved, body)
    setStreamCorsHeaders(res)
    res.json(body)
  } catch (error) {
    console.error('Erro ao resolver stream:', error)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Falha ao resolver vídeo' })
    }
  }
})

/**
 * Proxy de áudio com CORS liberado para Web Audio API.
 * Aceita query + title/artist/duration para casamento multi-candidato.
 * quality: low | normal | medium | high | ultra | hifi → bitrate via yt-dlp.
 * ?resolve=1 mantém compatibilidade com clientes que esperam JSON { videoId }.
 */
async function handleStreamRequest(
  req: express.Request,
  res: express.Response,
) {
  // CORS cedo — MediaElementSource / AnalyserNode exigem Access-Control-Allow-Origin
  setStreamCorsHeaders(res)
  try {
    const input = readStreamQueryInput(req)
    if (!input) {
      res.status(400).json({
        error: 'Informe query ou title (+ artist opcional)',
      })
      return
    }

    // Fluxo de áudio nunca reutiliza resolução de vídeo
    input.mode = 'audio'

    const quality = parseStreamQuality(req.query.quality)
    const wantsJson =
      req.query.resolve === '1' ||
      req.query.format === 'json' ||
      (typeof req.headers.accept === 'string' &&
        req.headers.accept.includes('application/json') &&
        !req.headers.accept.includes('audio/'))

    if (wantsJson) {
      const resolved = await resolveStreamResult(
        input,
        quality,
        mediaPipeClientKey(req),
        isPrefetchRequest(req),
      )
      if (!resolved) {
        res.status(404).json({ error: 'Vídeo não encontrado' })
        return
      }
      setStreamCorsHeaders(res)
      res.json(buildStreamResolveResponse(resolved, input, quality))
      return
    }

    // Prefetch de áudio com pipe ativo: ignora (nunca derruba a faixa tocando)
    if (isPrefetchRequest(req) && hasActiveMediaPipes()) {
      res.setHeader('X-Azuri-Prefetch', 'skipped-busy')
      res.status(204).end()
      return
    }

    const streamed = await resolveAndProxyPlayableStream(req, res, input, quality)
    if (!streamed && !res.headersSent) {
      setStreamCorsHeaders(res)
      res.status(404).json({ error: 'Stream de áudio indisponível' })
    }
  } catch (error) {
    if (error instanceof MediaPipeBusyError) {
      if (!res.headersSent) {
        res.setHeader('X-Azuri-Prefetch', 'skipped-busy')
        res.status(204).end()
      }
      return
    }
    if (error instanceof HeavyTaskOverloadedError) {
      console.warn('[stream] load-shed no proxy — servidor sobrecarregado')
      if (!res.headersSent) {
        setStreamCorsHeaders(res)
        res.status(503).json({
          error: 'Servidor ocupado — tente youtube-embed ou aguarde',
          loadShed: true,
        })
      }
      return
    }
    console.error('Erro detalhado:', error)
    if (!res.headersSent) {
      setStreamCorsHeaders(res)
      res.status(500).json({ error: 'Falha ao resolver stream de áudio' })
    }
  }
}

app.get('/api/stream', handleStreamRequest)
app.head('/api/stream', handleStreamRequest)

/**
 * Alias explícito de proxy CORS (mode: 'proxy' no /resolve).
 * Mesmo handler de /api/stream — Equalizador / createMediaElementSource.
 */
app.get('/api/stream/proxy', handleStreamRequest)
app.head('/api/stream/proxy', handleStreamRequest)

app.options('/api/stream', (_req, res) => {
  setStreamCorsHeaders(res)
  res.status(204).end()
})

app.options('/api/stream/proxy', (_req, res) => {
  setStreamCorsHeaders(res)
  res.status(204).end()
})

app.options('/api/stream/resolve', (_req, res) => {
  setStreamCorsHeaders(res)
  res.status(204).end()
})

/** ——— Videoclipe oficial (Modo Vídeo) ——— */

type OfficialVideoCandidate = {
  videoId: string
  title: string
  duration: number
  channel?: string
  description?: string
  thumbnail: string
}

type VideoKind = 'official_clip' | 'visualizer' | 'lyric_video' | 'other'

type OfficialVideoAlternative = {
  videoId: string
  title: string
  channel?: string
  thumbnail: string
  isOfficialClip: boolean
  videoKind: VideoKind
}

type OfficialVideoResult = {
  videoId: string
  title: string
  channel?: string
  thumbnail: string
  isOfficialClip: boolean
  videoKind: VideoKind
  alternatives: OfficialVideoAlternative[]
}

const VIDEO_CACHE_TTL_MS = 1000 * 60 * 60 * 6
const VIDEO_NEGATIVE_CACHE_TTL_MS = 1000 * 60 * 2
const STREAM_VIDEO_CACHE_PREFIX = 'azuri_stream_video_'
/** Videoclipe: LRU 500 / 6h (null = miss negativo com TTL curto via wrapper). */
const videoResolveCache = new LRUCache<string, OfficialVideoResult | null>(
  500,
  VIDEO_CACHE_TTL_MS,
)
/** Deduplica rajadas simultâneas com o mesmo title+artist. */
const videoResolveInFlight = new Map<
  string,
  Promise<OfficialVideoResult | null>
>()

const VIDEO_REJECT_TERMS = [
  'reaction',
  'gameplay',
  'review',
  'tutorial',
  'full album',
  '1 hour',
  '1hora',
  '10 hour',
  'slowed',
  'reverb',
  'sped up',
  'speed up',
  'nightcore',
  'karaoke',
  'karaokê',
  'instrumental',
  'off vocal',
  'off-vocal',
  'offvocal',
  'inst.',
  'no vocals',
  'no vocal',
  'backing track',
  'bgm',
  'cover',
  'mashup',
  'bootleg',
  'shorts',
  'fan cam',
  'fancam',
  'fan-cam',
] as const

/** Áudio estático — rejeitar no mode=video. */
const VIDEO_AUDIO_ONLY_TERMS = [
  'provided to youtube',
  'official audio',
  'audio only',
  'audio oficial',
] as const

function youtubeThumbnail(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
}

/** Cache / dedupe por title + artist (sem duration). */
function videoCacheKey(title: string, artist: string): string {
  return `${STREAM_VIDEO_CACHE_PREFIX}${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`
}

function hasOfficialMvMarkers(candidateTitle: string): boolean {
  const raw = candidateTitle
  const lower = candidateTitle.toLowerCase()
  return (
    /【\s*mv\s*】/i.test(raw) ||
    /\[\s*mv\s*\]/i.test(raw) ||
    /\bofficial\s*music\s*video\b/i.test(lower) ||
    /\bofficial\s*video\b/i.test(lower) ||
    /\bofficial\s*mv\b/i.test(lower) ||
    /(^|[^a-z0-9])mv([^a-z0-9]|$)/i.test(lower)
  )
}

function hasRejectedVideoContext(
  candidateTitle: string,
  expectedTitle: string,
  candidateChannel?: string,
): boolean {
  // Instrumental/off-vocal: bloqueio com match normalizado (karaokê, etc.)
  if (
    nonVocalStreamPenalty(candidateTitle, candidateChannel, expectedTitle) <=
    -1000
  ) {
    return true
  }
  const candidate = normalizeForNonVocalMatch(
    `${candidateTitle} ${candidateChannel ?? ''}`,
  )
  const expected = normalizeForNonVocalMatch(expectedTitle)
  for (const phrase of VIDEO_REJECT_TERMS) {
    const needle = normalizeForNonVocalMatch(phrase)
    if (candidate.includes(needle) && !expected.includes(needle)) {
      return true
    }
  }
  return false
}

/** Canais Art Track / Topic do YouTube Music. */
function isArtTrackChannel(channel?: string): boolean {
  return isTopicChannel(channel)
}

function isArtTrackDescription(description?: string): boolean {
  if (!description?.trim()) return false
  return /Provided to YouTube by|Auto-generated by YouTube/i.test(description)
}

function isArtTrackCandidate(candidate: OfficialVideoCandidate): boolean {
  return (
    isArtTrackChannel(candidate.channel) ||
    isArtTrackDescription(candidate.description)
  )
}

function isAudioOnlyVideoCandidate(candidate: OfficialVideoCandidate): boolean {
  if (isArtTrackCandidate(candidate)) return true
  const title = candidate.title.toLowerCase()
  return VIDEO_AUDIO_ONLY_TERMS.some((term) => title.includes(term))
}

function detectVideoKind(candidate: OfficialVideoCandidate): VideoKind {
  if (isAudioOnlyVideoCandidate(candidate)) return 'other'

  const title = candidate.title.toLowerCase()
  const channel = candidate.channel ?? ''

  if (hasOfficialMvMarkers(candidate.title) || isVevoChannel(channel)) {
    return 'official_clip'
  }

  if (
    /clipe\s*oficial|videoclipe\s*oficial/.test(title)
  ) {
    return 'official_clip'
  }

  if (/official\s*visuali[sz]er|visuali[sz]er/.test(title)) {
    return 'visualizer'
  }

  if (/lyric\s*video|letra\s*(oficial|video)?|official\s*lyric/.test(title)) {
    return 'lyric_video'
  }

  return 'other'
}

function videoKindBonus(kind: VideoKind): number {
  switch (kind) {
    case 'official_clip':
      return 120
    case 'visualizer':
      return 60
    case 'lyric_video':
      return 30
    default:
      return 0
  }
}

/**
 * Pontua candidato de videoclipe (mode=video).
 * Hierarquia: Clipe Oficial (+120) > Visualizer (+60) > Lyric Video (+30).
 * Título e artista pontuados separadamente; duração com tolerância ±20s
 * (clipes costumam ter intro/créditos maiores que o áudio).
 * Bloqueia reaction / gameplay / karaoke / instrumental / nightcore / slowed.
 */
function scoreVideoCandidate(
  candidate: OfficialVideoCandidate,
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
  artistParts?: { primary: string; groupOrLast: string },
): number {
  if (!candidate.videoId || !candidate.title?.trim()) {
    return Number.NEGATIVE_INFINITY
  }
  if (
    hasRejectedVideoContext(
      candidate.title,
      expectedTitle,
      candidate.channel,
    )
  ) {
    return Number.NEGATIVE_INFINITY
  }
  if (expectedTitle && !titleKeywordsPresent(expectedTitle, candidate.title)) {
    return Number.NEGATIVE_INFINITY
  }

  const artTrack = isArtTrackCandidate(candidate)
  const audioOnly = isAudioOnlyVideoCandidate(candidate)
  const kind = detectVideoKind(candidate)
  let score = 0

  if (audioOnly || artTrack) {
    score -= 150
  }

  // Valorize 【MV】 / MV / Official Music Video / Official Video
  if (hasOfficialMvMarkers(candidate.title)) {
    score += 55
  }

  // Similaridade do TÍTULO (separada do artista)
  if (expectedTitle) {
    const titleSim = tokenSimilarity(expectedTitle, candidate.title)
    score += titleSim * 48
    if (titleFullyPresentInCandidate(expectedTitle, candidate.title)) {
      score += 22
    }
  }

  // Similaridade do ARTISTA (primary + grupo/último)
  const primary = artistParts?.primary || expectedArtist
  const groupOrLast = artistParts?.groupOrLast || expectedArtist
  if (primary) {
    const channelIsArtTrack = isArtTrackChannel(candidate.channel)
    const inTitle = isArtistMatch(primary, candidate.title)
    const inChannel =
      candidate.channel && !channelIsArtTrack
        ? isArtistMatch(primary, candidate.channel)
        : false
    const groupInTitle =
      groupOrLast &&
      groupOrLast.toLowerCase() !== primary.toLowerCase() &&
      isArtistMatch(groupOrLast, candidate.title)
    const groupInChannel =
      groupOrLast &&
      groupOrLast.toLowerCase() !== primary.toLowerCase() &&
      candidate.channel &&
      !channelIsArtTrack
        ? isArtistMatch(groupOrLast, candidate.channel)
        : false

    if (inTitle || inChannel || groupInTitle || groupInChannel) {
      score += inTitle && inChannel ? 38 : 30
      if (groupInTitle || groupInChannel) score += 10
    } else if (!artTrack) {
      score -= 18
    }

    if ((inChannel || groupInChannel) && !channelIsArtTrack) {
      score += 20
    }

    if (
      (isVevoChannel(candidate.channel) || inChannel || groupInChannel) &&
      kind === 'official_clip'
    ) {
      score += 15
    }
  }

  score += videoKindBonus(kind)

  // Tolerância de duração ±20s para videoclipes
  if (expectedDuration > 0) {
    const candDur = candidate.duration > 0 ? candidate.duration : 0
    if (candDur <= 0) {
      score -= 6
    } else {
      const diff = Math.abs(candDur - expectedDuration)
      if (diff > 20) {
        return Number.NEGATIVE_INFINITY
      }
      if (diff <= 5) score += 35
      else if (diff <= 10) score += 24
      else if (diff <= 15) score += 14
      else score += 6
    }
  }

  return score
}

async function searchYoutubeVideoCandidates(
  searchQuery: string,
  limit = 5,
): Promise<OfficialVideoCandidate[]> {
  try {
    // Metadados leves: permitido sob anti-bot (só download pesado é bloqueado)
    const results = await safePlayDlYoutubeSearch(searchQuery, limit, {
      allowDuringBotLock: true,
    })
    if (!results) return []
    return results
      .filter((item) => item?.id)
      .map((raw) => {
        const videoId = String(raw.id)
        return {
          videoId,
          title: raw.title ?? '',
          duration: Number(raw.durationInSec) || 0,
          channel: raw.channel?.name ?? undefined,
          description: raw.description?.trim() || undefined,
          thumbnail: youtubeThumbnail(videoId),
        }
      })
  } catch (error) {
    console.warn(`[video] yt search falhou para "${searchQuery}":`, error)
    return []
  }
}

function toVideoAlternative(
  candidate: OfficialVideoCandidate,
): OfficialVideoAlternative {
  const videoKind = detectVideoKind(candidate)
  return {
    videoId: candidate.videoId,
    title: candidate.title,
    channel: candidate.channel,
    thumbnail: candidate.thumbnail,
    isOfficialClip: videoKind === 'official_clip' || videoKind === 'visualizer',
    videoKind,
  }
}

function streamCandidateToOfficialVideo(
  candidate: StreamCandidate,
): OfficialVideoCandidate | null {
  if (candidate.source !== 'youtube') return null
  const videoId = candidate.id.replace(/^yt-/i, '').trim()
  if (!videoId || !YOUTUBE_VIDEO_ID_RE.test(videoId)) {
    const fromUrl = candidate.url.match(/[?&]v=([\w-]{6,20})/)
    const id = fromUrl?.[1]
    if (!id) return null
    return {
      videoId: id,
      title: candidate.title,
      duration: candidate.duration,
      channel: candidate.channel,
      thumbnail: youtubeThumbnail(id),
    }
  }
  return {
    videoId,
    title: candidate.title,
    duration: candidate.duration,
    channel: candidate.channel,
    thumbnail: youtubeThumbnail(videoId),
  }
}

async function resolveOfficialMusicVideo(input: {
  title: string
  artist: string
  expectedDuration: number
  /** Ignora cache (ex.: botão Tentar novamente). */
  refresh?: boolean
  /** videoId a pular no refresh (clipe já exibido). */
  excludeVideoId?: string
}): Promise<OfficialVideoResult | null> {
  const title = input.title.trim()
  const artist = input.artist.trim()
  if (!title) return null

  const cacheKey = videoCacheKey(title, artist)
  /** Em refresh=1, pula o vídeo já servido (Trocar clipe / Tentar novamente). */
  let skipVideoId: string | undefined
  if (!input.refresh) {
    const cached = videoResolveCache.get(cacheKey)
    if (cached) return cached.value

    const inflight = videoResolveInFlight.get(cacheKey)
    if (inflight) return inflight
  } else {
    const prev = videoResolveCache.get(cacheKey)
    const fromCache = prev?.value?.videoId
    const fromClient = input.excludeVideoId?.trim()
    skipVideoId =
      (fromClient && YOUTUBE_VIDEO_ID_RE.test(fromClient) ? fromClient : undefined) ||
      fromCache
    videoResolveCache.delete(cacheKey)
  }

  let run!: Promise<OfficialVideoResult | null>
  run = (async (): Promise<OfficialVideoResult | null> => {
    try {
      return await withHardTimeout(
        resolveOfficialMusicVideoUncached(
          input,
          cacheKey,
          title,
          artist,
          skipVideoId,
        ),
        VIDEO_RESOLVE_HARD_TIMEOUT_MS,
        () => {
          console.warn(
            `[video] timeout global ${VIDEO_RESOLVE_HARD_TIMEOUT_MS}ms → ${cacheKey.slice(0, 120)}`,
          )
          return null
        },
      )
    } finally {
      if (videoResolveInFlight.get(cacheKey) === run) {
        videoResolveInFlight.delete(cacheKey)
      }
    }
  })()

  videoResolveInFlight.set(cacheKey, run)
  return run
}

type ScoredVideoCandidate = {
  candidate: OfficialVideoCandidate
  score: number
  kind: VideoKind
  audioOnly: boolean
}

function scoreOfficialVideoPool(
  candidates: OfficialVideoCandidate[],
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
  artistParts: { primary: string; groupOrLast: string },
): ScoredVideoCandidate[] {
  const scored: ScoredVideoCandidate[] = []
  for (const candidate of candidates) {
    const score = scoreVideoCandidate(
      candidate,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      artistParts,
    )
    if (!Number.isFinite(score) || score === Number.NEGATIVE_INFINITY) continue
    scored.push({
      candidate,
      score,
      kind: detectVideoKind(candidate),
      audioOnly: isAudioOnlyVideoCandidate(candidate),
    })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored
}

/**
 * Ranking: official MV → visualizer / lyric → canal oficial ou Topic.
 * Em refresh, pula o vídeo anterior se houver outro candidato.
 */
function pickBestOfficialVideo(
  scored: ScoredVideoCandidate[],
  skipVideoId?: string,
): ScoredVideoCandidate | null {
  const visualCandidates = scored.filter((item) => !item.audioOnly)
  const audioOnlyFallback = scored.filter((item) => item.audioOnly)

  const applySkip = <T extends ScoredVideoCandidate>(pool: T[]): T[] => {
    if (!skipVideoId || pool.length <= 1) return pool
    const filtered = pool.filter((item) => item.candidate.videoId !== skipVideoId)
    return filtered.length > 0 ? filtered : pool
  }

  const visual = applySkip(visualCandidates)
  const audioOnly = applySkip(audioOnlyFallback)

  return (
    visual.find(
      (item) => item.kind === 'official_clip' && item.score >= 20,
    ) ??
    visual.find(
      (item) =>
        (item.kind === 'visualizer' || item.kind === 'lyric_video') &&
        item.score >= 5,
    ) ??
    visual.find((item) => item.score >= 15) ??
    // Canal oficial / Topic (art track) como último recurso visual/áudio
    audioOnly.find((item) => item.score >= -40) ??
    null
  )
}

async function resolveOfficialMusicVideoUncached(
  input: {
    title: string
    artist: string
    expectedDuration: number
    refresh?: boolean
  },
  cacheKey: string,
  title: string,
  artist: string,
  skipVideoId?: string,
): Promise<OfficialVideoResult | null> {
  const artistParts = parseStreamArtistParts(artist)
  const primaryArtist = artistParts.primary
  const groupOrLastArtist = artistParts.groupOrLast
  const cleanTitle =
    sanitizeYtSearchText(cleanLyricsTitle(title) || title) || title.trim()
  const artistForQuery =
    sanitizeYtSearchText(primaryArtist || artist) || artist.trim()

  const seenIds = new Set<string>()
  const candidates: OfficialVideoCandidate[] = []

  const pushCandidate = (candidate: OfficialVideoCandidate) => {
    if (!candidate.videoId || seenIds.has(candidate.videoId)) return
    seenIds.add(candidate.videoId)
    candidates.push(candidate)
  }

  const pushFromStream = (items: StreamCandidate[]) => {
    for (const item of items) {
      const mapped = streamCandidateToOfficialVideo(item)
      if (mapped) pushCandidate(mapped)
    }
  }

  const expectedTitle = cleanTitle || title
  let youtubeiCount = 0

  // 1) Busca leve youtubei: "${artist} ${title} official music video"
  const officialQuery = [artistForQuery, cleanTitle, 'official music video']
    .filter(Boolean)
    .join(' ')
    .trim()
  if (officialQuery) {
    const officialBatch = await searchYoutubeWebLight(
      officialQuery,
      8,
      YOUTUBE_HTTP_FALLBACK_TIMEOUT_MS,
      'video.youtubei',
    )
    youtubeiCount += officialBatch.length
    pushFromStream(officialBatch)
  }

  let scored = scoreOfficialVideoPool(
    candidates,
    expectedTitle,
    artist,
    input.expectedDuration,
    artistParts,
  )

  // 2) Sem candidato válido → segunda busca rápida "${artist} ${title}"
  if (scored.length === 0) {
    const looseQuery = [artistForQuery, cleanTitle].filter(Boolean).join(' ').trim()
    if (looseQuery && looseQuery.toLowerCase() !== officialQuery.toLowerCase()) {
      const looseBatch = await searchYoutubeWebLight(
        looseQuery,
        8,
        YOUTUBE_HTTP_FALLBACK_TIMEOUT_MS,
        'video.youtubei',
      )
      youtubeiCount += looseBatch.length
      pushFromStream(looseBatch)
      scored = scoreOfficialVideoPool(
        candidates,
        expectedTitle,
        artist,
        input.expectedDuration,
        artistParts,
      )
    }
  }

  console.log(
    `[video.youtubei] totalCandidates=${youtubeiCount} scored=${scored.length} query="${officialQuery || title}"`,
  )

  // 3) Fallback play-dl / yt-dlp só se youtubei não rendeu score válido
  if (scored.length === 0) {
    const searchJobs: Array<{ query: string; limit: number }> = []
    if (primaryArtist && cleanTitle) {
      searchJobs.push({
        query: `${primaryArtist} ${cleanTitle} official mv`,
        limit: 6,
      })
    }
    if (
      groupOrLastArtist &&
      cleanTitle &&
      groupOrLastArtist.toLowerCase() !== primaryArtist.toLowerCase()
    ) {
      searchJobs.push({
        query: `${groupOrLastArtist} ${cleanTitle} mv`,
        limit: 6,
      })
    }
    if (cleanTitle && primaryArtist) {
      searchJobs.push({
        query: `${cleanTitle} ${primaryArtist} official video`,
        limit: 5,
      })
    } else if (cleanTitle) {
      searchJobs.push({
        query: `${cleanTitle} official music video`,
        limit: 5,
      })
    }

    const uniqueJobs = [
      ...new Map(
        searchJobs.map((job) => [job.query.toLowerCase(), job]),
      ).values(),
    ]

    const skipHeavyYtDlp = isYoutubeBotBlocked()
    if (skipHeavyYtDlp) {
      console.warn(
        `[video] anti-bot ativo — pulando yt-dlp (youtubei já tentado) → "${uniqueJobs[0]?.query ?? title}"`,
      )
    }

    await Promise.all(
      uniqueJobs.map(async (job) => {
        const [playResults, ytDlpResults] = await Promise.all([
          searchYoutubeVideoCandidates(job.query, job.limit),
          skipHeavyYtDlp
            ? Promise.resolve([] as StreamCandidate[])
            : searchYtDlpCandidates(job.query, 'youtube', job.limit),
        ])
        for (const item of playResults) pushCandidate(item)
        for (const item of ytDlpResults) {
          const mapped = streamCandidateToOfficialVideo(item)
          if (mapped) pushCandidate(mapped)
        }
      }),
    )

    scored = scoreOfficialVideoPool(
      candidates,
      expectedTitle,
      artist,
      input.expectedDuration,
      artistParts,
    )
  }

  const visualCandidates = scored.filter((item) => !item.audioOnly)
  const audioOnlyFallback = scored.filter((item) => item.audioOnly)
  const best = pickBestOfficialVideo(
    scored,
    input.refresh ? skipVideoId : undefined,
  )

  if (!best) {
    console.warn(
      `[video] Nenhum videoclipe para "${officialQuery || title}" (duration=${input.expectedDuration || 'n/a'}, candidates=${candidates.length}, youtubei=${youtubeiCount})`,
    )
    videoResolveCache.set(cacheKey, null, VIDEO_NEGATIVE_CACHE_TTL_MS)
    return null
  }

  const rankedForAlts = [
    ...visualCandidates,
    ...audioOnlyFallback.filter(
      (item) => item.candidate.videoId !== best.candidate.videoId,
    ),
  ]
  const alternatives = rankedForAlts
    .filter((item) => item.candidate.videoId !== best.candidate.videoId)
    .slice(0, 4)
    .map((item) => toVideoAlternative(item.candidate))

  const videoKind = best.kind
  const isOfficialClip =
    videoKind === 'official_clip' || videoKind === 'visualizer'
  const value: OfficialVideoResult = {
    videoId: best.candidate.videoId,
    title: best.candidate.title,
    channel: best.candidate.channel,
    thumbnail: best.candidate.thumbnail,
    isOfficialClip,
    videoKind,
    alternatives,
  }

  console.log(
    `[video] Match score=${best.score.toFixed(1)} kind=${videoKind} → "${value.title}" (${value.videoId}) channel="${value.channel ?? ''}"`,
  )
  videoResolveCache.set(cacheKey, value)
  return value
}

app.get('/api/video', async (req, res) => {
  try {
    const title = sanitizeSearchText(req.query.title)
    const artist = sanitizeSearchText(req.query.artist)
    const expectedDuration = parseExpectedDuration(req.query.duration)
    const mode = parseMediaResolveMode(req.query.mode ?? 'video')
    const excludeVideoId = sanitizeSearchText(
      req.query.excludeVideoId ?? req.query.skipVideoId,
    )

    if (!title) {
      res.status(400).json({ error: 'Informe title (+ artist opcional)' })
      return
    }

    // Endpoint de vídeo sempre resolve mode=video (ignora mode=audio)
    if (mode !== 'video') {
      console.warn(
        `[video] mode=${mode} ignorado em /api/video — forçando mode=video`,
      )
    }

    const refresh =
      req.query.refresh === '1' ||
      req.query.refresh === 'true' ||
      req.query.refresh === 'yes'

    const resolved = await resolveOfficialMusicVideo({
      title,
      artist,
      expectedDuration,
      refresh,
      excludeVideoId: excludeVideoId || undefined,
    })
    if (!resolved) {
      res.status(404).json({ error: 'Videoclipe não encontrado' })
      return
    }

    setStreamCorsHeaders(res)
    res.json({ ...resolved, mode: 'video' })
  } catch (error) {
    console.error('Erro em /api/video:', error)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Falha ao buscar videoclipe' })
    }
  }
})

app.options('/api/video', (_req, res) => {
  setStreamCorsHeaders(res)
  res.status(204).end()
})

/* -------------------------------------------------------------------------- */
/*  Stream nativo de videoclipe (Document PiP / <video>)                        */
/* -------------------------------------------------------------------------- */

const VIDEO_STREAM_CACHE_TTL_MS = 1000 * 60 * 30
const videoStreamUrlCache = new Map<string, { at: number; url: string }>()

const YOUTUBE_VIDEO_ID_RE = /^[\w-]{6,20}$/

/** URL progressiva MP4 (≤720p) via yt-dlp — uma única linha para <video src>. */
function resolveDirectVideoUrl(videoId: string): Promise<string> {
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`
  return new Promise((resolve, reject) => {
    const args = [
      '-m',
      'yt_dlp',
      '-f',
      'best[ext=mp4][height<=720][acodec!=none][vcodec!=none]/best[ext=mp4][height<=720]/best[height<=720]',
      '-g',
      '--no-playlist',
      '--no-warnings',
      ...ytDlpIsolationArgs(),
      ...ytDlpYoutubeExtraArgs(),
      videoUrl,
    ]

    const child = spawn('python', args, ytDlpSpawnOptions())

    let stdout = ''
    let stderr = ''

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => reject(error))
    child.on('close', (code) => {
      if (isYoutubeBotBlockMessage(`${stderr}\n${stdout}`)) {
        markYoutubeBotBlocked()
        reject(new YoutubeBotBlockError(stderr.trim() || stdout.trim()))
        return
      }
      const urls = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^https?:\/\//i.test(line))

      // Preferir a primeira URL (formato combinado); fallback se yt-dlp listar DASH
      const url = urls[0]
      if (url) {
        resolve(url)
        return
      }

      reject(
        new Error(
          `yt-dlp vídeo falhou (code=${code}): ${stderr.trim() || 'sem URL'}`,
        ),
      )
    })
  })
}

async function proxyVideoFromUrl(
  req: express.Request,
  res: express.Response,
  sourceUrl: string,
) {
  const headers: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: '*/*',
  }

  if (typeof req.headers.range === 'string' && req.headers.range) {
    headers.Range = req.headers.range
  }

  assertTrustedMediaUrl(sourceUrl, 'proxy de vídeo')
  const upstream = await fetch(sourceUrl, { headers })
  if (upstream.url && upstream.url !== sourceUrl) {
    assertTrustedMediaUrl(upstream.url, 'redirect do proxy de vídeo')
  }

  if (!upstream.ok && upstream.status !== 206) {
    throw new Error(`Upstream vídeo HTTP ${upstream.status}`)
  }

  setStreamCorsHeaders(res)
  res.status(upstream.status)

  const contentType =
    upstream.headers.get('content-type') || 'video/mp4'
  res.setHeader('Content-Type', contentType.includes('video') ? contentType : 'video/mp4')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Accept-Ranges', 'bytes')

  const contentLength = upstream.headers.get('content-length')
  if (contentLength) res.setHeader('Content-Length', contentLength)

  const contentRange = upstream.headers.get('content-range')
  if (contentRange) res.setHeader('Content-Range', contentRange)

  if (req.method === 'HEAD' || !upstream.body) {
    res.end()
    return
  }

  const reader = upstream.body.getReader()
  let cancelled = false

  req.on('close', () => {
    cancelled = true
    void reader.cancel().catch(() => undefined)
  })

  try {
    while (!cancelled) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      if (!res.write(Buffer.from(value))) {
        await new Promise<void>((resolveDrain) => res.once('drain', resolveDrain))
      }
    }
    res.end()
  } catch (error) {
    console.error('Erro ao proxyar vídeo:', error)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Falha ao transmitir vídeo' })
    } else {
      res.end()
    }
  }
}

async function handleVideoStreamRequest(
  req: express.Request,
  res: express.Response,
) {
  try {
    const videoId =
      typeof req.query.videoId === 'string' ? req.query.videoId.trim() : ''

    if (!videoId || !YOUTUBE_VIDEO_ID_RE.test(videoId)) {
      res.status(400).json({ error: 'Informe videoId válido' })
      return
    }

    const cached = videoStreamUrlCache.get(videoId)
    let sourceUrl: string

    if (cached && Date.now() - cached.at < VIDEO_STREAM_CACHE_TTL_MS) {
      sourceUrl = cached.url
    } else {
      sourceUrl = await resolveDirectVideoUrl(videoId)
      videoStreamUrlCache.set(videoId, { at: Date.now(), url: sourceUrl })
      console.log(`[video/stream] Resolvido ${videoId} (cache 30min)`)
    }

    await proxyVideoFromUrl(req, res, sourceUrl)
  } catch (error) {
    console.error('Erro em /api/video/stream:', error)
    if (!res.headersSent) {
      setStreamCorsHeaders(res)
      res.status(500).json({ error: 'Falha ao resolver stream de vídeo' })
    }
  }
}

app.get('/api/video/stream', handleVideoStreamRequest)
app.head('/api/video/stream', handleVideoStreamRequest)

app.options('/api/video/stream', (_req, res) => {
  setStreamCorsHeaders(res)
  res.status(204).end()
})

async function handleArtistMetaRequest(
  req: express.Request,
  res: express.Response,
) {
  try {
    const name = sanitizeSearchText(req.query.name)

    if (!name) {
      res.status(200).json({ ...EMPTY_ARTIST_META })
      return
    }

    const meta = await resolveArtistMeta(name)
    res.status(200).json(meta)
  } catch (error) {
    console.error('Erro ao buscar metadados SoundCloud:', error)
    res.status(200).json({ ...EMPTY_ARTIST_META })
  }
}

/** Rota expandida — banner + seguidores, faixas, localização, bio, permalink. */
app.get('/api/artist-meta', handleArtistMetaRequest)

/** Compatibilidade: mesma resposta rica (clientes antigos usam só bannerUrl). */
app.get('/api/artist-banner', handleArtistMetaRequest)

/* -------------------------------------------------------------------------- */
/*  Avatar + Spotify: cooldown unificado, IPv4, Deezer fallback                */
/* -------------------------------------------------------------------------- */

const ARTIST_AVATAR_CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** Resultado vazio (sem foto) — 15 min. */
const ARTIST_AVATAR_EMPTY_TTL_MS = 15 * 60 * 1000
const ARTIST_AVATAR_CACHE_CONTROL = 'public, max-age=86400'
/** Timeout avatar/cold-start Render (Spotify / Deezer / iTunes). */
const SPOTIFY_API_TIMEOUT_MS = 9_000
const DEEZER_AVATAR_TIMEOUT_MS = 9_000
const ITUNES_AVATAR_TIMEOUT_MS = 9_000
/** Máx. 2 fetches externos de avatar em paralelo. */
const AVATAR_EXTERNAL_MAX_CONCURRENT = 2

type ArtistAvatarCacheEntry = { imageUrl: string | null; source: string }
const artistAvatarRouteCache = new LRUCache<string, ArtistAvatarCacheEntry>(
  500,
  ARTIST_AVATAR_CACHE_TTL_MS,
)

let serverSpotifyAccessToken: string | null = null
let serverSpotifyTokenExpiresAt = 0
/** Cooldown compartilhado por /api/spotify/* e /api/artist/avatar. */
let serverSpotifyCooldownUntil = 0

let avatarExternalRunning = 0
const avatarExternalWaiters: Array<() => void> = []

async function withAvatarExternalSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (avatarExternalRunning >= AVATAR_EXTERNAL_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => {
      avatarExternalWaiters.push(resolve)
    })
  }
  avatarExternalRunning += 1
  try {
    return await fn()
  } finally {
    avatarExternalRunning = Math.max(0, avatarExternalRunning - 1)
    const next = avatarExternalWaiters.shift()
    next?.()
  }
}

function isServerSpotifyCoolingDown(): boolean {
  if (serverSpotifyCooldownUntil <= 0) return false
  if (Date.now() >= serverSpotifyCooldownUntil) {
    serverSpotifyCooldownUntil = 0
    return false
  }
  return true
}

function tripServerSpotifyCooldown(
  retryAfterHeader?: string | null,
  reason = '429',
) {
  let retryMs = 45_000
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader)
    if (Number.isFinite(seconds) && seconds > 0) {
      retryMs = Math.round(seconds * 1000)
    }
  }
  serverSpotifyCooldownUntil = Date.now() + Math.min(Math.max(retryMs, 30_000), 120_000)
  console.warn(
    `[spotify] cooldown (${reason}) até ${new Date(serverSpotifyCooldownUntil).toISOString()} — /api/spotify/* + avatar`,
  )
}

/** fetch para api.spotify.com com AbortSignal.timeout(5s). */
function fetchSpotifyApi(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(SPOTIFY_API_TIMEOUT_MS),
  })
}

function readSpotifyClientCredentials(): { id: string; secret: string } | null {
  const id = (
    process.env.SPOTIFY_CLIENT_ID ||
    process.env.VITE_SPOTIFY_CLIENT_ID ||
    ''
  ).trim()
  const secret = (
    process.env.SPOTIFY_CLIENT_SECRET ||
    process.env.VITE_SPOTIFY_CLIENT_SECRET ||
    ''
  ).trim()
  if (!id || !secret) return null
  return { id, secret }
}

let serverSpotifyTokenInFlight: Promise<string | null> | null = null

async function getServerSpotifyAccessToken(): Promise<string | null> {
  if (isServerSpotifyCoolingDown()) return null
  const now = Date.now()
  if (serverSpotifyAccessToken && now < serverSpotifyTokenExpiresAt) {
    return serverSpotifyAccessToken
  }

  const creds = readSpotifyClientCredentials()
  if (!creds) return null

  if (serverSpotifyTokenInFlight) return serverSpotifyTokenInFlight
  serverSpotifyTokenInFlight = requestServerSpotifyToken(creds).finally(() => {
    serverSpotifyTokenInFlight = null
  })
  return serverSpotifyTokenInFlight
}

const SPOTIFY_TOKEN_RETRIES = 2
const SPOTIFY_TOKEN_RETRY_DELAY_MS = 600

/** Falha de rede / 5xx logo após o container subir: retenta; 429 e 4xx não. */
async function fetchSpotifyTokenWithRetry(basic: string): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const canRetry = attempt < SPOTIFY_TOKEN_RETRIES
    try {
      await throttleSpotifyAccounts()
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basic}`,
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(SPOTIFY_API_TIMEOUT_MS),
      })
      if (res.status < 500 || !canRetry) return res
      console.warn(
        `[spotify] token HTTP ${res.status} — nova tentativa em ${SPOTIFY_TOKEN_RETRY_DELAY_MS}ms`,
      )
    } catch (error) {
      if (!canRetry) throw error
      console.warn(
        `[spotify] token falhou (rede) — nova tentativa em ${SPOTIFY_TOKEN_RETRY_DELAY_MS}ms:`,
        error instanceof Error ? error.message : error,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, SPOTIFY_TOKEN_RETRY_DELAY_MS))
  }
}

async function requestServerSpotifyToken(creds: {
  id: string
  secret: string
}): Promise<string | null> {
  const now = Date.now()
  try {
    const basic = Buffer.from(`${creds.id}:${creds.secret}`).toString('base64')
    const res = await fetchSpotifyTokenWithRetry(basic)
    if (res.status === 429) {
      tripServerSpotifyCooldown(res.headers.get('Retry-After'))
      return null
    }
    if (!res.ok) return null
    const data = (await res.json()) as {
      access_token?: string
      expires_in?: number
    }
    if (!data.access_token) return null
    serverSpotifyAccessToken = data.access_token
    serverSpotifyTokenExpiresAt =
      now + Math.max(30_000, (data.expires_in ?? 3600) * 1000 - 60_000)
    return serverSpotifyAccessToken
  } catch (error) {
    console.warn('[spotify] token Spotify falhou:', error instanceof Error ? error.message : error)
    tripServerSpotifyCooldown(null, 'timeout/rede')
    return null
  }
}

/** Token client-credentials para o frontend — o CLIENT_SECRET nunca sai do servidor. */
app.get('/api/spotify/token', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!readSpotifyClientCredentials()) {
    res.status(503).json({ error: 'Spotify não configurado no servidor' })
    return
  }
  if (isServerSpotifyCoolingDown()) {
    const retryAfter = Math.max(
      1,
      Math.ceil((serverSpotifyCooldownUntil - Date.now()) / 1000),
    )
    res.setHeader('Retry-After', String(retryAfter))
    res.status(429).json({ error: 'Spotify temporariamente indisponível', retryAfter })
    return
  }

  const accessToken = await getServerSpotifyAccessToken()
  if (!accessToken) {
    res.status(502).json({ error: 'Não foi possível obter token do Spotify' })
    return
  }

  res.json({
    access_token: accessToken,
    expires_in: Math.max(
      1,
      Math.floor((serverSpotifyTokenExpiresAt - Date.now()) / 1000),
    ),
  })
})

const SPOTIFY_ALBUM_PROXY_QUERY_KEYS = [
  'market',
  'limit',
  'offset',
  'include_groups',
] as const

/** Cache 6h / máx. 1000 — dados expirados ficam como fallback de emergência. */
const SPOTIFY_CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const spotifyCatalogCache = new LRUCache<string, unknown>(
  1000,
  SPOTIFY_CATALOG_CACHE_TTL_MS,
)

function spotifyCatalogCacheKey(upstreamPath: string, search: string): string {
  return search ? `${upstreamPath}?${search}` : upstreamPath
}

function readSpotifyCatalogCache(
  key: string,
): { body: unknown; fresh: boolean; ageMs: number } | null {
  const stale = spotifyCatalogCache.peekStale(key)
  if (!stale) return null
  return { body: stale.value, fresh: stale.fresh, ageMs: stale.ageMs }
}

function writeSpotifyCatalogCache(key: string, body: unknown): void {
  spotifyCatalogCache.set(key, body)
}

/**
 * Álbuns/artistas do Spotify via servidor: token client-credentials + cache
 * em memória de 6h (stale como fallback em 429). O middleware `/api/spotify`
 * ainda cobre HIT curto; este mapa sobrevive ao cooldown do Spotify.
 */
async function proxySpotifyAlbumRequest(
  req: express.Request,
  res: express.Response,
  upstreamPath: string,
): Promise<void> {
  if (!readSpotifyClientCredentials()) {
    res.status(503).json({ error: 'Spotify não configurado no servidor' })
    return
  }

  const params = new URLSearchParams()
  for (const key of SPOTIFY_ALBUM_PROXY_QUERY_KEYS) {
    const value = req.query[key]
    if (typeof value === 'string' && value.trim()) params.set(key, value.trim())
  }
  const search = params.toString()
  const cacheKey = spotifyCatalogCacheKey(upstreamPath, search)

  const sendCached = (
    cached: { body: unknown; fresh: boolean; ageMs: number },
    reason: 'HIT' | 'STALE',
  ) => {
    res.setHeader('X-Azuri-Cache', reason)
    if (reason === 'STALE') {
      res.setHeader(
        'X-Azuri-Cache-Age',
        String(Math.round(cached.ageMs / 1000)),
      )
    }
    res.status(200).json(cached.body)
  }

  const isArtistAlbumsPath = /^\/artists\/[^/]+\/albums$/.test(upstreamPath)

  const sendCooldown = () => {
    const stale = readSpotifyCatalogCache(cacheKey)
    if (stale) {
      console.warn(
        `[spotify] 429/cooldown — servindo cache ${stale.fresh ? 'fresco' : 'expirado'} → ${cacheKey}`,
      )
      sendCached(stale, stale.fresh ? 'HIT' : 'STALE')
      return
    }
    // /artists/:id/albums: nunca propaga 429 ao browser — lista vazia soft
    if (isArtistAlbumsPath) {
      console.warn(
        `[spotify] 429/cooldown sem cache — soft empty albums → ${cacheKey}`,
      )
      res.setHeader('X-Azuri-Cache', 'MISS')
      res.status(200).json({ items: [], cached: false, rateLimited: true })
      return
    }
    const retryAfter = Math.max(
      1,
      Math.ceil((serverSpotifyCooldownUntil - Date.now()) / 1000),
    )
    res.setHeader('Retry-After', String(retryAfter))
    res.status(429).json({ error: 'Spotify temporariamente indisponível', retryAfter })
  }

  const fresh = readSpotifyCatalogCache(cacheKey)
  if (fresh?.fresh) {
    sendCached(fresh, 'HIT')
    return
  }

  if (isServerSpotifyCoolingDown()) {
    sendCooldown()
    return
  }
  const token = await getServerSpotifyAccessToken()
  if (!token) {
    if (isServerSpotifyCoolingDown()) sendCooldown()
    else res.status(502).json({ error: 'Não foi possível obter token do Spotify' })
    return
  }

  try {
    // Coalescência: N usuários no mesmo artista/álbum → 1 fetch upstream
    const result = await coalesceAsync(
      `spotify:${cacheKey}`,
      async (): Promise<
        | { ok: true; body: unknown }
        | { ok: false; status: number; body: unknown; rateLimited?: boolean }
      > => {
        const upstream = await fetchSpotifyApi(
          `https://api.spotify.com/v1${upstreamPath}${search ? `?${search}` : ''}`,
          {
            headers: { Authorization: `Bearer ${token}` },
          },
        )
        if (upstream.status === 429) {
          tripServerSpotifyCooldown(upstream.headers.get('Retry-After'))
          return { ok: false, status: 429, body: null, rateLimited: true }
        }
        if (upstream.status === 401) serverSpotifyAccessToken = null
        const body = (await upstream.json().catch(() => null)) as unknown
        if (upstream.ok && body != null) {
          writeSpotifyCatalogCache(cacheKey, body)
          return { ok: true, body }
        }
        return { ok: false, status: upstream.status, body }
      },
    )

    if (result.ok) {
      res.setHeader('X-Azuri-Cache', 'MISS')
      res.status(200).json(result.body)
      return
    }
    if (result.rateLimited) {
      sendCooldown()
      return
    }
    const stale = readSpotifyCatalogCache(cacheKey)
    if (stale) {
      console.warn(
        `[spotify] upstream ${result.status} — servindo cache stale → ${cacheKey}`,
      )
      sendCached(stale, 'STALE')
      return
    }
    res.status(result.status).json(
      result.body ?? { error: `Spotify HTTP ${result.status}` },
    )
  } catch (error) {
    console.warn(
      `[spotify] proxy ${upstreamPath} falhou:`,
      error instanceof Error ? error.message : error,
    )
    tripServerSpotifyCooldown(null, 'timeout/rede')
    const stale = readSpotifyCatalogCache(cacheKey)
    if (stale) {
      console.warn(`[spotify] rede falhou — servindo cache stale → ${cacheKey}`)
      sendCached(stale, 'STALE')
      return
    }
    res.status(502).json({ error: 'Falha ao consultar o Spotify' })
  }
}

app.get('/api/spotify/albums/:id', (req, res) => {
  if (!isSpotifyArtistId(req.params.id)) {
    res.status(400).json({ error: 'albumId inválido' })
    return
  }
  void proxySpotifyAlbumRequest(req, res, `/albums/${req.params.id}`)
})

app.get('/api/spotify/albums/:id/tracks', (req, res) => {
  if (!isSpotifyArtistId(req.params.id)) {
    res.status(400).json({ error: 'albumId inválido' })
    return
  }
  void proxySpotifyAlbumRequest(req, res, `/albums/${req.params.id}/tracks`)
})

app.get('/api/spotify/artists/:id/albums', (req, res) => {
  if (!isSpotifyArtistId(req.params.id)) {
    res.status(400).json({ error: 'artistId inválido' })
    return
  }
  void proxySpotifyAlbumRequest(req, res, `/artists/${req.params.id}/albums`)
})

function isSpotifyArtistId(id: string | null | undefined): boolean {
  return Boolean(id && /^[a-zA-Z0-9]{22}$/.test(id.trim()))
}

function pickSpotifyArtistImage(
  images?: Array<{ url?: string }> | null,
): string | null {
  const mid = images?.[1]?.url?.trim()
  if (mid) return mid
  const first = images?.[0]?.url?.trim()
  return first || null
}

function artistNameProximity(requested: string, candidate: string): number {
  const a = requested.toLowerCase().trim()
  const b = candidate.toLowerCase().trim()
  if (!a || !b) return -1
  if (a === b) return 1000
  if (b.startsWith(a) || a.startsWith(b)) return 800
  if (b.includes(a) || a.includes(b)) return 600
  return 0
}

async function fetchSpotifyArtistAvatar(
  name: string,
  id?: string,
): Promise<string | null> {
  if (isServerSpotifyCoolingDown()) return null
  const token = await getServerSpotifyAccessToken()
  if (!token) return null

  const headers = { Authorization: `Bearer ${token}` }

  const tryArtistPayload = async (
    artistId: string,
  ): Promise<string | null> => {
    const res = await fetchSpotifyApi(
      `https://api.spotify.com/v1/artists/${artistId}`,
      { headers },
    )
    if (res.status === 429) {
      tripServerSpotifyCooldown(res.headers.get('Retry-After'), '429')
      return null
    }
    if (!res.ok) return null
    const data = (await res.json()) as {
      images?: Array<{ url?: string }> | null
    }
    return pickSpotifyArtistImage(data.images)
  }

  try {
    return await withAvatarExternalSlot(async () => {
      if (id && isSpotifyArtistId(id)) {
        const byId = await tryArtistPayload(id.trim())
        if (byId) return byId
        // images:[] → null (Deezer fallback); 429 → também Deezer
        if (!isServerSpotifyCoolingDown()) return null
      }

      if (!name.trim() || isServerSpotifyCoolingDown()) return null

      const searchRes = await fetchSpotifyApi(
        `https://api.spotify.com/v1/search?q=${encodeURIComponent(name.trim())}&type=artist&limit=3`,
        { headers },
      )
      if (searchRes.status === 429) {
        tripServerSpotifyCooldown(searchRes.headers.get('Retry-After'), '429')
        return null
      }
      if (!searchRes.ok) return null
      const searchData = (await searchRes.json()) as {
        artists?: {
          items?: Array<{
            id?: string
            name?: string
            images?: Array<{ url?: string }> | null
          } | null>
        }
      }
      let best: {
        id?: string
        name?: string
        images?: Array<{ url?: string }> | null
      } | null = null
      let bestScore = -1
      for (const item of searchData.artists?.items ?? []) {
        if (!item?.name) continue
        const score = artistNameProximity(name, item.name)
        if (score > bestScore) {
          best = item
          bestScore = score
        }
      }
      if (!best) return null
      return pickSpotifyArtistImage(best.images)
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '')
    console.warn('[avatar] Spotify artist fetch falhou:', message.slice(0, 200))
    // ETIMEDOUT / AggregateError / AbortError — cooldown unificado + Deezer
    tripServerSpotifyCooldown(null, 'timeout/rede')
    return null
  }
}

/** Silhueta cinza genérica do Deezer (sem hash de foto real). */
function isGenericDeezerArtistImage(url: string | null | undefined): boolean {
  if (!url?.trim()) return true
  const cleaned = url.trim().toLowerCase()
  return (
    /images\/artist\/\//i.test(cleaned) ||
    /\/artist\/\/+/i.test(cleaned) ||
    /default_artist/i.test(cleaned) ||
    /\/artist\/0\//i.test(cleaned) ||
    /placeholder/i.test(cleaned)
  )
}

function sanitizeArtistAvatarUrl(url: string | null | undefined): string | null {
  const cleaned = url?.trim() || ''
  if (!cleaned) return null
  if (isGenericDeezerArtistImage(cleaned)) return null
  return cleaned
}

async function fetchDeezerArtistAvatar(name: string): Promise<string | null> {
  const trimmed = name.trim()
  if (!trimmed) return null
  try {
    return await withAvatarExternalSlot(async () => {
      const res = await fetch(
        `https://api.deezer.com/search/artist?q=${encodeURIComponent(trimmed)}&limit=1`,
        { signal: AbortSignal.timeout(DEEZER_AVATAR_TIMEOUT_MS) },
      )
      if (!res.ok) return null
      const data = (await res.json()) as {
        data?: Array<{
          picture_medium?: string | null
          picture_xl?: string | null
        }>
      }
      const first = data.data?.[0]
      const url =
        first?.picture_medium?.trim() || first?.picture_xl?.trim() || ''
      return sanitizeArtistAvatarUrl(url)
    })
  } catch (error) {
    console.warn(
      '[avatar] Deezer fallback falhou:',
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

/** Fallback secundário quando Spotify e Deezer falham (cold-start / rede). */
async function fetchItunesArtistAvatar(name: string): Promise<string | null> {
  const trimmed = name.trim()
  if (!trimmed) return null
  try {
    return await withAvatarExternalSlot(async () => {
      const res = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(trimmed)}&entity=musicArtist&limit=1`,
        { signal: AbortSignal.timeout(ITUNES_AVATAR_TIMEOUT_MS) },
      )
      if (!res.ok) return null
      const data = (await res.json()) as {
        results?: Array<{
          artworkUrl100?: string
          artworkUrl60?: string
        }>
      }
      const raw =
        data.results?.[0]?.artworkUrl100?.trim() ||
        data.results?.[0]?.artworkUrl60?.trim() ||
        ''
      if (!raw) return null
      const upgraded = raw
        .replace(/100x100bb/i, '600x600bb')
        .replace(/60x60bb/i, '600x600bb')
      return sanitizeArtistAvatarUrl(upgraded)
    })
  } catch (error) {
    console.warn(
      '[avatar] iTunes fallback falhou:',
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

app.get('/api/artist/avatar', async (req, res) => {
  try {
    const name =
      sanitizeSearchText(req.query.name)
    const id = sanitizeSearchText(req.query.id, 64)
    if (!name && !id) {
      res.status(400).json({ error: 'Informe name ou id', imageUrl: null })
      return
    }

    const cacheKey = `${id || ''}|${name.toLowerCase()}`
    const cached = artistAvatarRouteCache.get(cacheKey)
    if (cached) {
      const cachedUrl = sanitizeArtistAvatarUrl(cached.value.imageUrl)
      if (cachedUrl !== cached.value.imageUrl) {
        artistAvatarRouteCache.set(
          cacheKey,
          {
            imageUrl: cachedUrl,
            source: cachedUrl ? cached.value.source : 'none',
          },
          cachedUrl ? ARTIST_AVATAR_CACHE_TTL_MS : ARTIST_AVATAR_EMPTY_TTL_MS,
        )
      }
      res.setHeader(
        'Cache-Control',
        cachedUrl ? ARTIST_AVATAR_CACHE_CONTROL : 'public, max-age=900',
      )
      res.setHeader('X-Azuri-Cache', 'HIT')
      res.status(200).json({
        imageUrl: cachedUrl,
        source: cachedUrl ? cached.value.source : 'none',
        cached: true,
      })
      return
    }

    let imageUrl: string | null = null
    let source = 'none'

    // Spotify (cooldown unificado); 429/timeout → Deezer → iTunes
    if (!isServerSpotifyCoolingDown()) {
      imageUrl = sanitizeArtistAvatarUrl(
        await fetchSpotifyArtistAvatar(name, id || undefined),
      )
      if (imageUrl) source = 'spotify'
    }

    if (!imageUrl && name) {
      imageUrl = await fetchDeezerArtistAvatar(name)
      if (imageUrl) source = 'deezer'
    }

    if (!imageUrl && name) {
      imageUrl = await fetchItunesArtistAvatar(name)
      if (imageUrl) source = 'itunes'
    }

    // Nunca cachear/devolver silhueta cinza genérica do Deezer
    imageUrl = sanitizeArtistAvatarUrl(imageUrl)
    if (!imageUrl) source = 'none'

    // Sucesso: 24h. Vazio: 15min.
    const ttlMs = imageUrl
      ? ARTIST_AVATAR_CACHE_TTL_MS
      : ARTIST_AVATAR_EMPTY_TTL_MS

    artistAvatarRouteCache.set(
      cacheKey,
      {
        imageUrl,
        source: imageUrl ? source : 'none',
      },
      ttlMs,
    )

    res.setHeader(
      'Cache-Control',
      imageUrl ? ARTIST_AVATAR_CACHE_CONTROL : 'public, max-age=900',
    )
    res.setHeader('X-Azuri-Cache', 'MISS')
    res.status(200).json({
      imageUrl,
      source: imageUrl ? source : 'none',
      cached: false,
    })
  } catch (error) {
    console.error('Erro em /api/artist/avatar:', error)
    const name = sanitizeSearchText(req.query.name)
    if (name) {
      try {
        let fallbackUrl = await fetchDeezerArtistAvatar(name)
        let fallbackSource = 'deezer'
        if (!fallbackUrl) {
          fallbackUrl = await fetchItunesArtistAvatar(name)
          fallbackSource = 'itunes'
        }
        if (fallbackUrl) {
          const cacheKey = `${sanitizeSearchText(req.query.id, 64) || ''}|${name.toLowerCase()}`
          artistAvatarRouteCache.set(
            cacheKey,
            { imageUrl: fallbackUrl, source: fallbackSource },
            ARTIST_AVATAR_CACHE_TTL_MS,
          )
          res.setHeader('Cache-Control', ARTIST_AVATAR_CACHE_CONTROL)
          res.status(200).json({
            imageUrl: fallbackUrl,
            source: fallbackSource,
            cached: false,
          })
          return
        }
      } catch {
        // ignore
      }
    }
    res.setHeader('Cache-Control', 'public, max-age=900')
    res.status(200).json({ imageUrl: null, source: 'error' })
  }
})

function upgradeSoundCloudArtwork(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null
  let cleaned = url.trim()
  if (/^http:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^http:/i, 'https:')
  }
  if (!/^https:\/\//i.test(cleaned)) return null
  if (/default_avatar|placeholder/i.test(cleaned)) return null
  return cleaned
    .replace('-large.', '-t500x500.')
    .replace('-t67x67.', '-t500x500.')
    .replace('-badge.', '-t500x500.')
}

/** Resolve o utilizador SoundCloud (com id) pela mesma cascata do artist-meta. */
async function resolveSoundCloudUser(
  name: string,
): Promise<SoundCloudApiUser | null> {
  const clientId = await getSoundCloudClientId()
  if (clientId) {
    try {
      const url = `https://api-v2.soundcloud.com/search/users?q=${encodeURIComponent(name.trim())}&client_id=${clientId}&limit=5&app_locale=pt`
      const response = await fetch(url, { headers: SC_HEADERS })
      if (response.ok) {
        const data = (await response.json()) as {
          collection?: SoundCloudApiUser[] | null
        }
        const best = pickBestUser(data.collection ?? [], name)
        if (best?.id) return best
      }
    } catch (error) {
      console.error('Falha ao resolver user SoundCloud via API:', error)
    }
  }

  // Fallback: perfil por slug → extrair id do HTML
  try {
    const slug = slugifyArtistName(name)
    if (!slug) return null
    const permalink = `https://soundcloud.com/${slug}`
    const html = await fetchHtml(permalink)
    if (!html) return null
    const idMatch = html.match(/"id"\s*:\s*(\d{5,})/)
    const username =
      extractJsonString(html, 'username') || name.trim()
    if (!idMatch?.[1]) return null
    return {
      id: Number(idMatch[1]),
      username,
      permalink_url: permalink,
      avatar_url: extractJsonString(html, 'avatar_url'),
      track_count: extractJsonNumber(html, 'track_count') ?? 0,
    }
  } catch (error) {
    console.error('Falha ao resolver user SoundCloud via slug:', error)
    return null
  }
}

async function fetchAllSoundCloudUserTracks(
  userId: number,
  clientId: string,
  artistNameFallback: string,
  avatarFallback: string | null,
): Promise<ArtistTrackPayload[]> {
  const tracks: ArtistTrackPayload[] = []
  const seen = new Set<string>()
  let offset = 0
  const limit = 50
  const maxPages = 8

  for (let page = 0; page < maxPages; page++) {
    const url = `https://api-v2.soundcloud.com/users/${userId}/tracks?client_id=${clientId}&limit=${limit}&offset=${offset}&linked_partitioning=1`
    const response = await fetch(url, { headers: SC_HEADERS })
    if (!response.ok) break

    const data = (await response.json()) as {
      collection?: SoundCloudApiTrack[] | null
      next_href?: string | null
    }

    const batch = data.collection ?? []
    if (batch.length === 0) break

    for (const item of batch) {
      if (!item?.id || !item.title?.trim()) continue
      const id = `sc-${item.id}`
      if (seen.has(id)) continue
      seen.add(id)

      const artwork =
        upgradeSoundCloudArtwork(item.artwork_url) ||
        upgradeSoundCloudArtwork(item.user?.avatar_url) ||
        upgradeSoundCloudArtwork(avatarFallback)

      tracks.push({
        id,
        name: item.title.trim(),
        artistName:
          item.user?.username?.trim() || artistNameFallback || 'Artista',
        durationMs: typeof item.duration === 'number' ? item.duration : 0,
        artworkUrl: artwork,
        permalinkUrl: item.permalink_url?.split('?')[0] ?? null,
      })
    }

    if (batch.length < limit && !data.next_href) break
    offset += limit
  }

  return tracks
}

async function handleArtistTracksRequest(
  req: express.Request,
  res: express.Response,
) {
  try {
    const name = sanitizeSearchText(req.query.name)

    if (!name) {
      res.status(200).json({ tracks: [], total: 0 })
      return
    }

    const user = await resolveSoundCloudUser(name)
    if (!user?.id) {
      res.status(200).json({ tracks: [], total: 0 })
      return
    }

    const clientId = await getSoundCloudClientId()
    if (!clientId) {
      res.status(200).json({ tracks: [], total: 0 })
      return
    }

    const tracks = await fetchAllSoundCloudUserTracks(
      user.id,
      clientId,
      user.username || name.trim(),
      user.avatar_url ?? null,
    )

    res.status(200).json({
      tracks,
      total: tracks.length,
    })
  } catch (error) {
    console.error('Erro ao buscar faixas SoundCloud:', error)
    res.status(200).json({ tracks: [], total: 0 })
  }
}

/** Catálogo público de faixas do artista no SoundCloud. */
app.get('/api/artist-tracks', handleArtistTracksRequest)

type SearchApiTrack = {
  id: string
  name: string
  artistName: string
  artists: Array<{ id: string; name: string }>
  albumCoverUrl: string
  albumName?: string
  durationMs: number
}

type SearchApiArtist = {
  id: string
  name: string
  imageUrl: string
}

type SearchApiPayload = {
  tracks: SearchApiTrack[]
  artists: SearchApiArtist[]
  playlists: []
}

async function searchSoundCloudCatalog(
  query: string,
): Promise<SearchApiPayload> {
  const empty: SearchApiPayload = { tracks: [], artists: [], playlists: [] }
  const clientId = await getSoundCloudClientId()
  if (!clientId) return empty

  const q = encodeURIComponent(query.trim())
  const headers = SC_HEADERS

  const [tracksRes, usersRes] = await Promise.all([
    fetch(
      `https://api-v2.soundcloud.com/search/tracks?q=${q}&client_id=${clientId}&limit=12&app_locale=pt`,
      { headers },
    ),
    fetch(
      `https://api-v2.soundcloud.com/search/users?q=${q}&client_id=${clientId}&limit=8&app_locale=pt`,
      { headers },
    ),
  ])

  const tracks: SearchApiTrack[] = []
  const artists: SearchApiArtist[] = []
  const seenTracks = new Set<string>()
  const seenArtists = new Set<string>()

  if (tracksRes.ok) {
    const data = (await tracksRes.json()) as {
      collection?: SoundCloudApiTrack[] | null
    }
    for (const item of data.collection ?? []) {
      if (!item?.id || !item.title?.trim()) continue
      const id = `sc-${item.id}`
      if (seenTracks.has(id)) continue
      seenTracks.add(id)

      const artistName =
        item.user?.username?.trim() || 'Artista desconhecido'
      const artistId = item.user?.id
        ? `sc-user-${item.user.id}`
        : `sc-user-${artistName.toLowerCase()}`
      const artwork =
        upgradeSoundCloudArtwork(item.artwork_url) ||
        upgradeSoundCloudArtwork(item.user?.avatar_url) ||
        ''

      tracks.push({
        id,
        name: item.title.trim(),
        artistName,
        artists: [{ id: artistId, name: artistName }],
        albumCoverUrl: artwork,
        albumName: item.title.trim(),
        durationMs: typeof item.duration === 'number' ? item.duration : 0,
      })

      if (!seenArtists.has(artistId)) {
        seenArtists.add(artistId)
        artists.push({
          id: artistId,
          name: artistName,
          imageUrl:
            upgradeSoundCloudArtwork(item.user?.avatar_url) || artwork || '',
        })
      }
    }
  }

  if (usersRes.ok) {
    const data = (await usersRes.json()) as {
      collection?: SoundCloudApiUser[] | null
    }
    for (const user of data.collection ?? []) {
      if (!user?.id || !user.username?.trim()) continue
      const id = `sc-user-${user.id}`
      if (seenArtists.has(id)) continue
      seenArtists.add(id)
      artists.push({
        id,
        name: user.username.trim(),
        imageUrl: upgradeSoundCloudArtwork(user.avatar_url) || '',
      })
    }
  }

  return {
    tracks: tracks.slice(0, 20),
    artists: artists.slice(0, 12),
    playlists: [],
  }
}

/**
 * Pesquisa multi-fonte (SoundCloud) — fallback quando Spotify está em 429
 * ou não indexa artistas underground.
 */
app.get('/api/search', async (req, res) => {
  try {
    const q = sanitizeSearchText(req.query.q)
    if (!q) {
      res.status(200).json({ tracks: [], artists: [], playlists: [] })
      return
    }

    const payload = await searchSoundCloudCatalog(q)
    res.status(200).json(payload)
  } catch (error) {
    console.error('Erro em /api/search:', error)
    res.status(200).json({ tracks: [], artists: [], playlists: [] })
  }
})

/* -------------------------------------------------------------------------- */
/*  Agregador Multi-Fontes de Letras (cascata + cache)                         */
/* -------------------------------------------------------------------------- */

type LyricsAggregateResult = {
  syncedLyrics: string | null
  plainLyrics: string | null
  source: string
  found?: boolean
  /** Compensa intro de MV quando áudio YouTube > duração LRC. */
  suggestedOffset?: number
  /** Duração reportada pelo LRCLIB para o hit escolhido. */
  lrcDuration?: number | null
}

type LyricsCandidate = {
  id: string
  title: string
  artist: string
  duration: number | null
  hasSynced: boolean
  source: 'lrclib' | 'genius'
  url: string | null
}

type LrclibHit = {
  id?: number
  name?: string
  trackName?: string
  artistName?: string
  albumName?: string
  duration?: number
  syncedLyrics?: string | null
  plainLyrics?: string | null
  instrumental?: boolean
}

const LYRICS_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/json, text/html, */*',
  'Accept-Language': 'en-US,en;q=0.9',
}

const LRCLIB_HEADERS = {
  ...LYRICS_HEADERS,
  'Lrclib-Client': 'Azuri Music/1.0 (https://github.com)',
}

/** Fetch lrclib.net com throttle de 2 req/s. */
async function fetchLrclib(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  await throttleLrclib()
  return fetch(url, {
    ...init,
    headers: { ...LRCLIB_HEADERS, ...(init?.headers ?? {}) },
  })
}

/** Letras: máx. 1000 entradas, TTL 24h. */
const LYRICS_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const lyricsMemoryCache = new LRUCache<string, LyricsAggregateResult>(
  1000,
  LYRICS_CACHE_TTL_MS,
)
/** v7 — artist/duration/title gates rígidos; invalida letras erradas (homônimos). */
const LYRICS_MEMORY_CACHE_VERSION = 'v7'

function lyricsCacheKey(
  title: string,
  artist: string,
  duration: number | null,
): string {
  return `${LYRICS_MEMORY_CACHE_VERSION}|${artist.toLowerCase()}|${title.toLowerCase()}|${duration ?? 0}`
}

function getCachedLyrics(
  title: string,
  artist: string,
  duration: number | null,
): LyricsAggregateResult | null {
  return lyricsMemoryCache.get(lyricsCacheKey(title, artist, duration))?.value ?? null
}

function setCachedLyrics(
  title: string,
  artist: string,
  duration: number | null,
  payload: LyricsAggregateResult,
) {
  lyricsMemoryCache.set(lyricsCacheKey(title, artist, duration), payload)
}

/** Só aceita resultados com artista+título+duração+confiança ≥ 80 e texto limpo. */
function gateLyricsResult(
  result: LyricsAggregateResult | null,
  options: {
    expectedArtist: string
    expectedTitle?: string | null
    candidateArtist?: string | null
    candidateTitle?: string | null
    candidateDuration?: number | null
    targetDuration?: number | null
  },
): LyricsAggregateResult | null {
  if (!result) return null

  const expectedTitle = options.expectedTitle?.trim() || ''
  const candidateTitle = options.candidateTitle?.trim() || ''
  const candidateArtist = options.candidateArtist?.trim() || ''
  const expectedArtist = options.expectedArtist.trim()

  if (!expectedArtist || !candidateArtist || !expectedTitle || !candidateTitle) {
    return null
  }

  if (
    isTranslationMetadata(candidateTitle, expectedTitle) ||
    isTranslationMetadata(candidateArtist, expectedTitle)
  ) {
    return null
  }

  // Artist Gatekeeper — nunca aceitar só por título
  if (!isArtistMatch(expectedArtist, candidateArtist)) {
    serverLyricsLog('gate', 'reject-artist', {
      expectedArtist,
      candidateArtist,
      expectedTitle,
      candidateTitle,
    })
    return null
  }

  // Duration Gatekeeper
  if (
    !isLyricsDurationMatch(options.targetDuration, options.candidateDuration)
  ) {
    serverLyricsLog('gate', 'reject-duration', {
      track: options.targetDuration,
      candidate: options.candidateDuration,
      expectedTitle,
      candidateTitle,
    })
    return null
  }

  if (
    !isStrictTrackMatch(
      expectedTitle,
      expectedArtist,
      candidateTitle,
      candidateArtist,
    )
  ) {
    serverLyricsLog('gate', 'reject-title', {
      expectedTitle,
      candidateTitle,
      expectedArtist,
      candidateArtist,
    })
    return null
  }

  const confidence = lyricsMatchConfidence({
    expectedTitle,
    expectedArtist,
    candidateTitle,
    candidateArtist,
    trackDurationSec: options.targetDuration,
    candidateDurationSec: options.candidateDuration,
  })
  if (confidence < MIN_LYRICS_CONFIDENCE) {
    serverLyricsLog('gate', 'reject-confidence', {
      confidence,
      min: MIN_LYRICS_CONFIDENCE,
      expectedTitle,
      candidateTitle,
      expectedArtist,
      candidateArtist,
    })
    return null
  }

  const text = (result.syncedLyrics || result.plainLyrics || '').trim()
  if (text && !isValidLyricsText(text)) return null

  return result
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:div|p|span)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim()
}

/**
 * Remove só o cabeçalho Order: de cyphers + nomes curtos seguintes.
 * Para no primeiro marcador [Verse]/[Intro]/[Chorus]/[Refrão]…
 * ou na primeira linha com 4+ palavras — o resto da música fica intacto.
 */
function stripCypherOrderBlock(text: string): string {
  const lines = text.split(/\r?\n/)
  let start = 0
  while (start < lines.length && !lines[start].trim()) start++
  if (start >= lines.length) return text

  const header = lines[start].trim()
  if (!/^(?:verse\s+)?order\s*:|^ordem\s*:/i.test(header)) return text

  let i = start + 1
  while (i < lines.length) {
    const line = lines[i].trim()
    if (!line) {
      i++
      continue
    }

    // Qualquer marcador entre colchetes encerra o bloco Order:
    if (line.startsWith('[')) break

    const words = line.split(/\s+/).filter(Boolean)
    // Primeira linha com 4+ palavras = início do verso real
    if (words.length >= 4) break

    // Nomes curtos do cabeçalho de ordem (1–3 palavras)
    if (
      words.length >= 1 &&
      words.length <= 3 &&
      line.length <= 40 &&
      !/[.!?,"]/.test(line)
    ) {
      i++
      continue
    }

    break
  }

  return [...lines.slice(0, start), ...lines.slice(i)]
    .join('\n')
    .replace(/^\n+/, '')
    .trim()
}

function countNonEmptyLines(text: string): number {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length
}

/** Texto limpo precisa ter ≥3 linhas não vazias para contar como letra válida. */
function hasEnoughLyricLines(result: {
  syncedLyrics?: string | null
  plainLyrics?: string | null
}): boolean {
  const text = (result.syncedLyrics || result.plainLyrics || '').trim()
  return countNonEmptyLines(text) >= 3
}

function parseDurationQuery(value: unknown): number | null {
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value)
  }
  return null
}

/** Título sem pontuação especial (! ? . e parênteses) para a 2ª tentativa no LRCLIB. */
function stripLrclibPunctuation(title: string): string {
  return title
    .replace(/[!?.¡¿()[\]]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** Camada 1 — LRCLIB /api/get (match exato com duração). */
async function fetchLrclibExact(
  title: string,
  artist: string,
  durationSec: number | null,
): Promise<LyricsAggregateResult | null> {
  if (!title || !artist) return null

  const durationsToTry =
    durationSec && durationSec > 0
      ? [
          durationSec,
          durationSec - 1,
          durationSec + 1,
          durationSec - 2,
          durationSec + 2,
          durationSec - 3,
          durationSec + 3,
          durationSec - 4,
          durationSec + 4,
          durationSec - 5,
          durationSec + 5,
        ].filter((d) => d > 0)
      : [null]

  for (const duration of durationsToTry) {
    try {
      const params = new URLSearchParams({
        track_name: title,
        artist_name: artist,
      })
      if (duration != null) params.set('duration', String(duration))

      const res = await fetchLrclib(`https://lrclib.net/api/get?${params}`)
      if (!res.ok) continue

      const data = (await res.json()) as LrclibHit
      const hitTitle = data.trackName || data.name || title
      const hitArtist = data.artistName || artist
      if (!hitTitle || !hitArtist) continue
      if (
        !isLyricsDurationMatch(
          durationSec,
          typeof data.duration === 'number' ? data.duration : null,
        )
      ) {
        continue
      }
      if (
        lyricsMatchConfidence({
          expectedTitle: title,
          expectedArtist: artist,
          candidateTitle: hitTitle,
          candidateArtist: hitArtist,
          trackDurationSec: durationSec,
          candidateDurationSec: data.duration,
        }) < MIN_LYRICS_CONFIDENCE
      ) {
        continue
      }

      const raw = lrclibHitToResult(data, durationSec)
      // Preferir só LRC com duração estrita; plain segue para AI-Sync
      if (
        raw?.syncedLyrics?.trim() &&
        durationSec != null &&
        durationSec > 0 &&
        typeof data.duration === 'number' &&
        data.duration > 0 &&
        Math.abs(data.duration - durationSec) > STRICT_LRC_DURATION_TOLERANCE
      ) {
        // MV / duração longe: ainda aceita se dentro do gate suave, com suggestedOffset
        if (!isLyricsDurationMatch(durationSec, data.duration)) {
          continue
        }
      }
      const gated = gateLyricsResult(raw, {
        expectedArtist: artist,
        expectedTitle: title,
        candidateArtist: hitArtist,
        candidateTitle: hitTitle,
        candidateDuration: data.duration,
        targetDuration: durationSec,
      })
      if (gated) return gated
    } catch (error) {
      console.error('LRCLIB get falhou:', error)
    }
  }

  return null
}

function scoreLrclibHit(
  hit: LrclibHit,
  variant: LyricsSearchVariant,
  durationSec: number | null,
  expectedArtist: string,
): number {
  const hitTitle = hit.trackName || hit.name || ''
  const hitArtist = hit.artistName || ''
  return rankLyricsCandidate({
    expectedTitle: variant.title,
    expectedArtist: expectedArtist || variant.artist,
    candidateTitle: hitTitle,
    candidateArtist: hitArtist,
    trackDurationSec: durationSec,
    candidateDurationSec: hit.duration,
    hasSynced: Boolean(hit.syncedLyrics?.trim()),
  })
}

function enrichLrclibResult(
  result: LyricsAggregateResult,
  hit: LrclibHit,
  targetDuration: number | null,
): LyricsAggregateResult {
  const lrcDuration =
    typeof hit.duration === 'number' && hit.duration > 0 ? hit.duration : null
  const suggestedOffset =
    result.syncedLyrics?.trim() && targetDuration && lrcDuration
      ? computeSuggestedLyricOffset(targetDuration, lrcDuration)
      : 0
  return {
    ...result,
    lrcDuration,
    suggestedOffset: suggestedOffset !== 0 ? suggestedOffset : undefined,
  }
}

function lrclibHitToResult(
  hit: LrclibHit,
  targetDuration: number | null = null,
): LyricsAggregateResult | null {
  if (hit.syncedLyrics?.trim()) {
    return enrichLrclibResult(
      {
        syncedLyrics: hit.syncedLyrics.trim(),
        plainLyrics: hit.plainLyrics?.trim() || null,
        source: 'lrclib-synced',
        found: true,
      },
      hit,
      targetDuration,
    )
  }
  if (hit.plainLyrics?.trim()) {
    return enrichLrclibResult(
      {
        syncedLyrics: null,
        plainLyrics: hit.plainLyrics.trim(),
        source: 'lrclib',
        found: true,
      },
      hit,
      targetDuration,
    )
  }
  if (hit.instrumental) {
    return {
      syncedLyrics: null,
      plainLyrics: '♪ Instrumental ♪',
      source: 'lrclib',
      found: true,
      lrcDuration:
        typeof hit.duration === 'number' && hit.duration > 0
          ? hit.duration
          : null,
    }
  }
  return null
}

/**
 * Prioriza LRC real com |duration − target| ≤ 3s e score máximo
 * (título+artista exatos). Sem synced estrito → plain para AI-Sync.
 */
function pickBestLrclibSearchHit(
  results: LrclibHit[],
  expectedTitle: string,
  expectedArtist: string,
  targetDuration: number | null,
): LrclibHit | null {
  if (!Array.isArray(results) || results.length === 0) return null
  if (!expectedArtist.trim() || !expectedTitle.trim()) return null

  type Ranked = {
    hit: LrclibHit
    score: number
    durDiff: number
    hasSynced: boolean
    exactTitle: boolean
  }
  const ranked: Ranked[] = []
  const expectedNorm = normalizeStrictTitle(expectedTitle)

  for (const hit of results) {
    const hitTitle = hit.trackName || hit.name || ''
    const hitArtist = hit.artistName || ''
    if (!hitTitle || !hitArtist) continue

    const score = rankLyricsCandidate({
      expectedTitle,
      expectedArtist,
      candidateTitle: hitTitle,
      candidateArtist: hitArtist,
      trackDurationSec: targetDuration,
      candidateDurationSec: hit.duration,
      hasSynced: Boolean(hit.syncedLyrics?.trim()),
    })
    if (score < 0) continue

    const hasSynced = Boolean(hit.syncedLyrics?.trim())
    const durDiff =
      targetDuration != null &&
      targetDuration > 0 &&
      typeof hit.duration === 'number' &&
      hit.duration > 0
        ? Math.abs(hit.duration - targetDuration)
        : Number.POSITIVE_INFINITY

    ranked.push({
      hit,
      score,
      durDiff,
      hasSynced,
      exactTitle: normalizeStrictTitle(hitTitle) === expectedNorm,
    })
  }

  if (ranked.length === 0) return null

  const byRank = (a: Ranked, b: Ranked) =>
    b.score - a.score ||
    Number(b.exactTitle) - Number(a.exactTitle) ||
    a.durDiff - b.durDiff

  const strictSynced = ranked
    .filter(
      (row) =>
        row.hasSynced &&
        (targetDuration == null ||
          targetDuration <= 0 ||
          row.durDiff <= STRICT_LRC_DURATION_TOLERANCE),
    )
    .sort(byRank)
  if (strictSynced[0]) return strictSynced[0].hit

  // Sem LRC cravado na duração → plain (AI-Sync); rejeita LRC com Δ>3s
  const plain = ranked
    .filter((row) => !row.hasSynced && Boolean(row.hit.plainLyrics?.trim()))
    .sort(byRank)
  if (plain[0]) return plain[0].hit

  return null
}

/**
 * Busca aberta LRCLIB `?q=` — resgate após Genius 403/vazio.
 * Sempre exige artista + título + duração + confiança ≥ 80 (nunca titleOnly).
 */
async function fetchLrclibOpenSearch(
  title: string,
  artist: string,
  cleanTitle?: string,
  durationSec: number | null = null,
): Promise<LyricsAggregateResult | null> {
  const resolvedClean =
    (cleanTitle?.trim() || cleanLyricsTitle(title) || title.trim()).trim()
  const cleanArtist = cleanLyricsArtist(artist) || artist.trim()
  if (!cleanArtist || !resolvedClean) {
    serverLyricsLog('lrclib.open-search', 'skip-missing-artist-or-title')
    return null
  }

  // Nunca buscar só pelo título — homônimos (Again, Home, Stay…)
  const queries = [
    `${cleanArtist} ${resolvedClean}`.trim(),
    `${resolvedClean} ${cleanArtist}`.trim(),
    `${cleanArtist} ${title.trim()}`.trim(),
  ].filter((q, i, list) => q && list.indexOf(q) === i)

  serverLyricsLog('lrclib.open-search', 'start', { queries, durationSec })

  let bestHit: LrclibHit | null = null

  for (const q of queries) {
    try {
      const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`
      const res = await fetchLrclib(url)
      serverLyricsLog('lrclib.open-search', 'http', {
        q,
        status: res.status,
        ok: res.ok,
      })
      if (!res.ok) continue

      const results = (await res.json()) as LrclibHit[]
      if (!Array.isArray(results) || results.length === 0) {
        serverLyricsLog('lrclib.open-search', 'empty', { q })
        continue
      }

      const picked = pickBestLrclibSearchHit(
        results,
        resolvedClean || title,
        cleanArtist,
        durationSec,
      )
      if (picked) {
        bestHit = picked
        serverLyricsLog('lrclib.open-search', 'hit', {
          q,
          title: picked.trackName || picked.name,
          artist: picked.artistName,
          duration: picked.duration,
          hasSynced: Boolean(picked.syncedLyrics?.trim()),
          strictDuration:
            durationSec != null &&
            typeof picked.duration === 'number' &&
            durationClose(
              picked.duration,
              durationSec,
              STRICT_LRC_DURATION_TOLERANCE,
            ),
        })
        break
      }
      serverLyricsLog('lrclib.open-search', 'no-match', {
        q,
        count: results.length,
      })
    } catch (err) {
      serverLyricsLog('lrclib.open-search', 'error', err)
    }
  }

  if (!bestHit) {
    serverLyricsLog('lrclib.open-search', 'miss')
    return null
  }

  return gateLyricsResult(lrclibHitToResult(bestHit, durationSec), {
    expectedArtist: cleanArtist,
    expectedTitle: resolvedClean || title,
    candidateArtist: bestHit.artistName,
    candidateTitle: bestHit.trackName || bestHit.name,
    candidateDuration: bestHit.duration,
    targetDuration: durationSec,
  })
}

/** Camada 2 — LRCLIB /api/search com artist+title+duration+confiança ≥ 80. */
async function fetchLrclibFuzzy(
  variants: LyricsSearchVariant[],
  expectedArtist: string,
  durationSec: number | null,
): Promise<LyricsAggregateResult | null> {
  const seenUrls = new Set<string>()
  const searchAttempts: Array<{ url: string; variant: LyricsSearchVariant }> = []

  for (const variant of variants) {
    if (!variant.artist || !variant.title) continue
    const params = new URLSearchParams({
      track_name: variant.title,
      artist_name: variant.artist,
    })
    searchAttempts.push({
      url: `https://lrclib.net/api/search?${params.toString()}`,
      variant,
    })
    if (variant.query) {
      searchAttempts.push({
        url: `https://lrclib.net/api/search?q=${encodeURIComponent(variant.query)}`,
        variant,
      })
    }
  }

  let pickedHit: LrclibHit | null = null

  for (const attempt of searchAttempts) {
    if (seenUrls.has(attempt.url)) continue
    seenUrls.add(attempt.url)
    try {
      const res = await fetchLrclib(attempt.url)
      if (!res.ok) continue

      const results = (await res.json()) as LrclibHit[]
      if (!Array.isArray(results)) continue

      const variant = attempt.variant
      if (!variant?.artist) continue

      const picked = pickBestLrclibSearchHit(
        results,
        variant.title,
        expectedArtist || variant.artist,
        durationSec,
      )
      if (!picked) continue

      // Mantém o melhor entre tentativas (synced estrito > plain)
      if (!pickedHit) {
        pickedHit = picked
        continue
      }
      const prevSynced = Boolean(pickedHit.syncedLyrics?.trim())
      const nextSynced = Boolean(picked.syncedLyrics?.trim())
      if (nextSynced && !prevSynced) {
        pickedHit = picked
        continue
      }
      if (nextSynced === prevSynced && durationSec != null) {
        const prevDiff =
          typeof pickedHit.duration === 'number'
            ? Math.abs(pickedHit.duration - durationSec)
            : Number.POSITIVE_INFINITY
        const nextDiff =
          typeof picked.duration === 'number'
            ? Math.abs(picked.duration - durationSec)
            : Number.POSITIVE_INFINITY
        if (nextDiff < prevDiff) pickedHit = picked
      }
    } catch (error) {
      console.error('LRCLIB search falhou:', error)
    }
  }

  // fallback legado: score por confiança se o picker estrito falhar
  if (!pickedHit) {
    let best: { hit: LrclibHit; score: number } | null = null
    for (const attempt of searchAttempts) {
      try {
        const res = await fetch(attempt.url, { headers: LRCLIB_HEADERS })
        if (!res.ok) continue
        const results = (await res.json()) as LrclibHit[]
        if (!Array.isArray(results)) continue
        for (const hit of results) {
          const variant = attempt.variant
          if (!variant?.artist) continue
          // Só plain neste fallback — evita LRC com duração errada
          if (hit.syncedLyrics?.trim()) continue
          const score = scoreLrclibHit(
            hit,
            variant,
            durationSec,
            expectedArtist || variant.artist,
          )
          if (score < 0) continue
          if (!best || score > best.score) best = { hit, score }
        }
      } catch {
        /* ignore */
      }
    }
    if (best && best.score >= MIN_LYRICS_CONFIDENCE) pickedHit = best.hit
  }

  if (!pickedHit) return null

  const expectedTitle =
    variants.find((v) => v.artist)?.title || variants[0]?.title || ''

  return gateLyricsResult(lrclibHitToResult(pickedHit, durationSec), {
    expectedArtist,
    expectedTitle,
    candidateArtist: pickedHit.artistName,
    candidateTitle: pickedHit.trackName || pickedHit.name,
    candidateDuration: pickedHit.duration,
    targetDuration: durationSec,
  })
}

async function scrapeGeniusLyrics(songUrl: string): Promise<string | null> {
  const pageHtml = await fetchHtml(songUrl)
  if (!pageHtml) return null

  const containers = [
    ...pageHtml.matchAll(
      /data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>/gi,
    ),
  ]
  if (containers.length === 0) return null

  const plain = stripCypherOrderBlock(
    containers
      .map((m) => stripHtmlToText(m[1] ?? ''))
      .filter(Boolean)
      .join('\n\n')
      .trim(),
  )

  if (!plain || countNonEmptyLines(plain) < 3) return null
  if (!isValidLyricsText(plain)) return null
  return plain
}

type GeniusHit = {
  type?: string
  result?: {
    id?: number
    url?: string
    title?: string
    full_title?: string
    primary_artist?: { name?: string }
  }
}

type GeniusSearchOutcome = {
  hits: GeniusHit[]
  /** Cloudflare/HTML block — abortar todas as variações de busca. */
  blocked: boolean
  /** GENIUS_ACCESS_TOKEN ausente — não tentar endpoints web (403 certo). */
  skipped?: boolean
}

function resolveGeniusAccessToken(): string {
  return String(process.env.GENIUS_ACCESS_TOKEN || '').trim()
}

function isGeniusOfficialApiConfigured(): boolean {
  return resolveGeniusAccessToken().length > 0
}

/**
 * Busca Genius via API oficial (api.genius.com) com Bearer token.
 * Sem GENIUS_ACCESS_TOKEN não usa genius.com/api/* (Cloudflare 403 no server).
 */
async function searchGeniusHits(q: string): Promise<GeniusSearchOutcome> {
  const token = resolveGeniusAccessToken()
  if (!token) {
    serverLyricsLog('genius', 'skip-no-token', {
      hint: 'Defina GENIUS_ACCESS_TOKEN para usar api.genius.com',
    })
    return { hits: [], blocked: false, skipped: true }
  }

  const searchUrl = `https://api.genius.com/search?q=${encodeURIComponent(q)}`
  try {
    const searchRes = await fetch(searchUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': LYRICS_HEADERS['User-Agent'],
      },
    })
    if (!searchRes.ok) {
      const preview = (await searchRes.text().catch(() => '')).slice(0, 120)
      serverLyricsLog('genius.http', {
        status: searchRes.status,
        endpoint: 'api.genius.com/search',
        blocked: searchRes.status === 401 || searchRes.status === 403,
        preview: preview.replace(/\s+/g, ' '),
      })
      // Token inválido / rate limit — não cair no endpoint web (403 Cloudflare)
      return {
        hits: [],
        blocked: searchRes.status === 401 || searchRes.status === 403,
      }
    }

    const searchData = (await searchRes.json()) as {
      response?: {
        hits?: GeniusHit[]
      }
    }

    const hits: GeniusHit[] = []
    if (Array.isArray(searchData.response?.hits)) {
      for (const hit of searchData.response.hits) {
        if (!hit.type || hit.type === 'song') hits.push(hit)
      }
    }
    if (hits.length > 0) {
      serverLyricsLog('genius.http', {
        status: 200,
        endpoint: 'api.genius.com/search',
        hits: hits.length,
      })
      return { hits, blocked: false }
    }
  } catch (err) {
    console.warn('[Azuri Lyrics]', 'genius.http', err)
  }

  return { hits: [], blocked: false }
}

/** Match Genius: artista obrigatório + título ≥90% (sem titleOnly). */
function isFlexibleGeniusTitleMatch(
  expectedTitle: string,
  expectedArtist: string,
  hitTitle: string,
  hitArtist: string,
): boolean {
  if (
    isTranslationMetadata(hitTitle, expectedTitle) ||
    isTranslationMetadata(hitArtist, expectedTitle)
  ) {
    return false
  }

  if (!hitArtist?.trim()) return false
  if (!isArtistMatch(expectedArtist, hitArtist)) return false

  if (isStrictTrackMatch(expectedTitle, expectedArtist, hitTitle, hitArtist)) {
    return true
  }

  const expected = normalizeStrictTitle(expectedTitle)
  const candidate = normalizeStrictTitle(hitTitle)
  if (!expected || !candidate) return false
  return tokenSimilarity(expected, candidate) >= 0.9
}

/** Camada 3 — Genius search + scrape (só com GENIUS_ACCESS_TOKEN). */
async function fetchFromGenius(
  variants: LyricsSearchVariant[],
  expectedArtist: string,
  options?: { originalTitle?: string; cleanTitle?: string },
): Promise<LyricsAggregateResult | null> {
  if (!isGeniusOfficialApiConfigured()) {
    serverLyricsLog('genius', 'skip-no-token')
    return null
  }

  const triedUrls = new Set<string>()
  const triedQueries = new Set<string>()

  // Ordem: título original → cleanTitle → restantes variantes
  const searchVariants: LyricsSearchVariant[] = []
  const pushVariant = (title: string, artist: string) => {
    const t = title.trim()
    const a = artist.trim()
    if (!t || !a) return
    const key = `${a.toLowerCase()}::${t.toLowerCase()}`
    if (triedQueries.has(key)) return
    triedQueries.add(key)
    searchVariants.push({
      title: t,
      artist: a,
      query: `${a} ${t}`,
    })
  }

  if (options?.originalTitle) {
    pushVariant(options.originalTitle, expectedArtist)
  }
  if (options?.cleanTitle) {
    pushVariant(options.cleanTitle, expectedArtist)
  }
  for (const variant of variants) {
    pushVariant(variant.title, variant.artist || expectedArtist)
  }

  // Queries sempre com artista — nunca titleOnly (homônimos)
  const prioritizedQueries: string[] = []
  const pushQuery = (title: string | undefined, artistName: string) => {
    const t = title?.trim()
    const a = artistName.trim()
    if (!t || !a) return
    for (const q of [`${t} ${a}`, `${a} ${t}`]) {
      const key = q.toLowerCase()
      if (prioritizedQueries.some((existing) => existing.toLowerCase() === key)) {
        continue
      }
      prioritizedQueries.push(q)
    }
  }
  pushQuery(options?.originalTitle, expectedArtist)
  pushQuery(options?.cleanTitle, expectedArtist)
  for (const variant of searchVariants) {
    pushQuery(variant.title, variant.artist || expectedArtist)
  }

  for (const q of prioritizedQueries) {
    if (!q.trim()) continue

    try {
      console.debug('[Azuri Lyrics]', 'genius.search', 'start', { q })
      const { hits, blocked } = await searchGeniusHits(q)
      if (blocked) {
        serverLyricsLog('genius', 'blocked-403-abort', { q })
        console.debug(
          '[Azuri Lyrics]',
          'genius',
          'blocked-403-abort — sem mais variações',
        )
        return null
      }
      console.debug('[Azuri Lyrics]', 'genius.search', 'hits', hits.length)
      for (const hit of hits) {
        const result = hit.result
        const url = result?.url
        if (!url || !/genius\.com\//i.test(url) || triedUrls.has(url)) continue
        if (hit.type && hit.type !== 'song') continue

        const hitTitle = result?.title || result?.full_title || ''
        const hitFullTitle = result?.full_title || hitTitle
        const hitArtist = result?.primary_artist?.name || ''

        const expectedTitles = [
          options?.originalTitle,
          options?.cleanTitle,
          ...searchVariants.map((v) => v.title),
        ].filter((value): value is string => Boolean(value?.trim()))

        if (
          expectedTitles.some(
            (expected) =>
              isTranslationMetadata(hitTitle, expected) ||
              isTranslationMetadata(hitFullTitle, expected) ||
              isTranslationMetadata(hitArtist, expected) ||
              isTranslationMetadata(url, expected),
          )
        ) {
          continue
        }

        const matchedExpected = expectedTitles.find((expected) =>
          isFlexibleGeniusTitleMatch(
            expected,
            expectedArtist,
            hitTitle,
            hitArtist,
          ),
        )
        if (!matchedExpected) {
          console.debug('[Azuri Lyrics]', 'genius.match', 'reject', {
            hitTitle,
            hitArtist,
          })
          continue
        }

        const confidence = lyricsMatchConfidence({
          expectedTitle: matchedExpected,
          expectedArtist,
          candidateTitle: hitTitle,
          candidateArtist: hitArtist,
        })
        if (confidence < MIN_LYRICS_CONFIDENCE) {
          console.debug('[Azuri Lyrics]', 'genius.match', 'low-confidence', {
            confidence,
            hitTitle,
            hitArtist,
          })
          continue
        }

        triedUrls.add(url)
        console.debug('[Azuri Lyrics]', 'genius.scrape', 'start', url)
        const plain = await scrapeGeniusLyrics(url)
        if (!plain) {
          console.debug('[Azuri Lyrics]', 'genius.scrape', 'empty')
          continue
        }

        console.debug('[Azuri Lyrics]', 'genius.scrape', 'hit', {
          matchedExpected,
          lines: plain.split(/\r?\n/).filter((l) => l.trim()).length,
        })

        return gateLyricsResult(
          {
            syncedLyrics: null,
            plainLyrics: plain,
            source: 'genius',
            found: true,
          },
          {
            expectedArtist,
            expectedTitle: matchedExpected,
            candidateArtist: hitArtist,
            candidateTitle: hitTitle,
          },
        )
      }
    } catch (error) {
      console.error('Genius lyrics falhou:', error)
      console.warn('[Azuri Lyrics]', 'genius.search', error)
    }
  }

  console.debug('[Azuri Lyrics]', 'genius', 'miss')
  return null
}

/** Camada 4 — Lyrics.ovh fallback (sempre com artista; rejeita texto curto/sujo). */
async function fetchFromLyricsOvh(
  variants: LyricsSearchVariant[],
  expectedArtist: string,
): Promise<LyricsAggregateResult | null> {
  for (const variant of variants) {
    if (!variant.title || !variant.artist) continue
    // Nunca chamar ovh sem artista real da faixa
    if (!isArtistMatch(expectedArtist, variant.artist)) continue
    if (
      lyricsMatchConfidence({
        expectedTitle: variant.title,
        expectedArtist,
        candidateTitle: variant.title,
        candidateArtist: variant.artist,
      }) < MIN_LYRICS_CONFIDENCE
    ) {
      continue
    }

    try {
      const url = `https://api.lyrics.ovh/v1/${encodeURIComponent(variant.artist)}/${encodeURIComponent(variant.title)}`
      const res = await fetch(url, { headers: LYRICS_HEADERS })
      if (!res.ok) continue

      const data = (await res.json()) as { lyrics?: string }
      const lyrics = data.lyrics?.trim()
      if (!lyrics || !isValidLyricsText(lyrics)) continue
      // ovh às vezes devolve stub/erro como "lyrics" — exige corpo mínimo
      if (countNonEmptyLines(lyrics) < 4) continue

      return gateLyricsResult(
        {
          syncedLyrics: null,
          plainLyrics: lyrics.replace(/\r\n/g, '\n').trim(),
          source: 'lyrics.ovh',
          found: true,
        },
        {
          expectedArtist,
          expectedTitle: variant.title,
          candidateArtist: variant.artist,
          candidateTitle: variant.title,
        },
      )
    } catch (error) {
      console.error('Lyrics.ovh falhou:', error)
    }
  }
  return null
}

type SoundCloudTrackHit = {
  title?: string
  description?: string | null
  user?: { username?: string }
  permalink_url?: string
  duration?: number
}

/** Extra — description SoundCloud (só com artista compatível + texto limpo). */
async function fetchFromSoundCloudDescription(
  variants: LyricsSearchVariant[],
  expectedArtist: string,
): Promise<LyricsAggregateResult | null> {
  for (const variant of variants.slice(0, 3)) {
    if (!variant.artist) continue
    const q = variant.query || `${variant.artist} ${variant.title}`
    if (!q) continue

    try {
      const clientId = await getSoundCloudClientId()
      if (clientId) {
        const apiUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${clientId}&limit=5&app_locale=en`
        const apiRes = await fetch(apiUrl, { headers: SC_HEADERS })
        if (apiRes.ok) {
          const data = (await apiRes.json()) as {
            collection?: SoundCloudTrackHit[] | null
          }
          for (const track of data.collection ?? []) {
            const trackArtist = track.user?.username || ''
            const trackTitle = track.title || ''
            if (
              !isStrictTrackMatch(
                variant.title,
                expectedArtist || variant.artist,
                trackTitle,
                trackArtist,
              )
            ) {
              continue
            }

            const desc = track.description?.trim()
            if (
              desc &&
              countNonEmptyLines(desc) > 4 &&
              isValidLyricsText(desc)
            ) {
              return gateLyricsResult(
                {
                  syncedLyrics: null,
                  plainLyrics: desc.replace(/\r\n/g, '\n').trim(),
                  source: 'soundcloud',
                  found: true,
                },
                {
                  expectedArtist,
                  expectedTitle: variant.title,
                  candidateArtist: trackArtist,
                  candidateTitle: trackTitle,
                },
              )
            }
          }
        }
      }
    } catch (error) {
      console.error('SoundCloud API lyrics falhou:', error)
    }
  }

  return null
}

/** Converte cue WEBVTT → segundos. */
function parseVttTimestamp(raw: string): number | null {
  const trimmed = raw.trim()
  const match =
    /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(trimmed)
  if (!match) return null
  const hours = Number(match[1] ?? 0)
  const mins = Number(match[2])
  const secs = Number(match[3])
  const fracRaw = match[4] ?? '0'
  const frac =
    fracRaw.length === 1
      ? Number(fracRaw) / 10
      : fracRaw.length === 2
        ? Number(fracRaw) / 100
        : Number(fracRaw) / 1000
  const time = hours * 3600 + mins * 60 + secs + frac
  return Number.isFinite(time) ? time : null
}

/** Limpa tags VTT / HTML e une linhas do cue. */
function cleanVttCueText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Converte blocos VTT limpos em LRC sincronizado ([mm:ss.xx] texto).
 */
function vttToSyncedLyrics(vtt: string): {
  syncedLyrics: string
  plainLyrics: string
} | null {
  const lines = vtt.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const cues: Array<{ time: number; text: string }> = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]?.trim() ?? ''
    if (!line || line.toUpperCase().startsWith('WEBVTT') || line.startsWith('NOTE')) {
      i += 1
      continue
    }
    // Opcional: identificador de cue
    let timingLine = line
    if (!line.includes('-->') && i + 1 < lines.length) {
      timingLine = lines[i + 1]?.trim() ?? ''
      if (timingLine.includes('-->')) i += 1
      else {
        i += 1
        continue
      }
    }
    const arrow = timingLine.indexOf('-->')
    if (arrow < 0) {
      i += 1
      continue
    }
    const startRaw = timingLine.slice(0, arrow).trim().split(/\s+/)[0] ?? ''
    const start = parseVttTimestamp(startRaw)
    i += 1
    const textParts: string[] = []
    while (i < lines.length && lines[i]?.trim()) {
      textParts.push(lines[i] ?? '')
      i += 1
    }
    const text = cleanVttCueText(textParts.join(' '))
    if (start != null && text) {
      // Evita duplicar cues auto-gerados quase iguais no mesmo segundo
      const prev = cues[cues.length - 1]
      if (!prev || prev.text !== text || Math.abs(prev.time - start) > 0.35) {
        cues.push({ time: start, text })
      }
    }
  }

  if (cues.length < 3) return null

  const syncedLyrics = cues
    .map((cue) => {
      const mins = Math.floor(cue.time / 60)
      const secs = cue.time - mins * 60
      const mm = String(mins).padStart(2, '0')
      const ss = secs.toFixed(2).padStart(5, '0')
      return `[${mm}:${ss}] ${cue.text}`
    })
    .join('\n')
  const plainLyrics = cues.map((c) => c.text).join('\n')
  return { syncedLyrics, plainLyrics }
}

/**
 * Fallback nativo: legendas manuais/automáticas do YouTube via yt-dlp (VTT → LRC).
 * Roda em /tmp e apaga os .vtt após converter — antes de lyrics.ovh.
 */
async function fetchYoutubeTimedSubtitles(
  videoId: string,
): Promise<LyricsAggregateResult | null> {
  const id = videoId.trim()
  if (!/^[\w-]{6,20}$/.test(id)) return null
  if (isYoutubeBotBlocked()) {
    serverLyricsLog('youtube.subs', 'skip-bot-lock')
    return null
  }

  const workDir = join(
    YT_DLP_TMP_DIR,
    `yt-subs-${id}-${Date.now().toString(36)}`,
  )
  try {
    mkdirSync(workDir, { recursive: true })
  } catch (error) {
    console.warn('[lyrics] Falha ao criar pasta de legendas:', error)
    return null
  }

  const videoUrl = `https://www.youtube.com/watch?v=${id}`
  serverLyricsLog('youtube.subs', 'start', { videoId: id })

  try {
    await new Promise<void>((resolvePromise, reject) => {
      const args = [
        '-m',
        'yt_dlp',
        '--skip-download',
        '--write-subs',
        '--write-auto-subs',
        '--sub-format',
        'vtt',
        '--sub-langs',
        'en.*,pt.*,es.*,ja.*,ko.*,*orig*,en,pt,pt-BR',
        '--no-playlist',
        '--no-warnings',
        '-o',
        join(workDir, '%(id)s.%(ext)s'),
        '--extractor-args',
        'youtube:player_client=android,ios',
        ...ytDlpCookieArgs(),
        ...ytDlpIsolationArgs(),
        videoUrl,
      ]
      const child = spawn('python', args, ytDlpSpawnOptions())
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('yt-dlp subs timeout'))
      }, 25_000)
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (isYoutubeBotBlockMessage(stderr)) {
          markYoutubeBotBlocked('lyrics yt-dlp subs')
          reject(new YoutubeBotBlockError(stderr))
          return
        }
        if (code !== 0 && code != null) {
          reject(
            new Error(
              `yt-dlp subs falhou (code=${code}): ${stderr.trim().slice(0, 200)}`,
            ),
          )
          return
        }
        resolvePromise()
      })
    })

    const files = readdirSync(workDir).filter((name) =>
      name.toLowerCase().endsWith('.vtt'),
    )
    // Preferir legendas manuais (sem .auto.) sobre auto-geradas
    files.sort((a, b) => {
      const aAuto = /\.auto\./i.test(a) ? 1 : 0
      const bAuto = /\.auto\./i.test(b) ? 1 : 0
      return aAuto - bAuto
    })

    for (const file of files) {
      const raw = readFileSync(join(workDir, file), 'utf8')
      const converted = vttToSyncedLyrics(raw)
      if (!converted) continue
      serverLyricsLog('youtube.subs', 'hit', {
        videoId: id,
        file,
        lines: converted.plainLyrics.split('\n').length,
      })
      return {
        syncedLyrics: converted.syncedLyrics,
        plainLyrics: converted.plainLyrics,
        source: 'youtube-subs',
        found: true,
      }
    }

    serverLyricsLog('youtube.subs', 'miss', { videoId: id, files: files.length })
    return null
  } catch (error) {
    serverLyricsLog(
      'youtube.subs',
      'error',
      error instanceof Error ? error.message : error,
    )
    return null
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

async function aggregateLyrics(
  title: string,
  artist: string,
  durationSec: number | null,
  provider: 'all' | 'lrclib' | 'genius' = 'all',
  cleanTitle?: string,
  videoId?: string | null,
): Promise<LyricsAggregateResult | null> {
  // Coalescência: vários usuários na mesma faixa → 1 agregação externa
  const coalesceKey = `lyrics:${lyricsCacheKey(title, artist, durationSec)}:${provider}:${(cleanTitle ?? '').toLowerCase()}:${videoId ?? ''}`
  return coalesceAsync(coalesceKey, () =>
    aggregateLyricsUncached(
      title,
      artist,
      durationSec,
      provider,
      cleanTitle,
      videoId,
    ),
  )
}

async function aggregateLyricsUncached(
  title: string,
  artist: string,
  durationSec: number | null,
  provider: 'all' | 'lrclib' | 'genius' = 'all',
  cleanTitle?: string,
  videoId?: string | null,
): Promise<LyricsAggregateResult | null> {
  const cached = getCachedLyrics(title, artist, durationSec)
  if (cached && provider === 'all') {
    const text = (cached.syncedLyrics || cached.plainLyrics || '').trim()
    if (text && isValidLyricsText(text)) return cached
    lyricsMemoryCache.delete(lyricsCacheKey(title, artist, durationSec))
  }

  const resolvedCleanTitle =
    (cleanTitle?.trim() || cleanLyricsTitle(title) || title.trim()).trim()

  const variants = buildSearchVariants(title, artist).filter((v) => v.artist)
  if (variants.length === 0) return null

  const expectedArtist = cleanLyricsArtist(artist) || variants[0].artist
  const lrclibTitle =
    variants.find(
      (v) =>
        v.title.toLowerCase() === resolvedCleanTitle.toLowerCase() && v.artist,
    )?.title || resolvedCleanTitle

  // provider=genius NÃO bloqueia LRCLIB/Gemini — só prioriza Genius primeiro.
  const preferGenius = provider === 'genius'

  serverLyricsLog('aggregate.start', {
    title: title.trim(),
    cleanTitle: resolvedCleanTitle,
    artist: expectedArtist,
    durationSec,
    provider,
    preferGenius,
    geminiKey: maskApiKey(resolveGeminiApiKey()),
  })

  const finish = (result: LyricsAggregateResult) => {
    setCachedLyrics(title, artist, durationSec, result)
    return result
  }

  // LRCLIB só com texto (sem timestamps) fica guardado: segue procurando synced
  const lrclibFallback: { plain: LyricsAggregateResult | null } = { plain: null }
  const acceptLrclib = (
    layer: string,
    result: LyricsAggregateResult | null,
  ): LyricsAggregateResult | null => {
    if (!result) {
      serverLyricsLog(layer, 'miss')
      return null
    }
    if (result.syncedLyrics?.trim()) {
      serverLyricsLog(layer, 'hit-synced', { source: result.source })
      return result
    }
    serverLyricsLog(layer, 'plain-only', { source: result.source })
    lrclibFallback.plain ??= result
    return null
  }

  // "get back !" não casa no LRCLIB; "get back" sim
  const plainLrclibTitle = stripLrclibPunctuation(lrclibTitle)
  const hasPlainLrclibTitle =
    Boolean(plainLrclibTitle) &&
    plainLrclibTitle.toLowerCase() !== lrclibTitle.toLowerCase()

  // Variações CJK/colchetes: Psycho「最高」 → Psycho + 最高 (artista principal)
  const cjkTitleParts = extractCjkBracketTitleParts(title.trim()).filter(
    (part) =>
      part.toLowerCase() !== lrclibTitle.toLowerCase() &&
      part.toLowerCase() !== plainLrclibTitle.toLowerCase(),
  )

  const fuzzyVariants = (() => {
    const extra: LyricsSearchVariant[] = []
    if (hasPlainLrclibTitle && expectedArtist) {
      extra.push({
        title: plainLrclibTitle,
        artist: expectedArtist,
        query: `${expectedArtist} ${plainLrclibTitle}`,
      })
    }
    for (const part of cjkTitleParts) {
      if (!expectedArtist) break
      extra.push({
        title: part,
        artist: expectedArtist,
        query: `${expectedArtist} ${part}`,
      })
      const cleaned = cleanLyricsTitle(part)
      if (cleaned && cleaned.toLowerCase() !== part.toLowerCase()) {
        extra.push({
          title: cleaned,
          artist: expectedArtist,
          query: `${expectedArtist} ${cleaned}`,
        })
      }
    }
    return extra.length > 0 ? [...variants, ...extra] : variants
  })()

  // —— 1) LRCLIB primeiro (exact → fuzzy → busca aberta): timestamps reais ——
  const syncedLrclib = await (async () => {
    if (expectedArtist) {
      const exact = acceptLrclib(
        'lrclib.exact',
        await fetchLrclibExact(lrclibTitle, expectedArtist, durationSec),
      )
      if (exact) return exact
      if (hasPlainLrclibTitle) {
        const plainExact = acceptLrclib(
          'lrclib.exact-plain',
          await fetchLrclibExact(plainLrclibTitle, expectedArtist, durationSec),
        )
        if (plainExact) return plainExact
      }
      for (const part of cjkTitleParts) {
        const cjkExact = acceptLrclib(
          'lrclib.exact-cjk',
          await fetchLrclibExact(part, expectedArtist, durationSec),
        )
        if (cjkExact) return cjkExact
      }
    }
    const fuzzy = acceptLrclib(
      'lrclib.fuzzy',
      await fetchLrclibFuzzy(fuzzyVariants, expectedArtist, durationSec),
    )
    if (fuzzy) return fuzzy
    const open = acceptLrclib(
      'lrclib.open-search',
      await fetchLrclibOpenSearch(
        title.trim(),
        expectedArtist,
        resolvedCleanTitle,
        durationSec,
      ),
    )
    if (open || !hasPlainLrclibTitle) return open
    return acceptLrclib(
      'lrclib.open-search-plain',
      await fetchLrclibOpenSearch(
        plainLrclibTitle,
        expectedArtist,
        plainLrclibTitle,
        durationSec,
      ),
    )
  })()
  if (syncedLrclib) return finish(syncedLrclib)

  // —— 2) Sem LRC sincronizado do LRCLIB + videoId → legendas VTT (antes de lyrics.ovh) ——
  const resolvedVideoId = videoId?.trim() || ''
  if (resolvedVideoId) {
    const ytSubs = await fetchYoutubeTimedSubtitles(resolvedVideoId)
    if (ytSubs && hasEnoughLyricLines(ytSubs)) {
      serverLyricsLog('youtube.subs', 'accepted', { videoId: resolvedVideoId })
      return finish(ytSubs)
    }
  }

  // —— 3) Sem synced: texto do LRCLIB / Genius (provider=genius prioriza Genius) ——
  const lrclibPlain = lrclibFallback.plain
  if (lrclibPlain && !preferGenius) return finish(lrclibPlain)

  if (provider !== 'lrclib' && isGeniusOfficialApiConfigured()) {
    serverLyricsLog('genius', 'start', { api: 'api.genius.com' })
    const genius = await fetchFromGenius(variants, expectedArtist, {
      originalTitle: title.trim(),
      cleanTitle: resolvedCleanTitle,
    })
    if (genius) {
      serverLyricsLog('genius', 'hit', { source: genius.source })
      return finish(genius)
    }
    serverLyricsLog('genius', 'miss')
  }

  if (lrclibPlain) return finish(lrclibPlain)

  // —— 4) lyrics.ovh: só após LRCLIB sem synced e VTT YouTube ——
  const ovh = await fetchFromLyricsOvh(variants, expectedArtist)
  if (ovh) {
    serverLyricsLog('lyrics.ovh', 'hit')
    return finish(ovh)
  }
  serverLyricsLog('lyrics.ovh', 'miss')

  // —— Gemini: recuperar letra conhecida + timestamps (durationSeconds) ——
  if (isGeminiConfigured()) {
    try {
      serverLyricsLog('gemini.reconstruct', 'start', {
        title: title.trim(),
        cleanTitle: resolvedCleanTitle,
        artist: expectedArtist,
        durationSec,
      })
      const reconstructed = await tryReconstructKnownLyricsWithGemini({
        title: resolvedCleanTitle || title.trim(),
        artist: expectedArtist,
        durationSeconds: durationSec,
        originalTitle: title.trim(),
      })
      if (reconstructed.ok) {
        const payload: LyricsAggregateResult = {
          syncedLyrics: reconstructed.syncedLyrics,
          plainLyrics: reconstructed.plainLyrics,
          source: reconstructed.source,
          found: true,
        }
        serverLyricsLog('gemini.reconstruct', 'hit', {
          lines: reconstructed.plainLyrics.split('\n').length,
        })
        setCachedLyrics(title, artist, durationSec, payload)
        return payload
      }
      serverLyricsLog(
        'gemini.reconstruct',
        reconstructed.unknown ? 'unknown' : 'fail',
        reconstructed.reason,
      )
    } catch (err) {
      serverLyricsLog('gemini.reconstruct', 'error', err)
    }
  } else {
    serverLyricsLog('gemini.reconstruct', 'skip', 'GEMINI_API_KEY ausente')
  }

  const sc = await fetchFromSoundCloudDescription(variants, expectedArtist)
  if (sc) {
    serverLyricsLog('soundcloud', 'hit')
    setCachedLyrics(title, artist, durationSec, sc)
    return sc
  }

  serverLyricsLog('aggregate', 'not-found')
  return { syncedLyrics: null, plainLyrics: null, source: '', found: false }
}

async function collectLyricsCandidates(q: string): Promise<LyricsCandidate[]> {
  const query = q.trim()
  if (!query) return []

  const candidates: LyricsCandidate[] = []
  const seen = new Set<string>()

  const push = (candidate: LyricsCandidate) => {
    const key = `${candidate.source}:${candidate.id || candidate.url || candidate.title}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(candidate)
  }

  try {
    const lrclibRes = await fetchLrclib(
      `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
    )
    if (lrclibRes.ok) {
      const results = (await lrclibRes.json()) as LrclibHit[]
      for (const hit of results.slice(0, 6)) {
        push({
          id: String(hit.id ?? `${hit.artistName}-${hit.trackName}`),
          title: hit.trackName || hit.name || 'Sem título',
          artist: hit.artistName || 'Artista desconhecido',
          duration: typeof hit.duration === 'number' ? hit.duration : null,
          hasSynced: Boolean(hit.syncedLyrics?.trim()),
          source: 'lrclib',
          url: null,
        })
      }
    }
  } catch (error) {
    console.error('LRCLIB candidates falhou:', error)
  }

  try {
    const { hits } = await searchGeniusHits(query)
    for (const hit of hits.slice(0, 6)) {
      const result = hit.result
      if (!result?.url || hit.type === 'artist') continue
      const candTitle = result.title || result.full_title || 'Sem título'
      const candArtist =
        result.primary_artist?.name || 'Artista desconhecido'
      const fullTitle = result.full_title || candTitle
      if (
        isTranslationMetadata(candTitle) ||
        isTranslationMetadata(fullTitle) ||
        isTranslationMetadata(candArtist) ||
        isTranslationMetadata(result.url)
      ) {
        continue
      }
      push({
        id: String(result.id ?? result.url),
        title: candTitle,
        artist: candArtist,
        duration: null,
        hasSynced: false,
        source: 'genius',
        url: result.url,
      })
    }
  } catch (error) {
    console.error('Genius candidates falhou:', error)
  }

  return candidates.slice(0, 8)
}

async function resolveLyricsCandidate(input: {
  source?: string
  id?: string
  url?: string
  title?: string
  artist?: string
  duration?: number | null
}): Promise<LyricsAggregateResult | null> {
  const source = (input.source || '').toLowerCase()

  if (source === 'lrclib' && input.id) {
    try {
      const res = await fetchLrclib(
        `https://lrclib.net/api/get?id=${encodeURIComponent(input.id)}`,
      )
      if (res.ok) {
        const data = (await res.json()) as LrclibHit
        const resolved = lrclibHitToResult(data, input.duration ?? null)
        if (resolved) return resolved
      }
    } catch (error) {
      console.error('Resolve LRCLIB candidate falhou:', error)
    }
  }

  if ((source === 'genius' || input.url) && input.url && isTrustedGeniusUrl(input.url)) {
    try {
      const plain = await scrapeGeniusLyrics(input.url)
      if (plain) {
        return {
          syncedLyrics: null,
          plainLyrics: plain,
          source: 'genius',
          found: true,
        }
      }
    } catch (error) {
      console.error('Resolve Genius candidate falhou:', error)
    }
  }

  if (input.title && input.artist) {
    return aggregateLyrics(
      input.title,
      input.artist,
      input.duration ?? null,
    )
  }

  return null
}

const EMPTY_LYRICS_PAYLOAD = {
  syncedLyrics: null as string | null,
  plainLyrics: null as string | null,
  source: null as string | null,
  found: false as boolean,
}

app.get('/api/lyrics', async (req, res) => {
  try {
    const title = req.query.title
    const artist = req.query.artist
    const cleanTitleParam =
      typeof req.query.cleanTitle === 'string' ? req.query.cleanTitle.trim() : ''

    if (
      !title ||
      typeof title !== 'string' ||
      !title.trim() ||
      !artist ||
      typeof artist !== 'string' ||
      !artist.trim()
    ) {
      serverLyricsLog('params', 'invalid', {
        title,
        artist,
        cleanTitle: cleanTitleParam,
      })
      res.status(200).json({
        ...EMPTY_LYRICS_PAYLOAD,
        error: 'Parâmetros title e artist são obrigatórios',
      })
      return
    }

    const duration =
      parseDurationQuery(req.query.durationSeconds) ??
      parseDurationQuery(req.query.duration)
    const providerRaw =
      typeof req.query.provider === 'string'
        ? req.query.provider.trim().toLowerCase()
        : 'all'
    const provider =
      providerRaw === 'lrclib' || providerRaw === 'genius' ? providerRaw : 'all'
    const videoIdParam =
      typeof req.query.videoId === 'string' ? req.query.videoId.trim() : ''

    const resolvedCleanTitle =
      cleanTitleParam || cleanLyricsTitle(title) || title.trim()
    const geminiKey = resolveGeminiApiKey()

    serverLyricsLog('request', {
      title: title.trim(),
      cleanTitle: resolvedCleanTitle,
      artist: artist.trim(),
      provider,
      durationSeconds: duration,
      videoId: videoIdParam || null,
      geminiConfigured: Boolean(geminiKey),
      geminiKey: maskApiKey(geminiKey),
      geminiEnv: {
        GEMINI_API_KEY: Boolean(process.env.GEMINI_API_KEY?.trim()),
        VITE_GEMINI_API_KEY: Boolean(process.env.VITE_GEMINI_API_KEY?.trim()),
      },
    })

    let result = await aggregateLyrics(
      title.trim(),
      artist.trim(),
      duration,
      provider,
      resolvedCleanTitle,
      videoIdParam || null,
    )

    if (!result || !hasEnoughLyricLines(result)) {
      serverLyricsLog('response', 'not-found', {
        title: title.trim(),
        cleanTitle: resolvedCleanTitle,
        artist: artist.trim(),
      })
      res.status(200).json({
        ...EMPTY_LYRICS_PAYLOAD,
        cleanedTitle: resolvedCleanTitle,
        cleanedArtist: cleanLyricsArtist(artist),
        error: 'Letra não encontrada em LRCLIB/Genius/Gemini',
      })
      return
    }

    const sourceLower = String(result.source || '').toLowerCase()
    // LRC oficial LRCLIB ou legendas VTT do YouTube — dispensam AI-Sync
    const hadNativeSynced =
      Boolean(result.syncedLyrics?.trim()) &&
      (sourceLower.includes('lrclib-synced') ||
        sourceLower.includes('youtube-subs'))
    let hasSynced = Boolean(result.syncedLyrics?.trim())
    const plain = result.plainLyrics?.trim() || ''

    // Etapa 1 — resposta instantânea (<3s): sem Gemini, sem download de áudio.
    // Letra plain (Genius/OVH/LRCLIB) → timestamps proporcionais iniciais;
    // o frontend dispara POST /api/lyrics/ai-sync em segundo plano para refinar.
    if (!hasSynced && plain) {
      const lines = plain
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
      const plainSource = result.source
      const toLrc = (
        syncedLines: Array<{ time: number; text: string }>,
      ): string =>
        syncedLines
          .map((line) => {
            const mins = Math.floor(line.time / 60)
            const secs = line.time - mins * 60
            const mm = String(mins).padStart(2, '0')
            const ss = secs.toFixed(2).padStart(5, '0')
            return `[${mm}:${ss}] ${line.text}`
          })
          .join('\n')

      const proportional = buildProportionalSyncedLines(lines, duration)
      if (proportional.length > 0) {
        result = {
          ...result,
          syncedLyrics: toLrc(proportional),
          plainLyrics: plain,
          source: plainSource,
          found: true,
        }
        hasSynced = true
        setCachedLyrics(title.trim(), artist.trim(), duration, result)
        serverLyricsLog('response', 'plain-instant-proportional', {
          lines: proportional.length,
          source: plainSource,
          durationSeconds: duration,
        })
      }
    }

    // Só LRC nativo (veio synced do provedor) dispensa AI-Sync
    const needsGeminiSync = !hadNativeSynced && Boolean(plain)

    serverLyricsLog('response', 'hit', {
      source: result.source,
      hasSynced,
      hadNativeSynced,
      plainLines: plain ? plain.split(/\r?\n/).filter(Boolean).length : 0,
      needsGeminiSync,
    })

    res.status(200).json({
      ...result,
      found: true,
      cleanedTitle: resolvedCleanTitle,
      cleanedArtist: cleanLyricsArtist(artist),
      // Frontend: dispara /api/lyrics/ai-sync quando true
      needsGeminiSync,
      isEstimated: needsGeminiSync,
    })
  } catch (error) {
    console.error('Erro no agregador de letras:', error)
    serverLyricsLog('response', 'error', error)
    res.status(200).json({
      ...EMPTY_LYRICS_PAYLOAD,
      error: error instanceof Error ? error.message : 'Erro interno',
    })
  }
})

app.get('/api/lyrics/search', async (req, res) => {
  try {
    const q = sanitizeSearchText(req.query.q)
    if (!q) {
      res.status(200).json({ candidates: [] })
      return
    }

    const candidates = await collectLyricsCandidates(q)
    res.status(200).json({ candidates })
  } catch (error) {
    console.error('Erro em /api/lyrics/search:', error)
    res.status(200).json({ candidates: [] })
  }
})

app.get('/api/lyrics/candidate', async (req, res) => {
  try {
    const source =
      typeof req.query.source === 'string' ? req.query.source : undefined
    const id = typeof req.query.id === 'string' ? req.query.id : undefined
    const url = typeof req.query.url === 'string' ? req.query.url : undefined
    const title =
      typeof req.query.title === 'string' ? req.query.title : undefined
    const artist =
      typeof req.query.artist === 'string' ? req.query.artist : undefined
    const duration = parseDurationQuery(req.query.duration)

    const result = await resolveLyricsCandidate({
      source,
      id,
      url,
      title,
      artist,
      duration,
    })

    if (!result || !hasEnoughLyricLines(result)) {
      res.status(200).json({ ...EMPTY_LYRICS_PAYLOAD })
      return
    }

    res.status(200).json({ ...result, found: true })
  } catch (error) {
    console.error('Erro em /api/lyrics/candidate:', error)
    res.status(200).json({ ...EMPTY_LYRICS_PAYLOAD })
  }
})

/** Alinhamento áudio↔letra via Gemini 2.5 Flash (fallback seguro se sem API key). */
app.post('/api/lyrics/ai-sync', (req, res) => {
  // Reusa SoundCloud já resolvido pelo /api/stream (evita scsearch1 no ai-sync)
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const hasSc =
      (typeof body.soundcloudUrl === 'string' && body.soundcloudUrl.trim()) ||
      (typeof body.soundcloudId === 'string' && body.soundcloudId.trim())
    if (!hasSc) {
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      const artist = typeof body.artist === 'string' ? body.artist.trim() : ''
      const duration = parseExpectedDuration(
        body.durationSeconds ?? body.durationSec ?? body.duration,
      )
      if (title || artist) {
        const query = [artist, title].filter(Boolean).join(' ')
        const tryWinner = (expectedDuration?: number) =>
          readStreamWinner({
            query,
            title: title || undefined,
            artist: artist || undefined,
            expectedDuration: expectedDuration || undefined,
            mode: 'audio',
          })
        const winner =
          tryWinner(duration || undefined) ||
          (duration > 0 ? tryWinner(undefined) : null)
        if (winner?.source === 'soundcloud' && winner.candidateUrl) {
          body.soundcloudUrl = winner.candidateUrl
          req.body = body
          console.log(
            `[AI-Sync] Injetando SoundCloud já resolvido → ${winner.candidateUrl.slice(0, 100)}`,
          )
        }
      }
    }
  } catch {
    /* ignore lookup failures */
  }
  void handleAiLyricsSync(req, res)
})

/** Leitura inteligente do Meu Pulso via Gemini 2.5 Flash. */
app.post('/api/pulse/insights', (req, res) => {
  void handlePulseInsights(req, res)
})

/**
 * Artistas/faixas relacionadas (Deezer + colaboradores + Gemini).
 * Cache LRU 24h + coalesce in-flight por artista normalizado.
 */
app.get('/api/recommendations/related', (req, res) => {
  void handleRelatedRecommendations(req, res)
})

/**
 * Feed personalizado em lote (máx. 3 seeds em paralelo, reusa LRU do /related).
 */
app.post('/api/recommendations/feed', (req, res) => {
  void handleRecommendationsFeed(req, res)
})

/** Exclusão permanente de conta — Appwrite Admin SDK (API key + JWT do usuário). */
function resolveAppwriteServerConfig(): {
  endpoint: string
  projectId: string
  apiKey: string
  databaseId: string
  avatarsBucketId: string
  knownTableIds: string[]
} {
  const endpoint = (
    process.env.APPWRITE_ENDPOINT ||
    process.env.VITE_APPWRITE_ENDPOINT ||
    'https://nyc.cloud.appwrite.io/v1'
  ).trim()
  const projectId = (
    process.env.APPWRITE_PROJECT_ID ||
    process.env.VITE_APPWRITE_PROJECT_ID ||
    ''
  ).trim()
  const apiKey = (process.env.APPWRITE_API_KEY || '').trim()
  const databaseId = (
    process.env.APPWRITE_DATABASE_ID ||
    process.env.VITE_APPWRITE_DATABASE_ID ||
    'azuri_db'
  ).trim()
  const avatarsBucketId = (
    process.env.APPWRITE_AVATARS_BUCKET_ID ||
    process.env.VITE_APPWRITE_AVATARS_BUCKET_ID ||
    '6b09a94a0025a34cf773'
  ).trim()

  const knownTableIds = [
    process.env.APPWRITE_PROFILES_TABLE_ID ||
      process.env.VITE_APPWRITE_PROFILES_TABLE_ID ||
      '6b09ab200019e24a121e',
    process.env.APPWRITE_LIKED_TRACKS_TABLE_ID ||
      process.env.VITE_APPWRITE_LIKED_TRACKS_TABLE_ID ||
      '6b0ed0b90000bd277ecc',
    process.env.APPWRITE_FOLLOWED_ARTISTS_TABLE_ID ||
      process.env.VITE_APPWRITE_FOLLOWED_ARTISTS_TABLE_ID ||
      '6b0ede3e0013bfab68a3',
    process.env.APPWRITE_LISTENING_HISTORY_TABLE_ID ||
      process.env.VITE_APPWRITE_LISTENING_HISTORY_TABLE_ID ||
      '6b0d9984003012a50a03',
    process.env.APPWRITE_USER_LAST_PLAYED_TABLE_ID ||
      process.env.VITE_APPWRITE_USER_LAST_PLAYED_TABLE_ID ||
      '6b12a4fe0000fb3a8717',
    process.env.APPWRITE_USER_SETTINGS_TABLE_ID ||
      process.env.VITE_APPWRITE_USER_SETTINGS_TABLE_ID ||
      '6b12d8e30036f5c935df',
    process.env.APPWRITE_TRACK_REACTIONS_TABLE_ID ||
      process.env.VITE_APPWRITE_TRACK_REACTIONS_TABLE_ID ||
      '6b12ce62000b0059e5ce',
    process.env.APPWRITE_PULSE_READINGS_TABLE_ID ||
      process.env.VITE_APPWRITE_PULSE_READINGS_TABLE_ID ||
      '6b12f4d2002d57e3bcc6',
    process.env.APPWRITE_PLAYLISTS_TABLE_ID ||
      process.env.VITE_APPWRITE_PLAYLISTS_TABLE_ID ||
      '6b1ff00f002a09e7b941',
    process.env.APPWRITE_PLAYLIST_TRACKS_TABLE_ID ||
      process.env.VITE_APPWRITE_PLAYLIST_TRACKS_TABLE_ID ||
      '6b1ff16e003b3e026727',
  ]
    .map((id) => String(id || '').trim())
    .filter(Boolean)

  return { endpoint, projectId, apiKey, databaseId, avatarsBucketId, knownTableIds }
}

function isAppwriteApiKeyConfigured(): boolean {
  const { apiKey, projectId } = resolveAppwriteServerConfig()
  return apiKey.length > 0 && projectId.length > 0
}

function extractBearerToken(req: {
  headers: { authorization?: string | string[] | undefined }
}): string {
  const raw = req.headers.authorization
  const header = String(Array.isArray(raw) ? raw[0] : raw || '').trim()
  const match = /^Bearer\s+(.+)$/i.exec(header)
  return match?.[1]?.trim() || ''
}

function extractFileIdFromUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (!trimmed) return null
  const match = trimmed.match(/\/files\/([^/?#]+)/i)
  return match?.[1] ?? null
}

const RESERVED_USERNAMES = new Set([
  'admin',
  'administrator',
  'azuri',
  'azurimusic',
  'suporte',
  'support',
  'oficial',
  'official',
  'staff',
  'moderador',
  'sistema',
  'system',
  'root',
])

function cleanHandleForAvailability(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
}

/** Nick de login: remove espaços, `@` inicial opcional e normaliza para minúsculas. */
function normalizeLoginNick(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, '')
    .replace(/^@+/, '')
    .toLowerCase()
}

const LOGIN_NICK_INVALID_ERROR = 'E-mail, @nick ou senha inválidos.'
/** E-mail sintético só para igualar o custo do login quando o nick não existe. */
const LOGIN_NICK_DUMMY_EMAIL = 'login-nick-dummy@invalid.azuri.local'
const LOGIN_NICK_TOKEN_EXPIRE_SEC = 60
const LOGIN_NICK_TOKEN_LENGTH = 64

function normalizeCpfDigits(raw: string): string {
  return String(raw || '').replace(/\D/g, '').slice(0, 11)
}

/**
 * Verifica disponibilidade de e-mail / @username / CPF.
 * Com APPWRITE_API_KEY: Users admin + profiles.
 * Sem API key: só consulta profiles (leitura pública / project client) — não quebra o server.
 * Body: { email?, username?, cpf?, excludeUserId? }
 */
app.post('/api/auth/check-availability', async (req, res) => {
  const { endpoint, projectId, apiKey, databaseId, knownTableIds } =
    resolveAppwriteServerConfig()
  const profilesTableId = knownTableIds[0]

  const available = { email: true, username: true, cpf: true }
  const messages: { email?: string; username?: string; cpf?: string } = {}

  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const rawEmail =
    typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const rawUsername =
    typeof body.username === 'string' ? body.username : ''
  const rawCpf = typeof body.cpf === 'string' ? body.cpf : ''
  const excludeUserId =
    typeof body.excludeUserId === 'string' ? body.excludeUserId.trim() : ''

  const cleanHandle = cleanHandleForAvailability(rawUsername)
  const cpfDigits = normalizeCpfDigits(rawCpf)
  const checkEmail = Boolean(rawEmail)
  const checkUsername = Boolean(rawUsername.trim())
  const checkCpf = Boolean(String(rawCpf || '').trim())

  if (!checkEmail && !checkUsername && !checkCpf) {
    res.status(200).json({ available, messages })
    return
  }

  if (!projectId || !endpoint) {
    // Sem projeto configurado — responde 200 neutro (frontend faz fallback).
    res.status(200).json({ available, messages, soft: true })
    return
  }

  try {
    const { Client, Query, TablesDB, Users } = await import('node-appwrite')
    const client = new Client().setEndpoint(endpoint).setProject(projectId)
    const hasApiKey = Boolean(apiKey)
    if (hasApiKey) {
      client.setKey(apiKey)
    }

    const tablesDB = new TablesDB(client)
    const users = hasApiKey ? new Users(client) : null

    function isExcludedRow(row: Record<string, unknown>): boolean {
      if (!excludeUserId) return false
      const rowId = String(row.$id ?? '').trim()
      const userId = String(row.user_id ?? row.userId ?? '').trim()
      return rowId === excludeUserId || userId === excludeUserId
    }

    async function profileExists(
      attr: string,
      value: string,
    ): Promise<boolean> {
      try {
        const listed = await tablesDB.listRows({
          databaseId,
          tableId: profilesTableId,
          queries: [Query.equal(attr, value), Query.limit(5)],
        })
        const rows = (listed.rows ?? []) as unknown as Record<string, unknown>[]
        return rows.some((row) => !isExcludedRow(row))
      } catch (error) {
        console.warn(
          `[check-availability] Query profiles.${attr} falhou:`,
          error instanceof Error ? error.message : error,
        )
        return false
      }
    }

    if (checkEmail) {
      let emailTaken = false
      if (users) {
        try {
          const listed = await users.list({
            queries: [Query.equal('email', rawEmail), Query.limit(1)],
          })
          const found = listed.users?.[0]
          if (found) {
            const foundId = String(found.$id ?? '').trim()
            if (!excludeUserId || foundId !== excludeUserId) {
              emailTaken = true
            }
          }
        } catch (error) {
          console.warn(
            '[check-availability] users.list(email) falhou:',
            error instanceof Error ? error.message : error,
          )
        }
      }

      if (!emailTaken) {
        emailTaken = await profileExists('email', rawEmail)
      }

      if (emailTaken) {
        available.email = false
        messages.email = 'E-mail já cadastrado'
      }
    }

    if (checkUsername) {
      if (RESERVED_USERNAMES.has(cleanHandle)) {
        available.username = false
        messages.username = 'Este nome de usuário não está disponível'
      } else if (cleanHandle) {
        const usernameTaken = await profileExists('username', cleanHandle)
        if (usernameTaken) {
          available.username = false
          messages.username = 'Este nome de usuário já está em uso'
        }
      }
    }

    if (checkCpf && cpfDigits.length === 11) {
      const cpfTaken = await profileExists('cpf', cpfDigits)
      if (cpfTaken) {
        available.cpf = false
        messages.cpf = 'Este CPF já está vinculado a uma conta'
      }
    }

    res.status(200).json({
      available,
      messages,
      ...(hasApiKey ? {} : { soft: true, mode: 'profiles_only' }),
    })
  } catch (error) {
    console.error('[check-availability] Falha:', error)
    // Não derruba o fluxo de cadastro — frontend / Etapa 4 validam de novo.
    res.status(200).json({ available, messages, soft: true, error: 'check_failed' })
  }
})

/**
 * Login por @nick sem expor o e-mail na resposta.
 * Body: { identifier, password } → { userId, secret } ou 401 genérico.
 */
app.post('/api/auth/login-nick', loginNickRateLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')

  const failAuth = () => {
    res.status(401).json({ error: LOGIN_NICK_INVALID_ERROR })
  }

  const { endpoint, projectId, apiKey, databaseId, knownTableIds } =
    resolveAppwriteServerConfig()
  const profilesTableId = knownTableIds[0]

  if (!apiKey || !projectId || !endpoint || !profilesTableId) {
    res.status(503).json({ error: 'Login por @nick indisponível no momento.' })
    return
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const identifier =
    typeof body.identifier === 'string' ? body.identifier.slice(0, 80) : ''
  const password =
    typeof body.password === 'string' ? body.password.slice(0, 256) : ''
  const nick = normalizeLoginNick(identifier)

  if (!nick || !password) {
    failAuth()
    return
  }

  const appwriteEndpoint = endpoint.replace(/\/+$/, '')

  async function verifyEmailPassword(
    email: string,
    candidatePassword: string,
  ): Promise<{ ok: boolean; sessionId: string }> {
    try {
      const response = await fetch(`${appwriteEndpoint}/account/sessions/email`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Appwrite-Project': projectId,
        },
        body: JSON.stringify({ email, password: candidatePassword }),
      })
      if (!response.ok) return { ok: false, sessionId: '' }
      const payload = (await response.json().catch(() => null)) as
        | { $id?: unknown }
        | null
      const sessionId =
        payload && typeof payload.$id === 'string' ? payload.$id.trim() : ''
      return { ok: true, sessionId }
    } catch {
      return { ok: false, sessionId: '' }
    }
  }

  try {
    const { Client, Query, TablesDB, Users } = await import('node-appwrite')
    const client = new Client()
      .setEndpoint(endpoint)
      .setProject(projectId)
      .setKey(apiKey)
    const tablesDB = new TablesDB(client)
    const users = new Users(client)

    let userId = ''
    try {
      const listed = await tablesDB.listRows({
        databaseId,
        tableId: profilesTableId,
        queries: [Query.equal('username', nick), Query.limit(1)],
      })
      const row = (listed.rows?.[0] ?? null) as Record<string, unknown> | null
      if (row) {
        userId = String(row.user_id || row.$id || '').trim()
      }
    } catch (error) {
      console.warn(
        '[login-nick] Query profiles.username falhou:',
        error instanceof Error ? error.message : error,
      )
      res.status(500).json({ error: 'Não foi possível concluir o login. Tente novamente.' })
      return
    }

    let email = ''
    if (userId) {
      try {
        const accountUser = await users.get({ userId })
        email = String(accountUser.email || '').trim()
      } catch (error) {
        console.warn(
          '[login-nick] users.get falhou:',
          error instanceof Error ? error.message : error,
        )
      }
    }

    // Sempre valida senha no Appwrite (e-mail real ou dummy) para não vazar existência.
    const verified = await verifyEmailPassword(
      email || LOGIN_NICK_DUMMY_EMAIL,
      password,
    )

    if (!userId || !email || !verified.ok) {
      failAuth()
      return
    }

    if (verified.sessionId) {
      try {
        await users.deleteSession({ userId, sessionId: verified.sessionId })
      } catch {
        // Sessão temporária: falha na limpeza não bloqueia o login.
      }
    }

    const token = await users.createToken({
      userId,
      length: LOGIN_NICK_TOKEN_LENGTH,
      expire: LOGIN_NICK_TOKEN_EXPIRE_SEC,
    })
    const secret = String(token.secret || '').trim()
    if (!secret) {
      res.status(500).json({ error: 'Não foi possível concluir o login. Tente novamente.' })
      return
    }

    res.status(200).json({ userId, secret })
  } catch (error) {
    console.error(
      '[login-nick] Falha:',
      error instanceof Error ? error.message : error,
    )
    res.status(500).json({ error: 'Não foi possível concluir o login. Tente novamente.' })
  }
})

app.post('/api/account/delete', async (req, res) => {
  const { endpoint, projectId, apiKey, databaseId, avatarsBucketId, knownTableIds } =
    resolveAppwriteServerConfig()

  if (!apiKey || !projectId) {
    res.status(503).json({
      ok: false,
      fallback: true,
      reason: 'no_api_key',
    })
    return
  }

  const jwt = extractBearerToken(req)
  if (!jwt) {
    res.status(401).json({
      ok: false,
      error: 'JWT obrigatório (Authorization: Bearer <jwt>)',
    })
    return
  }

  try {
    const { Account, Client, Query, Storage, TablesDB, Users } =
      await import('node-appwrite')

    // 1) Valida identidade do solicitante via JWT da sessão.
    const jwtClient = new Client()
      .setEndpoint(endpoint)
      .setProject(projectId)
      .setJWT(jwt)
    const jwtAccount = new Account(jwtClient)
    const sessionUser = await jwtAccount.get()
    const userId = String(sessionUser.$id || '').trim()
    if (!userId) {
      res.status(401).json({ ok: false, error: 'Sessão JWT inválida' })
      return
    }

    // Se o body mandar userId, deve ser o mesmo do JWT (anti-spoofing).
    const bodyUserId =
      typeof req.body?.userId === 'string' ? req.body.userId.trim() : ''
    if (bodyUserId && bodyUserId !== userId) {
      res.status(403).json({
        ok: false,
        error: 'Não é permitido excluir a conta de outro usuário',
      })
      return
    }

    // 2) Cliente administrativo (API key) — limpeza completa.
    const admin = new Client()
      .setEndpoint(endpoint)
      .setProject(projectId)
      .setKey(apiKey)
    const tablesDB = new TablesDB(admin)
    const storage = new Storage(admin)
    const users = new Users(admin)

    let deletedRows = 0
    const deletedFiles: string[] = []

    async function deleteRowsForAttr(
      tableId: string,
      userAttr: string,
    ): Promise<number> {
      let removed = 0
      for (let guard = 0; guard < 100; guard += 1) {
        const listed = await tablesDB.listRows({
          databaseId,
          tableId,
          queries: [Query.equal(userAttr, userId), Query.limit(100)],
        })
        const rows = listed.rows ?? []
        if (rows.length === 0) break

        await Promise.all(
          rows.map(async (row) => {
            try {
              await tablesDB.deleteRow({
                databaseId,
                tableId,
                rowId: row.$id,
              })
              removed += 1
            } catch (error) {
              console.warn(
                `[account/delete] Falha ao apagar row ${row.$id} em ${tableId}:`,
                error,
              )
            }
          }),
        )

        if (rows.length < 100) break
      }
      return removed
    }

    async function purgeTable(tableId: string, preferredAttrs?: string[]) {
      const attrs =
        preferredAttrs && preferredAttrs.length > 0
          ? preferredAttrs
          : ['userId', 'user_id']
      for (const attr of attrs) {
        try {
          deletedRows += await deleteRowsForAttr(tableId, attr)
        } catch (error) {
          // Atributo inexistente nesta tabela — tenta o próximo.
          console.warn(
            `[account/delete] Query ${attr} em ${tableId} falhou:`,
            error instanceof Error ? error.message : error,
          )
        }
      }
    }

    // Coleta avatar/banner do perfil ANTES de apagar as rows.
    const fileIds = new Set<string>()
    const profilesTableId = knownTableIds[0]
    try {
      for (const attr of ['user_id', 'userId'] as const) {
        try {
          const profileList = await tablesDB.listRows({
            databaseId,
            tableId: profilesTableId,
            queries: [Query.equal(attr, userId), Query.limit(10)],
          })
          for (const row of profileList.rows ?? []) {
            const data = row as Record<string, unknown>
            for (const key of [
              'avatar_url',
              'banner_url',
              'avatarUrl',
              'bannerUrl',
            ]) {
              const fileId = extractFileIdFromUrl(data[key])
              if (fileId) fileIds.add(fileId)
            }
          }
          break
        } catch {
          // tenta próximo atributo
        }
      }
    } catch (error) {
      console.warn('[account/delete] Leitura de perfil para avatars falhou:', error)
    }

    // Lista todas as tabelas do azuri_db (admin) + fallback conhecido.
    const tableIds = new Set<string>(knownTableIds)
    try {
      const tables = await tablesDB.listTables({
        databaseId,
        queries: [Query.limit(100)],
      })
      for (const table of tables.tables ?? []) {
        tableIds.add(table.$id)

        const columnKeys = (table.columns ?? [])
          .map((col) => String((col as { key?: string }).key ?? '').trim())
          .filter(Boolean)
        const userAttrs = columnKeys.filter(
          (key) => key === 'userId' || key === 'user_id',
        )
        if (userAttrs.length > 0) {
          await purgeTable(table.$id, userAttrs)
          continue
        }
        // Sem coluna óbvia — ainda tenta os nomes padrão.
        await purgeTable(table.$id)
      }
    } catch (error) {
      console.warn(
        '[account/delete] listTables falhou — usando tabelas conhecidas:',
        error instanceof Error ? error.message : error,
      )
      for (const tableId of knownTableIds) {
        await purgeTable(tableId)
      }
    }

    // Garante as tabelas conhecidas mesmo se listTables não as retornou.
    for (const tableId of knownTableIds) {
      await purgeTable(tableId)
    }

    // Storage: arquivos do bucket de avatars pertencentes ao usuário.
    try {
      const listed = await storage.listFiles({
        bucketId: avatarsBucketId,
        queries: [Query.limit(100)],
      })
      for (const file of listed.files ?? []) {
        const name = String(file.name ?? '')
        if (name.includes(userId) || file.$id.includes(userId)) {
          fileIds.add(file.$id)
        }
      }
    } catch (error) {
      console.warn('[account/delete] listFiles avatars falhou:', error)
    }

    for (const fileId of fileIds) {
      try {
        await storage.deleteFile({
          bucketId: avatarsBucketId,
          fileId,
        })
        deletedFiles.push(fileId)
      } catch (error) {
        console.warn(`[account/delete] deleteFile ${fileId} falhou:`, error)
      }
    }

    // 3) Remove o usuário do Auth de forma definitiva (não blocked).
    await users.delete(userId)

    res.status(200).json({
      ok: true,
      deleted: true,
      deletedRows,
      deletedFiles: deletedFiles.length,
      userId,
    })
  } catch (error) {
    console.error('[account/delete] Falha ao apagar conta Appwrite:', error)
    const message =
      error && typeof error === 'object' && 'message' in error
        ? String((error as { message: unknown }).message ?? '')
        : error instanceof Error
          ? error.message
          : 'Falha ao excluir conta'
    const lower = message.toLowerCase()
    const unauthorized =
      lower.includes('unauthorized') ||
      lower.includes('jwt') ||
      lower.includes('401')
    res.status(unauthorized ? 401 : 500).json({
      ok: false,
      fallback: !unauthorized,
      error: message || 'Falha ao excluir conta',
    })
  }
})

// Blindagem: falhas de stream/extração não derrubam a porta 3001
process.on('uncaughtException', (error) => {
  console.error('[server] uncaughtException (servidor permanece ativo):', error)
})

process.on('unhandledRejection', (reason) => {
  console.error(
    '[server] unhandledRejection (servidor permanece ativo):',
    reason,
  )
})

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Azuri resolve server em http://0.0.0.0:${PORT}`)
  if (isGeminiConfigured()) {
    console.log('✅ Gemini AI Sync configurado e ativo')
  } else {
    console.warn('⚠️ GEMINI_API_KEY não encontrada no server/.env')
  }
  if (isGeniusOfficialApiConfigured()) {
    console.log('✅ Genius API oficial (api.genius.com) configurada')
  } else {
    console.log(
      'ℹ️ GENIUS_ACCESS_TOKEN ausente — Genius web ignorado (ovh → LRCLIB → Gemini)',
    )
  }
  if (isAppwriteApiKeyConfigured()) {
    console.log(
      '✅ Appwrite API key — exclusão de conta + check-availability ativos',
    )
  } else {
    console.log(
      'ℹ️ APPWRITE_API_KEY ausente — exclusão de conta / check-availability limitados',
    )
  }
  if (readSpotifyClientCredentials()) {
    console.log('✅ Spotify client credentials no servidor (/api/spotify/token)')
  } else {
    console.warn(
      '⚠️ SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET ausentes — /api/spotify/token responde 503',
    )
  }
  console.log(
    `🔒 CORS (${isProduction() ? 'produção' : 'dev'}): ${getAllowedOriginsSummary()}${isProduction() ? '' : ' + localhost:*'}`,
  )
  console.log(
    `🎧 Tarefas pesadas: máx. ${HEAVY_TASK_MAX_CONCURRENT} simultâneas + fila ${HEAVY_TASK_MAX_QUEUE} (pipes=${getMediaPipeLimit()})`,
  )
  console.log('🗜️ compression + rate-limit /api 240/min/IP real (avatar excluído)')
})

