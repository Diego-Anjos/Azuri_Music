import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ffmpegStaticImport from 'ffmpeg-static'
import { GoogleGenAI, Type } from '@google/genai'
import type { Request, Response } from 'express'
import {
  YoutubeBotBlockError,
  isYoutubeBotBlockMessage,
  isYoutubeBotBlocked,
  markYoutubeBotBlocked,
  safePlayDlYoutubeSearch,
  ytDlpCookieArgs,
} from './youtubeGuard.js'
import { LRUCache } from './memoryCache.js'
import {
  HeavyTaskOverloadedError,
  isHeavyTaskOverloaded,
  runHeavyTask,
} from './heavyTaskLimiter.js'

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CACHE_DIR = resolve(SERVER_ROOT, 'cache')
const CACHE_FILE = resolve(CACHE_DIR, 'ai-lyrics.json')
const MAX_AUDIO_BYTES = 20 * 1024 * 1024
const MIN_AUDIO_BYTES = 10_000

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
/** Timestamps estritamente crescentes: t[i] > t[i-1] + 0.6 */
const MIN_GAP_SEC = 0.6
/** Último verso deve chegar pelo menos até ~75% da duração. */
const MIN_END_COVERAGE = 0.75
/** Última linha cantada ~6–12s antes do fim; hard cap = duration − 2. */
const HARD_CAP_TAIL_SEC = 2
const LAST_LINE_OUTRO_MIN = 6
const LAST_LINE_OUTRO_MAX = 12
/** Salto máximo aceitável entre versos consecutivos (anomalia Gemini). */
const MAX_LINE_JUMP_SEC = 35
/** Fração máxima de linhas amontoadas nos últimos 10s da faixa. */
const MAX_TAIL_CRAM_RATIO = 0.3
const TAIL_WINDOW_SEC = 10
const MAX_GEMINI_ATTEMPTS = 2
/** Sync texto→timestamps sem áudio (legado / fallback rápido ~3s). */
const GEMINI_SYNC_TIMEOUT_MS = 8_000
/** Alinhamento real com áudio (POST /api/lyrics/ai-sync) — cabe no timeout 60s do frontend. */
const GEMINI_AUDIO_SYNC_TIMEOUT_MS = 35_000
/** Orçamento: yt-dlp download (≤25s) + ffmpeg local. */
const AUDIO_CAPTURE_TIMEOUT_MS = 35_000
const AUDIO_CACHE_TTL_MS = 30 * 60 * 1000
/** Download yt-dlp → arquivo em /tmp (sem pipe para ffmpeg). */
const AI_SYNC_YTDLP_DOWNLOAD_TIMEOUT_MS = 25_000
/** Gap mínimo na resposta de /api/lyrics/ai-sync. */
const AI_SYNC_RESPONSE_MIN_GAP_SEC = 0.15
/**
 * Cadeia de fallback Gemini.
 * gemini-2.0-flash / gemini-2.5-flash-lite → 404 NOT_FOUND — não reintroduzir.
 */
const GEMINI_MODEL_CHAIN = [
  'gemini-2.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-pro',
] as const
/** 503/429: espera antes da única retentativa no mesmo modelo, depois próximo. */
const GEMINI_RETRY_DELAY_MS = 600
/** yt-dlp -g / legado. */
const AI_SYNC_YTDLP_FORMAT = 'ba[abr<=96]/ba'
/** Download para arquivo temporário (antes do ffmpeg). */
const AI_SYNC_YTDLP_DOWNLOAD_FORMAT = 'ba[abr<=96]/ba'
/** Clientes YouTube resilientes (anti-bot / 404 de web). */
const AI_SYNC_YT_EXTRACTOR_ARGS = 'youtube:player_client=android,ios'
/** Temp do SO — nunca grava .mp3/.part dentro do projeto. */
const AI_SYNC_TMP_DIR = tmpdir()

function serverPort() {
  return Number(process.env.PORT) || 3001
}

function localOrigin() {
  return `http://localhost:${serverPort()}`
}

export type AiSyncedLine = { time: number; text: string }

type AiSyncCacheStore = Record<
  string,
  {
    syncedLines: AiSyncedLine[]
    cachedAt: number
    durationSeconds?: number
    expectedLineCount?: number
    /** true = Gemini ouviu o áudio real (não duration/proporcional). */
    audioSynced?: boolean
  }
>

type AiSyncMemoryEntry = {
  syncedLines: AiSyncedLine[]
  durationSeconds?: number
  expectedLineCount?: number
  audioSynced?: boolean
}

/** Sync Gemini: máx. 1000, TTL 24h. */
const memoryCache = new LRUCache<string, AiSyncMemoryEntry>(
  1000,
  24 * 60 * 60 * 1000,
)

type CapturedAudio = { base64: string; mimeType: string; bytes: number }

/** Cache temporário de áudio por trackId — evita re-download em retries. */
const audioBufferCache = new LRUCache<string, CapturedAudio>(
  200,
  AUDIO_CACHE_TTL_MS,
)

function cacheKey(artist: string, title: string): string {
  // v8 — invalida syncs antigos / proportional-fallback / flash-lite 404
  return `v8::${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`
}

/** Cache permanente por trackId — nunca reprocessa a mesma faixa. */
function trackIdCacheKey(trackId: string): string {
  return `v8::track::${trackId.trim()}`
}

/** Cache por videoId YouTube (mesmo áudio da reprodução). */
function videoIdCacheKey(videoId: string): string {
  return `v8::video::${videoId.trim()}`
}

function readAudioBufferCache(trackId?: string): CapturedAudio | null {
  if (!trackId) return null
  const hit = audioBufferCache.get(trackId)
  if (!hit) return null
  console.log(
    `[AI-Sync] Cache de áudio hit trackId=${trackId} (${hit.value.bytes} bytes)`,
  )
  return hit.value
}

function writeAudioBufferCache(trackId: string | undefined, audio: CapturedAudio) {
  if (!trackId) return
  audioBufferCache.set(trackId, audio)
}

function loadDiskCache(): AiSyncCacheStore {
  try {
    if (!existsSync(CACHE_FILE)) return {}
    const raw = readFileSync(CACHE_FILE, 'utf8')
    const parsed = JSON.parse(raw) as AiSyncCacheStore
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function persistDiskCache(store: AiSyncCacheStore) {
  try {
    if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(CACHE_FILE, JSON.stringify(store, null, 2), 'utf8')
  } catch (error) {
    console.warn('[AI-Sync] Falha ao gravar cache:', error)
  }
}

function isCacheCoverageValid(
  syncedLines: AiSyncedLine[],
  expectedLineCount: number,
  durationSeconds: number | null,
): boolean {
  if (syncedLines.length < expectedLineCount) return false
  if (!durationSeconds || durationSeconds <= 0) return true
  const lastTime = syncedLines[syncedLines.length - 1]?.time ?? 0
  if (lastTime < durationSeconds * MIN_END_COVERAGE) return false
  // Invalida caches antigos com stretch/amontoamento (freeze no meio da faixa)
  if (hasTimestampAnomalies(syncedLines, durationSeconds)) return false
  return true
}

function readCacheEntry(
  key: string,
  expectedLineCount: number,
  durationSeconds: number | null,
  requireAudioSynced: boolean,
): AiSyncedLine[] | null {
  const memHit = memoryCache.get(key)
  const mem = memHit?.value
  if (mem?.syncedLines?.length) {
    if (requireAudioSynced && mem.audioSynced !== true) {
      memoryCache.delete(key)
    } else if (
      isCacheCoverageValid(
        mem.syncedLines,
        expectedLineCount,
        durationSeconds ?? mem.durationSeconds ?? null,
      )
    ) {
      return mem.syncedLines
    } else {
      memoryCache.delete(key)
      console.warn(
        `[AI-Sync] Cache memória inválido (${mem.syncedLines.length}/${expectedLineCount} linhas) — regenerando`,
      )
    }
  }

  const disk = loadDiskCache()[key]
  if (disk?.syncedLines?.length) {
    if (requireAudioSynced && disk.audioSynced !== true) {
      const store = loadDiskCache()
      delete store[key]
      persistDiskCache(store)
    } else if (
      isCacheCoverageValid(
        disk.syncedLines,
        expectedLineCount,
        durationSeconds ?? disk.durationSeconds ?? null,
      )
    ) {
      memoryCache.set(key, {
        syncedLines: disk.syncedLines,
        durationSeconds: disk.durationSeconds,
        expectedLineCount: disk.expectedLineCount,
        audioSynced: disk.audioSynced,
      })
      return disk.syncedLines
    } else {
      const store = loadDiskCache()
      delete store[key]
      persistDiskCache(store)
      console.warn(
        `[AI-Sync] Cache disco inválido (${disk.syncedLines.length}/${expectedLineCount} linhas, last=${disk.syncedLines.at(-1)?.time ?? 0}s) — regenerando`,
      )
    }
  }
  return null
}

function readCachedLines(
  artist: string,
  title: string,
  expectedLineCount: number,
  durationSeconds: number | null,
  /** Se true, só aceita cache gerado com áudio real. */
  requireAudioSynced = false,
  trackId?: string,
  videoId?: string,
): AiSyncedLine[] | null {
  // Preferir cache por trackId / videoId — nunca reprocessa a mesma música
  if (trackId?.trim()) {
    const byTrack = readCacheEntry(
      trackIdCacheKey(trackId),
      expectedLineCount,
      durationSeconds,
      requireAudioSynced,
    )
    if (byTrack) {
      console.debug('[AI-Sync] Cache hit por trackId', trackId)
      return byTrack
    }
  }

  if (videoId?.trim()) {
    const byVideo = readCacheEntry(
      videoIdCacheKey(videoId),
      expectedLineCount,
      durationSeconds,
      requireAudioSynced,
    )
    if (byVideo) {
      console.debug('[AI-Sync] Cache hit por videoId', videoId)
      return byVideo
    }
  }

  return readCacheEntry(
    cacheKey(artist, title),
    expectedLineCount,
    durationSeconds,
    requireAudioSynced,
  )
}

function writeCachedLines(
  artist: string,
  title: string,
  syncedLines: AiSyncedLine[],
  durationSeconds: number | null,
  expectedLineCount: number,
  audioSynced = false,
  trackId?: string,
  videoId?: string,
) {
  const entry = {
    syncedLines,
    durationSeconds: durationSeconds ?? undefined,
    expectedLineCount,
    audioSynced,
  }

  const store = loadDiskCache()
  const stamp = Date.now()

  // Sempre grava por trackId / videoId — evita reprocessar
  if (trackId?.trim()) {
    const tKey = trackIdCacheKey(trackId)
    memoryCache.set(tKey, entry)
    store[tKey] = { ...entry, cachedAt: stamp }
  }
  if (videoId?.trim()) {
    const vKey = videoIdCacheKey(videoId)
    memoryCache.set(vKey, entry)
    store[vKey] = { ...entry, cachedAt: stamp }
  }

  // Cache artist+title só para sync com áudio real (não envenena com duration)
  if (audioSynced) {
    const key = cacheKey(artist, title)
    memoryCache.set(key, { ...entry, audioSynced: true })
    store[key] = { ...entry, audioSynced: true, cachedAt: stamp }
  }

  persistDiskCache(store)
}

function resolveAudioFetchUrl(audioUrl: string): string {
  const trimmed = audioUrl.trim()
  if (!trimmed) return ''
  if (/^blob:/i.test(trimmed)) return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const origin = localOrigin()
  if (trimmed.startsWith('/')) return `${origin}${trimmed}`
  return `${origin}/${trimmed}`
}

/**
 * URL de mídia baixável sem passar pelo próprio servidor (CDN SoundCloud,
 * Storage…). Proxy /api/stream, localhost e youtube-embed:// não contam.
 */
function isDirectHttpAudioUrl(audioUrl: string | undefined): boolean {
  const trimmed = audioUrl?.trim() ?? ''
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const url = new URL(trimmed)
    if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i.test(url.hostname)) {
      return false
    }
    return !url.pathname.startsWith('/api/stream')
  } catch {
    return false
  }
}

function detectMimeType(contentType: string | null, url: string): string {
  const ct = (contentType ?? '').split(';')[0]?.trim().toLowerCase()
  if (ct === 'audio/mp3') return 'audio/mpeg'
  if (
    ct === 'audio/mpeg' ||
    ct === 'audio/mp4' ||
    ct === 'audio/webm' ||
    ct === 'audio/ogg' ||
    ct === 'audio/wav'
  ) {
    return ct
  }

  const lower = url.toLowerCase()
  if (lower.includes('.m4a') || lower.includes('.mp4') || /mime=audio%2Fmp4/i.test(lower)) {
    return 'audio/mp4'
  }
  if (lower.includes('.webm') || /mime=audio%2Fwebm/i.test(lower)) return 'audio/webm'
  if (lower.includes('.ogg') || lower.includes('.oga')) return 'audio/ogg'
  if (lower.includes('.wav')) return 'audio/wav'
  return 'audio/mpeg'
}

function isHtmlContentType(contentType: string | null): boolean {
  const ct = (contentType ?? '').toLowerCase()
  return ct.includes('text/html') || ct.includes('application/xhtml')
}

function isValidAudioBuffer(
  buffer: Buffer,
  contentType: string | null,
): boolean {
  if (buffer.byteLength <= MIN_AUDIO_BYTES) return false
  if (buffer.byteLength > MAX_AUDIO_BYTES) return false
  if (isHtmlContentType(contentType)) return false
  const head = buffer.subarray(0, 64).toString('utf8').trimStart().toLowerCase()
  if (head.startsWith('<!doctype') || head.startsWith('<html')) return false
  return true
}

async function downloadUrlToAudio(
  url: string,
  signal?: AbortSignal,
): Promise<{ base64: string; mimeType: string; bytes: number } | null> {
  if (!url) return null

  console.log(`[AI-Sync] Baixando áudio: ${url.slice(0, 120)}…`)
  const response = await fetch(url, {
    signal,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      Accept: 'audio/*,*/*;q=0.9',
    },
  })

  if (!response.ok && response.status !== 206) {
    console.warn(`[AI-Sync] Download HTTP ${response.status}`)
    return null
  }

  const contentType = response.headers.get('content-type')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (!isValidAudioBuffer(buffer, contentType)) {
    console.warn(
      `[AI-Sync] Buffer inválido (${buffer.byteLength} bytes, ct=${contentType})`,
    )
    return null
  }

  const mimeType = detectMimeType(contentType, url)
  return {
    base64: buffer.toString('base64'),
    mimeType,
    bytes: buffer.byteLength,
  }
}

function resolveDirectAudioUrl(videoUrl: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const args = [
      '-m',
      'yt_dlp',
      '-f',
      AI_SYNC_YTDLP_FORMAT,
      '-g',
      '--no-playlist',
      '--no-warnings',
      '--no-part',
      '--paths',
      `temp:${AI_SYNC_TMP_DIR}`,
      '--extractor-args',
      AI_SYNC_YT_EXTRACTOR_ARGS,
      ...ytDlpCookieArgs(),
      videoUrl,
    ]

    const child = spawn('python', args, {
      cwd: AI_SYNC_TMP_DIR,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    swallowStreamErrors(child.stdin, child.stdout, child.stderr)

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
        resolvePromise(url)
        return
      }
      if (isYoutubeBotBlockMessage(`${stderr}\n${stdout}`)) {
        markYoutubeBotBlocked('ai-sync yt-dlp')
        reject(new YoutubeBotBlockError(stderr.trim() || stdout.trim()))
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

function safeUnlink(path: string) {
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch {
    /* ignore */
  }
}

/** Evita uncaughtException: write EPIPE em stdin/stdout de child processes. */
function swallowStreamErrors(
  ...streams: Array<NodeJS.ReadableStream | NodeJS.WritableStream | null | undefined>
) {
  for (const stream of streams) {
    stream?.on('error', () => {
      /* ignore EPIPE / ECONNRESET */
    })
  }
}

function isSoundCloudMediaUrl(url: string): boolean {
  return /soundcloud\.com|sndcdn\.com|soundcloud\.cloud/i.test(url)
}

function runFfmpegToMonoFile(
  args: string[],
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(new Error('audio.extract aborted'))
      return
    }
    const ff = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    swallowStreamErrors(ff.stdin, ff.stdout, ff.stderr)
    let err = ''
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    ff.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8')
    })
    const onAbort = () => {
      try {
        ff.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      settle(() => reject(new Error('audio.extract aborted')))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    ff.on('error', (error) => settle(() => reject(error)))
    ff.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (code === 0 && existsSync(outPath)) {
        settle(() => resolvePromise())
        return
      }
      settle(() =>
        reject(
          new Error(`ffmpeg falhou (code=${code}): ${err.trim().slice(0, 200)}`),
        ),
      )
    })
  })
}

/**
 * Baixa áudio com yt-dlp para arquivo em /tmp (sem pipe para ffmpeg).
 * Timeout rígido 25s. Formato leve ba[abr<=96]/ba.
 */
function downloadYtDlpToTempFile(
  sourceUrl: string,
  rawPath: string,
  signal?: AbortSignal,
  options?: { youtube?: boolean },
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(new Error('audio.extract aborted'))
      return
    }

    const isYoutube =
      options?.youtube === true ||
      /youtube\.com|youtu\.be|ytsearch/i.test(sourceUrl)

    const ytdlp = spawn(
      'python',
      [
        '-m',
        'yt_dlp',
        '-f',
        AI_SYNC_YTDLP_DOWNLOAD_FORMAT,
        '-o',
        rawPath,
        '--no-playlist',
        '--no-warnings',
        '--no-part',
        '--socket-timeout',
        '15',
        '--paths',
        `temp:${AI_SYNC_TMP_DIR}`,
        ...(isYoutube
          ? ['--extractor-args', AI_SYNC_YT_EXTRACTOR_ARGS, ...ytDlpCookieArgs()]
          : []),
        sourceUrl,
      ],
      {
        cwd: AI_SYNC_TMP_DIR,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )

    swallowStreamErrors(ytdlp.stdin, ytdlp.stdout, ytdlp.stderr)

    let stderr = ''
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const timer = setTimeout(() => {
      try {
        ytdlp.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      settle(() =>
        reject(
          new Error(
            `yt-dlp download timeout (${AI_SYNC_YTDLP_DOWNLOAD_TIMEOUT_MS}ms)`,
          ),
        ),
      )
    }, AI_SYNC_YTDLP_DOWNLOAD_TIMEOUT_MS)

    const onAbort = () => {
      try {
        ytdlp.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      settle(() => reject(new Error('audio.extract aborted')))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    ytdlp.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    ytdlp.on('error', (error) => settle(() => reject(error)))
    ytdlp.on('close', (code) => {
      // rawPath pode ser template %(ext)s — sucesso = exit 0; caller resolve o arquivo
      if (code === 0) {
        const exactOk =
          !rawPath.includes('%') &&
          existsSync(rawPath) &&
          statSyncSafe(rawPath) > MIN_AUDIO_BYTES
        if (exactOk || rawPath.includes('%(ext)s')) {
          settle(() => resolvePromise())
          return
        }
      }
      if (isYoutubeBotBlockMessage(stderr)) {
        markYoutubeBotBlocked('ai-sync yt-dlp download')
        settle(() => reject(new YoutubeBotBlockError(stderr.trim())))
        return
      }
      settle(() =>
        reject(
          new Error(
            `yt-dlp download falhou (code=${code}): ${stderr.trim().slice(0, 200) || 'sem arquivo'}`,
          ),
        ),
      )
    })
  })
}

function statSyncSafe(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function findAiSyncRawDownload(id: string): string | null {
  // Preferência .m4a; aceita qualquer extensão que o yt-dlp gravou
  const preferred = join(AI_SYNC_TMP_DIR, `aisync-raw-${id}.m4a`)
  if (existsSync(preferred) && statSyncSafe(preferred) > MIN_AUDIO_BYTES) {
    return preferred
  }
  try {
    const prefix = `aisync-raw-${id}.`
    const match = readdirSync(AI_SYNC_TMP_DIR).find(
      (name) => name.startsWith(prefix) && !name.endsWith('.part'),
    )
    if (!match) return null
    const full = join(AI_SYNC_TMP_DIR, match)
    return statSyncSafe(full) > MIN_AUDIO_BYTES ? full : null
  } catch {
    return null
  }
}

function cleanupAiSyncRawDownloads(id: string) {
  try {
    const prefix = `aisync-raw-${id}.`
    for (const name of readdirSync(AI_SYNC_TMP_DIR)) {
      if (name.startsWith(prefix)) safeUnlink(join(AI_SYNC_TMP_DIR, name))
    }
  } catch {
    /* ignore */
  }
}

/**
 * yt-dlp → arquivo raw em /tmp → ffmpeg local mono → outMp3.
 * Sem pipe stdout→stdin (elimina write EPIPE).
 */
async function downloadYtDlpThenConvertMono(
  sourceUrl: string,
  outMp3: string,
  cacheTag: string,
  signal?: AbortSignal,
  options?: { youtube?: boolean },
): Promise<void> {
  const id = `${cacheTag.replace(/[^\w.-]+/g, '_').slice(0, 40)}-${Date.now()}`
  // Template com %(ext)s; também tenta .m4a fixo (pedido do fluxo)
  const rawTemplate = join(AI_SYNC_TMP_DIR, `aisync-raw-${id}.%(ext)s`)
  let rawPath: string | null = null

  try {
    await downloadYtDlpToTempFile(sourceUrl, rawTemplate, signal, options)
    rawPath = findAiSyncRawDownload(id)
    if (!rawPath) {
      throw new Error('yt-dlp download sem arquivo em /tmp')
    }
    await runFfmpegToMonoFile(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        rawPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '32k',
        '-f',
        'mp3',
        outMp3,
      ],
      outMp3,
      signal,
    )
  } finally {
    cleanupAiSyncRawDownloads(id)
  }
}

/**
 * Extrai MP3 mono ultra-leve (16 kHz / 32 kbps) para o Gemini.
 * yt-dlp baixa para /tmp primeiro; ffmpeg converte o arquivo local (sem pipe).
 * Apaga raw + mp3 no finally.
 */
async function extractUltraLightMonoMp3(options: {
  sourceUrl: string
  label: string
  cacheTag: string
  signal?: AbortSignal
}): Promise<CapturedAudio | null> {
  const sourceUrl = options.sourceUrl.trim()
  if (!sourceUrl) return null

  const tag = options.cacheTag.replace(/[^\w.-]+/g, '_').slice(0, 48)
  const outPath = join(AI_SYNC_TMP_DIR, `aisync-${tag}-${Date.now()}.mp3`)

  console.log(
    `[AI-Sync] Extraindo mono 16kHz/32k (${options.label}) → ${outPath}`,
  )

  try {
    const needsYtDlp =
      /youtube\.com|youtu\.be|soundcloud\.com|ytsearch|scsearch/i.test(
        sourceUrl,
      ) || /^(yt|sc)search\d*:/i.test(sourceUrl)

    if (needsYtDlp) {
      await downloadYtDlpThenConvertMono(
        sourceUrl,
        outPath,
        tag,
        options.signal,
        { youtube: /youtube|ytsearch/i.test(sourceUrl) },
      )
    } else {
      await runFfmpegToMonoFile(
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          sourceUrl,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-b:a',
          '32k',
          '-f',
          'mp3',
          outPath,
        ],
        outPath,
        options.signal,
      )
    }

    const buffer = readFileSync(outPath)
    if (!isValidAudioBuffer(buffer, 'audio/mpeg')) {
      console.warn(
        `[AI-Sync] MP3 mono inválido (${buffer.byteLength} bytes)`,
      )
      return null
    }

    console.log(
      `[AI-Sync] Mono pronto: ${(buffer.byteLength / 1024).toFixed(1)} KB`,
    )
    return {
      base64: buffer.toString('base64'),
      mimeType: 'audio/mp3',
      bytes: buffer.byteLength,
    }
  } catch (error) {
    console.warn(
      '[AI-Sync] Extração mono falhou:',
      error instanceof Error ? error.message : error,
    )
    if (error instanceof YoutubeBotBlockError) throw error
    return null
  } finally {
    safeUnlink(outPath)
  }
}

/** Busca YouTube (ytsearch1) → mono leve quando não há streamUrl/audioUrl. */
async function captureFromYoutubeSearch(
  title: string,
  artist: string,
  cacheTag: string,
  signal?: AbortSignal,
): Promise<CapturedAudio | null> {
  const query = [artist, title].filter(Boolean).join(' ').trim()
  if (!query) return null
  if (isYoutubeBotBlocked()) {
    console.warn('[AI-Sync] YouTube anti-bot ativo — pulando ytsearch')
    return null
  }

  const source = `ytsearch1:${query}`
  console.log(`[AI-Sync] Captura YouTube via yt-dlp (${source})`)
  try {
    return await extractUltraLightMonoMp3({
      sourceUrl: source,
      label: 'ytsearch1',
      cacheTag,
      signal,
    })
  } catch (error) {
    if (error instanceof YoutubeBotBlockError) throw error
    console.warn(
      '[AI-Sync] ytsearch1 falhou:',
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

/**
 * Preferência: URL/ID SoundCloud já resolvido pelo stream resolver.
 * Só cai em scsearch1 se não houver candidato válido.
 */
function resolvePreferredSoundCloudSource(options: {
  soundcloudUrl?: string
  streamUrl?: string
  audioUrl?: string
}): string | null {
  const candidates = [
    options.soundcloudUrl,
    options.streamUrl,
    options.audioUrl,
  ]
  for (const raw of candidates) {
    const url = raw?.trim()
    if (!url) continue
    if (isSoundCloudMediaUrl(url)) return url
    // ID numérico SoundCloud (ex.: 123456789) → permalink via api path do yt-dlp
    if (/^\d{6,12}$/.test(url)) {
      return `https://api.soundcloud.com/tracks/${url}`
    }
  }
  return null
}

/** Extrai mono a partir de URL SoundCloud já conhecida (sem scsearch1). */
async function captureFromResolvedSoundCloud(
  soundcloudSource: string,
  cacheTag: string,
  signal?: AbortSignal,
): Promise<CapturedAudio | null> {
  console.log(
    `[AI-Sync] Reutilizando SoundCloud já resolvido → ${soundcloudSource.slice(0, 100)}`,
  )
  try {
    return await extractUltraLightMonoMp3({
      sourceUrl: soundcloudSource,
      label: 'soundcloud-resolved',
      cacheTag: `sc-res-${cacheTag}`.slice(0, 48),
      signal,
    })
  } catch (error) {
    console.warn(
      '[AI-Sync] SoundCloud resolvido falhou:',
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

/**
 * Fallback anti-bot: SoundCloud via yt-dlp scsearch1 → mono em /tmp → apaga após ler.
 */
async function captureFromSoundCloudSearch(
  title: string,
  artist: string,
  cacheTag: string,
  signal?: AbortSignal,
  preferredUrl?: string | null,
): Promise<CapturedAudio | null> {
  if (preferredUrl) {
    const resolved = await captureFromResolvedSoundCloud(
      preferredUrl,
      cacheTag,
      signal,
    )
    if (resolved) return resolved
  }

  const query = [artist, title].filter(Boolean).join(' ').trim()
  if (!query) return null

  const source = `scsearch1:${query}`
  console.log(
    `[AI-Sync] Fallback SoundCloud via yt-dlp (${source}) — áudio temporário`,
  )
  try {
    return await extractUltraLightMonoMp3({
      sourceUrl: source,
      label: 'scsearch1',
      cacheTag: `sc-${cacheTag}`.slice(0, 48),
      signal,
    })
  } catch (error) {
    console.warn(
      '[AI-Sync] scsearch1 falhou:',
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

function stripAiSyncQuerySuffixes(query: string): string {
  return query
    .replace(
      /\b(official\s*(audio|video|music\s*video)?|lyrics?|audio|mv|hd|4k|visualizer|topic)\b/gi,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim()
}

/** Cascata interna leve: /api/stream quality=ai → yt-dlp abr≤64. */
async function fetchInternalTrackAudio(
  title: string,
  artist: string,
  trackId?: string,
  signal?: AbortSignal,
): Promise<{ base64: string; mimeType: string; bytes: number } | null> {
  const baseQuery = [artist, title].filter(Boolean).join(' ').trim()
  if (!baseQuery) return null

  console.log(`[AI-Sync] Fallback interno de stream para "${baseQuery}"`)

  const stripped = stripAiSyncQuerySuffixes(baseQuery)
  const searchVariants = [
    `${baseQuery} audio`,
    baseQuery,
    stripped && stripped.toLowerCase() !== baseQuery.toLowerCase()
      ? stripped
      : null,
    trackId ? `${baseQuery} ${trackId}` : null,
  ].filter((item): item is string => Boolean(item))

  for (const variant of searchVariants) {
    if (signal?.aborted) return null
    const params = new URLSearchParams({
      query: variant,
      // ai = stream mais leve (bestaudio[abr<=64]/worstaudio)
      quality: 'ai',
    })
    if (title) params.set('title', title)
    if (artist) params.set('artist', artist)
    if (trackId) params.set('trackId', trackId)
    const proxyUrl = `${localOrigin()}/api/stream?${params.toString()}`
    const viaProxy = await downloadUrlToAudio(proxyUrl, signal)
    if (viaProxy) return viaProxy
  }

  for (const variant of searchVariants) {
    if (signal?.aborted) return null
    if (isYoutubeBotBlocked()) {
      console.warn('[AI-Sync] YouTube anti-bot/429 ativo — pulando fallback YouTube')
      break
    }
    try {
      const results = await safePlayDlYoutubeSearch(variant, 1)
      const first = results?.[0]
      if (!first?.id) continue

      const videoUrl = `https://www.youtube.com/watch?v=${first.id}`
      const directUrl = await resolveDirectAudioUrl(videoUrl)
      const downloaded = await downloadUrlToAudio(directUrl, signal)
      if (downloaded) return downloaded
    } catch (error) {
      if (signal?.aborted) return null
      console.warn(
        `[AI-Sync] Fallback YouTube/yt-dlp falhou para "${variant}":`,
        error,
      )
    }
  }

  console.warn('[AI-Sync] Nenhum resultado de áudio para fallback interno')
  return null
}

async function captureAudio(options: {
  audioUrl: string
  /** Alias do player (stream já resolvido). */
  streamUrl?: string
  title: string
  artist: string
  trackId?: string
  /** Mesmo vídeo/stream já resolvido no player — evita intro diferente. */
  videoId?: string
  /** Permalink/API SoundCloud já encontrado pelo resolver de stream. */
  soundcloudUrl?: string
  /** Só baixa /api/stream quando explicitamente permitido (POST /api/lyrics/ai-sync). */
  allowInternalStream?: boolean
  signal?: AbortSignal
}): Promise<CapturedAudio | null> {
  const cacheTag =
    options.trackId?.trim() ||
    options.videoId?.trim() ||
    `${options.artist}-${options.title}`.slice(0, 40)
  const bufferKey = options.trackId?.trim() || options.videoId?.trim()
  const cached = readAudioBufferCache(bufferKey)
  if (cached) return cached

  const hasAudioUrl = Boolean(options.audioUrl?.trim())
  const hasStreamUrl = Boolean(options.streamUrl?.trim())
  const preferredSoundCloud = resolvePreferredSoundCloudSource(options)
  const preferUrl =
    resolveAudioFetchUrl(options.streamUrl ?? '') ||
    resolveAudioFetchUrl(options.audioUrl)

  // 1) streamUrl / audioUrl HTTP → ffmpeg mono 16kHz/32k
  if (preferUrl && isDirectHttpAudioUrl(preferUrl)) {
    console.log(
      '[AI-Sync] Reutilizando stream do player → mono ultra-leve',
    )
    const mono = await extractUltraLightMonoMp3({
      sourceUrl: preferUrl,
      label: 'streamUrl',
      cacheTag,
      signal: options.signal,
    })
    if (mono) {
      writeAudioBufferCache(bufferKey, mono)
      return mono
    }
    const downloaded = await downloadUrlToAudio(preferUrl, options.signal)
    if (downloaded) {
      writeAudioBufferCache(bufferKey, downloaded)
      return downloaded
    }
  } else if (hasAudioUrl || hasStreamUrl) {
    console.warn(
      `[AI-Sync] stream/audioUrl não direto ("${(options.streamUrl || options.audioUrl || '').slice(0, 48)}")`,
    )
  }

  // 1b) SoundCloud já resolvido (antes de scsearch1 / YouTube search)
  if (preferredSoundCloud) {
    const fromSc = await captureFromResolvedSoundCloud(
      preferredSoundCloud,
      cacheTag,
      options.signal,
    )
    if (fromSc) {
      writeAudioBufferCache(bufferKey, fromSc)
      return fromSc
    }
  }

  let youtubeBotFailed = false

  // 2) videoId do player → yt-dlp (android,ios) → arquivo → ffmpeg mono
  const videoId = options.videoId?.trim()
  if (videoId && /^[\w-]{6,20}$/.test(videoId) && !isYoutubeBotBlocked()) {
    try {
      console.log(`[AI-Sync] Extraindo mono a partir do videoId=${videoId}`)
      const videoUrl = `https://www.youtube.com/watch?v=${videoId}`
      const mono = await extractUltraLightMonoMp3({
        sourceUrl: videoUrl,
        label: `videoId:${videoId}`,
        cacheTag: videoId,
        signal: options.signal,
      })
      if (mono) {
        writeAudioBufferCache(bufferKey || videoId, mono)
        return mono
      }
      const directUrl = await resolveDirectAudioUrl(videoUrl)
      const remux = await extractUltraLightMonoMp3({
        sourceUrl: directUrl,
        label: 'yt-dlp -g',
        cacheTag: videoId,
        signal: options.signal,
      })
      if (remux) {
        writeAudioBufferCache(bufferKey || videoId, remux)
        return remux
      }
    } catch (error) {
      if (error instanceof YoutubeBotBlockError) youtubeBotFailed = true
      console.warn(
        '[AI-Sync] Falha ao extrair videoId do player:',
        error instanceof Error ? error.message : error,
      )
    }
  }

  // 3) Sem stream/audioUrl: yt-dlp YouTube → arquivo em /tmp → ffmpeg
  if (!hasAudioUrl && !hasStreamUrl) {
    if (!isYoutubeBotBlocked() && !youtubeBotFailed) {
      try {
        const fromSearch = await captureFromYoutubeSearch(
          options.title,
          options.artist,
          cacheTag,
          options.signal,
        )
        if (fromSearch) {
          writeAudioBufferCache(bufferKey, fromSearch)
          return fromSearch
        }
      } catch (error) {
        if (error instanceof YoutubeBotBlockError) youtubeBotFailed = true
        console.warn(
          '[AI-Sync] Captura YouTube (sem stream) falhou:',
          error instanceof Error ? error.message : error,
        )
      }
    }

    // 3b) Anti-bot YouTube → SoundCloud (URL resolvida ou scsearch1)
    if (youtubeBotFailed || isYoutubeBotBlocked()) {
      const fromSc = await captureFromSoundCloudSearch(
        options.title,
        options.artist,
        cacheTag,
        options.signal,
        preferredSoundCloud,
      )
      if (fromSc) {
        writeAudioBufferCache(bufferKey, fromSc)
        return fromSc
      }
    }
  }

  if (!options.allowInternalStream) {
    return null
  }

  console.warn('[AI-Sync] Fallback interno de stream (quality=ai, abr≤64)')
  const internal = await fetchInternalTrackAudio(
    options.title,
    options.artist,
    options.trackId,
    options.signal,
  )
  if (!internal) {
    const fromSc = await captureFromSoundCloudSearch(
      options.title,
      options.artist,
      cacheTag,
      options.signal,
      preferredSoundCloud,
    )
    if (fromSc) {
      writeAudioBufferCache(bufferKey, fromSc)
      return fromSc
    }
    return null
  }

  writeAudioBufferCache(bufferKey, internal)
  return internal
}

/**
 * Captura áudio com orçamento rígido de 15s.
 * Em timeout/falha retorna null para o caller cair no duration-sync Gemini.
 */
async function captureAudioWithBudget(
  options: Parameters<typeof captureAudio>[0],
): Promise<CapturedAudio | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AUDIO_CAPTURE_TIMEOUT_MS)
  try {
    return await withTimeout(
      captureAudio({ ...options, signal: controller.signal }),
      AUDIO_CAPTURE_TIMEOUT_MS,
      'audio.capture',
    )
  } catch (err) {
    controller.abort()
    const message = err instanceof Error ? err.message : String(err)
    console.warn(
      `[AI-Sync] Download/preparo de áudio abortado (${AUDIO_CAPTURE_TIMEOUT_MS}ms):`,
      message,
    )
    return null
  } finally {
    clearTimeout(timer)
  }
}

function parseDuration(body: Record<string, unknown>): number | null {
  const raw =
    body.durationSeconds ?? body.durationSec ?? body.duration
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
  }
  return null
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timeout after ${ms}ms`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function isGeminiUnavailableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  const status =
    err && typeof err === 'object' && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN
  return (
    status === 503 ||
    status === 429 ||
    /503|UNAVAILABLE|high demand|RESOURCE_EXHAUSTED|429/i.test(message)
  )
}

/** Intro instrumental realista (8–22s) conforme duração/estilo. */
function resolveIntroSeconds(durationSec: number, lineCount: number): number {
  if (durationSec <= 90) return Math.min(12, Math.max(8, durationSec * 0.1))
  if (durationSec >= 240 || lineCount <= 16) {
    return Math.min(22, Math.max(14, durationSec * 0.12))
  }
  return Math.min(18, Math.max(10, durationSec * 0.11))
}

function resolveOutroLeadSeconds(durationSec: number): number {
  const lead = Math.min(
    LAST_LINE_OUTRO_MAX,
    Math.max(LAST_LINE_OUTRO_MIN, durationSec * 0.04),
  )
  return Math.min(lead, Math.max(HARD_CAP_TAIL_SEC + 1, durationSec * 0.08))
}

/**
 * Timestamps com intro/outro reais — fallback quando a IA falha.
 * NÃO distribui linearmente de 0:00 até o fim.
 */
export function buildProportionalSyncedLines(
  lines: string[],
  durationSeconds: number | null,
): AiSyncedLine[] {
  const cleaned = lines.map((line) => line.trim()).filter(Boolean)
  const n = cleaned.length
  if (n === 0) return []

  const dur =
    durationSeconds && durationSeconds > 0
      ? durationSeconds
      : Math.max(30, n * 3)
  const intro = resolveIntroSeconds(dur, n)
  const outroLead = resolveOutroLeadSeconds(dur)
  const hardCap = Math.max(intro + MIN_GAP_SEC, dur - HARD_CAP_TAIL_SEC)
  const end = Math.min(hardCap, Math.max(intro + (n - 1) * MIN_GAP_SEC, dur - outroLead))
  const start = Math.min(intro, end - (n - 1) * MIN_GAP_SEC)
  const span = Math.max(end - start, (n - 1) * MIN_GAP_SEC)

  const raw = cleaned.map((text, i) => {
    const time =
      n === 1
        ? start
        : Number((start + (span * i) / (n - 1)).toFixed(2))
    return { time, text }
  })
  return normalizeAiTimestamps(raw, dur)
}

/**
 * Normaliza timestamps da IA para /api/lyrics/ai-sync:
 * - segundos numéricos (se time > duration*2 → assume ms e divide por 1000)
 * - monotonia estrita: +0.15s mín. entre linhas
 * - nenhum time ultrapassa durationSeconds
 */
export function normalizeAiTimestamps(
  synced: AiSyncedLine[],
  durationSec: number | null,
): AiSyncedLine[] {
  if (synced.length === 0) return synced

  const dur =
    durationSec && durationSec > 0 ? durationSec : null
  const minGap = AI_SYNC_RESPONSE_MIN_GAP_SEC
  // Teto absoluto = durationSeconds (não duration−2)
  const hardCap = dur != null ? dur : null
  const preferredLast =
    dur != null
      ? Math.min(
          hardCap ?? dur,
          Math.max(
            resolveIntroSeconds(dur, synced.length) +
              (synced.length - 1) * minGap,
            dur - resolveOutroLeadSeconds(dur),
          ),
        )
      : null

  let prev = -minGap
  const next = synced.map((line, idx) => {
    const remaining = synced.length - idx - 1
    let time = Number(line.time)
    if (!Number.isFinite(time) || time < 0) time = prev + minGap

    // IA às vezes devolve milissegundos
    if (dur != null && time > dur * 2) {
      time = time / 1000
    }

    if (time <= prev + minGap) time = prev + minGap

    if (hardCap != null) {
      const maxAllowed = hardCap - remaining * minGap
      if (time > maxAllowed) time = Math.max(prev + minGap, maxAllowed)
      if (time > hardCap) time = hardCap
    }

    // Última linha: reserva outro instrumental (ainda ≤ durationSeconds)
    if (idx === synced.length - 1 && preferredLast != null) {
      time = Math.min(time, preferredLast)
      if (time <= prev + minGap) {
        time = Math.min(hardCap ?? preferredLast, prev + minGap)
      }
    }

    time = Number(time.toFixed(2))
    prev = time
    return { ...line, time }
  })

  return next
}

/** Espalha timestamps para cobrir a janela vocal (intro→outro) sem linear 0→fim. */
function stretchTimestampsToDuration(
  synced: AiSyncedLine[],
  durationSeconds: number | null,
): AiSyncedLine[] {
  if (synced.length === 0) return synced
  if (!durationSeconds || durationSeconds <= 0) {
    return normalizeAiTimestamps(synced, null)
  }

  const intro = resolveIntroSeconds(durationSeconds, synced.length)
  const end = Math.max(
    intro + (synced.length - 1) * MIN_GAP_SEC,
    durationSeconds - resolveOutroLeadSeconds(durationSeconds),
  )
  const hardCap = durationSeconds - HARD_CAP_TAIL_SEC
  const targetEnd = Math.min(end, hardCap)

  const times = synced.map((line) => line.time)
  const minT = Math.min(...times)
  const maxT = Math.max(...times)
  const span = Math.max(maxT - minT, 1e-3)

  const stretched = synced.map((line, i) => {
    const ratio = (line.time - minT) / span
    const time = intro + ratio * Math.max(targetEnd - intro, (synced.length - 1) * MIN_GAP_SEC)
    return { ...line, time: Number(time.toFixed(2)) }
  })

  // Garante última linha no alvo
  if (stretched.length > 0) {
    stretched[stretched.length - 1] = {
      ...stretched[stretched.length - 1],
      time: Number(targetEnd.toFixed(2)),
    }
  }

  return normalizeAiTimestamps(stretched, durationSeconds)
}

function isGeminiModelNotFoundError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  const status =
    err && typeof err === 'object' && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN
  return status === 404 || /\b404\b|NOT_FOUND|is not found/i.test(message)
}

/**
 * gemini-2.5-flash → gemini-3.5-flash-lite → gemini-2.5-pro.
 * 503/429: 1 retentativa rápida (600ms) no mesmo modelo, depois próximo.
 * 404 NOT_FOUND: pula imediatamente sem retentar.
 */
async function generateContentWithModelFallback(
  apiKey: string,
  params: {
    contents: unknown
    config?: unknown
  },
  label: string,
): Promise<{ text?: string | null }> {
  const models = GEMINI_MODEL_CHAIN
  const ai = new GoogleGenAI({ apiKey })
  let lastError: unknown = null

  for (let i = 0; i < models.length; i++) {
    const model = models[i]
    let retriedUnavailable = false

    for (;;) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: params.contents as never,
          config: params.config as never,
        })
        if (i > 0 || retriedUnavailable) {
          console.warn(
            `[AI-Sync] ${label} ok via model=${model}${
              retriedUnavailable ? ' (após retentativa)' : ''
            }`,
          )
        }
        return response
      } catch (err) {
        lastError = err
        const message = err instanceof Error ? err.message : String(err)
        console.warn(`[AI-Sync] ${label} model=${model} failed:`, message)

        const hasNext = i < models.length - 1

        // 404: modelo inexistente — pula imediatamente sem retentar
        if (isGeminiModelNotFoundError(err)) {
          if (!hasNext) throw err
          console.warn(
            `[AI-Sync] ${label} 404 NOT_FOUND → pulando para ${models[i + 1]}`,
          )
          break
        }

        const unavailable = isGeminiUnavailableError(err)
        if (unavailable && !retriedUnavailable) {
          retriedUnavailable = true
          console.warn(
            `[AI-Sync] ${label} 503/429 → retentando ${model} em ${GEMINI_RETRY_DELAY_MS}ms`,
          )
          await new Promise((resolve) =>
            setTimeout(resolve, GEMINI_RETRY_DELAY_MS),
          )
          continue
        }

        // Após 1 retentativa (ou erro não-retryável de carga): próximo modelo
        if (unavailable && hasNext) {
          console.warn(`[AI-Sync] ${label} → tentando ${models[i + 1]}`)
          break
        }

        throw err
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`${label} falhou em todos os modelos`)
}

/** Detecta saltos absurdos ou amontoamento no final (causa do “freeze” no meio). */
function hasTimestampAnomalies(
  synced: AiSyncedLine[],
  durationSec: number | null,
): boolean {
  if (synced.length < 2) return false

  for (let i = 1; i < synced.length; i++) {
    const jump = synced[i].time - synced[i - 1].time
    if (jump > MAX_LINE_JUMP_SEC) return true
    if (jump < AI_SYNC_RESPONSE_MIN_GAP_SEC - 1e-6) return true
  }

  if (durationSec && durationSec > 0) {
    const hardCap = Math.max(0, durationSec - HARD_CAP_TAIL_SEC)
    if (synced.some((line) => line.time > hardCap + 1e-6)) return true

    const tailStart = Math.max(0, durationSec - TAIL_WINDOW_SEC)
    const inTail = synced.filter((line) => line.time >= tailStart).length
    if (inTail / synced.length > MAX_TAIL_CRAM_RATIO) return true
  }

  return false
}

/**
 * Força ordem estritamente crescente (t[i] > t[i-1] + 0.6) e teto duration−2.
 * Não faz stretch global — evita jogar versos para o fim da faixa.
 */
function enforceMonotonicTimestamps(
  synced: AiSyncedLine[],
  durationSec: number | null,
): AiSyncedLine[] {
  return normalizeAiTimestamps(synced, durationSec)
}

/**
 * Interpola trechos com salto > 35s entre âncoras vizinhas válidas.
 * Nunca cai em proportional-fallback — força monotonia + teto de duração.
 */
function sanitizeSyncedTimestamps(
  synced: AiSyncedLine[],
  durationSec: number | null,
): AiSyncedLine[] {
  if (synced.length === 0) return synced

  let next = enforceMonotonicTimestamps(synced, durationSec)

  if (!hasTimestampAnomalies(next, durationSec)) return next

  console.warn(
    '[AI-Sync] Timestamps anômalos detectados — interpolando trechos inválidos',
  )

  const times = next.map((line) => line.time)
  for (let i = 1; i < times.length; i++) {
    const jump = times[i] - times[i - 1]
    if (jump <= MAX_LINE_JUMP_SEC) continue

    // Procura a próxima âncora “estável” (salto seguinte ok ou fim)
    let j = i
    while (
      j + 1 < times.length &&
      times[j + 1] - times[j] > MAX_LINE_JUMP_SEC
    ) {
      j++
    }

    const left = times[i - 1]
    const rightIdx = Math.min(j + 1, times.length - 1)
    const right = times[rightIdx]
    const span = rightIdx - (i - 1)
    if (span <= 0) continue

    // Se o lado direito também é absurdo em relação à duração, abandona
    if (
      durationSec &&
      durationSec > 0 &&
      (right - left > durationSec * 0.6 ||
        right > durationSec - HARD_CAP_TAIL_SEC)
    ) {
      continue
    }

    for (let k = i; k < rightIdx; k++) {
      times[k] = left + ((right - left) * (k - (i - 1))) / span
    }
    i = rightIdx
  }

  next = enforceMonotonicTimestamps(
    next.map((line, idx) => ({ ...line, time: times[idx] })),
    durationSec,
  )

  if (hasTimestampAnomalies(next, durationSec)) {
    console.warn(
      '[AI-Sync] Timestamps ainda distorcidos — monotonia forçada (sem proportional-fallback)',
    )
  }
  return next
}

/**
 * Valida alignments JSON do Gemini:
 * - mesma quantidade de linhas (índices 0…n-1)
 * - timestamps estritamente crescentes
 * - nenhum startTime ultrapassa durationSeconds
 */
function validateAlignmentTimestamps(
  alignments: Array<{ index?: unknown; startTime?: unknown }>,
  lineCount: number,
  durationSeconds: number | null,
): { ok: true; times: number[] } | { ok: false; reason: string } {
  if (!Array.isArray(alignments) || alignments.length === 0) {
    return { ok: false, reason: 'alignments vazio' }
  }

  const byIndex = new Map<number, number>()
  for (const row of alignments) {
    const index = Number(row?.index)
    const startTime = Number(row?.startTime)
    if (!Number.isInteger(index) || index < 0 || index >= lineCount) continue
    if (!Number.isFinite(startTime) || startTime < 0) continue
    byIndex.set(index, Number(startTime.toFixed(2)))
  }

  if (byIndex.size < lineCount) {
    return {
      ok: false,
      reason: `cobertura incompleta (${byIndex.size}/${lineCount})`,
    }
  }

  const times: number[] = []
  for (let i = 0; i < lineCount; i++) {
    const t = byIndex.get(i)
    if (t == null) {
      return { ok: false, reason: `índice ausente: ${i}` }
    }
    if (
      durationSeconds != null &&
      durationSeconds > 0 &&
      t > durationSeconds + 1e-6
    ) {
      return {
        ok: false,
        reason: `startTime[${i}]=${t} > durationSeconds=${durationSeconds}`,
      }
    }
    if (i > 0 && !(t > times[i - 1])) {
      return {
        ok: false,
        reason: `não-crescente em ${i}: ${t} ≤ ${times[i - 1]}`,
      }
    }
    times.push(t)
  }

  return { ok: true, times }
}

/** Confirma syncedLines com timestamps estritamente crescentes e ≤ duration. */
function isValidSyncedTimestamps(
  synced: AiSyncedLine[],
  expectedLineCount: number,
  durationSeconds: number | null,
): boolean {
  if (synced.length !== expectedLineCount) return false
  for (let i = 0; i < synced.length; i++) {
    const t = synced[i]?.time
    if (!Number.isFinite(t) || t < 0) return false
    if (
      durationSeconds != null &&
      durationSeconds > 0 &&
      t > durationSeconds + 1e-6
    ) {
      return false
    }
    if (i > 0 && !(t > synced[i - 1].time)) return false
  }
  return true
}

/**
 * Reconstrói syncedLines 1-para-1 com o texto original.
 * Interpola índices ausentes, valida anomalias e evita stretch agressivo.
 */
function rebuildSyncedLines(
  inputLines: string[],
  alignments: Array<{ index?: unknown; startTime?: unknown }>,
  durationSec: number | null,
): AiSyncedLine[] | null {
  if (inputLines.length === 0) return null

  const byIndex = new Map<number, number>()
  for (const row of alignments) {
    const index = Number(row?.index)
    const startTime = Number(row?.startTime)
    if (!Number.isInteger(index) || index < 0 || index >= inputLines.length) {
      continue
    }
    if (!Number.isFinite(startTime) || startTime < 0) continue
    byIndex.set(index, startTime)
  }

  if (byIndex.size === 0) return null

  const times: Array<number | null> = inputLines.map((_, i) =>
    byIndex.has(i) ? byIndex.get(i)! : null,
  )

  // Interpolação linear entre âncoras conhecidas
  let i = 0
  while (i < times.length) {
    if (times[i] != null) {
      i++
      continue
    }
    let j = i
    while (j < times.length && times[j] == null) j++
    const left = i > 0 ? times[i - 1] : null
    const right = j < times.length ? times[j] : null
    const gap = j - i + 1

    for (let k = i; k < j; k++) {
      if (left != null && right != null) {
        const t = left + ((right - left) * (k - i + 1)) / gap
        times[k] = t
      } else if (left != null) {
        times[k] = left + (k - i + 1) * 1.8
      } else if (right != null) {
        times[k] = Math.max(0, right - (j - k) * 1.8)
      } else {
        times[k] = k * 2
      }
    }
    i = j
  }

  const synced: AiSyncedLine[] = inputLines.map((text, idx) => ({
    time: Number(times[idx] ?? 0),
    text,
  }))

  return sanitizeSyncedTimestamps(synced, durationSec)
}

/** Infere gênero/idioma a partir de título, artista e texto das linhas. */
function inferGenreAndLanguage(
  title: string,
  artist: string,
  lines: string[],
): string {
  const blob = `${title} ${artist} ${lines.slice(0, 12).join(' ')}`
  const hasKana = /[\u3040-\u30ff]/.test(blob)
  const hasCJK = /[\u4e00-\u9fff]/.test(blob)
  const hasHangul = /[\uac00-\ud7af]/.test(blob)
  const lower = blob.toLowerCase()

  if (
    /vtuber|hololive|nijisanji|phase connect|vspo|virtua|remilia|bandxz/i.test(
      blob,
    )
  ) {
    return hasKana || hasCJK ? 'J-Pop / Anime / VTuber' : 'VTuber / Online pop'
  }
  if (hasKana || /anime|j-?pop|vocaloid|utsuro|yorushika/i.test(lower)) {
    return 'J-Pop / Anime'
  }
  if (hasHangul || /k-?pop|kpop/i.test(lower)) return 'K-Pop'
  if (hasCJK) return 'C-Pop / Mandopop'
  if (/trap|drill|808|phonk/i.test(lower)) return 'Trap / Hip-Hop'
  if (/edm|techno|house|trance|dnb|drum\s*&?\s*bass|electronic/i.test(lower)) {
    return 'Eletrônica'
  }
  if (/rock|metal|punk|indie/i.test(lower)) return 'Rock / Indie'
  if (/r&b|rnb|soul/i.test(lower)) return 'R&B'
  return 'Pop / Geral'
}

type LyricStanza = {
  start: number
  end: number
  kind: 'refrão' | 'verso'
  words: number
  suggestedStart: number
}

const STANZA_GAP_SEC = 2.5
const MAX_STANZA_LINES = 8
const VERSE_SPLIT_LINES = 4

function normalizeLyricLine(line: string): string {
  return line
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function lineWordWeight(line: string): number {
  return Math.max(2, line.split(/\s+/).filter(Boolean).length)
}

/**
 * Estrofes inferidas da letra plana: linhas repetidas = refrão; blocos longos
 * de verso quebrados a cada 4 linhas. Início sugerido proporcional às palavras
 * dentro da janela cantada (intro → fim − outro), com pausas entre estrofes.
 */
function buildStanzaCadence(
  lines: string[],
  durationSeconds: number,
): LyricStanza[] {
  const counts = new Map<string, number>()
  const normalized = lines.map(normalizeLyricLine)
  for (const key of normalized) {
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const isChorus = normalized.map((key) => Boolean(key) && (counts.get(key) ?? 0) >= 2)

  const stanzas: Omit<LyricStanza, 'suggestedStart'>[] = []
  let runStart = 0
  for (let i = 1; i <= lines.length; i++) {
    if (i < lines.length && isChorus[i] === isChorus[runStart]) continue
    const kind = isChorus[runStart] ? 'refrão' : 'verso'
    const size = i - runStart
    const chunk = kind === 'verso' && size > MAX_STANZA_LINES ? VERSE_SPLIT_LINES : size
    for (let s = runStart; s < i; s += chunk) {
      const end = Math.min(i, s + chunk) - 1
      let words = 0
      for (let k = s; k <= end; k++) words += lineWordWeight(lines[k] ?? '')
      stanzas.push({ start: s, end, kind, words })
    }
    runStart = i
  }

  const intro = resolveIntroSeconds(durationSeconds, lines.length)
  const vocalEnd = durationSeconds - resolveOutroLeadSeconds(durationSeconds)
  const gaps = Math.max(0, stanzas.length - 1) * STANZA_GAP_SEC
  const singable = Math.max(lines.length * MIN_GAP_SEC, vocalEnd - intro - gaps)
  const totalWords = stanzas.reduce((sum, s) => sum + s.words, 0) || 1

  let cursor = intro
  return stanzas.map((stanza) => {
    const suggestedStart = cursor
    cursor += (stanza.words / totalWords) * singable + STANZA_GAP_SEC
    return { ...stanza, suggestedStart }
  })
}

function formatStanzaCadence(stanzas: LyricStanza[]): string {
  return stanzas
    .map(
      (s, i) =>
        `- Estrofe ${i + 1} [${s.kind}] linhas ${s.start}–${s.end} (${s.words} palavras) → início ~${s.suggestedStart.toFixed(1)}s`,
    )
    .join('\n')
}

function buildDurationSyncPrompt(options: {
  title: string
  artist: string
  lines: string[]
  durationSeconds: number
  genreHint: string
}): string {
  const { title, artist, lines, durationSeconds, genreHint } = options
  const numbered = lines.map((line, i) => `${i}: ${line}`).join('\n')
  const introMin = 8
  const introMax = 22
  const introHint = resolveIntroSeconds(durationSeconds, lines.length)
  const outroHint = resolveOutroLeadSeconds(durationSeconds)
  const lastCap = Math.max(0, durationSeconds - HARD_CAP_TAIL_SEC)
  const cadence = formatStanzaCadence(buildStanzaCadence(lines, durationSeconds))

  return `Você é um sincronizador de letras LRC profissional (NÃO distribua linearmente de 0:00 ao fim).

DADOS OBRIGATÓRIOS:
- durationSeconds (exato): ${durationSeconds}
- gênero/idioma inferido: ${genreHint}
- totalLines: ${lines.length}
- Faixa: "${title}" — ${artist}

ESTRUTURA TEMPORAL OBRIGATÓRIA:
1. Reserve uma INTRODUÇÃO INSTRUMENTAL realista de ${introMin}s a ${introMax}s (sugestão para este estilo/duração: ~${introHint.toFixed(1)}s) ANTES da primeira linha cantada.
2. Inclua PAUSAS INSTRUMENTAIS entre estrofes/refrões (1.5–4s) — não cole verso atrás de verso.
3. A ÚLTIMA linha cantada deve terminar cerca de ${LAST_LINE_OUTRO_MIN}s a ${LAST_LINE_OUTRO_MAX}s antes do fim (alvo ~${(durationSeconds - outroHint).toFixed(1)}s), deixando outro instrumental.
4. Timestamps estritamente crescentes: startTime[i] > startTime[i-1] + ${MIN_GAP_SEC}.
5. Nenhum startTime pode ultrapassar durationSeconds - ${HARD_CAP_TAIL_SEC} (= ${lastCap.toFixed(1)}s).

NÃO faça distribuição uniforme 0→${durationSeconds}. Siga intro → versos → refrões → ponte → refrão final → outro.
Preserve TODAS as ${lines.length} linhas (índices 0…${lines.length - 1}). Não invente nem omita texto.

CADÊNCIA DAS ESTROFES (âncoras calculadas pela duração exata e pelo nº de palavras):
${cadence}
- Use essas âncoras como ponto de partida (±4s): dentro de cada estrofe, o tempo de cada linha é proporcional ao nº de palavras.
- Refrões repetidos têm a mesma duração interna em todas as ocorrências.

Versos:
${numbered}

Responda apenas JSON: { "alignments": [{ "index": number, "startTime": number }] }`
}

function buildAlignmentPrompt(
  title: string,
  artist: string,
  lines: string[],
  durationSeconds: number | null,
  retry = false,
) {
  const numbered = lines.map((line, i) => `${i}: ${line}`).join('\n')
  const genreHint = inferGenreAndLanguage(title, artist, lines)
  const durationExact =
    durationSeconds && durationSeconds > 0 ? durationSeconds : null
  const durationLabel = durationExact
    ? `${durationExact.toFixed(2)}s (${Math.floor(durationExact / 60)}:${String(
        Math.round(durationExact % 60),
      ).padStart(2, '0')})`
    : 'desconhecida'
  const introHint = durationExact
    ? resolveIntroSeconds(durationExact, lines.length)
    : 12
  const outroHint = durationExact
    ? resolveOutroLeadSeconds(durationExact)
    : 8
  const lastCap = durationExact
    ? Math.max(0, durationExact - HARD_CAP_TAIL_SEC)
    : null

  const retryBlock = retry
    ? `
RETRY OBRIGATÓRIO — a resposta anterior veio INCOMPLETA ou com timestamps inválidos.
Você DEVE retornar alignments com TODOS os índices de 0 até ${lines.length - 1},
timestamps estritamente crescentes e nenhum startTime > durationSeconds.
`
    : ''

  return `Você recebeu o áudio REAL (mono) desta faixa. Sua única tarefa é ouvir a entrada VOCAL e marcar o timestamp EXATO da primeira sílaba cantada de CADA verso.
${retryBlock}
DADOS OBRIGATÓRIOS:
- Faixa: "${title}" — ${artist}
- durationSeconds (exato): ${durationExact ?? 'null'} (${durationLabel})
- gênero/idioma inferido: ${genreHint}
- totalLines: ${lines.length} (preserve RIGOROSAMENTE esta quantidade e ordem)

ÂNCORA NA ENTRADA VOCAL REAL (obrigatório):
1. Identifique INTRODUÇÕES INSTRUMENTAIS (sem voz) — a 1ª linha NÃO começa em 0.00s se houver intro.
2. Identifique QUEBRAS DE BATIDA / DROPS — linhas após um drop entram no onset vocal pós-drop, não no beat instrumental.
3. Identifique ENCERRAMENTOS / OUTROS instrumentais — a última linha cantada termina antes do fade/outro (~${LAST_LINE_OUTRO_MIN}–${LAST_LINE_OUTRO_MAX}s antes do fim; alvo ~${
    durationExact ? (durationExact - outroHint).toFixed(2) : 'fim−8'
  }s).
4. Para CADA índice, startTime = segundo EXATO (2 casas decimais) da PRIMEIRA SÍLABA CANTADA daquela linha (equivalente LRC [mm:ss.xx]).
   Ex.: voz entra em 0:12.40 → startTime 12.40

ESTRUTURA TEMPORAL REAL (NÃO linear 0→fim):
intro instrumental (~${introHint.toFixed(1)}s típico) → versos → refrões → pausas/drops → ponte → refrão final → outro.

REGRAS DE TIMING:
1. startTime estritamente crescentes: t[i] > t[i-1] + ${MIN_GAP_SEC}.
2. Nenhum startTime pode ultrapassar durationSeconds${
    durationExact != null ? ` (= ${durationExact.toFixed(2)}s)` : ''
  }; preferencialmente ≤ durationSeconds - ${HARD_CAP_TAIL_SEC}${
    lastCap != null ? ` (= ${lastCap.toFixed(2)}s)` : ''
  }.
3. Pausas instrumentais entre estrofes quando o áudio só tem beat/silêncio.

REGRAS — LETRA INTEGRAL:
1. Retorne EXATAMENTE ${lines.length} itens em alignments (índices 0…${lines.length - 1}), na mesma ordem recebida.
2. Nunca invente, funda, resuma ou omita linhas.
3. Ignore só trechos instrumentais sem voz; NÃO ignore linhas listadas.

COMPATIBILIDADE áudio↔letra:
matchesAudio: true só se a letra corresponder ao áudio; false se for outra música/tradução intercalada.

Versos numerados (NÃO OMITA NENHUM):
${numbered}

Responda apenas JSON: { "matchesAudio": boolean, "alignments": [{ "index": number, "startTime": number }] }
O array alignments deve ter ${lines.length} itens. startTime em segundos com 2 casas decimais.`
}

type GeminiParseResult = {
  matchesAudio?: boolean
  alignments?: Array<{ index?: unknown; startTime?: unknown }>
}

async function callGeminiAlignment(options: {
  apiKey: string
  audio: { base64: string; mimeType: string }
  title: string
  artist: string
  lines: string[]
  durationSeconds: number | null
  retry: boolean
}): Promise<GeminiParseResult | null> {
  const response = await generateContentWithModelFallback(
    options.apiKey,
    {
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: options.audio.base64,
                mimeType: options.audio.mimeType,
              },
            },
            {
              text: buildAlignmentPrompt(
                options.title,
                options.artist,
                options.lines,
                options.durationSeconds,
                options.retry,
              ),
            },
          ],
        },
      ],
      config: {
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            matchesAudio: { type: Type.BOOLEAN },
            alignments: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  index: { type: Type.NUMBER },
                  startTime: { type: Type.NUMBER },
                },
                required: ['index', 'startTime'],
              },
            },
          },
          required: ['matchesAudio', 'alignments'],
        },
      },
    },
    'gemini.align',
  )

  const rawText = response.text?.trim()
  if (!rawText) return null

  try {
    return JSON.parse(rawText) as GeminiParseResult
  } catch {
    console.warn('[AI-Sync] JSON inválido do Gemini')
    return null
  }
}

export type GeminiSyncResult =
  | {
      ok: true
      syncedLines: AiSyncedLine[]
      source: 'gemini' | 'gemini-cached'
      durationSeconds: number | null
    }
  | {
      ok: false
      reason: string
      matchesAudio?: false
    }

/**
 * Alinha letra plain → timestamps via Gemini 2.5 Flash (maxOutputTokens: 8192).
 * POST /api/lyrics/ai-sync: tenta áudio real (quality=ai, ≤15s); se falhar →
 * sync rápido Gemini por durationSeconds (~3s). Cache por trackId.
 */
function resolveGeminiKey(): string {
  const key = (
    process.env.GEMINI_API_KEY ||
    process.env.VITE_GEMINI_API_KEY ||
    ''
  ).trim()
  if (!key || /COLE_SUA_CHAVE|sua_chave_aqui|your[_-]?key/i.test(key)) {
    return ''
  }
  return key
}

export async function trySyncPlainLyricsWithGemini(input: {
  title: string
  artist: string
  lines: string[]
  durationSeconds?: number | null
  audioUrl?: string
  streamUrl?: string
  /** videoId já resolvido no player — evita sync em outro upload/intro. */
  videoId?: string
  trackId?: string
  /** Permalink SoundCloud já resolvido (evita scsearch1). */
  soundcloudUrl?: string
  force?: boolean
  /**
   * true (POST /api/lyrics/ai-sync): tenta áudio real primeiro
   * (streamUrl/videoId → mono ffmpeg → Gemini); se falhar → duration-sync.
   */
  requireAudio?: boolean
}): Promise<GeminiSyncResult> {
  const apiKey = resolveGeminiKey()
  if (!apiKey) {
    return { ok: false, reason: 'GEMINI_API_KEY / VITE_GEMINI_API_KEY ausente' }
  }

  const title = input.title.trim()
  const artist = input.artist.trim()
  const lines = input.lines.map((l) => l.trim()).filter(Boolean)
  const durationSeconds =
    input.durationSeconds != null && input.durationSeconds > 0
      ? input.durationSeconds
      : null
  const requireAudio = input.requireAudio === true
  const trackId = input.trackId?.trim() || undefined
  const videoId = input.videoId?.trim() || undefined
  const streamUrl = input.streamUrl?.trim() || undefined
  const soundcloudUrl = input.soundcloudUrl?.trim() || undefined

  if (!title || !artist || lines.length === 0) {
    return {
      ok: false,
      reason: 'Parâmetros title, artist e lines são obrigatórios',
    }
  }

  console.debug('[Azuri Lyrics]', 'gemini.sync', 'start', {
    title,
    artist,
    lines: lines.length,
    durationSeconds,
    requireAudio,
    trackId: trackId ?? null,
    videoId: videoId ?? null,
    hasAudioUrl: Boolean(input.audioUrl?.trim()),
    hasStreamUrl: Boolean(streamUrl),
    hasSoundcloudUrl: Boolean(soundcloudUrl),
  })

  if (!input.force) {
    const cached = readCachedLines(
      artist,
      title,
      lines.length,
      durationSeconds,
      requireAudio,
      trackId,
      videoId,
    )
    if (cached) {
      console.debug('[Azuri Lyrics]', 'gemini.sync', 'cache-hit', {
        lines: cached.length,
        trackId: trackId ?? null,
        videoId: videoId ?? null,
      })
      return {
        ok: true,
        syncedLines: cached,
        source: 'gemini-cached',
        durationSeconds,
      }
    }
  }

  const resolvedAudioUrl =
    resolveAudioFetchUrl(streamUrl ?? '') ||
    resolveAudioFetchUrl(input.audioUrl ?? '')

  // Sem exigir áudio e sem fonte → sync rápido por duração
  if (!requireAudio && !resolvedAudioUrl && !videoId) {
    console.warn(
      '[AI-Sync] sem stream/videoId — sync rápido por durationSeconds',
    )
    return trySyncPlainLyricsByDuration({
      apiKey,
      title,
      artist,
      lines,
      durationSeconds,
      trackId,
      videoId,
    })
  }

  // Load shedding: fila yt-dlp/ffmpeg cheia → sync leve por duração (sem áudio)
  if (isHeavyTaskOverloaded()) {
    console.warn(
      '[AI-Sync] load-shed: fila pesada cheia — sync por durationSeconds (sem áudio)',
    )
    return trySyncPlainLyricsByDuration({
      apiKey,
      title,
      artist,
      lines,
      durationSeconds,
      trackId,
      videoId,
    })
  }

  // Orçamento: yt-dlp→arquivo→ffmpeg sob o semáforo global (sem reentrar via /api/stream)
  let audio: CapturedAudio | null = null
  try {
    audio = await runHeavyTask(() =>
      captureAudioWithBudget({
        audioUrl: input.audioUrl ?? '',
        streamUrl,
        title,
        artist,
        trackId,
        videoId,
        soundcloudUrl,
        // false: evita nest no semáforo (pipe de /api/stream)
        allowInternalStream: false,
      }),
    )
  } catch (error) {
    if (error instanceof HeavyTaskOverloadedError) {
      console.warn(
        '[AI-Sync] load-shed: slot pesado indisponível — sync por durationSeconds',
      )
      return trySyncPlainLyricsByDuration({
        apiKey,
        title,
        artist,
        lines,
        durationSeconds,
        trackId,
        videoId,
      })
    }
    throw error
  }

  if (!audio) {
    console.warn(
      '[Azuri Lyrics]',
      'gemini.sync',
      'audio-capture-failed→duration-sync',
    )
    return trySyncPlainLyricsByDuration({
      apiKey,
      title,
      artist,
      lines,
      durationSeconds,
      trackId,
      videoId,
    })
  }

  console.log(
    `[AI-Sync] Áudio capturado (${audio.bytes} bytes, ${audio.mimeType}) — enviando ao Gemini (inlineData)…`,
  )

  const alignTimeoutMs = requireAudio
    ? GEMINI_AUDIO_SYNC_TIMEOUT_MS
    : GEMINI_SYNC_TIMEOUT_MS

  try {
    let parsed: GeminiParseResult | null = null
    let syncedLines: AiSyncedLine[] | null = null

    for (let attempt = 0; attempt < MAX_GEMINI_ATTEMPTS; attempt++) {
      const isRetry = attempt > 0
      parsed = await withTimeout(
        callGeminiAlignment({
          apiKey,
          audio,
          title,
          artist,
          lines,
          durationSeconds,
          retry: isRetry,
        }),
        alignTimeoutMs,
        'gemini.align',
      )
      if (!parsed) continue
      if (parsed.matchesAudio === false) {
        console.warn('[Azuri Lyrics]', 'gemini.sync', 'mismatch')
        return {
          ok: false,
          matchesAudio: false,
          reason: 'A letra encontrada não corresponde ao áudio da faixa.',
        }
      }

      const validation = validateAlignmentTimestamps(
        parsed.alignments ?? [],
        lines.length,
        durationSeconds,
      )
      if (!validation.ok) {
        console.warn(
          '[Azuri Lyrics]',
          'gemini.sync',
          'invalid-json',
          validation.reason,
        )
        continue
      }

      const rebuilt = rebuildSyncedLines(
        lines,
        parsed.alignments ?? [],
        durationSeconds,
      )
      if (!rebuilt || rebuilt.length !== lines.length) continue

      const normalized = normalizeAiTimestamps(rebuilt, durationSeconds)
      if (
        !isValidSyncedTimestamps(normalized, lines.length, durationSeconds)
      ) {
        console.warn(
          '[Azuri Lyrics]',
          'gemini.sync',
          'invalid-after-normalize',
        )
        continue
      }

      syncedLines = normalized
      break
    }

    if (!syncedLines) {
      console.warn('[Azuri Lyrics]', 'gemini.sync', 'empty→duration-sync')
      return trySyncPlainLyricsByDuration({
        apiKey,
        title,
        artist,
        lines,
        durationSeconds,
        trackId,
        videoId,
      })
    }

    // Cache persistente (disco + memória) por trackId e videoId
    writeCachedLines(
      artist,
      title,
      syncedLines,
      durationSeconds,
      lines.length,
      true,
      trackId,
      videoId,
    )
    console.debug('[Azuri Lyrics]', 'gemini.sync', 'hit', {
      lines: syncedLines.length,
      last: syncedLines.at(-1)?.time,
      durationSeconds,
      audioSynced: true,
      trackId: trackId ?? null,
      videoId: videoId ?? null,
    })

    return {
      ok: true,
      syncedLines,
      source: 'gemini',
      durationSeconds,
    }
  } catch (err) {
    console.warn('[Azuri Lyrics]', 'gemini.sync', 'error→duration-sync', err)
    return trySyncPlainLyricsByDuration({
      apiKey,
      title,
      artist,
      lines,
      durationSeconds,
      trackId,
      videoId,
    })
  }
}

/** Sync texto→timestamps via Gemini sem áudio (âncora = durationSeconds, ~3s). */
async function trySyncPlainLyricsByDuration(input: {
  apiKey: string
  title: string
  artist: string
  lines: string[]
  durationSeconds: number | null
  trackId?: string
  videoId?: string
}): Promise<GeminiSyncResult> {
  const { apiKey, title, artist, lines, durationSeconds, trackId, videoId } =
    input
  if (!durationSeconds || durationSeconds <= 0) {
    return {
      ok: false,
      reason: 'durationSeconds ausente — sem proportional-fallback',
    }
  }

  console.debug('[Azuri Lyrics]', 'gemini.duration-sync', 'start', {
    title,
    artist,
    lines: lines.length,
    durationSeconds,
    trackId: trackId ?? null,
    videoId: videoId ?? null,
  })

  try {
    const genreHint = inferGenreAndLanguage(title, artist, lines)
    const response = await withTimeout(
      generateContentWithModelFallback(
        apiKey,
        {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: buildDurationSyncPrompt({
                    title,
                    artist,
                    lines,
                    durationSeconds,
                    genreHint,
                  }),
                },
              ],
            },
          ],
          config: {
            maxOutputTokens: 8192,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                alignments: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      index: { type: Type.NUMBER },
                      startTime: { type: Type.NUMBER },
                    },
                    required: ['index', 'startTime'],
                  },
                },
              },
              required: ['alignments'],
            },
          },
        },
        'gemini.duration-sync',
      ),
      GEMINI_SYNC_TIMEOUT_MS,
      'gemini.duration-sync',
    )

    const rawText = response.text?.trim()
    if (!rawText) {
      return {
        ok: false,
        reason: 'duration-sync vazio — sem proportional-fallback',
      }
    }

    const parsed = JSON.parse(rawText) as GeminiParseResult
    const validation = validateAlignmentTimestamps(
      parsed.alignments ?? [],
      lines.length,
      durationSeconds,
    )
    if (!validation.ok) {
      console.warn(
        '[Azuri Lyrics]',
        'gemini.duration-sync',
        'invalid-json',
        validation.reason,
      )
      // Aceita cobertura parcial: rebuild interpola; valida resultado final
    }

    const rebuilt = rebuildSyncedLines(
      lines,
      parsed.alignments ?? [],
      durationSeconds,
    )
    if (!rebuilt || rebuilt.length !== lines.length) {
      return {
        ok: false,
        reason: 'Alignments incompletos no duration-sync — sem proportional-fallback',
      }
    }
    const syncedLines = normalizeAiTimestamps(rebuilt, durationSeconds)
    if (!isValidSyncedTimestamps(syncedLines, lines.length, durationSeconds)) {
      return {
        ok: false,
        reason: 'Timestamps inválidos no duration-sync — sem proportional-fallback',
      }
    }

    writeCachedLines(
      artist,
      title,
      syncedLines,
      durationSeconds,
      lines.length,
      false,
      trackId,
      videoId,
    )
    console.debug('[Azuri Lyrics]', 'gemini.duration-sync', 'hit', {
      lines: syncedLines.length,
      last: syncedLines.at(-1)?.time,
      trackId: trackId ?? null,
      videoId: videoId ?? null,
    })

    return {
      ok: true,
      syncedLines,
      source: 'gemini',
      durationSeconds,
    }
  } catch (err) {
    console.warn('[Azuri Lyrics]', 'gemini.duration-sync', err)
    return {
      ok: false,
      reason:
        err instanceof Error
          ? err.message
          : 'duration-sync falhou — sem proportional-fallback',
    }
  }
}

export type GeminiReconstructResult =
  | {
      ok: true
      syncedLyrics: string
      plainLyrics: string
      source: 'gemini'
    }
  | {
      ok: false
      reason: string
      /** Gemini confirmou que não conhece a letra. */
      unknown: boolean
    }

/**
 * Fallback final: Gemini localiza/reconstrói a letra oficial (se conhecida)
 * já com timestamps aproximados ancorados em durationSeconds.
 * Só reporta unknown quando o modelo confirma que não conhece a faixa.
 */
export async function tryReconstructKnownLyricsWithGemini(input: {
  title: string
  artist: string
  durationSeconds?: number | null
  /** Título original (ex.: CORE//UNBREAKABLE) — ajuda o modelo a reconhecer a faixa. */
  originalTitle?: string
}): Promise<GeminiReconstructResult> {
  const apiKey = resolveGeminiKey()
  if (!apiKey) {
    return {
      ok: false,
      reason: 'GEMINI_API_KEY / VITE_GEMINI_API_KEY ausente',
      unknown: false,
    }
  }

  const title = input.title.trim()
  const originalTitle = (input.originalTitle || title).trim()
  const artist = input.artist.trim()
  const durationSeconds =
    input.durationSeconds != null && input.durationSeconds > 0
      ? input.durationSeconds
      : null

  if (!title || !artist) {
    return {
      ok: false,
      reason: 'title/artist obrigatórios',
      unknown: false,
    }
  }

  console.log('[Azuri Server Lyrics]', 'gemini.reconstruct', 'start', {
    title,
    originalTitle,
    artist,
    durationSeconds,
    keyChars: apiKey.length,
  })

  const durationLabel =
    durationSeconds && durationSeconds > 0
      ? `${Math.round(durationSeconds)}s`
      : 'desconhecida (~3–4 min se omitir)'

  try {
    const prompt = `Você recupera APENAS a letra oficial EXATA da faixa pedida (artista + título juntos).

Faixa solicitada (obrigatório casar os dois):
- Título original: "${originalTitle}"
- Título normalizado: "${title}"
- Artista EXATO: "${artist}"
- Duração alvo (durationSeconds): ${durationLabel}

LRCLIB e Genius falharam. Sua tarefa:
1. Se você tem CERTEZA da letra oficial desta faixa DESTE artista específico, devolva found: true com a letra COMPLETA e timestamps aproximados (time em segundos) cobrindo a duração.
2. Se NÃO conhece com certeza a letra exata dessa combinação artista+título — inclusive faixas independentes/SoundCloud sem letra publicada — devolva EXATAMENTE: { "found": false }

REGRAS ABSOLUTAS:
- NUNCA invente versos, preencha lacunas ou "adivinhe" a letra.
- NUNCA use a letra de outra música com título igual/parecido (homônimo). Ex.: se pedirem "Again" de remilia bandxz, NÃO devolva "Again" de Fly By Midnight (nem de Aaliyah, etc.).
- NUNCA misture traduções, covers, remixes ou versões de outro artista.
- Se houver qualquer dúvida sobre artista ou título → found: false.
- Se found: true: inclua refrões repetidos, ponte e outro; timestamps crescentes; último verso perto do fim (~90% da duração); maxOutputTokens alto — não truncar.

Responda apenas JSON:
{ "found": false }
ou
{ "found": true, "lines": [{ "time": number, "text": string }] }`

    let rawText = ''
    try {
      const response = await generateContentWithModelFallback(
        apiKey,
        {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            maxOutputTokens: 8192,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                found: { type: Type.BOOLEAN },
                lines: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      time: { type: Type.NUMBER },
                      text: { type: Type.STRING },
                    },
                    required: ['time', 'text'],
                  },
                },
              },
              required: ['found'],
            },
          },
        },
        'gemini.reconstruct',
      )
      rawText = response.text?.trim() || ''
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.warn('[Azuri Lyrics]', 'gemini.reconstruct', message)
      return {
        ok: false,
        reason: message,
        unknown: false,
      }
    }

    if (!rawText) {
      return {
        ok: false,
        reason: 'Resposta vazia do Gemini',
        unknown: false,
      }
    }

    const parsed = JSON.parse(rawText) as {
      found?: boolean
      known?: boolean
      lines?: Array<{ time?: unknown; text?: unknown }>
    }

    const found =
      parsed.found === true || (parsed.found == null && parsed.known === true)
    if (!found) {
      console.debug('[Azuri Lyrics]', 'gemini.reconstruct', 'found:false')
      return {
        ok: false,
        reason: 'Gemini não conhece com certeza a letra desta faixa/artista',
        unknown: true,
      }
    }

    const rawLines = Array.isArray(parsed.lines) ? parsed.lines : []
    let prev = -0.15
    const syncedLines: AiSyncedLine[] = []
    for (const row of rawLines) {
      const text = String(row?.text ?? '').trim()
      if (!text) continue
      let time = Number(row?.time)
      if (!Number.isFinite(time) || time < 0) time = prev + 1.8
      if (time < prev + 0.15) time = prev + 0.15
      time = Number(time.toFixed(2))
      syncedLines.push({ time, text })
      prev = time
    }

    if (syncedLines.length < 3) {
      console.warn('[Azuri Lyrics]', 'gemini.reconstruct', 'too-few-lines')
      return {
        ok: false,
        reason: 'Gemini devolveu letra insuficiente',
        unknown: true,
      }
    }

    const stretched = stretchTimestampsToDuration(syncedLines, durationSeconds)
    const syncedLyrics = stretched
      .map((line) => {
        const mins = Math.floor(line.time / 60)
        const secs = line.time - mins * 60
        const mm = String(mins).padStart(2, '0')
        const ss = secs.toFixed(2).padStart(5, '0')
        return `[${mm}:${ss}] ${line.text}`
      })
      .join('\n')
    const plainLyrics = stretched.map((l) => l.text).join('\n')

    console.debug('[Azuri Lyrics]', 'gemini.reconstruct', 'hit', {
      lines: stretched.length,
      last: stretched.at(-1)?.time,
    })

    return {
      ok: true,
      syncedLyrics,
      plainLyrics,
      source: 'gemini',
    }
  } catch (err) {
    console.warn('[Azuri Lyrics]', 'gemini.reconstruct', err)
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'reconstruct falhou',
      unknown: false,
    }
  }
}

export async function handleAiLyricsSync(req: Request, res: Response) {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    const artist = typeof body.artist === 'string' ? body.artist.trim() : ''
    const audioUrl =
      typeof body.audioUrl === 'string' ? body.audioUrl.trim() : ''
    const streamUrl =
      typeof body.streamUrl === 'string' ? body.streamUrl.trim() : ''
    const videoId =
      typeof body.videoId === 'string' ? body.videoId.trim() : undefined
    const trackId =
      typeof body.trackId === 'string' ? body.trackId.trim() : undefined
    const soundcloudUrlRaw =
      typeof body.soundcloudUrl === 'string'
        ? body.soundcloudUrl.trim()
        : typeof body.soundcloudId === 'string'
          ? body.soundcloudId.trim()
          : ''
    const soundcloudUrl = soundcloudUrlRaw || undefined
    const plainLyrics =
      typeof body.plainLyrics === 'string' ? body.plainLyrics : ''
    const linesFromArray = Array.isArray(body.lines)
      ? (body.lines as unknown[])
          .map((line) => (typeof line === 'string' ? line.trim() : ''))
          .filter(Boolean)
      : []
    const linesFromPlain = plainLyrics
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const lines = linesFromArray.length > 0 ? linesFromArray : linesFromPlain
    const durationSeconds = parseDuration(body)
    const force = body.force === true

    console.log('[Azuri Server Lyrics] ai-sync.request', {
      title,
      lines: lines?.length,
      hasStreamUrl: Boolean(streamUrl),
      videoId: videoId ?? null,
      hasSoundcloudUrl: Boolean(soundcloudUrl),
    })
    console.log(
      `[AI-Sync] Iniciando sincronização de "${title}" - "${artist}" (lines=${lines.length}, durationSeconds=${durationSeconds ?? 'n/a'}, trackId=${trackId ?? 'n/a'}, hasStream=${Boolean(streamUrl || audioUrl)}, videoId=${videoId ?? 'n/a'}, soundcloud=${soundcloudUrl ? 'yes' : 'n/a'})…`,
    )

    const outcome = await trySyncPlainLyricsWithGemini({
      title,
      artist,
      lines,
      durationSeconds,
      audioUrl,
      streamUrl: streamUrl || undefined,
      videoId,
      trackId,
      soundcloudUrl,
      force,
      // Áudio-ancorado: download→ffmpeg + Gemini; cache por trackId/videoId
      requireAudio: true,
    })

    if (!outcome.ok) {
      res.status(200).json({
        fallback: true,
        matchesAudio: outcome.matchesAudio === false ? false : undefined,
        syncedLines: outcome.matchesAudio === false ? [] : undefined,
        reason: outcome.reason,
      })
      return
    }

    console.log(
      `[AI-Sync] Concluído (${outcome.syncedLines.length} versos, last=${outcome.syncedLines.at(-1)?.time ?? 0}s / ${outcome.durationSeconds ?? '?'}s)`,
    )

    const normalized = normalizeAiTimestamps(
      outcome.syncedLines,
      outcome.durationSeconds,
    )

    res.status(200).json({
      syncedLines: normalized,
      source: outcome.source,
      matchesAudio: true,
      durationSeconds: outcome.durationSeconds,
      expectedLineCount: lines.length,
    })
  } catch (error) {
    console.error('[AI-Sync] Erro interno:', error)
    console.warn('[Azuri Lyrics]', 'gemini.sync', error)
    res.status(200).json({
      fallback: true,
      reason: 'Falha interna no alinhamento Gemini',
    })
  }
}
