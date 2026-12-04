import 'dotenv/config'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadDotenv } from 'dotenv'
import cors from 'cors'
import express from 'express'
import play from 'play-dl'
import {
  buildProportionalSyncedLines,
  handleAiLyricsSync,
  tryReconstructKnownLyricsWithGemini,
} from './aiLyricsSync.js'
import { handlePulseInsights } from './pulseInsights.js'
import {
  buildSearchVariants,
  cleanLyricsArtist,
  cleanLyricsTitle,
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
  STRICT_LRC_DURATION_TOLERANCE,
  tokenSimilarity,
  type LyricsSearchVariant,
} from './utils/lyricsNormalizer.js'

// Garante server/.env mesmo se o cwd não for a pasta server/
loadDotenv({
  path: resolve(dirname(fileURLToPath(import.meta.url)), '../.env'),
})

const app = express()
const PORT = Number(process.env.PORT) || 3001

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

app.use(cors())
app.use(express.json({ limit: '2mb' }))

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

/** Seleção de bitrate via yt-dlp (abr ≈ kbps). Sempre cai em bestaudio/best. */
function qualityToYtDlpFormat(quality: StreamQuality): string {
  switch (quality) {
    case 'ai':
      // Stream leve para AI-Sync — fallback flexível evita "Requested format is not available"
      return 'bestaudio[abr<=64]/worstaudio/bestaudio/best'
    case 'low':
      return 'bestaudio[abr<=96]/bestaudio[abr<=128]/bestaudio/best'
    case 'normal':
    case 'medium':
      return 'bestaudio[abr<=160]/bestaudio/best'
    case 'hifi':
    case 'ultra':
      return 'bestaudio/best'
    case 'high':
    default:
      return 'bestaudio[abr<=256]/bestaudio/best'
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

function setStreamCorsHeaders(res: express.Response) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Range, Content-Type, Accept, Origin',
  )
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Accept-Ranges, Content-Length, Content-Range, Content-Type',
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
}

type ResolvedStream = {
  videoId: string
  title: string
  url: string
  duration: number
  source: 'youtube' | 'soundcloud'
  score: number
}

type MediaResolveMode = 'audio' | 'video'

type StreamResolveInput = {
  query: string
  title?: string
  artist?: string
  expectedDuration?: number
  mode: MediaResolveMode
}

const STREAM_RESOLVE_CACHE_TTL_MS = 1000 * 60 * 45
const STREAM_AUDIO_CACHE_PREFIX = 'azuri_stream_audio_'
const streamResolveCache = new Map<
  string,
  { at: number; value: ResolvedStream }
>()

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

/** Remove hífens que o YouTube trata como operador de negação na busca. */
function sanitizeYtSearchText(value: string): string {
  return value
    .replace(/[【】\[\]()（）]/g, ' ')
    .replace(/(^|\s)-+/g, ' ')
    .replace(/-+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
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

/** Título da faixa aparece completo no título do vídeo (ignora tags/MV). */
function titleFullyPresentInCandidate(
  expectedTitle: string,
  candidateTitle: string,
): boolean {
  const expected = normalizeStreamText(expectedTitle)
  if (!expected || expected.length < 2) return false
  const candidate = normalizeStreamText(candidateTitle)
  if (candidate.includes(expected)) return true
  return titleKeywordsPresent(expectedTitle, candidateTitle, 1)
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

/** -1000 (ou 0) se título/canal for instrumental/off-vocal/karaoke sem o pedido original. */
function nonVocalStreamPenalty(
  candidateTitle: string,
  candidateChannel: string | undefined,
  expectedTitle: string,
): number {
  const haystack = `${candidateTitle} ${candidateChannel ?? ''}`
  if (!textHasNonVocalMarker(haystack)) return 0
  if (textHasNonVocalMarker(expectedTitle)) return 0
  return -1000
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
      /\b(official\s*(audio|video|music\s*video|lyric\s*video)?|lyrics?|audio|visuali[sz]er|topic|hd|4k|mv|prod\.?|produced by|prod by|feat\.?|ft\.?|featuring)\b/gi,
      ' ',
    )
    .replace(/[([{][^)\]}]*[)\]}]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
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
  const candidateNorm = normalizeStreamText(candidateTitle)
  const candidateSet = new Set(streamTitleTokens(candidateTitle))
  const significant = expectedTokens.filter(
    (token) => token.length >= 3 || expectedTokens.length <= 2,
  )
  if (significant.length === 0) return true
  const hits = significant.filter(
    (token) => candidateSet.has(token) || candidateNorm.includes(token),
  )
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
 * soft=true: aceita independentes/SoundCloud (prod., repost, ±35s).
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

  if (expectedTitle) {
    if (soft) {
      const sim = tokenSimilarity(expectedTitle, candidate.title)
      const looseOk = titleKeywordsPresent(expectedTitle, candidate.title, 0.4)
      if (
        !looseOk &&
        sim < 0.35 &&
        !identityInTitle &&
        !titleDurationRescue
      ) {
        return {
          score: Number.NEGATIVE_INFINITY,
          discardReason: `título fraco (sim=${sim.toFixed(2)})`,
        }
      }
    } else if (
      !titleKeywordsPresent(expectedTitle, candidate.title) &&
      !identityInTitle &&
      !titleDurationRescue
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
  score += sungOfficialBonus(
    candidate.title,
    candidate.channel,
    expectedArtist,
  )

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
  const inTitle = primaryArtist
    ? isArtistMatch(primaryArtist, candidate.title) ||
      (artistParts.groupOrLast
        ? isArtistMatch(artistParts.groupOrLast, candidate.title)
        : false)
    : false
  const inChannel =
    primaryArtist && candidate.channel
      ? isArtistMatch(primaryArtist, candidate.channel) ||
        (artistParts.groupOrLast
          ? isArtistMatch(artistParts.groupOrLast, candidate.channel)
          : false)
      : false
  // Repost/archive: artista+faixa no título completo contam como match de artista
  const artistMatched = inTitle || inChannel || identityInTitle

  if (expectedArtist) {
    if (!artistMatched) {
      if (titleDurationRescue) {
        // Título + duração batem — não exige os 5 co-artistas no vídeo
        score += 12
      } else {
        // Evita "Official Audio" genérico de outro artista (ex.: BROKEASF - Automatic)
        return {
          score: Number.NEGATIVE_INFINITY,
          discardReason:
            'artista ausente no título/canal (sem identity artist+title no título)',
        }
      }
    } else {
      score +=
        inTitle && inChannel ? 35 : identityInTitle && !inChannel ? 28 : 25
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
      const diff = Math.abs(candDur - expectedDuration)
      if (soft) {
        // Independentes / SC: tolerância ±35s
        if (diff <= 6) score += 45
        else if (diff <= 15) score += 22
        else if (diff <= 35) score += 8
        else if (diff <= 50) score -= 12
        else {
          return {
            score: Number.NEGATIVE_INFINITY,
            discardReason: `duração soft fora (±50s): cand=${candDur}s expected=${expectedDuration}s diff=${diff}s`,
          }
        }
      } else {
        // Prioriza ±6s (evita intros cinematográficas de clipe)
        if (diff <= 6) score += 45
        else if (diff <= 10) score += 20
        else if (diff <= 15) score += 6
        else if (diff <= 25) score -= 30
        else {
          return {
            score: Number.NEGATIVE_INFINITY,
            discardReason: `duração estrita fora (±25s): cand=${candDur}s expected=${expectedDuration}s diff=${diff}s`,
          }
        }
      }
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
  const artist = (input.artist ?? '').trim().toLowerCase()
  const title = (input.title ?? input.query).trim().toLowerCase()
  const duration =
    input.expectedDuration && input.expectedDuration > 0
      ? Math.round(input.expectedDuration)
      : 0
  const mode = input.mode === 'video' ? 'video' : 'audio'
  return `${STREAM_AUDIO_CACHE_PREFIX}${mode}::${artist}::${title}::${duration}`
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

function readStreamQueryInput(req: express.Request): StreamResolveInput | null {
  const queryRaw = req.query.query
  const titleRaw = req.query.title
  const artistRaw = req.query.artist

  const title =
    typeof titleRaw === 'string' && titleRaw.trim() ? titleRaw.trim() : ''
  const artist =
    typeof artistRaw === 'string' && artistRaw.trim() ? artistRaw.trim() : ''
  const query =
    typeof queryRaw === 'string' && queryRaw.trim()
      ? queryRaw.trim()
      : [artist, title].filter(Boolean).join(' - ').trim()

  if (!query) return null

  return {
    query,
    title: title || undefined,
    artist: artist || undefined,
    expectedDuration: parseExpectedDuration(req.query.duration),
    mode: parseMediaResolveMode(req.query.mode),
  }
}

type YoutubeSearchResult = {
  candidates: StreamCandidate[]
  failed: boolean
}

async function searchYoutubeCandidates(
  searchQuery: string,
): Promise<YoutubeSearchResult> {
  try {
    const results = await play.search(searchQuery, {
      limit: 5,
      source: { youtube: 'video' },
    })
    if (!Array.isArray(results) || results.length === 0) {
      return { candidates: [], failed: false }
    }
    return {
      candidates: results
        .filter((item) => item?.id)
        .map((item) => ({
          id: String(item.id),
          title: item.title ?? '',
          url: `https://www.youtube.com/watch?v=${item.id}`,
          duration: Number(item.durationInSec) || 0,
          channel: item.channel?.name ?? undefined,
          source: 'youtube' as const,
        })),
      failed: false,
    }
  } catch (error) {
    console.warn(`[stream] play-dl ytsearch falhou para "${searchQuery}":`, error)
    return { candidates: [], failed: true }
  }
}

/**
 * Fallback de busca via yt-dlp (ytsearchN: / scsearchN:) quando play-dl
 * retorna vazio ou falha — cobre artistas independentes / SoundCloud.
 */
function searchYtDlpCandidates(
  searchQuery: string,
  source: 'youtube' | 'soundcloud',
  limit = 5,
): Promise<StreamCandidate[]> {
  const trimmed = searchQuery.trim()
  if (!trimmed) return Promise.resolve([])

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
      `${prefix}:${trimmed}`,
    ]

    const child = spawn('python', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''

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
      resolve([])
    })
    child.on('close', (code) => {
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
        resolve([])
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

      resolve(results)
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
        media?: { transcodings?: unknown[] }
        user?: { username?: string }
      }> | null
    }
    return (data.collection ?? [])
      .filter((track) => isPlayableSoundCloudTrack(track))
      .map((track) => ({
        id: `sc-${track.id ?? track.permalink_url}`,
        title: track.title ?? '',
        url: track.permalink_url as string,
        duration:
          typeof track.duration === 'number' && track.duration > 0
            ? Math.round(track.duration / 1000)
            : 0,
        channel: track.user?.username,
        source: 'soundcloud' as const,
      }))
  } catch (error) {
    console.warn(`[stream] SoundCloud search falhou para "${searchQuery}":`, error)
    return []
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
  }
}

function rankStreamCandidates(
  candidates: StreamCandidate[],
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
  soft = false,
  logDiscards = false,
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
      if (logDiscards) {
        console.log('[stream.debug]', {
          event: 'discard',
          soft,
          title: candidate.title,
          duration: candidate.duration,
          source: candidate.source,
          channel: candidate.channel ?? null,
          reason: discardReason ?? 'score inválido',
        })
      }
      continue
    }
    if (score < minScore) {
      if (logDiscards) {
        console.log('[stream.debug]', {
          event: 'discard',
          soft,
          title: candidate.title,
          duration: candidate.duration,
          source: candidate.source,
          channel: candidate.channel ?? null,
          reason: `score ${score.toFixed(1)} < minScore ${minScore}`,
        })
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

async function collectStreamCandidates(
  input: StreamResolveInput,
): Promise<{
  primaryQuery: string
  expectedDuration: number
  ranked: ResolvedStream[]
}> {
  const expectedTitle = (input.title ?? input.query).trim()
  const expectedArtist = (input.artist ?? '').trim()
  const expectedDuration =
    input.expectedDuration && input.expectedDuration > 0
      ? input.expectedDuration
      : 0

  const artistParts = parseStreamArtistParts(expectedArtist)
  const primaryArtist = artistParts.primary
  const groupOrLastArtist = artistParts.groupOrLast
  const cleanTitle =
    sanitizeYtSearchText(cleanLyricsTitle(expectedTitle) || expectedTitle) ||
    expectedTitle.trim()

  const primaryQuery =
    primaryArtist && cleanTitle
      ? `${primaryArtist} ${cleanTitle}`
      : cleanTitle || input.query.trim()

  // Queries limpas: artista principal / grupo / título + official audio
  // (sem hífens colados que o YouTube interpreta como negação)
  const searchVariants = [
    primaryArtist && cleanTitle
      ? `${primaryArtist} ${cleanTitle}`
      : null,
    groupOrLastArtist &&
    cleanTitle &&
    groupOrLastArtist.toLowerCase() !== primaryArtist.toLowerCase()
      ? `${groupOrLastArtist} ${cleanTitle}`
      : null,
    cleanTitle ? `${cleanTitle} official audio` : null,
    primaryArtist && cleanTitle
      ? `${primaryArtist} ${cleanTitle} Official Audio`
      : null,
    primaryArtist && cleanTitle
      ? `"${primaryArtist}" "${cleanTitle}" "Provided to YouTube"`
      : null,
    primaryArtist && cleanTitle
      ? `${primaryArtist} ${cleanTitle} Audio`
      : null,
    groupOrLastArtist && cleanTitle
      ? `${groupOrLastArtist} ${cleanTitle} Official Audio`
      : null,
  ].filter((item): item is string => Boolean(item))

  const uniqueQueries = [...new Set(searchVariants)]
  const seenIds = new Set<string>()
  const candidates: StreamCandidate[] = []

  let playDlCount = 0
  let playDlFailed = false
  let soundCloudApiCount = 0
  let ytDlpYoutubeCount = 0
  let ytDlpSoundCloudCount = 0
  let ytDlpRan = false

  const countIdentityHits = (pool: StreamCandidate[]) =>
    pool.filter((c) => {
      if (
        expectedTitle &&
        titleFullyPresentInCandidate(expectedTitle, c.title) &&
        durationWithinSeconds(c.duration, expectedDuration, 12)
      ) {
        return true
      }
      if (
        primaryArtist &&
        expectedTitle &&
        artistAndTitleAppearInFullTitle(
          primaryArtist,
          expectedTitle,
          c.title,
        )
      ) {
        return true
      }
      const channelHit =
        Boolean(primaryArtist) &&
        Boolean(c.channel) &&
        (isArtistMatch(primaryArtist, c.channel as string) ||
          (groupOrLastArtist
            ? isArtistMatch(groupOrLastArtist, c.channel as string)
            : false))
      const titleHit = expectedTitle
        ? titleKeywordsPresent(expectedTitle, c.title, 0.55)
        : true
      return channelHit && titleHit
    }).length

  const runYtDlpFallback = async (reason: string) => {
    const ytDlpJobs: Array<Promise<StreamCandidate[]>> = []
    if (cleanTitle) {
      // ytsearch6:primary + title | ytsearch6:group + title | ytsearch5:title official audio
      if (primaryArtist) {
        ytDlpJobs.push(
          searchYtDlpCandidates(
            `${primaryArtist} ${cleanTitle}`,
            'youtube',
            6,
          ),
        )
      }
      if (
        groupOrLastArtist &&
        groupOrLastArtist.toLowerCase() !== primaryArtist.toLowerCase()
      ) {
        ytDlpJobs.push(
          searchYtDlpCandidates(
            `${groupOrLastArtist} ${cleanTitle}`,
            'youtube',
            6,
          ),
        )
      }
      ytDlpJobs.push(
        searchYtDlpCandidates(
          `${cleanTitle} official audio`,
          'youtube',
          5,
        ),
      )
      if (primaryArtist) {
        ytDlpJobs.push(
          searchYtDlpCandidates(
            `${primaryArtist} ${cleanTitle}`,
            'soundcloud',
            6,
          ),
        )
      }
    } else if (primaryQuery) {
      ytDlpJobs.push(
        searchYtDlpCandidates(primaryQuery, 'youtube', 6),
        searchYtDlpCandidates(primaryQuery, 'soundcloud', 6),
      )
    }

    if (ytDlpJobs.length === 0) return

    ytDlpRan = true
    console.log(
      `[stream] Fallback yt-dlp (ytsearch6/ytsearch5/scsearch6) para "${primaryQuery}" (${reason})`,
    )
    const batches = await Promise.all(ytDlpJobs)
    for (const batch of batches) {
      for (const item of batch) {
        if (item.source === 'youtube') ytDlpYoutubeCount += 1
        else ytDlpSoundCloudCount += 1
      }
      pushUniqueCandidates(candidates, seenIds, batch)
    }
  }

  for (const q of uniqueQueries) {
    const [ytResult, sc] = await Promise.all([
      searchYoutubeCandidates(q),
      searchSoundCloudCandidates(q),
    ])
    if (ytResult.failed) playDlFailed = true
    playDlCount += ytResult.candidates.length
    soundCloudApiCount += sc.length
    pushUniqueCandidates(candidates, seenIds, [
      ...ytResult.candidates,
      ...sc,
    ])
    // Já temos candidatos suficientes para pontuar
    if (candidates.length >= 10) break
  }

  const identityHits = countIdentityHits(candidates)
  // play-dl falhou / <3 resultados / ou só lixo sem artista+faixa → yt-dlp
  const needsYtDlpFallback =
    playDlFailed || playDlCount < 3 || identityHits < 1

  if (needsYtDlpFallback) {
    await runYtDlpFallback(
      `play-dl failed=${playDlFailed}, count=${playDlCount}, identityHits=${identityHits}`,
    )
  }

  console.log('[stream.debug]', {
    event: 'raw_candidates',
    query: primaryQuery,
    expectedTitle,
    expectedArtist,
    expectedDuration,
    estimatedDuration: isEstimatedExpectedDuration(expectedDuration),
    playDlCount,
    playDlFailed,
    soundCloudApiCount,
    ytDlpYoutubeCount,
    ytDlpSoundCloudCount,
    identityHits: countIdentityHits(candidates),
    uniqueTotal: candidates.length,
    samples: candidates.slice(0, 12).map((c) => ({
      title: c.title,
      duration: c.duration,
      source: c.source,
      channel: c.channel ?? null,
    })),
  })

  let ranked = rankStreamCandidates(
    candidates,
    expectedTitle,
    expectedArtist,
    expectedDuration,
    false,
    true,
  )

  // Segunda passagem flexível — independentes / prod. / ±35s / reposts
  if (ranked.length === 0 && candidates.length > 0) {
    console.warn(
      `[stream] Filtro estrito zerou candidatos (${candidates.length} brutos) — soft pass para "${primaryQuery}"`,
    )
    ranked = rankStreamCandidates(
      candidates,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      true,
      true,
    )
  }

  // Último recurso: se ainda vazio e yt-dlp não rodou, força busca rápida
  if (ranked.length === 0 && !ytDlpRan) {
    await runYtDlpFallback('ranked vazio após play-dl/SC')
    console.log('[stream.debug]', {
      event: 'raw_candidates_after_ytdlp',
      query: primaryQuery,
      ytDlpYoutubeCount,
      ytDlpSoundCloudCount,
      uniqueTotal: candidates.length,
      identityHits: countIdentityHits(candidates),
    })
    ranked = rankStreamCandidates(
      candidates,
      expectedTitle,
      expectedArtist,
      expectedDuration,
      false,
      true,
    )
    if (ranked.length === 0 && candidates.length > 0) {
      ranked = rankStreamCandidates(
        candidates,
        expectedTitle,
        expectedArtist,
        expectedDuration,
        true,
        true,
      )
    }
  }

  // Artistas com escrita não-latina (ex.: 古石ビジュー): busca só pelo título
  if (
    ranked.length === 0 &&
    expectedTitle &&
    expectedArtist &&
    hasNonLatinScript(expectedArtist)
  ) {
    console.log(
      `[stream] Fallback título-only (artista não-latino) para "${expectedTitle}"`,
    )
    const titleOnlyBatches = await Promise.all([
      searchYtDlpCandidates(`${expectedTitle} official`, 'youtube', 6),
      searchYtDlpCandidates(`${expectedTitle} audio`, 'youtube', 6),
      searchYoutubeCandidates(`${expectedTitle} Official Audio`),
      searchYoutubeCandidates(`${expectedTitle} Audio`),
    ])
    for (const batch of titleOnlyBatches) {
      const list = Array.isArray(batch)
        ? batch
        : (batch as YoutubeSearchResult).candidates
      for (const item of list) {
        if (item.source === 'youtube') ytDlpYoutubeCount += 1
      }
      pushUniqueCandidates(candidates, seenIds, list)
    }

    // Validação por duração: soft ranking prioriza match temporal da faixa
    ranked = rankStreamCandidates(
      candidates,
      expectedTitle,
      '', // sem exigir artista no canal (nome não-latino raramente aparece)
      expectedDuration,
      false,
      true,
    )
    if (ranked.length === 0 && candidates.length > 0) {
      ranked = rankStreamCandidates(
        candidates,
        expectedTitle,
        '',
        expectedDuration,
        true,
        true,
      )
    }

    console.log('[stream.debug]', {
      event: 'non_latin_title_fallback',
      query: primaryQuery,
      expectedTitle,
      expectedArtist,
      uniqueTotal: candidates.length,
      rankedCount: ranked.length,
      top: ranked.slice(0, 5).map((r) => ({
        title: r.title,
        duration: r.duration,
        source: r.source,
        score: Number(r.score.toFixed(1)),
      })),
    })
  }

  console.log('[stream.debug]', {
    event: 'ranked_summary',
    query: primaryQuery,
    rankedCount: ranked.length,
    top: ranked.slice(0, 5).map((r) => ({
      title: r.title,
      duration: r.duration,
      source: r.source,
      score: Number(r.score.toFixed(1)),
    })),
  })

  return { primaryQuery, expectedDuration, ranked }
}

async function resolveStreamResult(
  input: StreamResolveInput,
): Promise<ResolvedStream | null> {
  const cacheKey = streamCacheKey(input)
  const cached = streamResolveCache.get(cacheKey)
  if (cached && Date.now() - cached.at < STREAM_RESOLVE_CACHE_TTL_MS) {
    return cached.value
  }

  const { primaryQuery, expectedDuration, ranked } =
    await collectStreamCandidates(input)

  const best = ranked[0] ?? null
  if (!best) {
    console.warn(
      `[stream] Nenhum candidato válido para "${primaryQuery}" (duration=${expectedDuration || 'n/a'})`,
    )
    return null
  }

  console.log(
    `[stream] Match score=${best.score.toFixed(1)} source=${best.source} dur=${best.duration}s → "${best.title}"`,
  )

  // Só cacheia após sucesso de yt-dlp em resolvePlayableStream
  return best
}

/**
 * Tenta os melhores candidatos até obter URL direta tocável.
 * Evita travar em SoundCloud DRM / fontes quebradas.
 */
async function resolvePlayableStream(
  input: StreamResolveInput,
  quality: StreamQuality,
): Promise<{ resolved: ResolvedStream; directUrl: string } | null> {
  const cacheKey = streamCacheKey(input)
  const cached = streamResolveCache.get(cacheKey)
  if (cached && Date.now() - cached.at < STREAM_RESOLVE_CACHE_TTL_MS) {
    try {
      const directUrl = await resolveDirectAudioUrl(cached.value.url, quality)
      return { resolved: cached.value, directUrl }
    } catch (error) {
      console.warn(
        `[stream] Cache inválido (${cached.value.source}) — tentando outros candidatos:`,
        error instanceof Error ? error.message : error,
      )
      streamResolveCache.delete(cacheKey)
    }
  }

  const { primaryQuery, ranked } = await collectStreamCandidates(input)
  if (ranked.length === 0) {
    console.warn(`[stream] Sem candidatos para "${primaryQuery}"`)
    return null
  }

  const attempts = ranked.slice(0, 5)
  for (const candidate of attempts) {
    try {
      console.log(
        `[stream] Tentando score=${candidate.score.toFixed(1)} source=${candidate.source} → "${candidate.title}"`,
      )
      const directUrl = await resolveDirectAudioUrl(candidate.url, quality)
      streamResolveCache.set(cacheKey, { at: Date.now(), value: candidate })
      return { resolved: candidate, directUrl }
    } catch (error) {
      console.warn(
        `[stream] Candidato falhou (${candidate.source}):`,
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
async function resolveAndProxyPlayableStream(
  req: express.Request,
  res: express.Response,
  input: StreamResolveInput,
  quality: StreamQuality,
): Promise<boolean> {
  const cacheKey = streamCacheKey(input)
  const cached = streamResolveCache.get(cacheKey)

  const tryProxyCandidate = async (
    candidate: ResolvedStream,
  ): Promise<'ok' | 'forbidden' | 'failed'> => {
    try {
      console.log(
        `[stream] Tentando score=${candidate.score.toFixed(1)} source=${candidate.source} → "${candidate.title}"`,
      )
      const directUrl = await resolveDirectAudioUrl(candidate.url, quality)
      try {
        await proxyAudioFromUrl(req, res, directUrl)
        streamResolveCache.set(cacheKey, { at: Date.now(), value: candidate })
        return 'ok'
      } catch (proxyError) {
        if (isUpstreamForbiddenError(proxyError) && !res.headersSent) {
          console.warn(
            `[stream] Upstream 403 (${candidate.source}) — fallback imediato para próximo candidato`,
          )
          return 'forbidden'
        }
        throw proxyError
      }
    } catch (error) {
      console.warn(
        `[stream] Candidato falhou (${candidate.source}):`,
        error instanceof Error ? error.message : error,
      )
      return 'failed'
    }
  }

  if (cached && Date.now() - cached.at < STREAM_RESOLVE_CACHE_TTL_MS) {
    const cachedResult = await tryProxyCandidate(cached.value)
    if (cachedResult === 'ok') return true
    if (cachedResult === 'forbidden' || cachedResult === 'failed') {
      streamResolveCache.delete(cacheKey)
      if (res.headersSent) return false
    }
  }

  const { primaryQuery, ranked } = await collectStreamCandidates(input)
  if (ranked.length === 0) {
    console.warn(`[stream] Sem candidatos para "${primaryQuery}"`)
    return false
  }

  const attempts = ranked.slice(0, 5)
  for (const candidate of attempts) {
    if (res.headersSent) return false
    // SoundCloud preview/DRM: nunca tentar baixar
    if (
      candidate.source === 'soundcloud' &&
      (candidate.duration > 0 && candidate.duration <= 35)
    ) {
      console.warn(
        `[stream] Ignorando SoundCloud preview/DRM (${candidate.duration}s) → "${candidate.title}"`,
      )
      continue
    }
    const result = await tryProxyCandidate(candidate)
    if (result === 'ok') return true
    // 403 / falha de yt-dlp → tenta YouTube seguinte ou SoundCloud na fila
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

/** Clientes YT que geram URLs mais amigáveis ao proxy (evita 403 do web signed). */
const YT_DLP_PLAYER_CLIENT_ARGS = [
  '--extractor-args',
  'youtube:player_client=android,web',
] as const

function isUpstreamForbiddenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /\bUpstream HTTP 403\b/i.test(error.message) || /\bHTTP 403\b/i.test(error.message)
}

/** Resolve URL direta de áudio com yt-dlp (play-dl cipher está quebrado no YT atual). */
function resolveDirectAudioUrl(
  videoUrl: string,
  quality: StreamQuality,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      '-m',
      'yt_dlp',
      '-f',
      qualityToYtDlpFormat(quality),
      '-g',
      '--no-playlist',
      '--no-warnings',
      ...YT_DLP_PLAYER_CLIENT_ARGS,
      videoUrl,
    ]

    const child = spawn('python', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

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
}

async function proxyAudioFromUrl(
  req: express.Request,
  res: express.Response,
  sourceUrl: string,
) {
  // UA mobile combina melhor com player_client=android (menos 403 no googlevideo)
  const headers: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36',
    Accept: '*/*',
  }

  if (typeof req.headers.range === 'string' && req.headers.range) {
    headers.Range = req.headers.range
  }

  const upstream = await fetch(sourceUrl, { headers })

  if (!upstream.ok && upstream.status !== 206) {
    throw new Error(`Upstream HTTP ${upstream.status}`)
  }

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

function buildStreamProxyPath(
  input: StreamResolveInput,
  quality: StreamQuality,
): string {
  const params = new URLSearchParams()
  params.set('query', input.query)
  if (input.title) params.set('title', input.title)
  if (input.artist) params.set('artist', input.artist)
  if (input.expectedDuration && input.expectedDuration > 0) {
    params.set('duration', String(Math.round(input.expectedDuration)))
  }
  params.set('mode', input.mode || 'audio')
  params.set('quality', quality)
  return `/api/stream?${params.toString()}`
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
    const resolved = await resolveStreamResult(input)
    if (!resolved) {
      res.status(404).json({ error: 'Vídeo não encontrado' })
      return
    }

    setStreamCorsHeaders(res)
    res.json({
      videoId: resolved.videoId,
      title: resolved.title,
      duration: resolved.duration,
      source: resolved.source,
      score: resolved.score,
      quality,
      mode: 'audio',
      streamUrl: buildStreamProxyPath(input, quality),
    })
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
      const resolved = await resolveStreamResult(input)
      if (!resolved) {
        res.status(404).json({ error: 'Vídeo não encontrado' })
        return
      }
      setStreamCorsHeaders(res)
      res.json({
        videoId: resolved.videoId,
        title: resolved.title,
        duration: resolved.duration,
        source: resolved.source,
        score: resolved.score,
        quality,
        mode: 'audio',
        streamUrl: buildStreamProxyPath(input, quality),
      })
      return
    }

    const streamed = await resolveAndProxyPlayableStream(req, res, input, quality)
    if (!streamed && !res.headersSent) {
      setStreamCorsHeaders(res)
      res.status(404).json({ error: 'Stream de áudio indisponível' })
    }
  } catch (error) {
    console.error('Erro detalhado:', error)
    if (!res.headersSent) {
      setStreamCorsHeaders(res)
      res.status(500).json({ error: 'Falha ao resolver stream de áudio' })
    }
  }
}

app.get('/api/stream', handleStreamRequest)
app.head('/api/stream', handleStreamRequest)

app.options('/api/stream', (_req, res) => {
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
const STREAM_VIDEO_CACHE_PREFIX = 'azuri_stream_video_'
const videoResolveCache = new Map<
  string,
  { at: number; value: OfficialVideoResult }
>()

const VIDEO_REJECT_TERMS = [
  'reaction',
  'review',
  'tutorial',
  'full album',
  '1 hour',
  '1hora',
  '10 hour',
  'slowed',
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

function videoCacheKey(title: string, artist: string, duration: number): string {
  return `${STREAM_VIDEO_CACHE_PREFIX}${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}::${Math.round(duration || 0)}`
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

  if (
    /official\s*music\s*video|official\s*video|clipe\s*oficial|videoclipe\s*oficial|\bofficial\s*mv\b|\bmv\b/.test(
      title,
    ) ||
    isVevoChannel(channel)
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
 * Áudio estático / Topic / cover / reaction / shorts / fan cam → -150 ou rejeição.
 */
function scoreVideoCandidate(
  candidate: OfficialVideoCandidate,
  expectedTitle: string,
  expectedArtist: string,
  expectedDuration: number,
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

  // Bônus para clipe/lyric oficiais cantados (não instrumental)
  score += sungOfficialBonus(
    candidate.title,
    candidate.channel,
    expectedArtist,
  )

  if (expectedTitle) {
    score += tokenSimilarity(expectedTitle, candidate.title) * 40
  }

  if (expectedArtist) {
    const inTitle = isArtistMatch(expectedArtist, candidate.title)
    const channelIsArtTrack = isArtTrackChannel(candidate.channel)
    const inChannel =
      candidate.channel && !channelIsArtTrack
        ? isArtistMatch(expectedArtist, candidate.channel)
        : false

    if (inTitle || inChannel) {
      score += inTitle && inChannel ? 35 : 28
    } else if (!artTrack) {
      score -= 18
    }

    if (inChannel && !channelIsArtTrack) {
      score += 20
    }

    // VEVO / canal oficial com marcadores de clipe
    if (
      (isVevoChannel(candidate.channel) || inChannel) &&
      kind === 'official_clip'
    ) {
      score += 15
    }
  }

  score += videoKindBonus(kind)

  if (expectedDuration > 0) {
    const candDur = candidate.duration > 0 ? candidate.duration : 0
    if (candDur <= 0) {
      score -= 6
    } else {
      const over = candDur - expectedDuration
      const under = expectedDuration - candDur
      // Clipe pode ter intro/outro (+60s) ou ser ligeiramente mais curto (-15s)
      if (over > 60 || under > 15) {
        return Number.NEGATIVE_INFINITY
      }
      const diff = Math.abs(candDur - expectedDuration)
      if (diff <= 8) score += 35
      else if (diff <= 15) score += 22
      else if (diff <= 30) score += 12
      else if (diff <= 60) score += 4
    }
  }

  return score
}

async function searchYoutubeVideoCandidates(
  searchQuery: string,
  limit = 5,
): Promise<OfficialVideoCandidate[]> {
  try {
    const results = await play.search(searchQuery, {
      limit,
      source: { youtube: 'video' },
    })
    if (!Array.isArray(results)) return []
    return results
      .filter((item) => item?.id)
      .map((item) => {
        const raw = item as {
          id?: string
          title?: string | null
          durationInSec?: number
          channel?: { name?: string | null } | null
          description?: string | null
        }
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

async function resolveOfficialMusicVideo(input: {
  title: string
  artist: string
  expectedDuration: number
}): Promise<OfficialVideoResult | null> {
  const title = input.title.trim()
  const artist = input.artist.trim()
  if (!title) return null

  const cacheKey = videoCacheKey(title, artist, input.expectedDuration)
  const cached = videoResolveCache.get(cacheKey)
  if (cached && Date.now() - cached.at < VIDEO_CACHE_TTL_MS) {
    return cached.value
  }

  const preferPt = looksPortugueseText(artist, title)
  const searchVariants = artist
    ? preferPt
      ? [
          `${artist} - ${title} Clipe Oficial`,
          `${artist} - ${title} Official Music Video`,
          `${artist} - ${title} Official Video`,
          `${artist} - ${title} MV`,
          `${artist} - ${title} Official Visualizer`,
        ]
      : [
          `${artist} - ${title} Official Music Video`,
          `${artist} - ${title} Official Video`,
          `${artist} - ${title} MV`,
          `${artist} - ${title} Clipe Oficial`,
          `${artist} - ${title} Official Visualizer`,
        ]
    : preferPt
      ? [
          `${title} Clipe Oficial`,
          `${title} Official Music Video`,
          `${title} Official Video`,
          `${title} MV`,
        ]
      : [
          `${title} Official Music Video`,
          `${title} Official Video`,
          `${title} MV`,
          `${title} Clipe Oficial`,
        ]

  const seenIds = new Set<string>()
  const candidates: OfficialVideoCandidate[] = []

  for (const query of searchVariants) {
    const results = await searchYoutubeVideoCandidates(query, 5)
    for (const candidate of results) {
      if (seenIds.has(candidate.videoId)) continue
      seenIds.add(candidate.videoId)
      candidates.push(candidate)
      if (candidates.length >= 10) break
    }
    if (candidates.length >= 10) break
  }

  type Scored = {
    candidate: OfficialVideoCandidate
    score: number
    kind: VideoKind
    audioOnly: boolean
  }

  const scored: Scored[] = []
  for (const candidate of candidates) {
    const score = scoreVideoCandidate(
      candidate,
      title,
      artist,
      input.expectedDuration,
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

  const visualCandidates = scored.filter((item) => !item.audioOnly)
  const audioOnlyFallback = scored.filter((item) => item.audioOnly)

  // Prefere clipe → visualizer → lyric; áudio estático só como último recurso
  const best =
    visualCandidates.find((item) => item.kind === 'official_clip' && item.score >= 20) ??
    visualCandidates.find((item) => item.kind === 'visualizer' && item.score >= 10) ??
    visualCandidates.find((item) => item.kind === 'lyric_video' && item.score >= 5) ??
    visualCandidates.find((item) => item.score >= 15) ??
    audioOnlyFallback.find((item) => item.score >= -40) ??
    null

  if (!best) {
    console.warn(
      `[video] Nenhum videoclipe para "${searchVariants[0]}" (duration=${input.expectedDuration || 'n/a'})`,
    )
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
  videoResolveCache.set(cacheKey, { at: Date.now(), value })
  return value
}

app.get('/api/video', async (req, res) => {
  try {
    const title =
      typeof req.query.title === 'string' ? req.query.title.trim() : ''
    const artist =
      typeof req.query.artist === 'string' ? req.query.artist.trim() : ''
    const expectedDuration = parseExpectedDuration(req.query.duration)
    const mode = parseMediaResolveMode(req.query.mode ?? 'video')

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

    const resolved = await resolveOfficialMusicVideo({
      title,
      artist,
      expectedDuration,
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
      videoUrl,
    ]

    const child = spawn('python', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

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

  const upstream = await fetch(sourceUrl, { headers })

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
    const name = req.query.name

    if (!name || typeof name !== 'string' || !name.trim()) {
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
    const name = req.query.name

    if (!name || typeof name !== 'string' || !name.trim()) {
      res.status(200).json({ tracks: [], total: 0 })
      return
    }

    const user = await resolveSoundCloudUser(name.trim())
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
    const q = req.query.q
    if (!q || typeof q !== 'string' || !q.trim()) {
      res.status(200).json({ tracks: [], artists: [], playlists: [] })
      return
    }

    const payload = await searchSoundCloudCatalog(q.trim())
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

const lyricsMemoryCache = new Map<
  string,
  { at: number; payload: LyricsAggregateResult }
>()
const LYRICS_CACHE_TTL_MS = 1000 * 60 * 45
/** v7 — artist/duration/title gates rígidos; invalida letras erradas (homônimos). */
const LYRICS_MEMORY_CACHE_VERSION = 'v7'

// Descarta entradas antigas em memória ao recarregar o servidor
lyricsMemoryCache.clear()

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
  const key = lyricsCacheKey(title, artist, duration)
  const hit = lyricsMemoryCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > LYRICS_CACHE_TTL_MS) {
    lyricsMemoryCache.delete(key)
    return null
  }
  return hit.payload
}

function setCachedLyrics(
  title: string,
  artist: string,
  duration: number | null,
  payload: LyricsAggregateResult,
) {
  lyricsMemoryCache.set(lyricsCacheKey(title, artist, duration), {
    at: Date.now(),
    payload,
  })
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

      const res = await fetch(`https://lrclib.net/api/get?${params}`, {
        headers: LRCLIB_HEADERS,
      })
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
  const confidence = lyricsMatchConfidence({
    expectedTitle: variant.title,
    expectedArtist: expectedArtist || variant.artist,
    candidateTitle: hitTitle,
    candidateArtist: hitArtist,
    trackDurationSec: durationSec,
    candidateDurationSec: hit.duration,
  })
  if (confidence < MIN_LYRICS_CONFIDENCE) return -1
  // Pequeno bônus por LRC nativo (não passa do teto 100 no gate)
  return confidence + (hit.syncedLyrics?.trim() ? 1 : 0)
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
 * Prioriza LRC real com |duration − target| ≤ 4s (menor diff).
 * Sem synced estrito → plain para AI-Sync (não aceita LRC com duração errada).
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
    confidence: number
    durDiff: number
    hasSynced: boolean
  }
  const ranked: Ranked[] = []

  for (const hit of results) {
    const hitTitle = hit.trackName || hit.name || ''
    const hitArtist = hit.artistName || ''
    if (!hitTitle || !hitArtist) continue

    const confidence = lyricsMatchConfidence({
      expectedTitle,
      expectedArtist,
      candidateTitle: hitTitle,
      candidateArtist: hitArtist,
      trackDurationSec: targetDuration,
      candidateDurationSec: hit.duration,
    })
    if (confidence < MIN_LYRICS_CONFIDENCE) continue

    const hasSynced = Boolean(hit.syncedLyrics?.trim())
    const durDiff =
      targetDuration != null &&
      targetDuration > 0 &&
      typeof hit.duration === 'number' &&
      hit.duration > 0
        ? Math.abs(hit.duration - targetDuration)
        : Number.POSITIVE_INFINITY

    ranked.push({ hit, confidence, durDiff, hasSynced })
  }

  if (ranked.length === 0) return null

  const strictSynced = ranked
    .filter(
      (row) =>
        row.hasSynced &&
        (targetDuration == null ||
          targetDuration <= 0 ||
          row.durDiff <= STRICT_LRC_DURATION_TOLERANCE),
    )
    .sort(
      (a, b) =>
        a.durDiff - b.durDiff || b.confidence - a.confidence,
    )
  if (strictSynced[0]) return strictSynced[0].hit

  // Sem LRC cravado na duração → plain (AI-Sync), nunca LRC desalinhado
  const plain = ranked
    .filter((row) => !row.hasSynced && Boolean(row.hit.plainLyrics?.trim()))
    .sort((a, b) => b.confidence - a.confidence || a.durDiff - b.durDiff)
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
      const res = await fetch(url, { headers: LRCLIB_HEADERS })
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
      const res = await fetch(attempt.url, { headers: LRCLIB_HEADERS })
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

async function aggregateLyrics(
  title: string,
  artist: string,
  durationSec: number | null,
  provider: 'all' | 'lrclib' | 'genius' = 'all',
  cleanTitle?: string,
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
  const preferLrclibFirst = provider === 'all' || provider === 'lrclib'

  serverLyricsLog('aggregate.start', {
    title: title.trim(),
    cleanTitle: resolvedCleanTitle,
    artist: expectedArtist,
    durationSec,
    provider,
    preferGenius,
    geminiKey: maskApiKey(resolveGeminiApiKey()),
  })

  const tryLrclibExactAndFuzzy = async (): Promise<LyricsAggregateResult | null> => {
    if (expectedArtist) {
      const exact = await fetchLrclibExact(
        lrclibTitle,
        expectedArtist,
        durationSec,
      )
      if (exact) {
        serverLyricsLog('lrclib.exact', 'hit', { source: exact.source })
        return exact
      }
      serverLyricsLog('lrclib.exact', 'miss')
    }

    const fuzzy = await fetchLrclibFuzzy(variants, expectedArtist, durationSec)
    if (fuzzy) {
      serverLyricsLog('lrclib.fuzzy', 'hit', { source: fuzzy.source })
      return fuzzy
    }
    serverLyricsLog('lrclib.fuzzy', 'miss')
    return null
  }

  // —— Ordem A: LRCLIB primeiro (provider=all|lrclib) ——
  if (preferLrclibFirst) {
    const lrclib = await tryLrclibExactAndFuzzy()
    if (lrclib) {
      setCachedLyrics(title, artist, durationSec, lrclib)
      return lrclib
    }
  }

  // —— lyrics.ovh cedo (antes/paralelo ao Genius) — evita 12× 403 + timeout ——
  let ovhTried = false
  const tryLyricsOvhEarly = async (): Promise<LyricsAggregateResult | null> => {
    if (ovhTried) return null
    ovhTried = true
    const ovh = await fetchFromLyricsOvh(variants, expectedArtist)
    if (ovh) {
      serverLyricsLog('lyrics.ovh', 'hit-early')
      setCachedLyrics(title, artist, durationSec, ovh)
      return ovh
    }
    serverLyricsLog('lyrics.ovh', 'miss-early')
    return null
  }

  // —— Genius (só com token oficial); senão ovh → LRCLIB → Gemini ——
  if (provider !== 'lrclib') {
    if (isGeniusOfficialApiConfigured()) {
      const ovhParallel = tryLyricsOvhEarly()
      serverLyricsLog('genius', 'start', { api: 'api.genius.com' })
      const genius = await fetchFromGenius(variants, expectedArtist, {
        originalTitle: title.trim(),
        cleanTitle: resolvedCleanTitle,
      })
      if (genius) {
        serverLyricsLog('genius', 'hit', { source: genius.source })
        setCachedLyrics(title, artist, durationSec, genius)
        return genius
      }
      // Genius miss → preferir ovh (já em voo) antes de LRCLIB+Gemini
      const ovhHit = await ovhParallel
      if (ovhHit) return ovhHit
      serverLyricsLog('genius', 'miss → fallback lyrics.ovh/LRCLIB/Gemini')
    } else {
      serverLyricsLog(
        'genius',
        'skip-no-token → lyrics.ovh → LRCLIB → Gemini',
      )
      const ovhHit = await tryLyricsOvhEarly()
      if (ovhHit) return ovhHit
    }
  }

  // —— Resgate OBRIGATÓRIO após Genius falhar/403 (mesmo com provider=genius) ——
  if (preferGenius || provider === 'all') {
    // Se Genius veio primeiro, ainda não tentamos LRCLIB exact/fuzzy
    if (preferGenius) {
      const lrclib = await tryLrclibExactAndFuzzy()
      if (lrclib) {
        setCachedLyrics(title, artist, durationSec, lrclib)
        return lrclib
      }
    }

    const open = await fetchLrclibOpenSearch(
      title.trim(),
      expectedArtist,
      resolvedCleanTitle,
      durationSec,
    )
    if (open) {
      serverLyricsLog('lrclib.open-search', 'accepted', { source: open.source })
      setCachedLyrics(title, artist, durationSec, open)
      return open
    }
  }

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

  // —— Fallbacks extras ——
  if (!ovhTried) {
    const ovh = await fetchFromLyricsOvh(variants, expectedArtist)
    if (ovh) {
      serverLyricsLog('lyrics.ovh', 'hit')
      setCachedLyrics(title, artist, durationSec, ovh)
      return ovh
    }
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
    const lrclibRes = await fetch(
      `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
      { headers: LRCLIB_HEADERS },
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
      const res = await fetch(`https://lrclib.net/api/get?id=${encodeURIComponent(input.id)}`, {
        headers: LRCLIB_HEADERS,
      })
      if (res.ok) {
        const data = (await res.json()) as LrclibHit
        const resolved = lrclibHitToResult(data, input.duration ?? null)
        if (resolved) return resolved
      }
    } catch (error) {
      console.error('Resolve LRCLIB candidate falhou:', error)
    }
  }

  if ((source === 'genius' || input.url) && input.url) {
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

    const resolvedCleanTitle =
      cleanTitleParam || cleanLyricsTitle(title) || title.trim()
    const geminiKey = resolveGeminiApiKey()

    serverLyricsLog('request', {
      title: title.trim(),
      cleanTitle: resolvedCleanTitle,
      artist: artist.trim(),
      provider,
      durationSeconds: duration,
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
    // Só LRC oficial do LRCLIB conta como nativo (Gemini reconstruct ainda precisa de AI-Sync)
    const hadNativeSynced =
      Boolean(result.syncedLyrics?.trim()) &&
      sourceLower.includes('lrclib-synced')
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
    const q = req.query.q
    if (!q || typeof q !== 'string' || !q.trim()) {
      res.status(200).json({ candidates: [] })
      return
    }

    const candidates = await collectLyricsCandidates(q.trim())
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
  void handleAiLyricsSync(req, res)
})

/** Leitura inteligente do Meu Pulso via Gemini 2.5 Flash. */
app.post('/api/pulse/insights', (req, res) => {
  void handlePulseInsights(req, res)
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

app.listen(PORT, () => {
  console.log(`Azuri resolve server em http://localhost:${PORT}`)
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
})

