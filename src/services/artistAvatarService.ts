import { STREAM_API_URL } from '../lib/apiConfig'

/** Sucesso: 24h em memória + localStorage. */
const AVATAR_SUCCESS_TTL_MS = 24 * 60 * 60 * 1000
/** Falha / 429 / imagem vazia: 10 min — evita loop de re-render. */
const AVATAR_FAILURE_TTL_MS = 10 * 60 * 1000
const STORAGE_PREFIX = 'azuri_artist_avatar_v1:'

type AvatarCacheEntry = {
  url: string | null
  at: number
  ttlMs: number
}

const memoryCache = new Map<string, AvatarCacheEntry>()
/** Promises em andamento por `name::id` — N cards → 1 fetch. */
const inFlight = new Map<string, Promise<string | null>>()

/** Chave estável pedida: "name::id" (name lowercased). */
export function artistAvatarRequestKey(artist: {
  name?: string
  id?: string
}): string {
  const name = (artist.name ?? '').trim().toLowerCase()
  const id = (artist.id ?? '').trim()
  return `${name}::${id}`
}

function isGenericDeezerArtistImage(url: string): boolean {
  const cleaned = url.trim().toLowerCase()
  if (!cleaned) return true
  return (
    /images\/artist\/\//i.test(cleaned) ||
    /\/artist\/\/+/i.test(cleaned) ||
    /default_artist/i.test(cleaned) ||
    /\/artist\/0\//i.test(cleaned) ||
    /placeholder/i.test(cleaned)
  )
}

function readMemory(key: string): string | null | undefined {
  const hit = memoryCache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > hit.ttlMs) {
    memoryCache.delete(key)
    return undefined
  }
  return hit.url
}

function writeMemory(key: string, url: string | null, ttlMs: number): void {
  memoryCache.set(key, { url, at: Date.now(), ttlMs })
}

function readStorage(key: string): string | null | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as AvatarCacheEntry
    if (
      !parsed ||
      typeof parsed.at !== 'number' ||
      typeof parsed.ttlMs !== 'number'
    ) {
      localStorage.removeItem(STORAGE_PREFIX + key)
      return undefined
    }
    if (Date.now() - parsed.at > parsed.ttlMs) {
      localStorage.removeItem(STORAGE_PREFIX + key)
      return undefined
    }
    return parsed.url ?? null
  } catch {
    return undefined
  }
}

function writeStorage(key: string, url: string | null, ttlMs: number): void {
  if (typeof localStorage === 'undefined') return
  try {
    const entry: AvatarCacheEntry = { url, at: Date.now(), ttlMs }
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(entry))
  } catch {
    // quota / privacy mode
  }
}

function remember(key: string, url: string | null, ok: boolean): void {
  const ttlMs = ok && url ? AVATAR_SUCCESS_TTL_MS : AVATAR_FAILURE_TTL_MS
  writeMemory(key, url, ttlMs)
  writeStorage(key, url, ttlMs)
}

/** HIT fresco: string, null (falha cacheada) ou undefined (miss). */
export function peekArtistAvatarCache(artist: {
  name?: string
  id?: string
}): string | null | undefined {
  const key = artistAvatarRequestKey(artist)
  if (key === '::') return undefined
  const mem = readMemory(key)
  if (mem !== undefined) return mem
  const disk = readStorage(key)
  if (disk !== undefined) {
    writeMemory(key, disk, disk ? AVATAR_SUCCESS_TTL_MS : AVATAR_FAILURE_TTL_MS)
    return disk
  }
  return undefined
}

async function fetchArtistAvatarNetwork(artist: {
  name?: string
  id?: string
}): Promise<string | null> {
  const key = artistAvatarRequestKey(artist)
  const params = new URLSearchParams()
  const name = artist.name?.trim()
  const id = artist.id?.trim()
  if (name) params.set('name', name)
  if (id) params.set('id', id)
  if (![...params.keys()].length) {
    remember(key, null, false)
    return null
  }

  try {
    const res = await fetch(
      `${STREAM_API_URL}/api/artist/avatar?${params.toString()}`,
    )
    if (res.status === 429 || !res.ok) {
      remember(key, null, false)
      return null
    }
    const data = (await res.json()) as {
      imageUrl?: string | null
      url?: string | null
    }
    const raw = data.imageUrl?.trim() || data.url?.trim() || ''
    if (!raw || isGenericDeezerArtistImage(raw)) {
      remember(key, null, false)
      return null
    }
    remember(key, raw, true)
    return raw
  } catch {
    remember(key, null, false)
    return null
  }
}

/**
 * Avatar via `/api/artist/avatar` com:
 * - dedupe in-flight por `name::id`
 * - cache memória + localStorage (sucesso 24h, falha/429 10min)
 */
export async function fetchArtistAvatar(artist: {
  id?: string
  name: string
}): Promise<string | null> {
  const key = artistAvatarRequestKey(artist)
  if (key === '::') return null

  const cached = peekArtistAvatarCache(artist)
  if (cached !== undefined) return cached

  const existing = inFlight.get(key)
  if (existing) return existing

  const promise = fetchArtistAvatarNetwork(artist).finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key)
  })
  inFlight.set(key, promise)
  return promise
}
