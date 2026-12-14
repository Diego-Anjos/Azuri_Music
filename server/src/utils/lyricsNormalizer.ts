export type LyricsSearchVariant = {
  title: string
  artist: string
  query: string
}

/** Confiança mínima (0–100) para aceitar/exibir letra automaticamente. */
export const MIN_LYRICS_CONFIDENCE = 80

/**
 * Remove tags de produção / MV — NUNCA trunca palavras do título.
 * CORE//UNBREAKABLE → CORE UNBREAKABLE (nome integral).
 */
export function cleanLyricsTitle(rawTitle: string): string {
  return rawTitle
    .replace(/\/\/+/g, ' ')
    .replace(/[\/|｜]+/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    // Aspas japonesas: Not Tonight「ほんとに」 → Not Tonight (original fica na 1ª tentativa)
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ')
    .replace(
      /\s*[([{]?\s*(feat\.?|ft\.?|featuring|prod\.?|produced by|prod by|w\/|with)\s+[^)\]}]*[)\]}]?/gi,
      ' ',
    )
    .replace(
      /\s*[([{][^)\]}]*(official|audio|video|lyric|visuali[sz]er|remaster(?:ed)?|radio edit|explicit|clean|mv|sped\s*up|slowed(?:\s*\+?\s*reverb)?|nightcore|instrumental)[^)\]}]*[)\]}]/gi,
      ' ',
    )
    .replace(
      /\s*[-–—]\s*(remaster(?:ed)?|single|official|lyric|audio|video|mv|sped\s*up|slowed|radio edit).*$/i,
      ' ',
    )
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/[^\p{L}\p{N}\s'.&+-]/gu, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * Extrai o artista principal (antes de ,, &, feat., ft., x)
 * e remove hashtags/tags de coletivo.
 */
export function cleanLyricsArtist(rawArtist: string): string {
  const withoutTags = rawArtist
    .replace(/#\w+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()

  const primary =
    withoutTags
      .split(/\s*(?:,|&| feat\.?| ft\.?| featuring|\sx\s|\sX\s)\s+/i)[0]
      ?.trim() || withoutTags

  return primary
    .replace(
      /\s*[-–—]?\s*\b(topic|official|vevo|records|music|channel)\b.*$/i,
      '',
    )
    .replace(/[^\p{L}\p{N}\s'.&+-]/gu, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function variantKey(title: string, artist: string): string {
  return `${artist.toLowerCase()}::${title.toLowerCase()}`
}

/**
 * Partes de título a partir de colchetes CJK / latinos.
 * Ex.: "Psycho「最高」" → ["Psycho「最高」", "Psycho", "最高"]
 */
export function extractCjkBracketTitleParts(rawTitle: string): string[] {
  const raw = rawTitle.trim()
  if (!raw) return []

  const parts: string[] = []
  const seen = new Set<string>()
  const pushPart = (value: string) => {
    const cleaned = value.replace(/\s{2,}/g, ' ').trim()
    if (!cleaned) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    parts.push(cleaned)
  }

  pushPart(raw)

  // Conteúdo dentro de 「」『』【】[] 
  const bracketRe = /[「『【\[]([^」』】\]]+)[」』】\]]/g
  let match: RegExpExecArray | null
  while ((match = bracketRe.exec(raw)) !== null) {
    pushPart(match[1] ?? '')
  }

  // Base sem colchetes CJK / quadrados (Psycho「最高」 → Psycho)
  const withoutBrackets = raw
    .replace(/[「『【][^」』】]*[」』】]/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[「」『』【】]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  pushPart(withoutBrackets)

  // Só CJK (útil quando o LRCLIB indexa o nome japonês)
  const cjkOnly = raw
    .replace(/[^\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\s]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (cjkOnly && cjkOnly !== withoutBrackets) pushPart(cjkOnly)

  return parts
}

/**
 * Gera pares de busca do mais específico ao mais amplo.
 * Inclui variações CJK/colchetes e só o artista principal.
 * Nunca gera variantes titleOnly (artista vazio) — evita homônimos.
 */
export function buildSearchVariants(
  rawTitle: string,
  rawArtist: string,
): LyricsSearchVariant[] {
  const variants: LyricsSearchVariant[] = []
  const seen = new Set<string>()

  const push = (title: string, artist: string) => {
    const cleanTitle = title.trim()
    const cleanArtist = artist.trim()
    if (!cleanTitle || !cleanArtist) return
    const key = variantKey(cleanTitle, cleanArtist)
    if (seen.has(key)) return
    seen.add(key)
    variants.push({
      title: cleanTitle,
      artist: cleanArtist,
      query: `${cleanArtist} ${cleanTitle}`,
    })
  }

  const originalTitle = rawTitle.trim()
  const titleFull = cleanLyricsTitle(rawTitle)
  const artistPrimary = cleanLyricsArtist(rawArtist)
  if (!artistPrimary) return variants

  // Genius: título original primeiro (CORE//UNBREAKABLE), depois limpo
  if (
    originalTitle &&
    originalTitle.toLowerCase() !== titleFull.toLowerCase()
  ) {
    push(originalTitle, artistPrimary)
  }

  push(titleFull, artistPrimary)

  // Variações CJK/colchetes: "Psycho「最高」" → Psycho + 最高
  for (const part of extractCjkBracketTitleParts(rawTitle)) {
    push(part, artistPrimary)
    const cleanedPart = cleanLyricsTitle(part)
    if (cleanedPart) push(cleanedPart, artistPrimary)
  }

  // Artista bruto limpo só de hashtags (pode ajudar Genius/SoundCloud)
  const artistLoose = rawArtist.replace(/#\w+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (artistLoose && artistLoose.toLowerCase() !== artistPrimary.toLowerCase()) {
    const loosePrimary = cleanLyricsArtist(artistLoose)
    if (loosePrimary) {
      if (
        originalTitle &&
        originalTitle.toLowerCase() !== titleFull.toLowerCase()
      ) {
        push(originalTitle, loosePrimary)
      }
      push(titleFull, loosePrimary)
      for (const part of extractCjkBracketTitleParts(rawTitle)) {
        push(part, loosePrimary)
      }
    }
  }

  // Fallback: barras → espaço sem truncar, se limpeza esvaziou
  if (variants.length === 0) {
    const fallbackTitle = rawTitle
      .replace(/\/\/+/g, ' ')
      .replace(/[\/|｜]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
    const fallbackArtist = artistPrimary || rawArtist.trim()
    push(fallbackTitle, fallbackArtist)
  }

  return variants
}

/** Similaridade por sobreposição de tokens (0–1). */
export function tokenSimilarity(a: string, b: string): number {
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

export function durationClose(
  candidateSec: number | null | undefined,
  targetSec: number | null | undefined,
  tolerance = 5,
): boolean {
  if (targetSec == null || targetSec <= 0) return true
  if (candidateSec == null || candidateSec <= 0) return true
  return Math.abs(candidateSec - targetSec) <= tolerance
}

/** Tolerância estrita para aceitar LRC real do LRCLIB search (≤3s). */
export const STRICT_LRC_DURATION_TOLERANCE = 3

/** Diff de duração acima disso penaliza fortemente o ranking. */
export const LYRICS_DURATION_PENALTY_THRESHOLD_SEC = 3

/**
 * Duration Gatekeeper para letras:
 * rejeita se |track − candidate| > max(20s, 15% da duração da faixa).
 * Sem duração em um dos lados → não bloqueia (fonte sem metadado).
 */
export function isLyricsDurationMatch(
  trackDurationSec: number | null | undefined,
  candidateDurationSec: number | null | undefined,
): boolean {
  if (trackDurationSec == null || trackDurationSec <= 0) return true
  if (candidateDurationSec == null || candidateDurationSec <= 0) return true
  const diff = Math.abs(trackDurationSec - candidateDurationSec)
  const maxDiff = Math.max(20, trackDurationSec * 0.15)
  return diff <= maxDiff
}

/**
 * Offset sugerido quando o áudio do YouTube/MV é mais longo que o LRC oficial
 * (intro de clipe ~8–30s). Negativo → atrasa o relógio da letra
 * (`audio.currentTime + offset`).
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
  if (delta >= 8 && delta <= 30) {
    return Number((-delta).toFixed(2))
  }
  if (delta > 4 && delta < 8) {
    return Number((-delta).toFixed(2))
  }
  return 0
}

/** Primeiro timestamp [mm:ss.xx] de um bloco LRC. */
export function parseFirstLrcTimestamp(lrc: string | null | undefined): number | null {
  if (!lrc?.trim()) return null
  const match = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/.exec(lrc)
  if (!match) return null
  const mins = Number(match[1])
  const secs = Number(match[2])
  const frac = match[3] ?? '0'
  const fraction =
    frac.length === 1
      ? Number(frac) / 10
      : frac.length === 2
        ? Number(frac) / 100
        : Number(frac) / 1000
  const time = mins * 60 + secs + fraction
  return Number.isFinite(time) ? time : null
}

/** Normaliza artista para comparação: minúsculas, sem acentos/#tags/sufixos técnicos. */
export function normalizeArtistForMatch(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/#\w+/g, ' ')
    .replace(/\b(feat\.?|ft\.?|featuring|prod\.?|produced by|prod by)\b/gi, ' ')
    // Sufixos de canal/arquivo (NÃO remove "band" de nomes como bandxz)
    .replace(
      /\b(-?\s*)?(topic|tema|official|vevo|records|archive|music|channel)\b/gi,
      ' ',
    )
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const ARTIST_SPLIT_RE = /\s*(?:,|&| feat\.?| ft\.?| featuring|\sx\s|\sX\s)\s+/i

/** Separa colaborações em artistas individuais já normalizados. */
export function splitArtistList(raw: string): string[] {
  return raw
    .split(ARTIST_SPLIT_RE)
    .map((part) => normalizeArtistForMatch(part))
    .filter(Boolean)
}

/** Nome completo do artista como token contíguo (evita 'ann' ⊂ 'shannon'). */
function containsFullArtistName(haystack: string, artist: string): boolean {
  if (!haystack || !artist) return false
  if (haystack === artist) return true
  const escaped = artist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`)
  return re.test(haystack)
}

/**
 * Artist Gatekeeper: exige o artista principal da faixa no candidato.
 * Igualdade exata após limpeza, ou substring completa do nome
 * (ex.: 'koseki bijou' dentro de 'koseki bijou topic').
 * Sem fuzzy por token isolado — 'remilia bandxz' ≠ 'fly by midnight'.
 */
export function isArtistMatch(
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

  // Candidato cujo nome completo cabe no esperado (canal mais curto / primary)
  if (
    candidateParts.some(
      (part) => part.length >= 3 && containsFullArtistName(primary, part),
    )
  ) {
    return true
  }

  return false
}

/**
 * Normalização estrita de título para match de letras:
 * equaliza pontuação (//, /, -, :, colchetes) — CORE//UNBREAKABLE ≡ CORE UNBREAKABLE;
 * remove só tags técnicas (Official Audio, Visualizer, prod…);
 * mantém Pt. 2, Remix, anos e números relevantes quando fazem parte do nome.
 */
export function normalizeStrictTitle(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\/\/+/g, ' ')
    .replace(/[\/|｜]+/g, ' ')
    .replace(/[-–—:_]+/g, ' ')
    // Remove tags entre parênteses/colchetes (Official Audio, MV, Remix tag…)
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

const TRANSLATION_META_TERMS = [
  'translations',
  'traduções',
  'traducciones',
  'traductions',
  'übersetzungen',
  'ubersetzungen',
  'tradução',
  'traducao',
  '日本語訳',
  '한국어',
  'romanized',
  'romanização',
  'romanizacao',
  'translated',
  'genius brasil',
  'genius japanese',
  'genius korea',
  'genius translations',
] as const

/**
 * Detecta páginas/metadados de tradução Genius (e similares).
 * Só rejeita se o termo NÃO fizer parte do título original esperado.
 */
export function isTranslationMetadata(
  text: string,
  expectedTitle?: string,
): boolean {
  const hay = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
  if (!hay) return false

  const expected = (expectedTitle ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()

  for (const term of TRANSLATION_META_TERMS) {
    if (hay.includes(term) && !expected.includes(term)) return true
  }
  return false
}

/**
 * Match rigoroso título (≥90% tokens ou exato) + artista principal confirmado.
 * Impede puxar outra faixa parecida / homônima de outro artista.
 */
export function isStrictTrackMatch(
  expectedTitle: string,
  expectedArtist: string,
  candidateTitle: string,
  candidateArtist: string,
): boolean {
  if (!expectedTitle?.trim() || !candidateTitle?.trim()) return false
  if (!isArtistMatch(expectedArtist, candidateArtist)) return false

  if (
    isTranslationMetadata(candidateTitle, expectedTitle) ||
    isTranslationMetadata(candidateArtist, expectedTitle)
  ) {
    return false
  }

  const expected = normalizeStrictTitle(expectedTitle)
  const candidate = normalizeStrictTitle(candidateTitle)
  if (!expected || !candidate) return false
  if (expected === candidate) return true
  return tokenSimilarity(expected, candidate) >= 0.9
}

/**
 * Pontuação de confiança 0–100 para um candidato de letra.
 * Peso máximo: título exato + artista principal.
 * Penaliza |Δduração| > 3s. Exibir só se >= MIN_LYRICS_CONFIDENCE.
 */
export function lyricsMatchConfidence(options: {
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

  if (
    isTranslationMetadata(candidateTitle, expectedTitle) ||
    isTranslationMetadata(candidateArtist, expectedTitle)
  ) {
    return 0
  }

  const expected = normalizeStrictTitle(expectedTitle)
  const candidate = normalizeStrictTitle(candidateTitle)
  if (!expected || !candidate) return 0

  const exactTitle = expected === candidate
  const titleSim = exactTitle ? 1 : tokenSimilarity(expected, candidate)
  if (titleSim < 0.9) return 0

  // Base: similaridade de título + artista principal confirmado
  let score = Math.round(titleSim * 40)
  score += 35

  // Peso máximo: correspondência exata título + artista principal
  if (exactTitle) {
    score += 20
  }

  if (
    trackDurationSec != null &&
    trackDurationSec > 0 &&
    candidateDurationSec != null &&
    candidateDurationSec > 0
  ) {
    const diff = Math.abs(trackDurationSec - candidateDurationSec)
    if (diff === 0) score += 15
    else if (diff <= LYRICS_DURATION_PENALTY_THRESHOLD_SEC) score += 12
    else {
      // Penalidade crescente acima de 3s (não só deixa de dar bônus)
      score -= Math.min(45, Math.round((diff - LYRICS_DURATION_PENALTY_THRESHOLD_SEC) * 7))
    }
  } else {
    score += 5
  }

  return Math.max(0, Math.min(100, score))
}

/**
 * Ranking completo de candidato (confiança + bônus LRC − penalidade de duração).
 * Usado para ordenar hits do LRCLIB / search aberta.
 */
export function rankLyricsCandidate(options: {
  expectedTitle: string
  expectedArtist: string
  candidateTitle: string
  candidateArtist: string
  trackDurationSec?: number | null
  candidateDurationSec?: number | null
  hasSynced?: boolean
}): number {
  const confidence = lyricsMatchConfidence(options)
  if (confidence < MIN_LYRICS_CONFIDENCE) return -1

  let score = confidence
  if (options.hasSynced) score += 3

  const track = options.trackDurationSec
  const cand = options.candidateDurationSec
  if (
    track != null &&
    track > 0 &&
    cand != null &&
    cand > 0
  ) {
    const diff = Math.abs(cand - track)
    if (diff > LYRICS_DURATION_PENALTY_THRESHOLD_SEC) {
      score -= (diff - LYRICS_DURATION_PENALTY_THRESHOLD_SEC) * 6
    }
  }

  return score
}

/**
 * Rejeita press-releases, links comerciais e tracklists de vinil/álbum.
 */
export function isValidLyricsText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed === '♪ Instrumental ♪') return true

  const lower = trimmed.toLowerCase()

  if (/https?:\/\//i.test(trimmed)) return false
  if (
    /\b(lnk\.to|spotify\.com|soundcloud\.com|youtube\.com|youtu\.be|bandcamp\.com)\b/i.test(
      lower,
    )
  ) {
    return false
  }

  if (
    /\b(pre-?order\s*:|release date\s*:|format\s*:\s*digital|tracklist\s*:|catalogue\s*:|catalog\s*:|label\s*:)\b/i.test(
      lower,
    )
  ) {
    return false
  }

  if (/\bvinyl\b/i.test(lower) && /\b(format|release|pre-?order|tracklist)\b/i.test(lower)) {
    return false
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const tracklistLines = lines.filter((line) =>
    /^(?:[AB]\d*|[0-9]{1,2})\s*[-.)]\s+\S+/i.test(line) ||
    /^[AB]\s*-\s+\S+/i.test(line),
  )
  if (tracklistLines.length >= 3) return false

  return true
}
