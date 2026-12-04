/**
 * Enriquecimento em segundo plano de álbum / data de lançamento.
 * Cascata: Spotify (ID ou search) → iTunes Search API.
 */

import type { PlayerTrack } from '../store/usePlayerStore'
import {
  fetchSpotifyApi,
  getSpotifyAccessToken,
  isSpotifyCoolingDown,
  isValidSpotifyId,
  normalizeReleaseDateYmd,
} from './spotify'

export const META_CACHE_STORAGE_KEY = 'azuri_meta_cache_v1'
const META_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const META_CACHE_MAX_ENTRIES = 400

export type EnrichedTrackMetadata = {
  albumName?: string
  releaseDate?: string
  albumId?: string
  coverUrl?: string
  source: 'spotify' | 'itunes' | 'cache'
}

type CacheEntry = EnrichedTrackMetadata & {
  cachedAt: number
}

const memoryCache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<EnrichedTrackMetadata | null>>()

function isBlankMeta(value: string | null | undefined): boolean {
  const v = value?.trim()
  return !v || v === '—' || v.toLowerCase() === 'unknown' || v.toLowerCase() === 'n/a'
}

/** Álbum vazio ou legado SoundCloud (nome da faixa copiado para album). */
export function needsAlbumEnrichment(track: PlayerTrack): boolean {
  const name = track.album?.name?.trim()
  if (isBlankMeta(name)) return true
  if (
    name === track.name?.trim() &&
    isBlankMeta(track.album?.release_date)
  ) {
    return true
  }
  return false
}

export function needsReleaseDateEnrichment(track: PlayerTrack): boolean {
  return isBlankMeta(track.album?.release_date)
}

export function trackNeedsMetadataEnrichment(track: PlayerTrack): boolean {
  return needsAlbumEnrichment(track) || needsReleaseDateEnrichment(track)
}

function cleanTitleForSearch(title: string): string {
  return title
    .replace(/\s*[\(\[][^)\]]*feat\.?[^)\]]*[\)\]]/gi, '')
    .replace(/\s*[\(\[][^)\]]*(official|lyric|video|audio|visualizer|remaster)[^)\]]*[\)\]]/gi, '')
    .replace(/\s*[-–—]\s*(official|lyric|video).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function cacheKeyFor(track: PlayerTrack): string {
  const id = track.id?.trim()
  if (id) return `id:${id}`
  const title = cleanTitleForSearch(track.name || '').toLowerCase()
  const artist = (track.artists?.[0]?.name || '').trim().toLowerCase()
  return `q:${title}|${artist}`
}

function readDiskCache(): Record<string, CacheEntry> {
  try {
    const raw = localStorage.getItem(META_CACHE_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as Record<string, CacheEntry>
  } catch {
    return {}
  }
}

function writeDiskCache(map: Record<string, CacheEntry>) {
  try {
    const entries = Object.entries(map)
      .sort((a, b) => (b[1].cachedAt || 0) - (a[1].cachedAt || 0))
      .slice(0, META_CACHE_MAX_ENTRIES)
    localStorage.setItem(
      META_CACHE_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    )
  } catch {
    // quota / private mode
  }
}

function getCached(key: string): EnrichedTrackMetadata | null {
  const mem = memoryCache.get(key)
  if (mem && Date.now() - mem.cachedAt < META_CACHE_TTL_MS) {
    const { cachedAt: _c, ...rest } = mem
    void _c
    return { ...rest, source: 'cache' }
  }

  const disk = readDiskCache()[key]
  if (disk && Date.now() - disk.cachedAt < META_CACHE_TTL_MS) {
    memoryCache.set(key, disk)
    const { cachedAt: _c, ...rest } = disk
    void _c
    return { ...rest, source: 'cache' }
  }
  return null
}

function setCached(key: string, value: EnrichedTrackMetadata) {
  const entry: CacheEntry = { ...value, cachedAt: Date.now() }
  memoryCache.set(key, entry)
  const disk = readDiskCache()
  disk[key] = entry
  writeDiskCache(disk)
}

function normalizeMatchText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function scoreTrackMatch(
  candidateTitle: string,
  candidateArtist: string,
  targetTitle: string,
  targetArtist: string,
): number {
  const ct = normalizeMatchText(candidateTitle)
  const ca = normalizeMatchText(candidateArtist)
  const tt = normalizeMatchText(targetTitle)
  const ta = normalizeMatchText(targetArtist)

  let score = 0
  if (ct === tt) score += 50
  else if (ct.includes(tt) || tt.includes(ct)) score += 30
  else {
    const tWords = tt.split(' ').filter(Boolean)
    const hits = tWords.filter((w) => ct.includes(w)).length
    score += Math.min(20, hits * 5)
  }

  if (ca === ta) score += 40
  else if (ca.includes(ta) || ta.includes(ca)) score += 25
  else {
    const aWords = ta.split(' ').filter(Boolean)
    const hits = aWords.filter((w) => ca.includes(w)).length
    score += Math.min(15, hits * 5)
  }

  return score
}

type SpotifyTrackApi = {
  id?: string
  name?: string
  artists?: Array<{ name?: string }>
  album?: {
    id?: string
    name?: string
    release_date?: string
    images?: Array<{ url?: string }> | null
  } | null
}

async function enrichFromSpotifyById(
  trackId: string,
): Promise<EnrichedTrackMetadata | null> {
  if (isSpotifyCoolingDown()) return null
  try {
    const token = await getSpotifyAccessToken()
    const res = await fetchSpotifyApi(
      `https://api.spotify.com/v1/tracks/${encodeURIComponent(trackId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!res?.ok) return null
    const data = (await res.json()) as SpotifyTrackApi
    const albumName = data.album?.name?.trim()
    const releaseDate = normalizeReleaseDateYmd(data.album?.release_date)
    if (!albumName && !releaseDate) return null
    return {
      albumName: albumName || (releaseDate ? 'Single' : undefined),
      releaseDate,
      albumId: data.album?.id,
      coverUrl: data.album?.images?.[0]?.url,
      source: 'spotify',
    }
  } catch {
    return null
  }
}

async function enrichFromSpotifySearch(
  title: string,
  artist: string,
): Promise<EnrichedTrackMetadata | null> {
  if (isSpotifyCoolingDown()) return null
  const q = `${title} ${artist}`.trim()
  if (!q) return null

  try {
    const token = await getSpotifyAccessToken()
    const res = await fetchSpotifyApi(
      `https://api.spotify.com/v1/search?type=track&limit=5&q=${encodeURIComponent(q)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!res?.ok) return null
    const data = (await res.json()) as {
      tracks?: { items?: Array<SpotifyTrackApi | null> }
    }

    let best: { score: number; meta: EnrichedTrackMetadata } | null = null
    for (const item of data.tracks?.items ?? []) {
      if (!item?.name) continue
      const candidateArtist =
        item.artists?.map((a) => a.name).filter(Boolean).join(', ') || ''
      const score = scoreTrackMatch(
        item.name,
        candidateArtist,
        title,
        artist,
      )
      if (score < 45) continue
      const albumName = item.album?.name?.trim()
      const releaseDate = normalizeReleaseDateYmd(item.album?.release_date)
      if (!albumName && !releaseDate) continue
      const meta: EnrichedTrackMetadata = {
        albumName: albumName || (releaseDate ? 'Single' : undefined),
        releaseDate,
        albumId: item.album?.id,
        coverUrl: item.album?.images?.[0]?.url,
        source: 'spotify',
      }
      if (!best || score > best.score) best = { score, meta }
    }
    return best?.meta ?? null
  } catch {
    return null
  }
}

type ItunesSongResult = {
  trackName?: string
  artistName?: string
  collectionName?: string
  releaseDate?: string
  collectionId?: number
  artworkUrl100?: string
}

async function enrichFromItunes(
  title: string,
  artist: string,
): Promise<EnrichedTrackMetadata | null> {
  const q = `${title} ${artist}`.trim()
  if (!q) return null

  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&limit=5`,
    )
    if (!res.ok) return null
    const data = (await res.json()) as { results?: ItunesSongResult[] }

    let best: { score: number; meta: EnrichedTrackMetadata } | null = null
    for (const item of data.results ?? []) {
      if (!item.trackName) continue
      const score = scoreTrackMatch(
        item.trackName,
        item.artistName || '',
        title,
        artist,
      )
      if (score < 40) continue
      const releaseDate = normalizeReleaseDateYmd(item.releaseDate)
      let albumName = item.collectionName?.trim()
      if (!albumName && releaseDate) albumName = 'Single'
      if (!albumName && !releaseDate) continue
      const meta: EnrichedTrackMetadata = {
        albumName,
        releaseDate,
        albumId: item.collectionId ? String(item.collectionId) : undefined,
        coverUrl: item.artworkUrl100?.replace('100x100bb', '300x300bb'),
        source: 'itunes',
      }
      if (!best || score > best.score) best = { score, meta }
    }
    return best?.meta ?? null
  } catch {
    return null
  }
}

/**
 * Busca álbum + data de lançamento em segundo plano.
 * Retorna null se nada útil for encontrado.
 */
export async function enrichTrackMetadata(
  track: PlayerTrack,
): Promise<EnrichedTrackMetadata | null> {
  if (!track?.id && !track?.name) return null
  if (!trackNeedsMetadataEnrichment(track)) return null

  const key = cacheKeyFor(track)
  const cached = getCached(key)
  if (cached) {
    // Cache só ajuda se preenche o que falta
    const fillsAlbum =
      needsAlbumEnrichment(track) && !isBlankMeta(cached.albumName)
    const fillsDate =
      needsReleaseDateEnrichment(track) && !isBlankMeta(cached.releaseDate)
    if (fillsAlbum || fillsDate) return cached
  }

  const existing = inFlight.get(key)
  if (existing) return existing

  const run = (async (): Promise<EnrichedTrackMetadata | null> => {
    const title = cleanTitleForSearch(track.name || '')
    const artist =
      track.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
      track.artists?.[0]?.name ||
      ''

    let result: EnrichedTrackMetadata | null = null

    if (isValidSpotifyId(track.id)) {
      result = await enrichFromSpotifyById(track.id)
    }

    if (!result) {
      result = await enrichFromSpotifySearch(title, artist)
    }

    if (!result) {
      result = await enrichFromItunes(title, artist)
    }

    if (result) {
      // Single: data ok, coleção vazia
      if (result.releaseDate && isBlankMeta(result.albumName)) {
        result = { ...result, albumName: 'Single' }
      }
      setCached(key, result)
    }

    return result
  })()

  inFlight.set(key, run)
  try {
    return await run
  } finally {
    inFlight.delete(key)
  }
}

/** Aplica enriquecimento sobre um PlayerTrack sem perder capa/imagens. */
export function mergeEnrichedMetadata(
  track: PlayerTrack,
  enriched: EnrichedTrackMetadata,
): PlayerTrack {
  const nextAlbumName = needsAlbumEnrichment(track)
    ? enriched.albumName?.trim() || track.album?.name
    : track.album?.name
  const nextRelease = needsReleaseDateEnrichment(track)
    ? enriched.releaseDate || track.album?.release_date
    : track.album?.release_date

  const existingImages = track.album?.images
  const images =
    existingImages && existingImages.length > 0
      ? existingImages
      : enriched.coverUrl
        ? [{ url: enriched.coverUrl }]
        : existingImages ?? null

  return {
    ...track,
    album: {
      ...track.album,
      id: track.album?.id || enriched.albumId,
      name: nextAlbumName,
      release_date: nextRelease,
      images,
    },
  }
}

/** Formata release_date para o card expandido (YYYY-MM-DD ou YYYY). */
export function formatReleaseDateForDisplay(
  value: string | null | undefined,
): string | null {
  if (isBlankMeta(value)) return null
  const raw = value!.trim()
  if (/^\d{4}$/.test(raw)) return raw
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10)
  const ymd = normalizeReleaseDateYmd(raw)
  return ymd ?? raw.slice(0, 10)
}
