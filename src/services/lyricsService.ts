import { STREAM_API_URL } from '../lib/apiConfig'
import {
  APPWRITE_DATABASE_ID,
  ID,
  LYRICS_CACHE_TABLE_ID,
  Permission,
  Query,
  Role,
  tablesDB,
} from '../lib/appwrite'

const API_BASE = STREAM_API_URL
const LYRICS_API = `${API_BASE}/api/lyrics`
const LYRICS_SEARCH_API = `${API_BASE}/api/lyrics/search`
const LYRICS_CANDIDATE_API = `${API_BASE}/api/lyrics/candidate`
const LYRICS_AI_SYNC_API = `${API_BASE}/api/lyrics/ai-sync`

/** Lookup compartilhado deve responder rápido — senão segue a cascata local/rede. */
const APPWRITE_LYRICS_LOOKUP_MS = 150

function lyricsDebug(step: string, status: string, detail?: unknown) {
  if (detail !== undefined) {
    console.debug('[Azuri Lyrics]', step, status, detail)
  } else {
    console.debug('[Azuri Lyrics]', step, status)
  }
}

function isAbortError(error: unknown): boolean {
  return (
    (error as { name?: string })?.name === 'AbortError' ||
    (typeof DOMException !== 'undefined' &&
      error instanceof DOMException &&
      error.name === 'AbortError')
  )
}

function lyricsWarn(step: string, error: unknown) {
  // Troca de faixa / timeout de step — não poluir o console
  if (isAbortError(error)) {
    lyricsDebug(step, 'aborted')
    return
  }
  console.warn('[Azuri Lyrics]', step, error)
}

/** Valida HTTP OK + JSON antes de parsear — evita HTML do Vite virar erro silencioso. */
async function readJsonIfOk<T>(
  res: Response,
  step: string,
): Promise<T | null> {
  const contentType = res.headers.get('content-type') || ''
  if (!res.ok) {
    lyricsWarn(step, `HTTP ${res.status}`)
    return null
  }
  if (!contentType.includes('application/json')) {
    lyricsWarn(step, `content-type inválido: ${contentType || '(vazio)'}`)
    return null
  }
  try {
    return (await res.json()) as T
  } catch (err) {
    lyricsWarn(step, err)
    return null
  }
}

export type LyricLine = {
  time: number
  text: string
}

/** Tolerância estrita |lrcDuration − áudio| para aceitar LRC real do search. */
export const STRICT_LRC_DURATION_TOLERANCE = 4

export type LyricsResult = {
  lines: LyricLine[]
  /** Tem timestamps (oficiais, estimados ou manuais). */
  synced: boolean
  /** Timestamps gerados automaticamente a partir de plainLyrics. */
  isEstimated: boolean
  /**
   * Backend pediu refinamento Azuri AI (proporcional / ovh / Genius).
   * Dispara POST /api/lyrics/ai-sync em segundo plano.
   */
  needsGeminiSync?: boolean
  /** Alinhamento feito pelo Gemini a partir do áudio real. */
  isAiSynced?: boolean
  plainText: string | null
  /** Compensa intro de MV (áudio YouTube > duração LRC). */
  suggestedOffset?: number
  /** Duração reportada pelo LRCLIB. */
  lrcDuration?: number | null
  source:
    | 'lrclib'
    | 'lrclib-synced'
    | 'lyrics.ovh'
    | 'genius'
    | 'soundcloud'
    | 'custom'
    | 'custom-lrc'
    | 'gemini'
    | 'gemini-cached'
    | string
}

export type GeminiSyncOutcome =
  | { status: 'ok'; lyrics: LyricsResult }
  | { status: 'mismatch'; reason?: string }
  | { status: 'failed'; reason?: string }
  | { status: 'aborted' }

/** Deduplicação em voo: player + Clipe + Letra compartilham a mesma Promise. */
const inFlightRequests = new Map<string, Promise<LyricsResult | null>>()
/** Deduplicação AI-Sync: remount Clipe↔Letra não dispara POST duplicado. */
const inFlightAiSync = new Map<string, Promise<GeminiSyncOutcome>>()

/** Cache em memória (TTL 7 dias) — evita rede ao reabrir Letras / remount. */
const LYRICS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const lyricsMemoryCache = new Map<
  string,
  { result: LyricsResult; expiresAt: number }
>()

/** Timeout interno do POST /api/lyrics/ai-sync (não herda AbortSignal do React). */
const AI_SYNC_TIMEOUT_MS = 60_000

/**
 * Disparado quando /api/lyrics/ai-sync substitui timestamps proporcionais.
 * LyricsView escuta para recalcular o verso ativo no currentTime atual.
 */
export const AI_LYRICS_SYNCED_EVENT = 'azuri:ai-lyrics-synced'

export type AiLyricsSyncedDetail = {
  trackId: string
  lyrics: LyricsResult
}

function notifyAiLyricsSynced(trackId: string, lyrics: LyricsResult) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<AiLyricsSyncedDetail>(AI_LYRICS_SYNCED_EVENT, {
      detail: { trackId, lyrics },
    }),
  )
}

/** Normaliza tempos da IA: ms→s se necessário + monotonia mínima. */
function normalizeAiSyncedLineTimes(
  lines: LyricLine[],
  durationSec?: number,
): LyricLine[] {
  if (lines.length === 0) return lines
  const dur = durationSec && durationSec > 0 ? durationSec : null
  const minGap = 0.15
  let prev = -minGap
  return lines.map((line, idx) => {
    let time = Number(line.time)
    if (!Number.isFinite(time) || time < 0) time = prev + minGap
    if (dur != null && time > dur * 2) time = time / 1000
    if (time <= prev + minGap) time = prev + minGap
    if (dur != null && time > dur) time = dur
    const remaining = lines.length - idx - 1
    if (dur != null) {
      const maxAllowed = dur - remaining * minGap
      if (time > maxAllowed) time = Math.max(prev + minGap, maxAllowed)
    }
    time = Number(time.toFixed(2))
    prev = time
    return { ...line, time }
  })
}

function readMemoryLyrics(trackId: string): LyricsResult | null {
  const entry = lyricsMemoryCache.get(trackId)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    lyricsMemoryCache.delete(trackId)
    return null
  }
  return entry.result
}

function writeMemoryLyrics(trackId: string, result: LyricsResult): void {
  lyricsMemoryCache.set(trackId, {
    result,
    expiresAt: Date.now() + LYRICS_CACHE_TTL_MS,
  })
}

function buildInFlightKey(
  trackId: string,
  cleanTitle: string,
  cleanArtist: string,
): string {
  return `${trackId}:${cleanTitle}:${cleanArtist}`
}

export type LyricsSearchCandidate = {
  id: string
  title: string
  artist: string
  duration: number | null
  hasSynced: boolean
  source: 'lrclib' | 'genius' | string
  url: string | null
}

type BackendLyricsPayload = {
  syncedLyrics: string | null
  plainLyrics: string | null
  source: string | null
  found?: boolean
  cleanedTitle?: string
  cleanedArtist?: string
  error?: string
  /** true = timestamps proporcionais / precisam de AI-Sync */
  isEstimated?: boolean
  needsGeminiSync?: boolean
  suggestedOffset?: number
  lrcDuration?: number | null
}

type CachedLyricsPayload = {
  syncedLyrics: string | null
  plainLyrics: string | null
  source: string
  cachedAt: number
  isAiSynced?: boolean
}

function customLyricsKey(trackId: string) {
  return `azuri_custom_lyrics_${trackId}`
}

function customLrcKey(trackId: string) {
  return `azuri_custom_lrc_${trackId}`
}

function lyricsCacheKey(trackId: string) {
  return `azuri_lyrics_v7_${trackId}`
}

/** Remove caches legados (v1–v6 / not_found persistido / match frouxo / homônimos). */
function clearLegacyLyricsCache(trackId: string) {
  try {
    localStorage.removeItem(`azuri_lyrics_cache_${trackId}`)
    localStorage.removeItem(`azuri_lyrics_v2_${trackId}`)
    localStorage.removeItem(`azuri_lyrics_v3_${trackId}`)
    localStorage.removeItem(`azuri_lyrics_v4_${trackId}`)
    localStorage.removeItem(`azuri_lyrics_v5_${trackId}`)
    localStorage.removeItem(`azuri_lyrics_v6_${trackId}`)
    localStorage.removeItem(`azuri_lyrics_${trackId}`)
  } catch {
    /* ignore */
  }
}

const MIN_LYRICS_CONFIDENCE = 80

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '')
}

/** Normaliza artista: minúsculas, sem acentos, só remove sufixos técnicos. */
function normalizeArtistForMatch(name: string): string {
  return stripDiacritics(name)
    .toLowerCase()
    .replace(/#\w+/g, ' ')
    .replace(/\b(feat\.?|ft\.?|featuring|prod\.?|produced by|prod by)\b/gi, ' ')
    .replace(/\b(-?\s*)?(topic|official|vevo|records|music|channel)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function splitArtistList(raw: string): string[] {
  return raw
    .split(/\s*(?:,|&| feat\.?| ft\.?| featuring|\sx\s|\sX\s)\s+/i)
    .map((part) => normalizeArtistForMatch(part))
    .filter(Boolean)
}

function containsFullArtistName(haystack: string, artist: string): boolean {
  if (!haystack || !artist) return false
  if (haystack === artist) return true
  const escaped = artist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`).test(haystack)
}

/**
 * Artist Gatekeeper: exige o artista principal no candidato
 * (igualdade exata ou substring completa do nome).
 */
function isArtistMatch(
  expectedArtist: string,
  candidateArtist: string,
): boolean {
  const expectedParts = splitArtistList(expectedArtist)
  const candidateParts = splitArtistList(candidateArtist)
  const candidateFull = normalizeArtistForMatch(candidateArtist)
  if (expectedParts.length === 0 || !candidateFull) return false

  const primary = expectedParts[0]
  if (!primary) return false
  if (candidateParts.some((part) => part === primary)) return true
  if (candidateFull === primary) return true
  if (containsFullArtistName(candidateFull, primary)) return true
  if (
    candidateParts.some(
      (part) => part.length >= 3 && containsFullArtistName(primary, part),
    )
  ) {
    return true
  }
  return false
}

/** Duration Gatekeeper: rejeita |diff| > max(20s, 15% da faixa). */
function isLyricsDurationMatch(
  trackDurationSec: number | null | undefined,
  candidateDurationSec: number | null | undefined,
): boolean {
  if (trackDurationSec == null || trackDurationSec <= 0) return true
  if (candidateDurationSec == null || candidateDurationSec <= 0) return true
  const diff = Math.abs(trackDurationSec - candidateDurationSec)
  return diff <= Math.max(20, trackDurationSec * 0.15)
}

/**
 * Offset sugerido quando o áudio (YouTube/MV) é mais longo que o LRC oficial.
 * Negativo → atrasa o relógio da letra (`currentTime + offset`).
 */
export function computeSuggestedLyricOffset(
  actualAudioDuration: number | null | undefined,
  lrcDuration: number | null | undefined,
): number {
  if (
    actualAudioDuration == null ||
    actualAudioDuration <= 0 ||
    lrcDuration == null ||
    lrcDuration <= 0
  ) {
    return 0
  }
  const delta = actualAudioDuration - lrcDuration
  if (delta >= 8 && delta <= 30) return Number((-delta).toFixed(2))
  if (delta > 4 && delta < 8) return Number((-delta).toFixed(2))
  return 0
}

function normalizeStrictTitle(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/\/\/+/g, ' ')
    .replace(/[\/|｜]+/g, ' ')
    .replace(/[-–—:_]+/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ')
    .replace(/[()[\]{}【】「」『』]/g, ' ')
    .replace(
      /\s*(feat\.?|ft\.?|featuring|prod\.?|produced by|prod by)\s+.+$/gi,
      ' ',
    )
    .replace(
      /\s+(official(?:\s+(?:audio|video|music\s*video|lyric\s*video))?|lyrics?|audio|visuali[sz]er|topic|hd|4k|mv|explicit|clean|remaster(?:ed)?)\b.*$/gi,
      ' ',
    )
    .replace(/[^\p{L}\p{N}\s'.&+]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenSimilarity(a: string, b: string): number {
  const tokenize = (value: string) =>
    new Set(
      value
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean),
    )
  const A = tokenize(a)
  const B = tokenize(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const token of A) {
    if (B.has(token)) inter += 1
  }
  return inter / Math.max(A.size, B.size)
}

/** Confiança 0–100; mínimo MIN_LYRICS_CONFIDENCE para aceitar. */
function lyricsMatchConfidence(options: {
  expectedTitle: string
  expectedArtist: string
  candidateTitle: string
  candidateArtist: string
  trackDurationSec?: number | null
  candidateDurationSec?: number | null
}): number {
  const {
    expectedTitle,
    expectedArtist,
    candidateTitle,
    candidateArtist,
    trackDurationSec,
    candidateDurationSec,
  } = options

  if (!expectedTitle?.trim() || !candidateTitle?.trim()) return 0
  if (!expectedArtist?.trim() || !candidateArtist?.trim()) return 0
  if (!isArtistMatch(expectedArtist, candidateArtist)) return 0
  if (!isLyricsDurationMatch(trackDurationSec, candidateDurationSec)) return 0

  const expected = normalizeStrictTitle(expectedTitle)
  const candidate = normalizeStrictTitle(candidateTitle)
  if (!expected || !candidate) return 0

  const titleSim =
    expected === candidate ? 1 : tokenSimilarity(expected, candidate)
  if (titleSim < 0.9) return 0

  let score = Math.round(titleSim * 50) + 40
  if (
    trackDurationSec != null &&
    trackDurationSec > 0 &&
    candidateDurationSec != null &&
    candidateDurationSec > 0
  ) {
    const diff = Math.abs(trackDurationSec - candidateDurationSec)
    if (diff <= 5) score += 10
    else if (diff <= 12) score += 7
    else score += 4
  } else {
    score += 5
  }
  return Math.max(0, Math.min(100, score))
}

/**
 * Normaliza título para busca — NUNCA trunca palavras.
 * CORE//UNBREAKABLE → CORE UNBREAKABLE (preserva o nome inteiro).
 */
export function cleanTrackTitle(title: string): string {
  return title
    // Barras (//, /, ｜, |) → espaço; não cortar o restante do título
    .replace(/\/\/+/g, ' ')
    .replace(/[\/|｜]+/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    // Aspas japonesas: Not Tonight「ほんとに」 → Not Tonight
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ')
    .replace(
      /\s*[\(\[]?\s*(feat\.?|ft\.?|featuring|prod\.?|produced by)\s+[^\)\]]*[\)\]]?/gi,
      ' ',
    )
    .replace(
      /\s*[\(\[][^\)\]]*(official|audio|video|lyric|visuali[sz]er|remaster(?:ed)?|radio edit|explicit|clean|mv)[^\)\]]*[\)\]]/gi,
      ' ',
    )
    .replace(/\s*[-–—]\s*(official|lyric|audio|video|mv).*$/i, ' ')
    // Só remove blocos entre colchetes/parênteses (tags), sem fatiar o nome
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** Extrai o artista principal (antes de feat./ft./&/,/x) e remove hashtags/sufixos. */
export function primaryArtistName(artistName: string): string {
  const withoutTags = artistName.replace(/#\w+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  const primary =
    withoutTags
      .split(/\s*(?:,|&| feat\.?| ft\.?| featuring|\sx\s|\sX\s)\s+/i)[0]
      ?.trim() || withoutTags
  return primary
    .replace(
      /\s*[-–—]?\s*\b(topic|official|vevo|records|music|channel)\b.*$/i,
      '',
    )
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export type NormalizedTrackQuery = {
  titleExact: string
  artistExact: string
  title: string
  artist: string
}

/**
 * Normaliza título/artista para provedores (LRCLIB/Genius).
 * titleExact = original (CORE//UNBREAKABLE) — Genius / backend.
 * title = limpo (CORE UNBREAKABLE) — LRCLIB search/get.
 */
export function normalizeTrackQuery(
  title: string,
  artist: string,
): NormalizedTrackQuery {
  const titleExact = title.trim()
  const artistExact = primaryArtistName(artist) || artist.trim()
  const titleForProviders =
    cleanTrackTitle(titleExact) ||
    titleExact
      .replace(/\/\/+/g, ' ')
      .replace(/[\/|｜]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
  return {
    titleExact,
    artistExact,
    title: titleForProviders || titleExact,
    artist: primaryArtistName(artistExact) || artistExact,
  }
}

/** Chave estável da faixa para cache de sessão / dedupe de fetch. */
export function buildLyricsTrackKey(
  trackId: string,
  title: string,
  artist: string,
): string {
  const q = normalizeTrackQuery(title, artist)
  return `${trackId}:${q.titleExact}:${q.artistExact}`
}

/**
 * Chave compartilhada Appwrite lyrics_cache: `artist::title` normalizados.
 * Independente do Spotify/Deezer trackId — todos os usuários reutilizam o mesmo row.
 */
export function buildSharedLyricsTrackKey(
  artist: string,
  title: string,
): string {
  const q = normalizeTrackQuery(title, artist)
  const artistKey = normalizeArtistForMatch(q.artistExact || q.artist)
  const titleKey = normalizeStrictTitle(q.title || q.titleExact)
  return `${artistKey}::${titleKey}`
}

type SharedLyricsCacheRow = {
  $id: string
  track_key?: string
  synced_json?: string | null
  source?: string | null
  plain_lyrics?: string | null
  is_ai_synced?: boolean | null
  updated_at?: string | number | null
}

type SharedSyncedJson = {
  lines: LyricLine[]
  synced?: boolean
  isEstimated?: boolean
  isAiSynced?: boolean
  needsGeminiSync?: boolean
  plainText?: string | null
  source?: string
  suggestedOffset?: number
  lrcDuration?: number | null
}

function parseSharedSyncedJson(raw: unknown): SharedSyncedJson | null {
  if (raw == null) return null
  try {
    const parsed =
      typeof raw === 'string'
        ? (JSON.parse(raw) as SharedSyncedJson)
        : (raw as SharedSyncedJson)
    if (!parsed || typeof parsed !== 'object') return null
    if (!Array.isArray(parsed.lines) || parsed.lines.length === 0) return null
    const lines = parsed.lines
      .map((line) => ({
        time: Number((line as LyricLine).time),
        text: String((line as LyricLine).text ?? '').trim(),
      }))
      .filter(
        (line) => line.text && Number.isFinite(line.time) && line.time >= 0,
      )
    if (lines.length === 0) return null
    return { ...parsed, lines }
  } catch {
    return null
  }
}

function sharedJsonToLyricsResult(
  parsed: SharedSyncedJson,
  durationSec?: number,
): LyricsResult | null {
  const isAiSynced = parsed.isAiSynced === true
  const isEstimated = !isAiSynced && parsed.isEstimated === true
  const result: LyricsResult = {
    lines: parsed.lines,
    synced: true,
    isEstimated,
    needsGeminiSync: isAiSynced
      ? false
      : parsed.needsGeminiSync === true || isEstimated,
    isAiSynced,
    plainText: parsed.plainText?.trim() || parsed.lines.map((l) => l.text).join('\n'),
    source: parsed.source || (isAiSynced ? 'gemini' : 'lrclib-synced'),
    suggestedOffset: parsed.suggestedOffset,
    lrcDuration: parsed.lrcDuration,
  }
  if (isAiSyncCoverageStale(result, durationSec)) return null
  // Cache compartilhado só serve sync definitivo (não proporcional)
  if (result.isEstimated || result.needsGeminiSync) return null
  return result
}

/**
 * Consulta lyrics_cache no Appwrite por track_key.
 * Timeout rígido de 150ms — se demorar, segue LRCLIB/backend.
 */
async function fetchSharedLyricsFromAppwrite(
  sharedKey: string,
  durationSec?: number,
): Promise<LyricsResult | null> {
  if (!LYRICS_CACHE_TABLE_ID || !sharedKey.includes('::')) return null

  const lookup = (async (): Promise<LyricsResult | null> => {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: LYRICS_CACHE_TABLE_ID,
      queries: [Query.equal('track_key', sharedKey), Query.limit(1)],
    })
    const row = result.rows[0] as unknown as SharedLyricsCacheRow | undefined
    if (!row?.synced_json) return null
    const parsed = parseSharedSyncedJson(row.synced_json)
    if (!parsed) return null
    if (row.is_ai_synced === true) parsed.isAiSynced = true
    if (row.source?.trim()) parsed.source = row.source.trim()
    if (row.plain_lyrics?.trim() && !parsed.plainText) {
      parsed.plainText = row.plain_lyrics.trim()
    }
    return sharedJsonToLyricsResult(parsed, durationSec)
  })()

  const timedOut = new Promise<null>((resolve) => {
    window.setTimeout(() => resolve(null), APPWRITE_LYRICS_LOOKUP_MS)
  })

  try {
    const hit = await Promise.race([lookup, timedOut])
    if (hit) {
      lyricsDebug('appwrite.lyrics_cache', 'hit', { track_key: sharedKey })
    } else {
      lyricsDebug('appwrite.lyrics_cache', 'miss', { track_key: sharedKey })
    }
    return hit
  } catch (error) {
    lyricsWarn('appwrite.lyrics_cache', error)
    return null
  }
}

function isAppwriteConflictError(error: unknown): boolean {
  const err = error as { code?: number | string; message?: string; type?: string }
  const code = String(err?.code ?? '')
  const type = String(err?.type ?? '').toLowerCase()
  const message = String(err?.message ?? error ?? '').toLowerCase()
  return (
    code === '409' ||
    type.includes('conflict') ||
    /unique|duplicate|conflict|already exists|document_already_exists|row_already_exists/.test(
      `${message} ${type}`,
    )
  )
}

/**
 * Salva/atualiza lyrics_cache após sync LRCLIB ou Gemini.
 * Conflitos (outro usuário gravou a mesma faixa) são ignorados.
 */
function persistSharedLyricsToAppwrite(
  sharedKey: string,
  lyrics: LyricsResult,
): void {
  if (!LYRICS_CACHE_TABLE_ID || !sharedKey.includes('::')) return
  // Só sync definitivo — nunca timestamps proporcionais
  if (!lyrics.synced || lyrics.isEstimated || lyrics.needsGeminiSync) return
  if (lyrics.lines.length === 0) return

  const payload = {
    track_key: sharedKey,
    synced_json: JSON.stringify({
      lines: lyrics.lines,
      synced: true,
      isEstimated: false,
      isAiSynced: lyrics.isAiSynced === true,
      needsGeminiSync: false,
      plainText: lyrics.plainText,
      source: lyrics.source,
      suggestedOffset: lyrics.suggestedOffset,
      lrcDuration: lyrics.lrcDuration,
    } satisfies SharedSyncedJson),
    source: String(lyrics.source || '').slice(0, 64),
    plain_lyrics: (lyrics.plainText || '').slice(0, 100_000),
    is_ai_synced: lyrics.isAiSynced === true,
    updated_at: new Date().toISOString(),
  }

  const permissions = [
    Permission.read(Role.any()),
    Permission.update(Role.any()),
    Permission.delete(Role.any()),
  ]

  void (async () => {
    try {
      const existing = await tablesDB.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: LYRICS_CACHE_TABLE_ID,
        queries: [Query.equal('track_key', sharedKey), Query.limit(1)],
      })
      const row = existing.rows[0] as unknown as SharedLyricsCacheRow | undefined
      if (row?.$id) {
        await tablesDB.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: LYRICS_CACHE_TABLE_ID,
          rowId: row.$id,
          data: payload,
        })
        lyricsDebug('appwrite.lyrics_cache', 'updated', { track_key: sharedKey })
        return
      }
      await tablesDB.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: LYRICS_CACHE_TABLE_ID,
        rowId: ID.unique(),
        data: payload,
        permissions,
      })
      lyricsDebug('appwrite.lyrics_cache', 'created', { track_key: sharedKey })
    } catch (error) {
      if (isAppwriteConflictError(error)) {
        lyricsDebug('appwrite.lyrics_cache', 'conflict-ignored', {
          track_key: sharedKey,
        })
        return
      }
      lyricsWarn('appwrite.lyrics_cache.write', error)
    }
  })()
}

type SessionLyricsEntry = LyricsResult | 'not_found'

/** Cache de sessão: evita re-loop de rede ao remountar Clipe ↔ Letras. */
const lyricsSessionByTrackKey = new Map<string, SessionLyricsEntry>()

export function peekLyricsSession(
  trackKey: string,
): SessionLyricsEntry | undefined {
  return lyricsSessionByTrackKey.get(trackKey)
}

export function writeLyricsSession(
  trackKey: string,
  entry: SessionLyricsEntry,
): void {
  lyricsSessionByTrackKey.set(trackKey, entry)
}

export function clearLyricsSession(trackKey?: string): void {
  if (trackKey) {
    lyricsSessionByTrackKey.delete(trackKey)
    return
  }
  lyricsSessionByTrackKey.clear()
}

/** Converte LRC `[mm:ss.xx] texto` em linhas com tempo em segundos. */
export function parseLrc(lrc: string): LyricLine[] {
  const lines: LyricLine[] = []
  const pattern = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)/g

  for (const raw of lrc.split(/\r?\n/)) {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    const timestamps: number[] = []
    let text = ''

    while ((match = pattern.exec(raw)) !== null) {
      const mins = Number(match[1])
      const secs = Number(match[2])
      const frac = match[3] ?? '0'
      const fraction =
        frac.length === 1
          ? Number(frac) / 10
          : frac.length === 2
            ? Number(frac) / 100
            : Number(frac) / 1000
      timestamps.push(mins * 60 + secs + fraction)
      text = (match[4] ?? '').trim()
    }

    if (timestamps.length === 0) continue
    if (!text) continue

    for (const time of timestamps) {
      lines.push({ time, text })
    }
  }

  return lines.sort((a, b) => a.time - b.time)
}

export function linesToLrc(lines: LyricLine[]): string {
  return lines
    .map((line) => {
      const mins = Math.floor(line.time / 60)
      const secs = line.time - mins * 60
      const mm = String(mins).padStart(2, '0')
      const ss = secs.toFixed(2).padStart(5, '0')
      return `[${mm}:${ss}] ${line.text}`
    })
    .join('\n')
}

/**
 * Marcações estruturais / tags de cantor a omitir:
 * (Monika), (Rappii), [Intro], [Verse 1], [Chorus], (x2),
 * Order:, Contributors:, Verse:, etc.
 */
export function isStructuralLyricLine(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  // Só parênteses ou colchetes: (Monika), [Chorus], [Verse 1: Remilia], (x2)…
  if (/^[\[\(].*[\]\)]$/.test(t)) return true
  // Cabeçalhos de cypher / créditos / rótulos de seção
  if (
    /^(?:verse\s+)?order\s*:|^ordem\s*:|^contributors?\s*:/i.test(t) ||
    t.endsWith(':')
  ) {
    return true
  }
  return false
}

/**
 * Remove só o cabeçalho Order: + nomes curtos seguintes.
 * Para no primeiro marcador [Verse]/[Intro]/[Chorus]/[Refrão]…
 * ou na primeira linha com 4+ palavras — o resto da música fica intacto.
 */
export function stripCypherOrderBlock(text: string): string {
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

    if (line.startsWith('[')) break

    const words = line.split(/\s+/).filter(Boolean)
    if (words.length >= 4) break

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

/**
 * Remove rótulos de estrutura, preservando linhas em branco entre estrofes
 * para o smart sync detectar pausas (stanzaBreak).
 */
export function stripStructuralLabels(plainLyrics: string): string {
  const kept: string[] = []

  for (const raw of plainLyrics.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      kept.push('')
      continue
    }
    if (isStructuralLyricLine(line)) continue
    kept.push(line)
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '')
}

const MIN_LINE_DURATION = 1.5
const MAX_LINE_DURATION = 6.0
const TAG_MIN_DURATION = 1.1
const TAG_MAX_DURATION = 1.6
const SYLLABLE_WEIGHT = 0.45
const PUNCT_WEIGHT = 0.4
const BASE_LINE_WEIGHT = 0.9
const STANZA_PAUSE_WEIGHT = 1.8

export type VocalWindow = {
  vocalStartSec: number
  vocalEndSec: number
  gaps: Array<{ start: number; end: number }>
}

type SmartSyncEntry = {
  text: string
  stanzaBreakBefore: boolean
  kind: 'verse' | 'tag'
}

/** Tags @prod, [Intro], (prod…) ou até 2 palavras curtas. */
export function isShortTagOrAdlibLine(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (/^@[\w.-]+/i.test(t)) return true
  if (/^[\[\(].*[\]\)]$/.test(t)) return true
  if (t.endsWith(':') && t.split(/\s+/).length <= 3) return true
  const words = t.split(/\s+/).filter(Boolean)
  if (
    words.length > 0 &&
    words.length <= 2 &&
    words.every((w) => w.replace(/[^\p{L}\p{N}@]/gu, '').length <= 10) &&
    t.length <= 22
  ) {
    return true
  }
  return false
}

function shortTagDuration(text: string): number {
  let hash = 0
  for (let i = 0; i < text.length; i++) {
    hash = (hash + text.charCodeAt(i) * (i + 1)) % 100
  }
  return TAG_MIN_DURATION + (hash / 100) * (TAG_MAX_DURATION - TAG_MIN_DURATION)
}

function parseSungLinesWithStanzas(plainLyrics: string): SmartSyncEntry[] {
  const entries: SmartSyncEntry[] = []
  let pendingBreak = false
  let seenContent = false

  for (const raw of plainLyrics.split(/\r?\n/)) {
    const text = raw.trim()
    if (!text) {
      if (seenContent) pendingBreak = true
      continue
    }

    const kind: 'verse' | 'tag' = isShortTagOrAdlibLine(text) ? 'tag' : 'verse'

    entries.push({
      text,
      kind,
      stanzaBreakBefore: pendingBreak && entries.length > 0,
    })
    pendingBreak = false
    seenContent = true
  }

  return entries
}

function normalizeLyricKey(text: string): string {
  return text.toLowerCase().trim()
}

/** Peso rítmico por sílabas (grupos de vogais) + pontuação + base. */
function computeLineRhythmWeight(line: string): number {
  const syllables = line.match(/[aeiouyáéíóúâêôãõ]+/gi)?.length || 1
  const punctuation = line.match(/[,;—-]/g)?.length || 0
  return syllables * SYLLABLE_WEIGHT + punctuation * PUNCT_WEIGHT + BASE_LINE_WEIGHT
}

/**
 * Refrões/hooks: linhas repetidas (≥2) recebem o mesmo peso médio,
 * mantendo o compasso igual a cada volta.
 */
function equalizeChorusWeights(entries: SmartSyncEntry[]): number[] {
  const rawWeights = entries.map((entry) =>
    entry.kind === 'tag' ? 0 : computeLineRhythmWeight(entry.text),
  )
  const groups = new Map<string, number[]>()

  entries.forEach((entry, index) => {
    if (entry.kind === 'tag') return
    const key = normalizeLyricKey(entry.text)
    const list = groups.get(key)
    if (list) list.push(index)
    else groups.set(key, [index])
  })

  const weights = [...rawWeights]
  for (const indices of groups.values()) {
    if (indices.length < 2) continue
    const avg =
      indices.reduce((sum, i) => sum + rawWeights[i], 0) / indices.length
    for (const i of indices) weights[i] = avg
  }

  return weights
}

function resolveIntroOutroBounds(
  verseCount: number,
  safeDuration: number,
): { start: number; end: number } {
  if (verseCount <= 12 && safeDuration > 120) {
    return {
      start: safeDuration * 0.18,
      end: safeDuration * 0.88,
    }
  }

  if (verseCount > 30 && safeDuration < 120) {
    return {
      start: Math.max(4, safeDuration * 0.06),
      end: safeDuration * 0.96,
    }
  }

  return {
    start: Math.min(24, Math.max(8, safeDuration * 0.14)),
    end: safeDuration * 0.92,
  }
}

/** Redistribui durações para somar `targetSum`, respeitando [min, max]. */
function redistributeClamped(
  values: number[],
  targetSum: number,
  min: number,
  max: number,
): number[] {
  const n = values.length
  if (n === 0) return []

  const feasible = Math.min(n * max, Math.max(n * min, targetSum))
  const sum0 = values.reduce((a, b) => a + b, 0) || 1
  let result = values.map((v) => (v / sum0) * feasible)

  for (let iter = 0; iter < 24; iter++) {
    const free: number[] = []
    let lockedSum = 0

    for (let i = 0; i < n; i++) {
      if (result[i] <= min + 1e-6) {
        result[i] = min
        lockedSum += min
      } else if (result[i] >= max - 1e-6) {
        result[i] = max
        lockedSum += max
      } else {
        free.push(i)
      }
    }

    if (free.length === 0) break

    const remaining = feasible - lockedSum
    const freeSum = free.reduce((s, i) => s + result[i], 0) || 1
    let allInside = true

    for (const i of free) {
      result[i] = (result[i] / freeSum) * remaining
      if (result[i] < min - 1e-6 || result[i] > max + 1e-6) {
        allInside = false
      }
    }

    if (allInside) break
  }

  return result.map((v) => Math.min(max, Math.max(min, v)))
}

function heuristicVocalWindow(durationSec: number, verseCount: number): VocalWindow {
  const bounds = resolveIntroOutroBounds(verseCount, durationSec)
  return {
    vocalStartSec: bounds.start,
    vocalEndSec: bounds.end,
    gaps: [],
  }
}

function computeBandEnergy(
  channelData: Float32Array,
  sampleRate: number,
  windowSec = 0.08,
): number[] {
  const windowSize = Math.max(256, Math.floor(sampleRate * windowSec))
  const energies: number[] = []

  for (let i = 0; i + windowSize < channelData.length; i += windowSize) {
    let sum = 0
    // Aproximação da banda vocal: enfatiza amostras com variação média
    // (proxy leve sem FFT completa — funciona bem para intros/outros).
    for (let j = i; j < i + windowSize; j++) {
      const sample = channelData[j]
      sum += sample * sample
    }
    energies.push(Math.sqrt(sum / windowSize))
  }

  return energies
}

/**
 * Analisa o áudio para achar início/fim vocal e pausas instrumentais > 2.5s.
 * Fallback seguro se o stream não permitir decodificação.
 */
export async function analyzeVocalWindow(options: {
  durationSec: number
  audioUrl?: string | null
  audioElement?: HTMLAudioElement | null
  verseCount?: number
}): Promise<VocalWindow> {
  const durationSec = Math.max(options.durationSec || 0, 1)
  const verseCount = options.verseCount ?? 20
  const fallback = heuristicVocalWindow(durationSec, verseCount)

  const url =
    options.audioUrl ||
    options.audioElement?.currentSrc ||
    options.audioElement?.src ||
    null

  if (!url || typeof window === 'undefined') return fallback

  try {
    // OfflineAudioContext só decodifica (sem saída) — não sofre a política de
    // autoplay, então pode rodar fora de gesto do usuário.
    const OfflineCtx =
      window.OfflineAudioContext ||
      (window as unknown as {
        webkitOfflineAudioContext?: typeof OfflineAudioContext
      }).webkitOfflineAudioContext
    if (!OfflineCtx) return fallback

    const response = await fetch(url)
    if (!response.ok) return fallback
    const arrayBuffer = await response.arrayBuffer()

    const context = new OfflineCtx(1, 1, 44100)
    const audioBuffer = await context.decodeAudioData(arrayBuffer.slice(0))

    const channel = audioBuffer.getChannelData(0)
    const sampleRate = audioBuffer.sampleRate
    const energies = computeBandEnergy(channel, sampleRate, 0.1)
    if (energies.length < 8) return fallback

    const sorted = [...energies].sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length * 0.5)] || 0
    const p75 = sorted[Math.floor(sorted.length * 0.75)] || median
    const activeThreshold = Math.max(median * 1.35, p75 * 0.55, 0.004)
    const windowSec = audioBuffer.duration / energies.length

    let vocalStartIdx = 0
    for (let i = 0; i < energies.length; i++) {
      let sustained = 0
      for (let j = i; j < Math.min(energies.length, i + 4); j++) {
        if (energies[j] >= activeThreshold) sustained += 1
      }
      if (sustained >= 3) {
        vocalStartIdx = i
        break
      }
    }

    let vocalEndIdx = energies.length - 1
    for (let i = energies.length - 1; i >= 0; i--) {
      let sustained = 0
      for (let j = i; j > Math.max(-1, i - 4); j--) {
        if (energies[j] >= activeThreshold) sustained += 1
      }
      if (sustained >= 3) {
        vocalEndIdx = i
        break
      }
    }

    const vocalStartSec = Math.min(
      Math.max(vocalStartIdx * windowSec, 0),
      durationSec * 0.45,
    )
    const vocalEndSec = Math.max(
      Math.min((vocalEndIdx + 1) * windowSec, durationSec),
      vocalStartSec + Math.min(20, durationSec * 0.35),
    )

    const gaps: Array<{ start: number; end: number }> = []
    let gapStart: number | null = null
    const quietThreshold = activeThreshold * 0.45

    for (let i = vocalStartIdx; i <= vocalEndIdx; i++) {
      const t = i * windowSec
      if (energies[i] < quietThreshold) {
        if (gapStart == null) gapStart = t
      } else if (gapStart != null) {
        const gapEnd = t
        if (gapEnd - gapStart >= 2.5) {
          gaps.push({ start: gapStart, end: gapEnd })
        }
        gapStart = null
      }
    }

    return {
      vocalStartSec,
      vocalEndSec,
      gaps,
    }
  } catch {
    return fallback
  }
}

/**
 * Distribui timestamps na janela vocal com:
 * - tags/@adlibs em 1.1–1.6s
 * - cadência por sílabas + pontuação
 * - pausas de estrofe e gaps instrumentais > 2.5s
 */
export function generateSmartSync(
  plainLyrics: string,
  durationSec: number,
  vocalWindow?: VocalWindow | null,
): { lines: LyricLine[]; isEstimated: true } {
  // Remove Order:/nomes de cypher e marcadores [Intro]/[Verse]/etc.
  // para a 1ª linha iluminada ser sempre o primeiro verso cantado.
  const cleaned = stripStructuralLabels(stripCypherOrderBlock(plainLyrics))
  const entries = parseSungLinesWithStanzas(cleaned)

  if (entries.length === 0) {
    return { lines: [], isEstimated: true }
  }

  const safeDuration = Math.max(
    durationSec > 0 ? durationSec : entries.length * 3.5,
    30,
  )

  const window =
    vocalWindow &&
    vocalWindow.vocalEndSec > vocalWindow.vocalStartSec
      ? vocalWindow
      : heuristicVocalWindow(safeDuration, entries.length)

  const start = Math.max(0, window.vocalStartSec)
  const end = Math.min(safeDuration, Math.max(window.vocalEndSec, start + 1))
  let usableDuration = Math.max(end - start, 1)

  const gaps = (window.gaps ?? [])
    .map((gap) => ({
      start: Math.max(gap.start, start),
      end: Math.min(gap.end, end),
    }))
    .filter((gap) => gap.end - gap.start >= 2.5)

  const gapBudget = gaps.reduce((sum, gap) => sum + (gap.end - gap.start), 0)
  usableDuration = Math.max(usableDuration - gapBudget * 0.85, entries.length)

  const lineWeights = equalizeChorusWeights(entries)
  const fixedTagDurs = entries.map((entry) =>
    entry.kind === 'tag' ? shortTagDuration(entry.text) : 0,
  )
  const tagBudget = fixedTagDurs.reduce((sum, d) => sum + d, 0)

  const pauseWeights = entries.map((entry, index) => {
    let weight = entry.stanzaBreakBefore ? STANZA_PAUSE_WEIGHT : 0
    // Anexa gaps instrumentais às quebras de estrofe mais próximas
    if (entry.stanzaBreakBefore && gaps.length > 0) {
      const relative = index / Math.max(entries.length - 1, 1)
      const gap = gaps[Math.min(gaps.length - 1, Math.floor(relative * gaps.length))]
      if (gap) weight += Math.min(4, (gap.end - gap.start) * 0.35)
    }
    return weight
  })

  const verseIndices = entries
    .map((entry, index) => (entry.kind === 'verse' ? index : -1))
    .filter((index) => index >= 0)

  const pauseTotalWeight = pauseWeights.reduce((sum, w) => sum + w, 0)
  const verseWeightSum = verseIndices.reduce(
    (sum, index) => sum + lineWeights[index],
    0,
  )
  const totalWeight = verseWeightSum + pauseTotalWeight || 1

  const pauseDurs = pauseWeights.map(
    (w) => (w / totalWeight) * Math.max(usableDuration - tagBudget, 1),
  )
  const pauseTotal = pauseDurs.reduce((sum, d) => sum + d, 0)
  const linesBudget = Math.max(
    usableDuration - tagBudget - pauseTotal,
    verseIndices.length * MIN_LINE_DURATION,
  )

  const rawVerseDurs = verseIndices.map(
    (index) => (lineWeights[index] / totalWeight) * Math.max(usableDuration - tagBudget, 1),
  )
  const verseDurs = redistributeClamped(
    rawVerseDurs,
    linesBudget,
    MIN_LINE_DURATION,
    MAX_LINE_DURATION,
  )

  const lineDurs = entries.map((entry, index) => {
    if (entry.kind === 'tag') return fixedTagDurs[index]
    const versePos = verseIndices.indexOf(index)
    return versePos >= 0 ? verseDurs[versePos] : MIN_LINE_DURATION
  })

  let cursor = start
  const lines: LyricLine[] = entries.map((entry, index) => {
    cursor += pauseDurs[index]
    const line: LyricLine = {
      time: Number(cursor.toFixed(3)),
      text: entry.text,
    }
    cursor += lineDurs[index]
    return line
  })

  return { lines, isEstimated: true }
}

function withSmartSync(
  plain: string,
  durationSec: number | undefined,
  source: LyricsResult['source'],
  vocalWindow?: VocalWindow | null,
): LyricsResult {
  // Mantém tags/@adlibs para cadência curta; limpa só rótulos vazios extremos
  const estimated = generateSmartSync(plain, durationSec ?? 0, vocalWindow)
  return {
    lines: estimated.lines,
    synced: estimated.lines.length > 0,
    isEstimated: true,
    needsGeminiSync: true,
    plainText: plain.trim(),
    source,
  }
}

function syncedFromLrc(
  lrc: string,
  plainText: string | null,
  source: LyricsResult['source'],
  options?: {
    suggestedOffset?: number
    lrcDuration?: number | null
    actualAudioDuration?: number | null
  },
): LyricsResult | null {
  // Preserva timestamps LRC originais intactos (só ignora linhas vazias).
  const lines = parseLrc(lrc).filter((line) => line.text.trim().length > 0)
  if (lines.length === 0) return null

  const lrcDuration =
    options?.lrcDuration != null && options.lrcDuration > 0
      ? options.lrcDuration
      : lines.length > 0
        ? lines[lines.length - 1].time
        : null
  const suggestedOffset =
    options?.suggestedOffset != null && Number.isFinite(options.suggestedOffset)
      ? options.suggestedOffset
      : computeSuggestedLyricOffset(
          options?.actualAudioDuration,
          lrcDuration,
        )

  return {
    lines,
    synced: true,
    isEstimated: false,
    plainText: plainText?.trim() || plainText,
    source,
    lrcDuration,
    suggestedOffset: suggestedOffset !== 0 ? suggestedOffset : undefined,
  }
}

/** Cache AI incompleto: menos linhas que o plain ou timestamps comprimidos cedo demais. */
export function isAiSyncCoverageStale(
  result: LyricsResult | null,
  durationSec?: number,
): boolean {
  if (!result?.isAiSynced || result.lines.length === 0) return false

  const plainCount = result.plainText
    ? result.plainText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean).length
    : 0
  if (plainCount > 0 && result.lines.length < plainCount) return true

  const duration =
    durationSec && durationSec > 0
      ? durationSec
      : 0
  if (duration > 0) {
    const lastTime = result.lines[result.lines.length - 1]?.time ?? 0
    if (lastTime < duration * 0.75) return true
  }

  return false
}

function payloadToResult(
  payload: {
    syncedLyrics: string | null
    plainLyrics: string | null
    source: string
    isAiSynced?: boolean
    isEstimated?: boolean
    needsGeminiSync?: boolean
    suggestedOffset?: number
    lrcDuration?: number | null
  },
  durationSec: number | undefined,
): LyricsResult | null {
  const synced = payload.syncedLyrics?.trim()
  if (synced) {
    const official = syncedFromLrc(
      synced,
      payload.plainLyrics?.trim() || synced,
      payload.source || 'lrclib',
      {
        suggestedOffset: payload.suggestedOffset,
        lrcDuration: payload.lrcDuration,
        actualAudioDuration: durationSec,
      },
    )
    if (official) {
      // Backend marca isEstimated/needsGeminiSync em timestamps proporcionais (Etapa 1)
      const estimatedFromBackend =
        payload.isAiSynced !== true &&
        (payload.isEstimated === true || payload.needsGeminiSync === true)
      const needsGeminiSync =
        payload.isAiSynced === true
          ? false
          : estimatedFromBackend || payload.needsGeminiSync === true
      const result: LyricsResult = {
        ...official,
        isEstimated: payload.isAiSynced
          ? false
          : estimatedFromBackend || official.isEstimated,
        needsGeminiSync,
        isAiSynced: payload.isAiSynced === true,
        source: payload.isAiSynced
          ? payload.source || 'gemini'
          : official.source,
      }
      // Cache AI truncado / comprimido → invalida para regenerar com Gemini
      if (isAiSyncCoverageStale(result, durationSec)) {
        return null
      }
      return result
    }
  }

  const plain = payload.plainLyrics?.trim()
  if (!plain) return null

  // Sincronização inteligente obrigatória para plain (Genius, ovh, SC, lrclib)
  const smart = withSmartSync(plain, durationSec, payload.source || 'backend')
  return {
    ...smart,
    needsGeminiSync:
      payload.needsGeminiSync === true ||
      payload.isEstimated === true ||
      smart.isEstimated,
  }
}

function readLyricsCache(trackId: string): CachedLyricsPayload | null {
  try {
    clearLegacyLyricsCache(trackId)
    const raw = localStorage.getItem(lyricsCacheKey(trackId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as CachedLyricsPayload
    if (!parsed || typeof parsed !== 'object') return null
    if (!parsed.syncedLyrics && !parsed.plainLyrics) return null
    const cachedAt =
      typeof parsed.cachedAt === 'number' && Number.isFinite(parsed.cachedAt)
        ? parsed.cachedAt
        : 0
    if (!cachedAt || Date.now() - cachedAt > LYRICS_CACHE_TTL_MS) {
      localStorage.removeItem(lyricsCacheKey(trackId))
      return null
    }
    return parsed
  } catch {
    return null
  }
}

/** Força novo smart sync a partir do plainText já carregado. */
export function recalculateSmartSync(
  result: LyricsResult,
  durationSec: number,
  vocalWindow?: VocalWindow | null,
): LyricsResult {
  if (!result.plainText?.trim()) return result
  // LRC real: nunca sobrescreve timestamps oficiais
  if (!result.isEstimated) return result
  const estimated = generateSmartSync(
    result.plainText,
    durationSec,
    vocalWindow,
  )
  return {
    ...result,
    lines: estimated.lines,
    synced: estimated.lines.length > 0,
    isEstimated: true,
  }
}

/** Recalcula com análise acústica da janela vocal (async). */
export async function recalculateSmartSyncWithAudio(
  result: LyricsResult,
  durationSec: number,
  options?: {
    audioUrl?: string | null
    audioElement?: HTMLAudioElement | null
  },
): Promise<LyricsResult> {
  if (!result.plainText?.trim() || !result.isEstimated) return result
  const window = await analyzeVocalWindow({
    durationSec,
    audioUrl: options?.audioUrl,
    audioElement: options?.audioElement,
    verseCount: result.plainText.split(/\r?\n/).filter((l) => l.trim()).length,
  })
  return recalculateSmartSync(result, durationSec, window)
}

export type LyricsTimingState = {
  offsetSeconds: number
}

/** Chave canónica pedida: azuri_lyric_offset_${trackId} */
export function lyricOffsetKey(trackId: string) {
  return `azuri_lyric_offset_${trackId}`
}

export function lyricsTimingKey(trackId: string) {
  return `azuri_lyrics_timing_${trackId}`
}

export function readLyricsTiming(trackId: string): LyricsTimingState {
  try {
    const primary = localStorage.getItem(lyricOffsetKey(trackId))
    if (primary != null) {
      const value = Number(primary)
      if (Number.isFinite(value)) return { offsetSeconds: value }
    }
    const raw = localStorage.getItem(lyricsTimingKey(trackId))
    if (raw) {
      const parsed = JSON.parse(raw) as LyricsTimingState
      if (parsed && typeof parsed.offsetSeconds === 'number') {
        return { offsetSeconds: parsed.offsetSeconds }
      }
    }
    // Compat: offset plural legado
    const legacy = localStorage.getItem(`azuri_lyrics_offset_${trackId}`)
    if (legacy != null) {
      const value = Number(legacy)
      if (Number.isFinite(value)) return { offsetSeconds: value }
    }
  } catch {
    /* ignore */
  }
  return { offsetSeconds: 0 }
}

export function writeLyricsTiming(
  trackId: string,
  timing: LyricsTimingState,
) {
  try {
    const rounded = Number(timing.offsetSeconds.toFixed(2))
    localStorage.setItem(lyricsTimingKey(trackId), JSON.stringify({ offsetSeconds: rounded }))
    if (Math.abs(rounded) < 0.001) {
      localStorage.removeItem(lyricOffsetKey(trackId))
      localStorage.removeItem(`azuri_lyrics_offset_${trackId}`)
    } else {
      localStorage.setItem(lyricOffsetKey(trackId), String(rounded))
      localStorage.setItem(`azuri_lyrics_offset_${trackId}`, String(rounded))
    }
  } catch {
    /* ignore quota */
  }
}

/**
 * Aplica suggestedOffset automático do LRC (intro MV, etc.).
 * Sem ajuste manual na UI — Azuri AI calibra timestamps quando não há .lrc exato.
 */
export function ensureSuggestedOffsetApplied(
  trackId: string,
  suggestedOffset: number | undefined,
): number {
  if (
    suggestedOffset == null ||
    !Number.isFinite(suggestedOffset) ||
    Math.abs(suggestedOffset) < 0.05
  ) {
    writeLyricsTiming(trackId, { offsetSeconds: 0 })
    return 0
  }
  writeLyricsTiming(trackId, { offsetSeconds: suggestedOffset })
  return suggestedOffset
}

/** Limpa cache de letras (memória + v7 + legado) para rebuscar/recalcular. */
export function clearLyricsCache(trackId: string, trackKey?: string) {
  lyricsMemoryCache.delete(trackId)
  try {
    localStorage.removeItem(lyricsCacheKey(trackId))
    clearLegacyLyricsCache(trackId)
    if (trackKey) {
      localStorage.removeItem(`azuri_lyrics_${trackKey}`)
      clearLyricsSession(trackKey)
    }
  } catch {
    /* ignore */
  }
}

function writeLyricsCache(
  trackId: string,
  payload: {
    syncedLyrics: string | null
    plainLyrics: string | null
    source: string
    isAiSynced?: boolean
  },
) {
  try {
    const entry: CachedLyricsPayload = {
      syncedLyrics: payload.syncedLyrics,
      plainLyrics: payload.plainLyrics,
      source: payload.source,
      cachedAt: Date.now(),
      isAiSynced: payload.isAiSynced === true,
    }
    localStorage.setItem(lyricsCacheKey(trackId), JSON.stringify(entry))
  } catch {
    /* ignore quota */
  }
}

export function getCustomLrc(trackId: string): LyricsResult | null {
  try {
    const raw = localStorage.getItem(customLrcKey(trackId))
    if (!raw?.trim()) return null
    return syncedFromLrc(raw, raw, 'custom-lrc')
  } catch {
    return null
  }
}

export function saveCustomLrc(
  trackId: string,
  lines: LyricLine[],
): LyricsResult | null {
  if (lines.length === 0) return null
  const lrc = linesToLrc(lines)
  try {
    localStorage.setItem(customLrcKey(trackId), lrc)
  } catch {
    /* ignore quota */
  }
  return {
    lines: [...lines].sort((a, b) => a.time - b.time),
    synced: true,
    isEstimated: false,
    plainText: lrc,
    source: 'custom-lrc',
  }
}

export function getCustomLyrics(
  trackId: string,
  durationSec?: number,
): LyricsResult | null {
  try {
    const raw = localStorage.getItem(customLyricsKey(trackId))
    if (!raw?.trim()) return null

    if (/\[\d{1,2}:\d{2}/.test(raw)) {
      const synced = syncedFromLrc(raw, raw, 'custom')
      if (synced) return synced
    }

    return withSmartSync(raw.trim(), durationSec, 'custom')
  } catch {
    return null
  }
}

export function saveCustomLyrics(
  trackId: string,
  lyrics: string,
  durationSec?: number,
): LyricsResult | null {
  const trimmed = lyrics.trim()
  if (!trimmed) {
    try {
      localStorage.removeItem(customLyricsKey(trackId))
    } catch {
      /* ignore */
    }
    return null
  }

  try {
    localStorage.setItem(customLyricsKey(trackId), trimmed)
  } catch {
    /* ignore quota */
  }

  if (/\[\d{1,2}:\d{2}/.test(trimmed)) {
    const synced = syncedFromLrc(trimmed, trimmed, 'custom')
    if (synced) return synced
  }

  return withSmartSync(trimmed, durationSec, 'custom')
}

function persistAndConvert(
  trackId: string,
  data: BackendLyricsPayload,
  durationSec: number | undefined,
): LyricsResult | null {
  if (!data.syncedLyrics?.trim() && !data.plainLyrics?.trim()) {
    return null
  }

  const source = data.source || 'backend'
  // plainLyrics → generateSmartSync automático (Genius / ovh / lrclib plain)
  const result = payloadToResult(
    {
      syncedLyrics: data.syncedLyrics,
      plainLyrics: data.plainLyrics,
      source,
      isEstimated: data.isEstimated,
      needsGeminiSync: data.needsGeminiSync,
      suggestedOffset: data.suggestedOffset,
      lrcDuration: data.lrcDuration,
    },
    durationSec,
  )
  if (!result) return null

  // Memória sempre; localStorage só para sync definitivo (não proporcional)
  writeMemoryLyrics(trackId, result)
  if (!data.isEstimated && !data.needsGeminiSync) {
    writeLyricsCache(trackId, {
      syncedLyrics: data.syncedLyrics,
      plainLyrics: data.plainLyrics,
      source,
    })
  }

  return result
}

const LRCLIB_HEADERS = {
  'Lrclib-Client': 'AzuriMusic/1.0 (https://github.com/azuri-music)',
} as const

const LRCLIB_TIMEOUT_MS = 8_000
/**
 * Backend /api/lyrics: Genius + OVH, timestamps proporcionais instantâneos.
 * AI-Sync com áudio fica em POST /api/lyrics/ai-sync (60s).
 */
const GENIUS_TIMEOUT_MS = 12_000

type LrclibHit = {
  id?: number | string
  trackName?: string
  name?: string
  artistName?: string
  duration?: number
  syncedLyrics?: string | null
  plainLyrics?: string | null
}

function lrclibHitToPayload(
  hit: LrclibHit,
  targetDuration?: number,
): BackendLyricsPayload | null {
  const lrcDuration =
    typeof hit.duration === 'number' && hit.duration > 0 ? hit.duration : null
  const suggestedOffset =
    hit.syncedLyrics?.trim() && targetDuration && lrcDuration
      ? computeSuggestedLyricOffset(targetDuration, lrcDuration)
      : 0

  if (hit.syncedLyrics?.trim()) {
    return {
      syncedLyrics: hit.syncedLyrics.trim(),
      plainLyrics: hit.plainLyrics?.trim() || null,
      source: 'lrclib-synced',
      found: true,
      lrcDuration,
      suggestedOffset: suggestedOffset !== 0 ? suggestedOffset : undefined,
    }
  }
  if (hit.plainLyrics?.trim()) {
    return {
      syncedLyrics: null,
      plainLyrics: hit.plainLyrics.trim(),
      source: 'lrclib',
      found: true,
      lrcDuration,
    }
  }
  return null
}

function scoreClientLrclibHit(
  hit: LrclibHit,
  title: string,
  artist: string,
  durationSec?: number,
): number {
  const hitTitle = hit.trackName || hit.name || ''
  const hitArtist = hit.artistName || ''
  if (!hitTitle || !hitArtist || !title || !artist) return -1

  const confidence = lyricsMatchConfidence({
    expectedTitle: title,
    expectedArtist: artist,
    candidateTitle: hitTitle,
    candidateArtist: hitArtist,
    trackDurationSec: durationSec,
    candidateDurationSec: hit.duration,
  })
  if (confidence < MIN_LYRICS_CONFIDENCE) return -1
  return confidence + (hit.syncedLyrics?.trim() ? 1 : 0)
}

/**
 * Timeout por etapa SEM herdar AbortSignal do React effect.
 * Abort do parent (Strict Mode / duration flicker) NÃO pode matar a cascata
 * get → search → backend a meio dos 404.
 */
async function fetchWithStepTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    window.clearTimeout(timeoutId)
  }
}

function acceptLrclibHit(
  hit: LrclibHit | null,
  cleanTitle: string,
  cleanArtist: string,
  durationSec: number | undefined,
  label: string,
): BackendLyricsPayload | null {
  if (!hit) return null
  const hitTitle = hit.trackName || hit.name || ''
  const hitArtist = hit.artistName || ''
  const score = scoreClientLrclibHit(hit, cleanTitle, cleanArtist, durationSec)
  if (score < 0) {
    lyricsDebug(label, 'reject-gate', {
      hitTitle,
      hitArtist,
      duration: hit.duration,
    })
    return null
  }
  const payload = lrclibHitToPayload(hit, durationSec)
  if (payload) lyricsDebug(label, 'hit', { score })
  return payload
}

/**
 * LRCLIB get exato — artista principal (antes da vírgula/feat).
 * Com duration quando disponível; senão get sem duration.
 */
async function fetchLrclibExact(
  title: string,
  artist: string,
  durationSec: number | undefined,
): Promise<BackendLyricsPayload | null> {
  const cleanTitle =
    cleanTrackTitle(title) ||
    title
      .replace(/\/\/+/g, ' ')
      .replace(/[\/|｜]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
  const cleanArtist = primaryArtistName(artist) || artist.trim()

  if (!cleanTitle || !cleanArtist) {
    lyricsDebug('lrclib.exact', 'skip-empty')
    return null
  }

  const tryGet = async (withDuration: boolean) => {
    const params = new URLSearchParams({
      track_name: cleanTitle,
      artist_name: cleanArtist,
    })
    const label =
      withDuration && durationSec != null && durationSec > 0
        ? 'lrclib.get+duration'
        : 'lrclib.get'
    if (withDuration && durationSec != null && durationSec > 0) {
      params.set('duration', String(Math.round(durationSec)))
    } else if (withDuration) {
      return null
    }
    const url = `https://lrclib.net/api/get?${params.toString()}`
    lyricsDebug(label, 'start', {
      cleanTitle,
      cleanArtist,
      duration:
        withDuration && durationSec != null
          ? Math.round(durationSec)
          : undefined,
    })
    const res = await fetchWithStepTimeout(
      url,
      { headers: LRCLIB_HEADERS },
      LRCLIB_TIMEOUT_MS,
    )
    lyricsDebug(label, res.status === 404 ? '404' : String(res.status))
    if (!res.ok) {
      if (res.status !== 404) lyricsWarn(label, `HTTP ${res.status}`)
      return null
    }
    const hit = await readJsonIfOk<LrclibHit>(res, label)
    return acceptLrclibHit(hit, cleanTitle, cleanArtist, durationSec, label)
  }

  try {
    if (durationSec != null && durationSec > 0) {
      const withDur = await tryGet(true)
      if (withDur) return withDur
    }
    return await tryGet(false)
  } catch (err) {
    lyricsWarn('lrclib.exact', err)
    return null
  }
}

/** LRCLIB search aberta (`q=artista título`) — melhor match por confiança/duração. */
async function fetchLrclibOpenSearch(
  title: string,
  artist: string,
  durationSec: number | undefined,
): Promise<BackendLyricsPayload | null> {
  const cleanTitle =
    cleanTrackTitle(title) ||
    title
      .replace(/\/\/+/g, ' ')
      .replace(/[\/|｜]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
  const cleanArtist = primaryArtistName(artist) || artist.trim()

  if (!cleanTitle || !cleanArtist) {
    lyricsDebug('lrclib.search', 'skip-empty')
    return null
  }

  const queries = [
    `${cleanArtist} ${cleanTitle}`.trim(),
    `${cleanTitle} ${cleanArtist}`.trim(),
  ].filter((q, index, list) => q && list.indexOf(q) === index)

  for (const q of queries) {
    try {
      const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`
      lyricsDebug('lrclib.search', 'start', { q, url })
      const res = await fetchWithStepTimeout(
        url,
        { headers: LRCLIB_HEADERS },
        LRCLIB_TIMEOUT_MS,
      )
      lyricsDebug('lrclib.search', String(res.status), { q })
      if (!res.ok) {
        lyricsWarn('lrclib.search', `HTTP ${res.status}`)
        continue
      }

      let results: LrclibHit[] | null = null
      const ct = res.headers.get('content-type') || ''
      try {
        if (ct.includes('application/json') || ct.includes('json') || !ct) {
          results = (await res.json()) as LrclibHit[]
        } else {
          lyricsWarn('lrclib.search', `content-type inválido: ${ct}`)
          continue
        }
      } catch (err) {
        lyricsWarn('lrclib.search', err)
        continue
      }

      if (!Array.isArray(results) || results.length === 0) {
        lyricsDebug('lrclib.search', 'empty', { q })
        continue
      }

      const payload = pickBestLrclibHit(
        results,
        cleanTitle,
        cleanArtist,
        durationSec,
      )
      if (payload) {
        lyricsDebug('lrclib.search', 'hit', {
          q,
          count: results.length,
          source: payload.source,
          hasSynced: Boolean(payload.syncedLyrics?.trim()),
        })
        return payload
      }
      lyricsDebug('lrclib.search', 'no-match', {
        q,
        count: results.length,
      })
    } catch (err) {
      lyricsWarn('lrclib.search', err)
    }
  }

  // Fallback por duração mais próxima (±10s) na 1ª query
  const fallbackQ = queries[0]
  if (fallbackQ) {
    const closest = await searchLrclibByClosestDuration(
      fallbackQ,
      cleanTitle,
      cleanArtist,
      durationSec,
    )
    if (closest) return closest
  }

  lyricsDebug('lrclib.search', 'miss')
  return null
}

/** Escolhe o 1º payload válido com timestamps; senão o 1º com letra. */
function pickFirstValidLyricsPayload(
  payloads: Array<BackendLyricsPayload | null | undefined>,
): BackendLyricsPayload | null {
  for (const payload of payloads) {
    if (payload?.syncedLyrics?.trim()) return payload
  }
  for (const payload of payloads) {
    if (payload?.plainLyrics?.trim()) return payload
  }
  return null
}

function pickBestLrclibHit(
  results: LrclibHit[],
  title: string,
  artist: string,
  durationSec?: number,
): BackendLyricsPayload | null {
  if (!Array.isArray(results) || results.length === 0) return null
  if (!artist.trim()) return null

  type Ranked = {
    hit: LrclibHit
    score: number
    durDiff: number
    hasSynced: boolean
  }
  const ranked: Ranked[] = []

  for (const hit of results) {
    const score = scoreClientLrclibHit(hit, title, artist, durationSec)
    if (score < 0) continue
    const hasSynced = Boolean(hit.syncedLyrics?.trim())
    const durDiff =
      durationSec != null &&
      durationSec > 0 &&
      typeof hit.duration === 'number' &&
      hit.duration > 0
        ? Math.abs(hit.duration - durationSec)
        : Number.POSITIVE_INFINITY
    ranked.push({ hit, score, durDiff, hasSynced })
  }

  if (ranked.length === 0) return null

  // 1) LRC real com |diff| ≤ 4s — menor diferença absoluta
  const strictSynced = ranked
    .filter(
      (row) =>
        row.hasSynced &&
        (durationSec == null ||
          durationSec <= 0 ||
          row.durDiff <= STRICT_LRC_DURATION_TOLERANCE),
    )
    .sort((a, b) => a.durDiff - b.durDiff || b.score - a.score)
  if (strictSynced[0]) {
    return lrclibHitToPayload(strictSynced[0].hit, durationSec)
  }

  // 2) Sem LRC cravado → plain para AI-Sync (não aceita LRC desalinhado)
  const plain = ranked
    .filter((row) => !row.hasSynced && Boolean(row.hit.plainLyrics?.trim()))
    .sort((a, b) => b.score - a.score || a.durDiff - b.durDiff)
  if (plain[0]) return lrclibHitToPayload(plain[0].hit, durationSec)

  return null
}

const LRCLIB_FALLBACK_DURATION_TOLERANCE = 10

/**
 * Busca secundária após 404 no /api/get: escolhe o hit (aprovado nos gates
 * de artista/título) com duração mais próxima dentro de ±10s.
 */
async function searchLrclibByClosestDuration(
  q: string,
  title: string,
  artist: string,
  durationSec: number | undefined,
): Promise<BackendLyricsPayload | null> {
  if (!q) return null
  const label = 'lrclib.search-fallback'
  try {
    const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`
    lyricsDebug(label, 'start', { q })
    const res = await fetchWithStepTimeout(
      url,
      { headers: LRCLIB_HEADERS },
      LRCLIB_TIMEOUT_MS,
    )
    if (!res.ok) {
      lyricsWarn(label, `HTTP ${res.status}`)
      return null
    }
    const results = (await res.json()) as LrclibHit[]
    if (!Array.isArray(results) || results.length === 0) {
      lyricsDebug(label, 'empty', { q })
      return null
    }

    const hasDuration = durationSec != null && durationSec > 0
    const candidates = results
      .filter((hit) => hit.syncedLyrics?.trim() || hit.plainLyrics?.trim())
      .map((hit) => ({
        hit,
        score: scoreClientLrclibHit(hit, title, artist, durationSec),
        durDiff:
          hasDuration && typeof hit.duration === 'number' && hit.duration > 0
            ? Math.abs(hit.duration - durationSec)
            : Number.POSITIVE_INFINITY,
      }))
      .filter(
        (row) =>
          row.score >= 0 &&
          (!hasDuration || row.durDiff <= LRCLIB_FALLBACK_DURATION_TOLERANCE),
      )
      .sort((a, b) => a.durDiff - b.durDiff || b.score - a.score)

    const best = candidates[0]
    if (!best) {
      lyricsDebug(label, 'no-match', { q, count: results.length })
      return null
    }
    const payload = lrclibHitToPayload(best.hit, durationSec)
    if (payload) {
      lyricsDebug(label, 'hit', {
        q,
        durDiff: best.durDiff,
        source: payload.source,
      })
    }
    return payload
  } catch (err) {
    lyricsWarn(label, err)
    return null
  }
}

async function fetchFromGeniusProvider(
  originalTitle: string,
  cleanTitle: string,
  artist: string,
  durationSec: number | undefined,
  _signal?: AbortSignal,
  videoId?: string | null,
): Promise<BackendLyricsPayload | null> {
  try {
    const params = new URLSearchParams({
      title: originalTitle,
      cleanTitle,
      artist,
      provider: 'genius',
    })
    if (durationSec != null && durationSec > 0) {
      const rounded = String(Math.round(durationSec))
      params.set('durationSeconds', rounded)
      params.set('duration', rounded)
    }
    if (videoId?.trim()) params.set('videoId', videoId.trim())

    const url = `${LYRICS_API}?${params.toString()}`
    lyricsDebug('backend.genius', 'start', {
      title: originalTitle,
      cleanTitle,
      artist,
      url,
      apiBase: API_BASE,
    })
    // Sem AbortSignal do React — a cascata tem de completar após os 404 do LRCLIB
    const res = await fetchWithStepTimeout(url, undefined, GENIUS_TIMEOUT_MS)
    lyricsDebug('backend.genius', String(res.status))
    const data = await readJsonIfOk<BackendLyricsPayload>(
      res,
      'backend.genius',
    )
    if (!data) return null
    if (data.found === false) {
      lyricsDebug('backend.genius', 'not-found')
      if (data.error) lyricsWarn('backend.genius', data.error)
      return null
    }
    if (!data.syncedLyrics?.trim() && !data.plainLyrics?.trim()) {
      lyricsDebug('backend.genius', 'empty')
      return null
    }
    lyricsDebug('backend.genius', 'hit', { source: data.source })
    return data
  } catch (err) {
    if (isAbortError(err)) {
      // Usuário pulou a faixa (ou step timeout) antes da resposta — silencioso
      lyricsDebug('backend.genius', 'aborted')
      return null
    }
    lyricsWarn('backend.genius', err)
    return null
  }
}

export async function fetchLyrics(input: {
  trackId: string
  trackName: string
  artistName: string
  albumName?: string
  durationMs?: number
  signal?: AbortSignal
  /** Chave estável; se omitida, é derivada de id+title+artist. */
  trackKey?: string
  /** Ignora sessão + localStorage e força nova cascata de rede. */
  forceRefresh?: boolean
  /** videoId YouTube da faixa atual — fallback de legendas VTT no backend. */
  videoId?: string | null
}): Promise<LyricsResult | null> {
  clearLegacyLyricsCache(input.trackId)

  const durationSec =
    input.durationMs != null && input.durationMs > 0
      ? input.durationMs / 1000
      : undefined

  const query = normalizeTrackQuery(input.trackName, input.artistName)
  const trackKey =
    input.trackKey ||
    buildLyricsTrackKey(input.trackId, input.trackName, input.artistName)
  const forceRefresh = input.forceRefresh === true

  if (forceRefresh) {
    clearLyricsSession(trackKey)
    lyricsMemoryCache.delete(input.trackId)
    try {
      localStorage.removeItem(lyricsCacheKey(input.trackId))
      localStorage.removeItem(`azuri_lyrics_${trackKey}`)
    } catch {
      /* ignore */
    }
  }

  // 0) Sessão — not_found / hit imediato (sem rede). forceRefresh já limpou.
  if (!forceRefresh) {
    const session = peekLyricsSession(trackKey)
    if (session === 'not_found') return null
    if (session) return session

    const memoryHit = readMemoryLyrics(input.trackId)
    if (memoryHit) {
      writeLyricsSession(trackKey, memoryHit)
      return memoryHit
    }
  }

  // 1) Cache local (custom LRC → custom plain → azuri_lyrics_v7_* TTL 7d)
  // Custom do utilizador sempre respeitado; cache de rede só sem forceRefresh.
  const customLrc = getCustomLrc(input.trackId)
  if (customLrc) {
    writeMemoryLyrics(input.trackId, customLrc)
    writeLyricsSession(trackKey, customLrc)
    return customLrc
  }

  const custom = getCustomLyrics(input.trackId, durationSec)
  if (custom) {
    writeMemoryLyrics(input.trackId, custom)
    writeLyricsSession(trackKey, custom)
    return custom
  }

  if (!forceRefresh) {
    const cached = readLyricsCache(input.trackId)
    if (cached) {
      const fromCache = payloadToResult(cached, durationSec)
      if (fromCache) {
        writeMemoryLyrics(input.trackId, fromCache)
        writeLyricsSession(trackKey, fromCache)
        return fromCache
      }
      // Cache AI incompleto / timestamps curtos demais — remove e segue fetch
      if (cached.isAiSynced) {
        try {
          localStorage.removeItem(lyricsCacheKey(input.trackId))
        } catch {
          /* ignore */
        }
      }
    }

    // Espelho por trackKey — nunca honrar not_found persistido (bug legado)
    try {
      const legacyKey = `azuri_lyrics_${trackKey}`
      const raw = localStorage.getItem(legacyKey)
      if (raw) {
        const parsed = JSON.parse(raw) as
          | CachedLyricsPayload
          | { status?: string }
        if (
          parsed &&
          typeof parsed === 'object' &&
          (parsed as { status?: string }).status === 'not_found'
        ) {
          localStorage.removeItem(legacyKey)
        } else {
          const fromLegacy = payloadToResult(
            parsed as CachedLyricsPayload,
            durationSec,
          )
          if (fromLegacy) {
            writeMemoryLyrics(input.trackId, fromLegacy)
            writeLyricsSession(trackKey, fromLegacy)
            return fromLegacy
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  const originalTitle = query.titleExact || input.trackName.trim()
  const cleanTitle = query.title || originalTitle
  const cleanArtist = query.artistExact || query.artist

  if (!cleanTitle || !cleanArtist) {
    // Negativo só em memória — nunca localStorage
    writeLyricsSession(trackKey, 'not_found')
    return null
  }

  // 1b) Appwrite lyrics_cache compartilhado — antes de LRCLIB / Render / Gemini
  const sharedKey = buildSharedLyricsTrackKey(cleanArtist, cleanTitle)
  if (!forceRefresh && LYRICS_CACHE_TABLE_ID) {
    const sharedHit = await fetchSharedLyricsFromAppwrite(
      sharedKey,
      durationSec,
    )
    if (sharedHit) {
      writeMemoryLyrics(input.trackId, sharedHit)
      writeLyricsSession(trackKey, sharedHit)
      writeLyricsCache(input.trackId, {
        syncedLyrics: linesToLrc(sharedHit.lines),
        plainLyrics: sharedHit.plainText,
        source: String(sharedHit.source || 'appwrite'),
        isAiSynced: sharedHit.isAiSynced === true,
      })
      return sharedHit
    }
  }

  // Duração estável (inteiro) — evita re-get 233↔234 por flicker do YouTube
  const stableDurationSec =
    durationSec != null && durationSec > 0
      ? Math.round(durationSec)
      : undefined

  // Deduplicação: player inferior + Clipe + Letra aguardam a mesma Promise
  const flightKey = buildInFlightKey(input.trackId, cleanTitle, cleanArtist)
  const existingFlight = inFlightRequests.get(flightKey)
  if (existingFlight) {
    lyricsDebug('cascade', 'dedupe-hit', { flightKey })
    return existingFlight
  }

  const flight = (async (): Promise<LyricsResult | null> => {
    lyricsDebug('parallel', 'start', {
      originalTitle,
      cleanTitle,
      cleanArtist,
      durationSec: stableDurationSec,
      apiBase: API_BASE,
    })

    // LRCLIB exact + LRCLIB search + /api/lyrics em paralelo (STREAM_API_URL)
    const settled = await Promise.allSettled([
      fetchLrclibExact(cleanTitle, cleanArtist, stableDurationSec),
      fetchLrclibOpenSearch(cleanTitle, cleanArtist, stableDurationSec),
      fetchFromGeniusProvider(
        originalTitle,
        cleanTitle,
        cleanArtist,
        stableDurationSec,
        undefined,
        input.videoId,
      ),
    ])

    const payloads = settled.map((entry, index) => {
      const label =
        index === 0
          ? 'lrclib.exact'
          : index === 1
            ? 'lrclib.search'
            : 'backend.lyrics'
      if (entry.status === 'rejected') {
        lyricsWarn(label, entry.reason)
        return null
      }
      return entry.value
    })

    const winner = pickFirstValidLyricsPayload(payloads)
    if (winner) {
      const result = persistAndConvert(
        input.trackId,
        winner,
        stableDurationSec,
      )
      if (result) {
        writeLyricsSession(trackKey, result)
        try {
          localStorage.setItem(
            `azuri_lyrics_${trackKey}`,
            JSON.stringify({
              syncedLyrics: winner.syncedLyrics,
              plainLyrics: winner.plainLyrics,
              source: winner.source || 'backend',
              cachedAt: Date.now(),
            } satisfies CachedLyricsPayload),
          )
        } catch (err) {
          lyricsWarn('cache.write', err)
        }
        // LRCLIB (ou backend) com LRC real → compartilha no Appwrite
        const sourceLower = String(result.source || '').toLowerCase()
        const isLrclibSynced =
          Boolean(winner.syncedLyrics?.trim()) &&
          (sourceLower.includes('lrclib-synced') ||
            sourceLower.includes('lrclib'))
        if (
          isLrclibSynced &&
          !result.isEstimated &&
          !result.needsGeminiSync
        ) {
          persistSharedLyricsToAppwrite(sharedKey, result)
        }
        lyricsDebug('parallel', 'done', {
          source: result.source,
          synced: result.synced,
          hasTimestamps: Boolean(winner.syncedLyrics?.trim()),
        })
        return result
      }
    }

    // Negativo só em memória — nunca persistir not_found no localStorage
    lyricsDebug('parallel', 'not-found')
    writeLyricsSession(trackKey, 'not_found')
    try {
      localStorage.removeItem(`azuri_lyrics_${trackKey}`)
    } catch (err) {
      lyricsWarn('cache.clear', err)
    }
    return null
  })().finally(() => {
    inFlightRequests.delete(flightKey)
  })

  inFlightRequests.set(flightKey, flight)
  return flight
}

/**
 * Prefetch silencioso ao iniciar a faixa (evento playing).
 * Preenche sessão/cache antes do utilizador abrir o microfone.
 */
export function prefetchTrackLyrics(input: {
  trackId: string
  trackName: string
  artistName: string
  albumName?: string
  durationMs?: number
}): void {
  const trackKey = buildLyricsTrackKey(
    input.trackId,
    input.trackName,
    input.artistName,
  )
  const session = peekLyricsSession(trackKey)
  if (session && session !== 'not_found') return
  if (readMemoryLyrics(input.trackId)) return

  void fetchLyrics({
    trackId: input.trackId,
    trackName: input.trackName,
    artistName: input.artistName,
    albumName: input.albumName,
    durationMs: input.durationMs,
    trackKey,
  }).catch((err) => {
    lyricsWarn('prefetch', err)
  })
}

/** Busca manual de candidatos (LRCLIB + Genius). */
export async function searchLyricsCandidates(
  query: string,
): Promise<LyricsSearchCandidate[]> {
  const q = query.trim()
  if (!q) return []

  try {
    const res = await fetch(
      `${LYRICS_SEARCH_API}?q=${encodeURIComponent(q)}`,
    )
    const data = await readJsonIfOk<{ candidates?: LyricsSearchCandidate[] }>(
      res,
      'backend.search',
    )
    if (!data) return []
    return Array.isArray(data.candidates) ? data.candidates : []
  } catch (err) {
    lyricsWarn('backend.search', err)
    return []
  }
}

/** Carrega e sincroniza uma versão escolhida pelo utilizador. */
export async function fetchLyricsFromCandidate(input: {
  trackId: string
  candidate: LyricsSearchCandidate
  durationMs?: number
}): Promise<LyricsResult | null> {
  const durationSec =
    input.durationMs != null && input.durationMs > 0
      ? input.durationMs / 1000
      : input.candidate.duration && input.candidate.duration > 0
        ? input.candidate.duration
        : undefined

  try {
    const params = new URLSearchParams({
      source: input.candidate.source,
      id: input.candidate.id,
      title: input.candidate.title,
      artist: input.candidate.artist,
    })
    if (input.candidate.url) params.set('url', input.candidate.url)
    if (durationSec != null && durationSec > 0) {
      params.set('duration', String(Math.round(durationSec)))
    }

    const res = await fetch(`${LYRICS_CANDIDATE_API}?${params.toString()}`)
    const data = await readJsonIfOk<BackendLyricsPayload>(
      res,
      'backend.candidate',
    )
    if (!data) return null
    return persistAndConvert(input.trackId, data, durationSec)
  } catch (err) {
    lyricsWarn('backend.candidate', err)
    return null
  }
}

/** Reaplica smart sync quando a duração real do player fica disponível. */
export function refreshEstimatedSync(
  result: LyricsResult,
  durationSec: number,
  vocalWindow?: VocalWindow | null,
): LyricsResult {
  if (!result.isEstimated || !result.plainText || durationSec <= 0) {
    return result
  }
  const estimated = generateSmartSync(
    result.plainText,
    durationSec,
    vocalWindow,
  )
  return {
    ...result,
    lines: estimated.lines,
    synced: estimated.lines.length > 0,
    isEstimated: true,
  }
}

export function buildExternalLyricsSearchUrl(
  trackName: string,
  artistName: string,
): string {
  const q = `${cleanTrackTitle(trackName)} ${artistName} lyrics`.trim()
  return `https://www.google.com/search?q=${encodeURIComponent(q)}`
}

/** Linhas limpas para o alinhamento Gemini (texto na ordem, sem timestamps). */
export function getPlainLyricLines(result: LyricsResult): string[] {
  if (result.lines.length > 0) {
    return result.lines.map((line) => line.text.trim()).filter(Boolean)
  }
  if (!result.plainText?.trim()) return []
  return stripStructuralLabels(stripCypherOrderBlock(result.plainText))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * Alinha a letra ao áudio real via Gemini (POST /api/lyrics/ai-sync).
 * Timeout interno de 60s — NÃO aceita AbortSignal do React (unmount/Strict Mode
 * / troca Clipe↔Letra não aborta sync compartilhado em inFlightAiSync).
 * Envia audioUrl do player (já carregada) para o backend evitar re-busca no YouTube.
 * Persiste em azuri_lyrics_v7_* + sessão com isAiSynced: true.
 */
export async function syncLyricsWithGemini(
  track: {
    id: string
    name: string
    artists?: Array<{ name?: string }>
    audioUrl?: string
    streamUrl?: string
    previewUrl?: string
  },
  plainLines: string[],
  currentAudioSrc: string | null | undefined,
  options?: {
    durationSec?: number
    force?: boolean
    /** Mesmo vídeo já resolvido no player (evita intro diferente). */
    videoId?: string | null
  },
): Promise<GeminiSyncOutcome> {
  const lines = plainLines.map((line) => line.trim()).filter(Boolean)
  if (!track.id || lines.length === 0) {
    return { status: 'failed', reason: 'Sem versos para alinhar' }
  }

  const artist =
    primaryArtistName(
      track.artists?.map((a) => a.name ?? '').filter(Boolean).join(', ') ?? '',
    ) || 'Unknown'
  const cleanTitle = cleanTrackTitle(track.name) || track.name
  const force = options?.force === true
  const flightKey = `${track.id}:${cleanTitle}:${artist}:${lines.length}:${force ? 'force' : 'cache'}`

  const existing = inFlightAiSync.get(flightKey)
  if (existing) {
    lyricsDebug('backend.ai-sync', 'dedupe-hit', { flightKey })
    return existing
  }

  const flight = (async (): Promise<GeminiSyncOutcome> => {
    // Preferir stream já ativo no player (PlayerContext / localAudioUrl).
    // Com videoId (youtube-embed / clipe) nunca cai na prévia/URL da faixa.
    const playerVideoId = options?.videoId?.trim()
    const rawAudioUrl = playerVideoId
      ? currentAudioSrc?.trim() || ''
      : currentAudioSrc?.trim() ||
        track.streamUrl?.trim() ||
        track.previewUrl?.trim() ||
        track.audioUrl?.trim() ||
        ''
    const audioUrl = /^(https?:\/\/|\/(?!\/))/i.test(rawAudioUrl) ? rawAudioUrl : ''

    const durationSec =
      options?.durationSec && options.durationSec > 0
        ? options.durationSec
        : undefined

    // AbortController SÓ de timeout interno — nunca do React
    const controller = new AbortController()
    const timeoutId = window.setTimeout(
      () => controller.abort(),
      AI_SYNC_TIMEOUT_MS,
    )

    try {
      const videoId = options?.videoId?.trim() || undefined

      lyricsDebug('backend.ai-sync', 'start', {
        title: cleanTitle,
        artist,
        lines: lines.length,
        durationSec,
        force,
        hasAudioUrl: Boolean(audioUrl),
        videoId: videoId ?? null,
      })

      const res = await fetch(LYRICS_AI_SYNC_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          title: cleanTitle,
          artist,
          trackId: track.id,
          lines,
          plainLyrics: lines.join('\n'),
          // Stream/vídeo já carregados no player → mesmo áudio da reprodução
          audioUrl: audioUrl || undefined,
          streamUrl:
            track.streamUrl?.trim() ||
            (/^https?:\/\//i.test(audioUrl) ? audioUrl : undefined),
          videoId,
          force,
          durationSeconds: durationSec,
          duration: durationSec,
          durationSec,
        }),
      })

      const data = await readJsonIfOk<{
        syncedLines?: LyricLine[]
        source?: string
        fallback?: boolean
        reason?: string
        matchesAudio?: boolean
      }>(res, 'backend.ai-sync')

      if (!data) {
        return { status: 'failed', reason: 'Resposta inválida do backend' }
      }

      if (data.matchesAudio === false) {
        return {
          status: 'mismatch',
          reason:
            data.reason ||
            'A letra encontrada não corresponde ao áudio da faixa.',
        }
      }

      if (data.fallback || !data.syncedLines?.length) {
        return { status: 'failed', reason: data.reason }
      }

      const syncedLines = data.syncedLines
        .map((line) => ({
          time: Number(line.time),
          text: String(line.text ?? '').trim(),
        }))
        .filter(
          (line) =>
            line.text && Number.isFinite(line.time) && line.time >= 0,
        )

      if (syncedLines.length === 0 || syncedLines.length < lines.length) {
        return {
          status: 'failed',
          reason: `Alignments incompletos (${syncedLines.length}/${lines.length})`,
        }
      }

      const aligned = normalizeAiSyncedLineTimes(
        syncedLines.slice(0, lines.length).map((line, index) => ({
          time: line.time,
          text: lines[index] ?? line.text,
        })),
        durationSec,
      )

      if (
        durationSec &&
        durationSec > 0 &&
        (aligned[aligned.length - 1]?.time ?? 0) < durationSec * 0.75
      ) {
        console.warn(
          `[Azuri] AI-sync terminou cedo demais (last=${aligned.at(-1)?.time}s / ${durationSec}s)`,
        )
      }

      const plainText = lines.join('\n')
      const source = data.source || 'gemini'
      const lyrics: LyricsResult = {
        lines: aligned,
        synced: true,
        isEstimated: false,
        needsGeminiSync: false,
        isAiSynced: true,
        plainText,
        source,
      }

      writeLyricsCache(track.id, {
        syncedLyrics: linesToLrc(aligned),
        plainLyrics: plainText,
        source,
        isAiSynced: true,
      })
      writeLyricsTiming(track.id, { offsetSeconds: 0 })
      writeLyricsSession(
        buildLyricsTrackKey(
          track.id,
          track.name,
          track.artists?.map((a) => a.name ?? '').filter(Boolean).join(', ') ??
            '',
        ),
        lyrics,
      )
      writeMemoryLyrics(track.id, lyrics)
      // Gemini AI Sync concluído → cache compartilhado Appwrite
      persistSharedLyricsToAppwrite(
        buildSharedLyricsTrackKey(artist, cleanTitle),
        lyrics,
      )
      notifyAiLyricsSynced(track.id, lyrics)

      lyricsDebug('backend.ai-sync', 'hit', {
        lines: aligned.length,
        last: aligned.at(-1)?.time,
      })

      return { status: 'ok', lyrics }
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') {
        // Só timeout interno de 60s — não React unmount
        lyricsWarn('backend.ai-sync', `timeout ${AI_SYNC_TIMEOUT_MS}ms`)
        return { status: 'failed', reason: 'AI-Sync timeout (60s)' }
      }
      console.error('syncLyricsWithGemini falhou:', error)
      const message =
        error instanceof Error ? error.message : String(error ?? '')
      if (
        error instanceof TypeError ||
        /failed to fetch|networkerror|load failed|err_connection/i.test(
          message,
        )
      ) {
        throw error instanceof Error
          ? error
          : new TypeError('Failed to fetch')
      }
      return { status: 'failed' }
    } finally {
      window.clearTimeout(timeoutId)
    }
  })().finally(() => {
    inFlightAiSync.delete(flightKey)
  })

  inFlightAiSync.set(flightKey, flight)
  return flight
}

/**
 * True quando a letra ainda merece upgrade Gemini.
 * LRC nativo (lrclib-synced / custom-lrc) fica intacto.
 * Genius / OVH / plain / smart-sync estimado → Gemini 2.5 Flash.
 * AI sync truncado / comprimido demais também re-dispara upgrade.
 */
export function shouldUpgradeWithGemini(
  result: LyricsResult | null,
  durationSec?: number,
): boolean {
  if (!result || result.lines.length === 0) return false

  if (result.isAiSynced) {
    return isAiSyncCoverageStale(result, durationSec)
  }

  // Flag explícita do backend (inclui lyrics.ovh com timestamps proporcionais)
  if (result.needsGeminiSync === true || result.isEstimated === true) {
    return true
  }

  const source = (result.source ?? '').toLowerCase()

  // Timestamps nativos .lrc — não sobrescrever com IA
  if (
    source === 'custom-lrc' ||
    source === 'custom' ||
    source.includes('lrclib-synced')
  ) {
    return false
  }

  // Genius / ovh / plain / smart-sync sem LRC oficial
  return true
}
