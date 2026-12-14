import { searchGlobalCatalog } from './catalogSearch'
import type { UserRelease } from './creatorService'
import {
  globalTrackToExplore,
  mapPublicRelease,
  type ExploreTrack,
} from './exploreCatalog'
import {
  fetchLyrics,
  parseLrc,
  stripCypherOrderBlock,
  type LyricLine,
  type LyricsResult,
} from './lyricsService'
import { getPublicReleases } from './releasesService'
import { normalizeGenreToken } from '../utils/genreMatch'
import { getPublicNick } from '../utils/userIdentity'

const PUBLIC_RELEASES_LIMIT = 100
const PUBLIC_RELEASES_TTL_MS = 1000 * 60 * 2
const STUDIO_RESULTS_LIMIT = 6
const GLOBAL_RESULTS_LIMIT = 16

/** Faixa pesquisável no palco: Studio traz a letra nativa cadastrada pelo artista. */
export type LiveLyricsTrack = ExploreTrack & { nativeLyrics?: string }

export type LyricsAvailability = 'checking' | 'synced' | 'plain' | 'none' | 'unknown'

export type LiveLyricsData = {
  /** Versos com timestamp reais (LRC oficial / Azuri AI); vazio em letra completa. */
  syncedLines: LyricLine[]
  /** Versos para exibição/cópia; '' marca quebra de estrofe na letra completa. */
  textLines: string[]
  isSynced: boolean
  /** Compensação automática de intro de clipe (`currentTime + offset`). */
  offset: number
}

let publicReleasesCache: {
  at: number
  asGuest: boolean
  promise: Promise<UserRelease[]>
} | null = null

function loadPublicReleases(asGuest: boolean): Promise<UserRelease[]> {
  if (
    publicReleasesCache &&
    publicReleasesCache.asGuest === asGuest &&
    Date.now() - publicReleasesCache.at < PUBLIC_RELEASES_TTL_MS
  ) {
    return publicReleasesCache.promise
  }
  const promise = getPublicReleases(PUBLIC_RELEASES_LIMIT, { asGuest }).catch((error) => {
    publicReleasesCache = null
    throw error
  })
  publicReleasesCache = { at: Date.now(), asGuest, promise }
  return promise
}

/** Só faixas do Azuri Studio que têm letra cadastrada entram no palco. */
async function searchStudioLyrics(query: string, asGuest: boolean): Promise<LiveLyricsTrack[]> {
  const q = normalizeGenreToken(query.replace(/^@+/, ''))
  if (!q) return []
  const releases = await loadPublicReleases(asGuest)
  const results: LiveLyricsTrack[] = []

  for (const release of releases) {
    const mapped = mapPublicRelease(release)
    if (!mapped) continue
    const lyricsById = new Map(release.tracks.map((track) => [track.id, track.lyrics?.trim() ?? '']))
    const releaseMatches = normalizeGenreToken(
      [
        release.title,
        getPublicNick(release.artistHandle, ''),
        getPublicNick(release.artistName, ''),
      ].join(' '),
    ).includes(q)

    for (const track of mapped.tracks) {
      const nativeLyrics = lyricsById.get(track.id)
      if (!nativeLyrics) continue
      if (releaseMatches || normalizeGenreToken(track.title).includes(q)) {
        results.push({ ...track, nativeLyrics })
      }
    }
  }

  return results.slice(0, STUDIO_RESULTS_LIMIT)
}

function dedupeTracks(tracks: LiveLyricsTrack[]): LiveLyricsTrack[] {
  const seen = new Set<string>()
  return tracks.filter((track) => {
    const key = `${normalizeGenreToken(track.title)}|${normalizeGenreToken(
      track.artistNames?.[0] ?? track.artistNick,
    )}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export type LiveLyricsSearchResult = {
  tracks: LiveLyricsTrack[]
  globalFailed: boolean
}

/** Mesma busca do Explorar: Azuri Studio (com letra) + catálogo global. */
export async function searchLiveLyricsTracks(
  query: string,
  signal: AbortSignal,
  asGuest: boolean,
): Promise<LiveLyricsSearchResult> {
  const [studioSettled, globalSettled] = await Promise.allSettled([
    searchStudioLyrics(query, asGuest),
    searchGlobalCatalog(query, signal),
  ])
  if (signal.aborted) throw new DOMException('Busca cancelada', 'AbortError')
  if (studioSettled.status === 'rejected') {
    console.warn('[Azuri] Letras ao Vivo: falha na busca do Studio:', studioSettled.reason)
  }

  const studio = studioSettled.status === 'fulfilled' ? studioSettled.value : []
  const global =
    globalSettled.status === 'fulfilled'
      ? globalSettled.value.tracks.slice(0, GLOBAL_RESULTS_LIMIT).map(globalTrackToExplore)
      : []

  return {
    tracks: dedupeTracks([...studio, ...global]),
    globalFailed: globalSettled.status === 'rejected',
  }
}

/** Mantém no máximo uma linha em branco entre estrofes. */
function toTextLines(text: string): string[] {
  const lines: string[] = []
  for (const raw of stripCypherOrderBlock(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line && (lines.length === 0 || lines[lines.length - 1] === '')) continue
    lines.push(line)
  }
  while (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function fromNativeLyrics(raw: string): LiveLyricsData | null {
  const synced = parseLrc(raw)
  if (synced.length > 0) {
    return {
      syncedLines: synced,
      textLines: synced.map((line) => line.text),
      isSynced: true,
      offset: 0,
    }
  }
  const textLines = toTextLines(raw)
  if (textLines.length === 0) return null
  return { syncedLines: [], textLines, isSynced: false, offset: 0 }
}

/** Timestamps estimados (smart sync de plainLyrics) não contam como sync ao vivo. */
function fromLyricsResult(result: LyricsResult): LiveLyricsData | null {
  if (result.synced && !result.isEstimated && result.lines.length > 0) {
    return {
      syncedLines: result.lines,
      textLines: result.lines.map((line) => line.text),
      isSynced: true,
      offset: result.suggestedOffset ?? 0,
    }
  }
  const plain = result.plainText?.trim() || result.lines.map((line) => line.text).join('\n')
  const textLines = toTextLines(plain)
  if (textLines.length === 0) return null
  return { syncedLines: [], textLines, isSynced: false, offset: 0 }
}

const lyricsByTrackId = new Map<string, Promise<LiveLyricsData | null>>()

/** Mesma cascata do player logado (sessão → cache → LRCLIB → Genius), memoizada por faixa. */
export function loadLiveLyrics(track: LiveLyricsTrack): Promise<LiveLyricsData | null> {
  const cached = lyricsByTrackId.get(track.id)
  if (cached) return cached

  const promise = (async () => {
    if (track.nativeLyrics) return fromNativeLyrics(track.nativeLyrics)
    const result = await fetchLyrics({
      trackId: track.externalId ?? track.id,
      trackName: track.title,
      artistName: track.artistNames?.[0] ?? track.artistNick,
      albumName: track.releaseTitle,
      durationMs: track.durationSec > 0 ? track.durationSec * 1000 : undefined,
    })
    return result ? fromLyricsResult(result) : null
  })().catch((error: unknown) => {
    console.warn('[Azuri] Letras ao Vivo: falha ao carregar letra:', error)
    lyricsByTrackId.delete(track.id)
    return null
  })

  lyricsByTrackId.set(track.id, promise)
  return promise
}

export function lyricsAvailability(data: LiveLyricsData | null): LyricsAvailability {
  if (!data) return 'none'
  return data.isSynced ? 'synced' : 'plain'
}

/**
 * Disponibilidade sem rede: só Studio (nativeLyrics). Catálogo global fica
 * `unknown` até o usuário clicar e `loadLiveLyrics` buscar no lrclib.
 */
export function localLyricsAvailability(track: LiveLyricsTrack): LyricsAvailability {
  if (!track.nativeLyrics?.trim()) return 'unknown'
  return lyricsAvailability(fromNativeLyrics(track.nativeLyrics))
}

/** Busca binária do verso ativo para o relógio da prévia. */
export function findActiveLyricIndex(lines: LyricLine[], time: number): number {
  let low = 0
  let high = lines.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (lines[mid].time <= time) {
      found = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return found
}
