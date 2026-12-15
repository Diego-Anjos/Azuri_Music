/**
 * Descoberta de artistas/faixas relacionadas (Deezer + colaboradores + Gemini).
 * Cache LRU compartilhado + coalescing in-flight por artista normalizado.
 */
import { GoogleGenAI, Type } from '@google/genai'
import type { Request, Response } from 'express'
import { LRUCache } from './memoryCache.js'
import { coalesceAsync } from './requestCoalesce.js'
import { sanitizeSearchText } from './security.js'

const RELATED_TIMEOUT_MS = 5_000
const RELATED_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const GEMINI_SCENE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const RELATED_CACHE_MAX = 500
const DEFAULT_RELATED_LIMIT = 8
const MAX_RELATED_LIMIT = 16
const MIN_RELATED_BEFORE_GEMINI = 4
const FEED_MAX_PARALLEL_SEEDS = 3
const MAX_TRACKS_PER_ARTIST = 2

const GEMINI_KEY_PLACEHOLDER = /COLE_SUA_CHAVE|sua_chave_aqui|your[_-]?key/i
const GEMINI_MODEL_CHAIN = [
  'gemini-2.5-flash',
  'gemini-3.5-flash-lite',
] as const

/** Artistas mainstream genéricos — Gemini não deve sugerir fora do subgênero. */
const MAINSTREAM_BLOCKLIST = new Set(
  [
    'taylor swift',
    'drake',
    'the weeknd',
    'bad bunny',
    'ed sheeran',
    'ariana grande',
    'justin bieber',
    'beyonce',
    'beyoncé',
    'rihanna',
    'coldplay',
    'imagine dragons',
    'bruno mars',
    'dua lipa',
    'billie eilish',
    'post malone',
    'eminem',
    'kanye west',
    'travis scott',
    'harry styles',
    'adele',
    'lady gaga',
    'shakira',
    'maroon 5',
    'one direction',
    'bts',
    'blackpink',
  ].map((n) => n.toLowerCase()),
)

export type RelatedArtistResult = {
  name: string
  avatarUrl: string | null
  reason: string
  score: number
}

export type RelatedSampleTrack = {
  id: string
  title: string
  artist: string
  artists: string[]
  coverUrl: string | null
  durationMs: number
  previewUrl: string | null
  source: 'deezer' | 'collaborator' | 'gemini'
}

export type RelatedRecommendationsPayload = {
  seedArtist: string
  relatedArtists: RelatedArtistResult[]
  sampleTracks: RelatedSampleTrack[]
}

export type FeedRequestBody = {
  topArtists?: unknown
  recentTracks?: unknown
  excludeTrackKeys?: unknown
  excludeArtists?: unknown
  genres?: unknown
}

export type FeedTrack = {
  id: string
  title: string
  artist: string
  artists: string[]
  coverUrl: string | null
  durationMs: number
  previewUrl: string | null
  source: RelatedSampleTrack['source']
  seedArtist: string
  trackKey: string
}

export type FeedPayload = {
  heroTrack: FeedTrack | null
  recommendedArtists: RelatedArtistResult[]
  discoveryTracks: FeedTrack[]
}

type DeezerArtist = {
  id?: number
  name?: string
  picture_medium?: string | null
  picture_xl?: string | null
  picture?: string | null
  nb_fan?: number
}

type DeezerContributor = {
  id?: number
  name?: string
  role?: string
  type?: string
}

type DeezerTrack = {
  id?: number
  title?: string
  title_short?: string
  duration?: number
  preview?: string | null
  artist?: { id?: number; name?: string }
  album?: {
    cover_medium?: string | null
    cover_big?: string | null
    title?: string
  }
  contributors?: DeezerContributor[]
}

type GeminiSceneArtist = {
  name: string
  reason?: string
}

const relatedArtistCache = new LRUCache<string, RelatedRecommendationsPayload>(
  RELATED_CACHE_MAX,
  RELATED_CACHE_TTL_MS,
)

/** Cena Gemini cacheada 7 dias (chave = artista normalizado). */
const geminiSceneCache = new LRUCache<string, GeminiSceneArtist[]>(
  RELATED_CACHE_MAX,
  GEMINI_SCENE_TTL_MS,
)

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

export function normalizeArtistName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function trackKey(title: string, artist: string): string {
  return `${normalizeArtistName(artist)}::${normalizeArtistName(title)}`
}

function clampLimit(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw) : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RELATED_LIMIT
  return Math.min(MAX_RELATED_LIMIT, Math.max(1, Math.floor(n)))
}

function pickDeezerAvatar(artist: DeezerArtist | null | undefined): string | null {
  if (!artist) return null
  const url =
    artist.picture_xl?.trim() ||
    artist.picture_medium?.trim() ||
    artist.picture?.trim() ||
    ''
  if (!url) return null
  const lower = url.toLowerCase()
  if (
    /images\/artist\/\//i.test(lower) ||
    /\/artist\/\/+/i.test(lower) ||
    /default_artist/i.test(lower) ||
    /placeholder/i.test(lower)
  ) {
    return null
  }
  return url
}

async function fetchDeezerJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(RELATED_TIMEOUT_MS),
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch (error) {
    console.warn(
      '[related] Deezer fetch falhou:',
      url.slice(0, 80),
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

/**
 * Extrai co-artistas de títulos/créditos (feat./ft./w/, &, x, vírgula).
 * Sinal forte para underground/independentes.
 */
export function extractCollaborators(
  texts: string[],
  seedArtist: string,
): string[] {
  const seedKey = normalizeArtistName(seedArtist)
  const found = new Map<string, string>()

  const pushName = (raw: string) => {
    const cleaned = raw
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/["'`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned.length < 2 || cleaned.length > 80) return
    const key = normalizeArtistName(cleaned)
    if (!key || key === seedKey) return
    if (!found.has(key)) found.set(key, cleaned)
  }

  for (const text of texts) {
    if (!text?.trim()) continue
    const value = text.trim()

    const featMatch = value.match(
      /(?:feat\.?|ft\.?|featuring|with|w\/)\s+(.+)$/i,
    )
    if (featMatch?.[1]) {
      for (const part of featMatch[1].split(/[,&/]| x | X /)) {
        pushName(part)
      }
    }

    // "Artist A x Artist B" / "A & B" no começo do crédito (sem feat.)
    if (/^\s*[^()]+(?:\s+[xX&]\s+|\s+and\s+)[^()]+/i.test(value) && !/feat|ft\./i.test(value)) {
      const parts = value.split(/\s+[xX&]\s+|\s+and\s+/i)
      if (parts.length >= 2 && parts.length <= 4) {
        for (const part of parts) pushName(part)
      }
    }
  }

  return [...found.values()]
}

function scoreRelated(
  base: number,
  reasonBoost: number,
  index: number,
): number {
  return Math.max(
    0.05,
    Math.min(1, base + reasonBoost - index * 0.03),
  )
}

async function fetchDeezerRelatedLayer(seedArtist: string): Promise<{
  artists: RelatedArtistResult[]
  tracks: RelatedSampleTrack[]
  seedTopTexts: string[]
}> {
  const search = await fetchDeezerJson<{ data?: DeezerArtist[] }>(
    `https://api.deezer.com/search/artist?q=${encodeURIComponent(seedArtist)}&limit=1`,
  )
  const seed = search?.data?.[0]
  if (!seed?.id) {
    return { artists: [], tracks: [], seedTopTexts: [] }
  }

  const seedKey = normalizeArtistName(seedArtist)

  const [relatedRes, topRes] = await Promise.all([
    fetchDeezerJson<{ data?: DeezerArtist[] }>(
      `https://api.deezer.com/artist/${seed.id}/related?limit=10`,
    ),
    fetchDeezerJson<{ data?: DeezerTrack[] }>(
      `https://api.deezer.com/artist/${seed.id}/top?limit=5`,
    ),
  ])

  const artists: RelatedArtistResult[] = []
  const seen = new Set<string>([seedKey])
  for (const [index, item] of (relatedRes?.data ?? []).entries()) {
    const name = item?.name?.trim()
    if (!name) continue
    const key = normalizeArtistName(name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    artists.push({
      name,
      avatarUrl: pickDeezerAvatar(item),
      reason: 'Semelhante no grafo Deezer',
      score: scoreRelated(0.72, 0.08, index),
    })
  }

  const tracks: RelatedSampleTrack[] = []
  const seedTopTexts: string[] = []
  for (const item of topRes?.data ?? []) {
    const title = item?.title?.trim() || item?.title_short?.trim()
    if (!title || !item?.id) continue
    const primary =
      item.artist?.name?.trim() || seed.name?.trim() || seedArtist
    const contributors = (item.contributors ?? [])
      .map((c) => c.name?.trim())
      .filter((n): n is string => Boolean(n))
    const artistsList = [
      primary,
      ...contributors.filter(
        (n) => normalizeArtistName(n) !== normalizeArtistName(primary),
      ),
    ]
    seedTopTexts.push(title)
    for (const c of contributors) seedTopTexts.push(c)
    if (item.title) seedTopTexts.push(item.title)

    tracks.push({
      id: `dz-${item.id}`,
      title,
      artist: primary,
      artists: artistsList,
      coverUrl:
        item.album?.cover_big?.trim() ||
        item.album?.cover_medium?.trim() ||
        null,
      durationMs:
        typeof item.duration === 'number' ? item.duration * 1000 : 0,
      previewUrl: item.preview?.trim() || null,
      source: 'deezer',
    })
  }

  return { artists, tracks, seedTopTexts }
}

async function enrichCollaboratorLayer(
  collaboratorNames: string[],
  seedArtist: string,
): Promise<{
  artists: RelatedArtistResult[]
  tracks: RelatedSampleTrack[]
}> {
  const artists: RelatedArtistResult[] = []
  const tracks: RelatedSampleTrack[] = []
  const seedKey = normalizeArtistName(seedArtist)
  const unique = [...new Set(collaboratorNames.map((n) => n.trim()).filter(Boolean))]
  const capped = unique.slice(0, 8)

  await Promise.all(
    capped.map(async (name, index) => {
      const key = normalizeArtistName(name)
      if (!key || key === seedKey) return

      const search = await fetchDeezerJson<{ data?: DeezerArtist[] }>(
        `https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=1`,
      )
      const hit = search?.data?.[0]
      const displayName = hit?.name?.trim() || name
      artists.push({
        name: displayName,
        avatarUrl: pickDeezerAvatar(hit),
        reason: 'Colaboração / crédito nas faixas do artista',
        score: scoreRelated(0.9, 0.05, index),
      })

      if (!hit?.id) return
      const top = await fetchDeezerJson<{ data?: DeezerTrack[] }>(
        `https://api.deezer.com/artist/${hit.id}/top?limit=2`,
      )
      for (const item of top?.data ?? []) {
        const title = item?.title?.trim()
        if (!title || !item?.id) continue
        const primary = item.artist?.name?.trim() || displayName
        tracks.push({
          id: `dz-${item.id}`,
          title,
          artist: primary,
          artists: [primary],
          coverUrl:
            item.album?.cover_big?.trim() ||
            item.album?.cover_medium?.trim() ||
            null,
          durationMs:
            typeof item.duration === 'number' ? item.duration * 1000 : 0,
          previewUrl: item.preview?.trim() || null,
          source: 'collaborator',
        })
      }
    }),
  )

  return { artists, tracks }
}

function parseGeminiSceneJson(raw: string): GeminiSceneArtist[] {
  try {
    const parsed = JSON.parse(raw) as {
      artists?: Array<{ name?: unknown; reason?: unknown }>
    }
    if (!Array.isArray(parsed.artists)) return []
    const out: GeminiSceneArtist[] = []
    const seen = new Set<string>()
    for (const item of parsed.artists) {
      const name = typeof item?.name === 'string' ? item.name.trim() : ''
      if (!name) continue
      const key = normalizeArtistName(name)
      if (!key || seen.has(key) || MAINSTREAM_BLOCKLIST.has(key)) continue
      seen.add(key)
      out.push({
        name,
        reason:
          typeof item?.reason === 'string' && item.reason.trim()
            ? item.reason.trim().slice(0, 120)
            : 'Mesma cena / subgênero',
      })
      if (out.length >= 6) break
    }
    return out
  } catch {
    return []
  }
}

async function fetchGeminiSceneArtists(
  seedArtist: string,
): Promise<GeminiSceneArtist[]> {
  const cacheKey = normalizeArtistName(seedArtist)
  if (!cacheKey) return []

  const cached = geminiSceneCache.get(cacheKey)
  if (cached) return cached.value

  return coalesceAsync(`gemini-scene:${cacheKey}`, async () => {
    const again = geminiSceneCache.get(cacheKey)
    if (again) return again.value

    const apiKey = resolveGeminiApiKey()
    if (!apiKey) return []

    const ai = new GoogleGenAI({ apiKey })
    const prompt = [
      `Liste até 6 artistas REAIS da mesma cena/subgênero musical de "${seedArtist}".`,
      'Priorize underground, independentes e contemporâneos do mesmo nicho.',
      'Proibido sugerir pop/hip-hop mainstream genérico fora do subgênero do artista-semente.',
      'Responda só JSON: {"artists":[{"name":"...","reason":"por que mesma cena"}]}',
    ].join(' ')

    let lastError: unknown = null
    for (const model of GEMINI_MODEL_CHAIN) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                artists: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      reason: { type: Type.STRING },
                    },
                    required: ['name'],
                  },
                },
              },
              required: ['artists'],
            },
            temperature: 0.4,
          },
        })
        const text = response.text?.trim() ?? ''
        const artists = parseGeminiSceneJson(text)
        geminiSceneCache.set(cacheKey, artists, GEMINI_SCENE_TTL_MS)
        return artists
      } catch (error) {
        lastError = error
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[related] Gemini scene model=${model} failed:`, message)
      }
    }

    if (lastError) {
      console.warn(
        '[related] Gemini scene esgotou modelos:',
        lastError instanceof Error ? lastError.message : lastError,
      )
    }
    geminiSceneCache.set(cacheKey, [], Math.min(GEMINI_SCENE_TTL_MS, 60 * 60 * 1000))
    return []
  })
}

async function enrichGeminiLayer(
  seedArtist: string,
  existingKeys: Set<string>,
): Promise<{
  artists: RelatedArtistResult[]
  tracks: RelatedSampleTrack[]
}> {
  if (!isGeminiConfigured()) {
    return { artists: [], tracks: [] }
  }

  const scene = await fetchGeminiSceneArtists(seedArtist)
  const artists: RelatedArtistResult[] = []
  const tracks: RelatedSampleTrack[] = []

  for (const [index, item] of scene.entries()) {
    const key = normalizeArtistName(item.name)
    if (!key || existingKeys.has(key)) continue
    existingKeys.add(key)

    const search = await fetchDeezerJson<{ data?: DeezerArtist[] }>(
      `https://api.deezer.com/search/artist?q=${encodeURIComponent(item.name)}&limit=1`,
    )
    const hit = search?.data?.[0]
    const displayName = hit?.name?.trim() || item.name
    artists.push({
      name: displayName,
      avatarUrl: pickDeezerAvatar(hit),
      reason: item.reason || 'Mesma cena (Gemini)',
      score: scoreRelated(0.55, 0.04, index),
    })

    if (!hit?.id) continue
    const top = await fetchDeezerJson<{ data?: DeezerTrack[] }>(
      `https://api.deezer.com/artist/${hit.id}/top?limit=1`,
    )
    const track = top?.data?.[0]
    const title = track?.title?.trim()
    if (!title || !track?.id) continue
    const primary = track.artist?.name?.trim() || displayName
    tracks.push({
      id: `dz-${track.id}`,
      title,
      artist: primary,
      artists: [primary],
      coverUrl:
        track.album?.cover_big?.trim() ||
        track.album?.cover_medium?.trim() ||
        null,
      durationMs:
        typeof track.duration === 'number' ? track.duration * 1000 : 0,
      previewUrl: track.preview?.trim() || null,
      source: 'gemini',
    })
  }

  return { artists, tracks }
}

function mergeArtists(
  layers: RelatedArtistResult[][],
  limit: number,
  seedArtist: string,
): RelatedArtistResult[] {
  const seedKey = normalizeArtistName(seedArtist)
  const byKey = new Map<string, RelatedArtistResult>()
  for (const layer of layers) {
    for (const artist of layer) {
      const key = normalizeArtistName(artist.name)
      if (!key || key === seedKey) continue
      const prev = byKey.get(key)
      if (!prev || artist.score > prev.score) {
        byKey.set(key, {
          ...artist,
          avatarUrl: artist.avatarUrl || prev?.avatarUrl || null,
        })
      } else if (!prev.avatarUrl && artist.avatarUrl) {
        byKey.set(key, { ...prev, avatarUrl: artist.avatarUrl })
      }
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

function mergeTracks(
  layers: RelatedSampleTrack[][],
  limit: number,
): RelatedSampleTrack[] {
  const seen = new Set<string>()
  const out: RelatedSampleTrack[] = []
  for (const layer of layers) {
    for (const track of layer) {
      const key = trackKey(track.title, track.artist)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(track)
      if (out.length >= limit) return out
    }
  }
  return out
}

async function buildRelatedRecommendations(
  seedArtist: string,
  limit: number,
): Promise<RelatedRecommendationsPayload> {
  const deezer = await fetchDeezerRelatedLayer(seedArtist)

  const collabNames = extractCollaborators(
    [
      ...deezer.seedTopTexts,
      ...deezer.tracks.flatMap((t) => [t.title, ...t.artists]),
    ],
    seedArtist,
  )
  const collab = await enrichCollaboratorLayer(collabNames, seedArtist)

  let geminiArtists: RelatedArtistResult[] = []
  let geminiTracks: RelatedSampleTrack[] = []
  const preliminary = mergeArtists(
    [collab.artists, deezer.artists],
    limit,
    seedArtist,
  )
  if (preliminary.length < MIN_RELATED_BEFORE_GEMINI && isGeminiConfigured()) {
    const existing = new Set(
      preliminary.map((a) => normalizeArtistName(a.name)),
    )
    existing.add(normalizeArtistName(seedArtist))
    const gemini = await enrichGeminiLayer(seedArtist, existing)
    geminiArtists = gemini.artists
    geminiTracks = gemini.tracks
  }

  const relatedArtists = mergeArtists(
    [collab.artists, deezer.artists, geminiArtists],
    limit,
    seedArtist,
  )
  const sampleTracks = mergeTracks(
    [deezer.tracks, collab.tracks, geminiTracks],
    Math.max(limit, 10),
  )

  return {
    seedArtist,
    relatedArtists,
    sampleTracks,
  }
}

export async function getRelatedRecommendations(
  artistRaw: string,
  limit = DEFAULT_RELATED_LIMIT,
): Promise<RelatedRecommendationsPayload> {
  const seedArtist = sanitizeSearchText(artistRaw, 120)
  if (!seedArtist) {
    return { seedArtist: '', relatedArtists: [], sampleTracks: [] }
  }

  const cacheKey = normalizeArtistName(seedArtist)
  const cached = relatedArtistCache.get(cacheKey)
  if (cached) {
    return {
      seedArtist: cached.value.seedArtist,
      relatedArtists: cached.value.relatedArtists.slice(0, limit),
      sampleTracks: cached.value.sampleTracks.slice(0, Math.max(limit, 10)),
    }
  }

  return coalesceAsync(`related:${cacheKey}`, async () => {
    const again = relatedArtistCache.get(cacheKey)
    if (again) {
      return {
        seedArtist: again.value.seedArtist,
        relatedArtists: again.value.relatedArtists.slice(0, limit),
        sampleTracks: again.value.sampleTracks.slice(0, Math.max(limit, 10)),
      }
    }

    const payload = await buildRelatedRecommendations(
      seedArtist,
      Math.max(limit, DEFAULT_RELATED_LIMIT),
    )
    relatedArtistCache.set(cacheKey, payload, RELATED_CACHE_TTL_MS)
    return {
      seedArtist: payload.seedArtist,
      relatedArtists: payload.relatedArtists.slice(0, limit),
      sampleTracks: payload.sampleTracks.slice(0, Math.max(limit, 10)),
    }
  })
}

function asStringArray(value: unknown, max = 24): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const text = sanitizeSearchText(item, 120)
    if (!text) continue
    const key = normalizeArtistName(text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= max) break
  }
  return out
}

function asRecentTracks(
  value: unknown,
): Array<{ title: string; artist: string }> {
  if (!Array.isArray(value)) return []
  const out: Array<{ title: string; artist: string }> = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as { title?: unknown; artist?: unknown }
    const title = sanitizeSearchText(row.title, 160)
    const artist = sanitizeSearchText(row.artist, 120)
    if (!title || !artist) continue
    out.push({ title, artist })
    if (out.length >= 40) break
  }
  return out
}

function asExcludeTrackKeys(value: unknown): Set<string> {
  const set = new Set<string>()
  if (!Array.isArray(value)) return set
  for (const item of value) {
    if (typeof item !== 'string') continue
    const cleaned = item.trim().toLowerCase()
    if (cleaned) set.add(cleaned)
  }
  return set
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++
        results[index] = await mapper(items[index], index)
      }
    },
  )
  await Promise.all(workers)
  return results
}

export async function buildRecommendationsFeed(
  body: FeedRequestBody,
): Promise<FeedPayload> {
  const topArtists = asStringArray(body.topArtists, 12)
  const recentTracks = asRecentTracks(body.recentTracks)
  const excludeTrackKeys = asExcludeTrackKeys(body.excludeTrackKeys)
  const excludeArtists = new Set(
    asStringArray(body.excludeArtists, 80).map(normalizeArtistName),
  )
  const genres = asStringArray(body.genres, 12)

  for (const recent of recentTracks) {
    excludeTrackKeys.add(trackKey(recent.title, recent.artist))
    excludeArtists.add(normalizeArtistName(recent.artist))
  }

  const seedArtists = [
    ...topArtists,
    ...recentTracks.map((t) => t.artist),
  ]
  const uniqueSeeds: string[] = []
  const seenSeeds = new Set<string>()
  for (const name of seedArtists) {
    const key = normalizeArtistName(name)
    if (!key || seenSeeds.has(key)) continue
    seenSeeds.add(key)
    uniqueSeeds.push(name)
    if (uniqueSeeds.length >= 6) break
  }

  const relatedBlocks = await mapPool(
    uniqueSeeds,
    FEED_MAX_PARALLEL_SEEDS,
    async (seed) => {
      const related = await getRelatedRecommendations(seed, DEFAULT_RELATED_LIMIT)
      return { seed, related }
    },
  )

  const recommendedByKey = new Map<string, RelatedArtistResult>()
  const discoveryTracks: FeedTrack[] = []
  const perArtistCount = new Map<string, number>()

  for (const block of relatedBlocks) {
    for (const artist of block.related.relatedArtists) {
      const key = normalizeArtistName(artist.name)
      if (!key || excludeArtists.has(key)) continue
      const prev = recommendedByKey.get(key)
      if (!prev || artist.score > prev.score) {
        recommendedByKey.set(key, artist)
      }
    }

    for (const track of block.related.sampleTracks) {
      const key = trackKey(track.title, track.artist)
      if (excludeTrackKeys.has(key)) continue
      const artistKey = normalizeArtistName(track.artist)
      if (excludeArtists.has(artistKey)) continue
      const count = perArtistCount.get(artistKey) ?? 0
      if (count >= MAX_TRACKS_PER_ARTIST) continue
      perArtistCount.set(artistKey, count + 1)
      excludeTrackKeys.add(key)
      discoveryTracks.push({
        ...track,
        seedArtist: block.seed,
        trackKey: key,
      })
    }
  }

  // Ligeiro boost se o gênero do body aparecer no motivo (Gemini)
  if (genres.length > 0) {
    for (const [key, artist] of recommendedByKey) {
      const reasonLower = artist.reason.toLowerCase()
      if (genres.some((g) => reasonLower.includes(g.toLowerCase()))) {
        recommendedByKey.set(key, {
          ...artist,
          score: Math.min(1, artist.score + 0.05),
        })
      }
    }
  }

  const recommendedArtists = [...recommendedByKey.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 18)

  discoveryTracks.sort((a, b) => {
    const aCollab = a.source === 'collaborator' ? 1 : 0
    const bCollab = b.source === 'collaborator' ? 1 : 0
    if (aCollab !== bCollab) return bCollab - aCollab
    return a.title.localeCompare(b.title)
  })

  const heroTrack = discoveryTracks[0] ?? null

  return {
    heroTrack,
    recommendedArtists,
    discoveryTracks: discoveryTracks.slice(0, 24),
  }
}

export async function handleRelatedRecommendations(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const artist = sanitizeSearchText(req.query.artist, 120)
    if (!artist) {
      res.status(400).json({ error: 'Informe artist' })
      return
    }
    const limit = clampLimit(req.query.limit)
    const cacheKey = normalizeArtistName(artist)
    const wasCached = Boolean(relatedArtistCache.peekStale(cacheKey)?.fresh)
    const payload = await getRelatedRecommendations(artist, limit)
    res.setHeader('Cache-Control', 'public, max-age=3600')
    res.setHeader('X-Azuri-Cache', wasCached ? 'HIT' : 'MISS')
    res.status(200).json(payload)
  } catch (error) {
    console.error('[related] GET /api/recommendations/related:', error)
    res.status(200).json({
      seedArtist: sanitizeSearchText(req.query.artist, 120),
      relatedArtists: [],
      sampleTracks: [],
    })
  }
}

export async function handleRecommendationsFeed(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body ?? {}) as FeedRequestBody
    const payload = await buildRecommendationsFeed(body)
    res.setHeader('Cache-Control', 'private, max-age=120')
    res.status(200).json(payload)
  } catch (error) {
    console.error('[related] POST /api/recommendations/feed:', error)
    res.status(200).json({
      heroTrack: null,
      recommendedArtists: [],
      discoveryTracks: [],
    })
  }
}
