import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import play from 'play-dl'

/**
 * Anti-bot YouTube ("Sign in to confirm you’re not a bot") ou HTTP 429:
 * após detectar, YouTube (yt-dlp e play-dl) fica bloqueado por 10 minutos.
 */
const YOUTUBE_BOT_COOLDOWN_MS = 10 * 60 * 1000
let youtubeBotBlockedUntil = 0

/** play-dl quebra com "Cannot read properties of undefined (reading 'browseId')". */
const PLAY_DL_BROWSEID_COOLDOWN_MS = 30 * 60 * 1000
let playDlBrowseIdBlockedUntil = 0

export function isYoutubeBotBlocked(): boolean {
  return Date.now() < youtubeBotBlockedUntil
}

/** ms restantes do cooldown anti-bot (0 = liberado). */
export function youtubeBotBlockRemainingMs(): number {
  return Math.max(0, youtubeBotBlockedUntil - Date.now())
}

export function markYoutubeBotBlocked(origin = 'yt-dlp'): void {
  const wasBlocked = isYoutubeBotBlocked()
  youtubeBotBlockedUntil = Date.now() + YOUTUBE_BOT_COOLDOWN_MS
  if (wasBlocked) return
  console.warn(
    `[stream] YouTube anti-bot/429 (${origin}) — bloqueado até ${new Date(youtubeBotBlockedUntil).toISOString()}; usando SoundCloud`,
  )
}

export function isPlayDlBrowseIdBlocked(): boolean {
  return Date.now() < playDlBrowseIdBlockedUntil
}

export function markPlayDlBrowseIdBlocked(): void {
  const wasBlocked = isPlayDlBrowseIdBlocked()
  playDlBrowseIdBlockedUntil = Date.now() + PLAY_DL_BROWSEID_COOLDOWN_MS
  if (wasBlocked) return
  console.warn(
    `[play-dl] browseId quebrado — desativado até ${new Date(playDlBrowseIdBlockedUntil).toISOString()} (30min)`,
  )
}

export function isPlayDlBrowseIdMessage(text: string): boolean {
  return /browseId/i.test(text)
}

export function isYoutubeBotBlockMessage(text: string): boolean {
  return /not a bot|Sign in to confirm|HTTP Error 429|Too Many Requests|Got 429|status(?: code)?:? 429/i.test(
    text,
  )
}

export class YoutubeBotBlockError extends Error {
  constructor(detail: string) {
    super(`YouTube anti-bot: ${detail.slice(0, 200)}`)
    this.name = 'YoutubeBotBlockError'
  }
}

export function isYoutubeBotBlockError(error: unknown): boolean {
  if (error instanceof YoutubeBotBlockError) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return isYoutubeBotBlockMessage(message)
}

const YT_COOKIES_TMP_PATH =
  process.platform === 'win32'
    ? join(tmpdir(), 'yt-cookies.txt')
    : '/tmp/yt-cookies.txt'

let decodedCookiesPath: string | null = null

/** Produção: YTDLP_COOKIES_BASE64 → /tmp/yt-cookies.txt (chamar na inicialização). */
export function initYtDlpCookiesFromEnv(): void {
  const encoded = (process.env.YTDLP_COOKIES_BASE64 || '').trim()
  if (!encoded) return
  try {
    const content = Buffer.from(encoded, 'base64').toString('utf8')
    if (!content.trim()) {
      console.warn('[yt-dlp] YTDLP_COOKIES_BASE64 vazio após decodificar — ignorado')
      return
    }
    writeFileSync(YT_COOKIES_TMP_PATH, content, { encoding: 'utf8', mode: 0o600 })
    decodedCookiesPath = YT_COOKIES_TMP_PATH
    console.log(`✅ yt-dlp cookies carregados de YTDLP_COOKIES_BASE64 → ${YT_COOKIES_TMP_PATH}`)
  } catch (error) {
    console.warn(
      '[yt-dlp] Falha ao gravar cookies de YTDLP_COOKIES_BASE64:',
      error instanceof Error ? error.message : error,
    )
  }
}

/**
 * Cookies yt-dlp por prioridade:
 * YTDLP_COOKIES_BASE64 (decodificado) > YTDLP_COOKIES_FILE > YTDLP_COOKIES_FROM_BROWSER
 */
export function ytDlpCookieArgs(): string[] {
  if (decodedCookiesPath) return ['--cookies', decodedCookiesPath]
  const cookiesFile = (process.env.YTDLP_COOKIES_FILE || '').trim()
  if (cookiesFile) return ['--cookies', cookiesFile]
  const cookiesBrowser = (process.env.YTDLP_COOKIES_FROM_BROWSER || '').trim()
  if (cookiesBrowser) return ['--cookies-from-browser', cookiesBrowser]
  return []
}

/** Render sem cookies: IP de datacenter cai no anti-bot em todo yt-dlp YouTube. */
export function isRenderWithoutYoutubeCookies(): boolean {
  return Boolean(process.env.RENDER) && ytDlpCookieArgs().length === 0
}

export type PlayDlYoutubeVideo = {
  id?: string
  title?: string | null
  durationInSec?: number
  channel?: { name?: string | null } | null
  description?: string | null
}

export type PlayDlSearchOptions = {
  /**
   * Busca leve de metadados (videoId/título) mesmo com anti-bot ativo.
   * Download/extração de áudio continua bloqueada pelo caller.
   */
  allowDuringBotLock?: boolean
}

/**
 * play.search (YouTube vídeo) blindado: nunca lança nem gera unhandledRejection.
 * Por padrão, durante o cooldown anti-bot não toca no play-dl (null).
 * Com `allowDuringBotLock`, mantém a pesquisa leve para youtube-embed.
 */
export async function safePlayDlYoutubeSearch(
  query: string,
  limit: number,
  options?: PlayDlSearchOptions,
): Promise<PlayDlYoutubeVideo[] | null> {
  if (isPlayDlBrowseIdBlocked()) return null
  if (isYoutubeBotBlocked() && !options?.allowDuringBotLock) return null
  try {
    const results = await play.search(query, {
      limit,
      source: { youtube: 'video' },
    })
    return Array.isArray(results) ? (results as PlayDlYoutubeVideo[]) : []
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '')
    if (isPlayDlBrowseIdMessage(message)) {
      markPlayDlBrowseIdBlocked()
      console.warn(`[play-dl] search falhou para "${query}": ${message.slice(0, 200)}`)
      return null
    }
    if (isYoutubeBotBlockMessage(message)) markYoutubeBotBlocked('play-dl')
    console.warn(`[play-dl] search falhou para "${query}": ${message.slice(0, 200)}`)
    return null
  }
}
