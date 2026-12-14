import { STREAM_API_URL } from '../lib/apiConfig'
import { fetchWithColdStartRetry } from '../lib/apiFetch'
import {
  fetchArtistAvatar,
  peekArtistAvatarCache,
} from './artistAvatarService'

export interface SpotifyPlaylist {
  id: string
  name: string
  description: string
  imageUrl: string
}

export interface SpotifyArtist {
  id: string
  name: string
  imageUrl: string
}

export interface SpotifyTrack {
  id: string
  name: string
  artistName: string
  artists: Array<{ id: string; name: string }>
  albumCoverUrl: string
  albumName?: string
  albumReleaseDate?: string
  durationMs: number
  /** Trecho MP3 de 30s do Spotify (pode faltar para muitas faixas). */
  previewUrl?: string
}

export interface SpotifyRawTrack {
  id: string
  name: string
  duration_ms: number
  artists: Array<{ id?: string; name: string }>
  album: {
    name?: string
    release_date?: string
    images: Array<{ url: string }> | null
  } | null
}

export interface SpotifyPlaylistTrackItem {
  track: SpotifyRawTrack | null
}

export interface SpotifyPlaylistDetails {
  id: string
  name: string
  description: string
  imageUrl: string
  ownerName: string
  tracks: {
    total: number
    items: SpotifyPlaylistTrackItem[]
  }
}

export interface SpotifyCatalogSearchResult {
  tracks: SpotifyTrack[]
  artists: SpotifyArtist[]
  playlists: SpotifyPlaylist[]
}

interface SpotifyPlaylistApiResponse {
  id: string
  name: string
  description: string | null
  images: Array<{ url: string }> | null
  owner: { display_name: string | null } | null
  tracks?: {
    total?: number
    href?: string
    items?: Array<SpotifyPlaylistTrackItem | null>
  } | null
}

interface SpotifyPlaylistItemsApiResponse {
  total?: number
  items?: Array<{
    track?: SpotifyRawTrack | null
    // Novo formato /items pode usar "item" ou "track"
    item?: SpotifyRawTrack | null
  } | null>
}

interface SpotifyTokenResponse {
  access_token: string
  token_type: string
  expires_in: number
}

interface SpotifySearchPlaylistsResponse {
  playlists?: {
    items?: Array<{
      id: string
      name: string
      description: string | null
      images: Array<{ url: string }> | null
    } | null>
  } | null
}

interface SpotifyCatalogApiResponse {
  tracks?: {
    items?: Array<{
      id: string
      name: string
      duration_ms: number
      preview_url?: string | null
      artists: Array<{ id?: string; name: string }>
      album: {
        name?: string
        release_date?: string
        images: Array<{ url: string }> | null
      } | null
    } | null>
  } | null
  artists?: {
    items?: Array<{
      id: string
      name: string
      images: Array<{ url: string }> | null
    } | null>
  } | null
  playlists?: {
    items?: Array<{
      id: string
      name: string
      description: string | null
      images: Array<{ url: string }> | null
    } | null>
  } | null
}

/** /v1/search rejeita limit fora de 1–10 neste client. */
function clampSearchLimit(limit: number): number {
  return Math.min(Math.max(1, Number(limit) || 10), 10)
}

const TOKEN_STORAGE_KEY = 'azuri_spotify_token'
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000
const SEARCH_TRACKS_CACHE_PREFIX = 'azuri_sp_tracks:'
const SEARCH_CATALOG_CACHE_PREFIX = 'azuri_sp_catalog:'
const ARTIST_PROFILE_CACHE_PREFIX = 'azuri_artist_profile_'
const ARTIST_PROFILE_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const ALBUM_DETAILS_CACHE_PREFIX = 'azuri_album_details_'
const ALBUM_DETAILS_CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** Cache persistente de entidades GET /v1/artists/{id} e /v1/tracks/{id}. */
const SPOTIFY_ENTITY_CACHE_TTL_MS = 30 * 60 * 1000
const SPOTIFY_ARTIST_ENTITY_PREFIX = 'azuri_sp_artist_entity:'
const SPOTIFY_TRACK_ENTITY_PREFIX = 'azuri_sp_track_entity:'
const SPOTIFY_COOLDOWN_MS = 45_000
/** Mínimo de cooldown após 429 (sobrevive a F5 via localStorage). */
const SPOTIFY_COOLDOWN_MIN_MS = 30_000
/** Teto máximo do circuit breaker 429 (evita Retry-After de dezenas de minutos). */
const SPOTIFY_COOLDOWN_MAX_MS = 60_000
/** Persistência do cooldown — evita 429 vermelho no console após F5. */
const SPOTIFY_COOLDOWN_STORAGE_KEY = 'azuri_spotify_cooldown_until'
const BACKEND_SEARCH_URL = `${STREAM_API_URL}/api/search`
const BACKEND_SPOTIFY_TOKEN_URL = `${STREAM_API_URL}/api/spotify/token`
const LISTENING_HISTORY_KEY = 'azuri_listening_history'

function readListeningHistoryRaw(): unknown[] {
  try {
    const keys: string[] = [LISTENING_HISTORY_KEY]
    try {
      const profileRaw = localStorage.getItem('azuri_user_profile')
      if (profileRaw) {
        const profile = JSON.parse(profileRaw) as {
          userId?: string
          isAuthenticated?: boolean
        }
        if (profile.isAuthenticated && profile.userId) {
          keys.unshift(`${LISTENING_HISTORY_KEY}_${profile.userId}`)
          keys.unshift(`azuri_listening_history_${profile.userId}`)
        }
      }
    } catch {
      // ignore profile parse
    }

    for (const key of keys) {
      const raw = localStorage.getItem(key)
      if (!raw) continue
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed) && parsed.length > 0) return parsed
    }
  } catch {
    // ignore
  }
  return []
}

/** Token único em memória (espelhado em sessionStorage). */
let cachedAccessToken: string | null = null
let cachedExpiresAt = 0
/** Evita N tokens em paralelo quando Promise.all dispara várias buscas. */
let inFlightTokenPromise: Promise<string> | null = null
/**
 * Dedup de requisições Spotify em andamento (mesma URL/endpoint).
 * Evita rajadas paralelas idênticas que disparam 429.
 */
const inFlightSpotifyRequests = new Map<string, Promise<Response | null>>()

/** Fila sequencial: 1 request por vez, gap mínimo 350ms. */
const SPOTIFY_REQUEST_MIN_GAP_MS = 350
let spotifyRequestQueue: Promise<void> = Promise.resolve()
let lastSpotifyRequestAt = 0

/** Cache em memória genérico de respostas Spotify (TTL 30 min). */
const spotifyResponseMemoryCache = new Map<
  string,
  { at: number; status: number; body: string }
>()

function enqueueSpotifyRequest<T>(task: () => Promise<T>): Promise<T> {
  const run = spotifyRequestQueue.then(async () => {
    const wait = Math.max(
      0,
      SPOTIFY_REQUEST_MIN_GAP_MS - (Date.now() - lastSpotifyRequestAt),
    )
    if (wait > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait))
    }
    lastSpotifyRequestAt = Date.now()
    return task()
  })
  spotifyRequestQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function readPersistedCooldownUntil(): number {
  try {
    const raw = localStorage.getItem(SPOTIFY_COOLDOWN_STORAGE_KEY)
    if (!raw) return 0
    const until = Number(raw)
    if (!Number.isFinite(until) || until <= 0) {
      localStorage.removeItem(SPOTIFY_COOLDOWN_STORAGE_KEY)
      return 0
    }
    if (Date.now() >= until) {
      localStorage.removeItem(SPOTIFY_COOLDOWN_STORAGE_KEY)
      return 0
    }
    return until
  } catch {
    return 0
  }
}

function persistCooldownUntil(until: number) {
  try {
    if (until > Date.now()) {
      localStorage.setItem(SPOTIFY_COOLDOWN_STORAGE_KEY, String(until))
    } else {
      localStorage.removeItem(SPOTIFY_COOLDOWN_STORAGE_KEY)
    }
  } catch {
    // quota / private mode
  }
}

function clearPersistedCooldown() {
  try {
    localStorage.removeItem(SPOTIFY_COOLDOWN_STORAGE_KEY)
  } catch {
    // ignore
  }
}

/**
 * Circuit breaker: pausa todas as chamadas à api.spotify.com após 429.
 * Hidrata do localStorage no boot para sobreviver a F5.
 */
let spotifyCooldownUntil = readPersistedCooldownUntil()

export function isSpotifyCoolingDown(): boolean {
  // Re-lê storage (outra aba / boot) e limpa se expirou
  if (spotifyCooldownUntil <= 0) {
    spotifyCooldownUntil = readPersistedCooldownUntil()
  }
  if (spotifyCooldownUntil <= 0) return false
  if (Date.now() >= spotifyCooldownUntil) {
    spotifyCooldownUntil = 0
    clearPersistedCooldown()
    return false
  }
  return true
}

/** Alias explícito usado pela Home / Artist / recomendações. */
export function isSpotifyInCooldown(): boolean {
  return isSpotifyCoolingDown()
}

function tripSpotifyCooldown(retryAfterHeader?: string | null) {
  let retryAfterMs = SPOTIFY_COOLDOWN_MS
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader)
    if (Number.isFinite(seconds) && seconds > 0) {
      retryAfterMs = Math.round(seconds * 1000)
    }
  }
  const pauseMs = Math.max(
    SPOTIFY_COOLDOWN_MIN_MS,
    Math.min(retryAfterMs, SPOTIFY_COOLDOWN_MAX_MS),
  )
  spotifyCooldownUntil = Date.now() + pauseMs
  persistCooldownUntil(spotifyCooldownUntil)
  console.warn(
    `Spotify 429 — cooldown até ${new Date(spotifyCooldownUntil).toISOString()}`,
  )
}

function normalizeQueryKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ')
}

type PersistedToken = { accessToken: string; expiresAt: number }

function readPersistedToken(): PersistedToken | null {
  try {
    const raw = sessionStorage.getItem(TOKEN_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PersistedToken>
    if (
      typeof parsed.accessToken !== 'string' ||
      typeof parsed.expiresAt !== 'number'
    ) {
      return null
    }
    return { accessToken: parsed.accessToken, expiresAt: parsed.expiresAt }
  } catch {
    return null
  }
}

function persistToken(accessToken: string, expiresAt: number) {
  cachedAccessToken = accessToken
  cachedExpiresAt = expiresAt
  try {
    sessionStorage.setItem(
      TOKEN_STORAGE_KEY,
      JSON.stringify({ accessToken, expiresAt } satisfies PersistedToken),
    )
  } catch {
    // ignore quota / private mode
  }
}

type TimedCachePayload<T> = { savedAt: number; data: T }

function readTimedCache<T>(key: string, ttlMs: number): T | null {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as TimedCachePayload<T>
    if (!parsed || typeof parsed.savedAt !== 'number') return null
    if (Date.now() - parsed.savedAt > ttlMs) {
      sessionStorage.removeItem(key)
      return null
    }
    return parsed.data
  } catch {
    return null
  }
}

function writeTimedCache<T>(key: string, data: T) {
  try {
    const payload: TimedCachePayload<T> = { savedAt: Date.now(), data }
    sessionStorage.setItem(key, JSON.stringify(payload))
  } catch {
    // ignore
  }
}

function readLocalTimedCache<T>(key: string, ttlMs: number): T | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as TimedCachePayload<T>
    if (!parsed || typeof parsed.savedAt !== 'number') return null
    if (Date.now() - parsed.savedAt > ttlMs) {
      localStorage.removeItem(key)
      return null
    }
    return parsed.data
  } catch {
    return null
  }
}

function writeLocalTimedCache<T>(key: string, data: T) {
  try {
    const payload: TimedCachePayload<T> = { savedAt: Date.now(), data }
    localStorage.setItem(key, JSON.stringify(payload))
  } catch {
    // ignore quota / private mode
  }
}

/** Match GET /v1/artists/{id} ou /v1/tracks/{id} (sem query extra). */
function matchSpotifyEntityCache(
  url: string,
  init?: RequestInit,
): { kind: 'artist' | 'track'; id: string; key: string } | null {
  const method = (init?.method ?? 'GET').toUpperCase()
  if (method !== 'GET') return null
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== 'api.spotify.com') return null
    const artistMatch = parsed.pathname.match(
      /^\/v1\/artists\/([a-zA-Z0-9]{22})$/,
    )
    if (artistMatch?.[1]) {
      return {
        kind: 'artist',
        id: artistMatch[1],
        key: `${SPOTIFY_ARTIST_ENTITY_PREFIX}${artistMatch[1]}`,
      }
    }
    const trackMatch = parsed.pathname.match(
      /^\/v1\/tracks\/([a-zA-Z0-9]{22})$/,
    )
    if (trackMatch?.[1]) {
      return {
        kind: 'track',
        id: trackMatch[1],
        key: `${SPOTIFY_TRACK_ENTITY_PREFIX}${trackMatch[1]}`,
      }
    }
  } catch {
    return null
  }
  return null
}

const SPOTIFY_ALBUM_PATH_RE =
  /^\/v1\/(albums\/[a-zA-Z0-9]{22}(?:\/tracks)?|artists\/[a-zA-Z0-9]{22}\/albums)$/

/** GET /v1/artists/... ou /v1/albums/... — elegível ao HTTP cache do navegador. */
const SPOTIFY_ARTIST_ALBUM_GET_RE =
  /^\/v1\/(artists|albums)\//

/**
 * Álbuns (/v1/albums/{id}[/tracks], /v1/artists/{id}/albums) passam pelo backend,
 * que usa o próprio token e cacheia 30 min em memória — evita 429 no navegador.
 */
function toBackendAlbumUrl(url: string, init?: RequestInit): string | null {
  if ((init?.method ?? 'GET').toUpperCase() !== 'GET') return null
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== 'api.spotify.com') return null
    if (!SPOTIFY_ALBUM_PATH_RE.test(parsed.pathname)) return null
    return `${STREAM_API_URL}/api/spotify${parsed.pathname.slice('/v1'.length)}${parsed.search}`
  } catch {
    return null
  }
}

/**
 * Reutiliza o HTTP cache do navegador em GET de artistas/álbuns (não força
 * no-store). Respeita `cache` já definido pelo caller.
 */
function withBrowserHttpCache(
  url: string,
  init?: RequestInit,
): RequestInit | undefined {
  if ((init?.method ?? 'GET').toUpperCase() !== 'GET') return init
  if (init?.cache) return init

  let path = ''
  try {
    path = new URL(url).pathname
  } catch {
    return init
  }

  const isSpotifyArtistOrAlbum =
    SPOTIFY_ARTIST_ALBUM_GET_RE.test(path) ||
    /^\/api\/spotify\/(artists|albums)\//.test(path)
  if (!isSpotifyArtistOrAlbum) return init

  return { ...init, cache: 'force-cache' }
}

function jsonAsOkResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function spotifyInFlightKey(url: string, init?: RequestInit): string {
  const method = (init?.method ?? 'GET').toUpperCase()
  // Body só entra na chave quando string (POST raros); GET dedupa só por URL.
  const body =
    typeof init?.body === 'string' ? init.body : init?.body ? '[body]' : ''
  return `${method} ${url}${body ? ` ${body}` : ''}`
}

/**
 * Entrega um Response clonado para cada consumidor (body compartilhado seguro).
 */
async function takeSpotifyResponse(
  shared: Promise<Response | null>,
): Promise<Response | null> {
  const response = await shared
  if (!response) return null
  try {
    return response.clone()
  } catch {
    // Original ainda legível se clone falhar (ex.: stream já iniciado)
    return response
  }
}

/**
 * Fetch para api.spotify.com com fila sequencial (gap 350ms), circuit breaker 429,
 * dedup in-flight e cache em memória/localStorage (TTL 30 min).
 * Em cooldown: retorna null sem HTTP (requisições não-críticas / enricher).
 */
async function spotifyApiFetch(
  url: string,
  init?: RequestInit,
): Promise<Response | null> {
  const entity = matchSpotifyEntityCache(url, init)
  if (entity) {
    const cached = readLocalTimedCache<unknown>(
      entity.key,
      SPOTIFY_ENTITY_CACHE_TTL_MS,
    )
    if (cached != null) return jsonAsOkResponse(cached)
  }

  const flightKey = spotifyInFlightKey(url, init)
  const memHit = spotifyResponseMemoryCache.get(flightKey)
  if (
    memHit &&
    Date.now() - memHit.at < SPOTIFY_ENTITY_CACHE_TTL_MS &&
    memHit.status >= 200 &&
    memHit.status < 300
  ) {
    return new Response(memHit.body, {
      status: memHit.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  // Álbuns via backend: o cache do servidor ainda responde durante o cooldown local
  const backendUrl = toBackendAlbumUrl(url, init)

  // Cooldown: sem nova HTTP — enricher / navegação usam cache ou null
  if (!backendUrl && isSpotifyCoolingDown()) {
    return null
  }

  const existing = inFlightSpotifyRequests.get(flightKey)
  if (existing) return takeSpotifyResponse(existing)

  const fetchDirect = async (): Promise<Response | null> => {
    if (isSpotifyCoolingDown()) return null
    return handleSpotifyResponse(
      await fetch(url, withBrowserHttpCache(url, init)),
    )
  }

  const handleSpotifyResponse = async (
    response: Response,
  ): Promise<Response | null> => {
    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After')
      tripSpotifyCooldown(retryAfter)
      // Respeita Retry-After também na fila (pausa antes da próxima)
      const retrySec = Number(retryAfter)
      if (Number.isFinite(retrySec) && retrySec > 0) {
        const pauseMs = Math.min(
          Math.round(retrySec * 1000),
          SPOTIFY_COOLDOWN_MAX_MS,
        )
        lastSpotifyRequestAt = Date.now() + pauseMs - SPOTIFY_REQUEST_MIN_GAP_MS
      }
      return null
    }

    if (response.ok) {
      try {
        const bodyText = await response.clone().text()
        spotifyResponseMemoryCache.set(flightKey, {
          at: Date.now(),
          status: response.status,
          body: bodyText,
        })
        if (entity) {
          const data = JSON.parse(bodyText) as unknown
          writeLocalTimedCache(entity.key, data)
        }
      } catch {
        // ignore parse/cache
      }
    }

    return response
  }

  const fetchViaBackend = async (proxyUrl: string): Promise<Response | null> => {
    let response: Response
    try {
      response = await fetchWithColdStartRetry(
        proxyUrl,
        withBrowserHttpCache(proxyUrl, { signal: init?.signal }),
      )
    } catch (error) {
      if (init?.signal?.aborted) throw error
      // Backend offline (dev): cai para a api.spotify.com na fila sequencial
      return enqueueSpotifyRequest(fetchDirect)
    }
    // Servidor sem credenciais Spotify: mantém o caminho direto com o token do cliente
    if (response.status === 503) return enqueueSpotifyRequest(fetchDirect)
    return handleSpotifyResponse(response)
  }

  const flight = (
    backendUrl ? fetchViaBackend(backendUrl) : enqueueSpotifyRequest(fetchDirect)
  ).finally(() => {
    inFlightSpotifyRequests.delete(flightKey)
  })

  inFlightSpotifyRequests.set(flightKey, flight)
  return takeSpotifyResponse(flight)
}

type SpotifyAccessTokenPayload = Pick<SpotifyTokenResponse, 'access_token' | 'expires_in'>

/**
 * Token via backend (CLIENT_SECRET só no servidor).
 * null = backend offline / não configurado → o caller decide o fallback de dev.
 */
async function requestBackendSpotifyToken(): Promise<SpotifyAccessTokenPayload | null> {
  let response: Response
  try {
    response = await fetchWithColdStartRetry(BACKEND_SPOTIFY_TOKEN_URL, {
      cache: 'no-store',
    })
  } catch {
    return null
  }

  if (response.status === 429) {
    tripSpotifyCooldown(response.headers.get('Retry-After'))
    throw new Error('Spotify token 429 — cooldown ativo')
  }

  if (!response.ok) return null

  try {
    const data = (await response.json()) as Partial<SpotifyAccessTokenPayload>
    if (typeof data.access_token !== 'string' || !data.access_token) return null
    return {
      access_token: data.access_token,
      expires_in: Number(data.expires_in) || 3600,
    }
  } catch {
    return null
  }
}

/**
 * Só existe em `vite dev` (removido do bundle de produção): mantém o fluxo
 * antigo com VITE_SPOTIFY_* quando o backend local não está rodando.
 */
const requestDevFallbackSpotifyToken = import.meta.env.DEV
  ? async (): Promise<SpotifyAccessTokenPayload | null> => {
      const clientId = import.meta.env.VITE_SPOTIFY_CLIENT_ID
      const clientSecret = import.meta.env.VITE_SPOTIFY_CLIENT_SECRET
      if (!clientId || !clientSecret) return null

      try {
        // Vite proxy /api/token -> https://accounts.spotify.com/api/token (evita CORS)
        const response = await fetch('/api/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: 'Basic ' + btoa(clientId + ':' + clientSecret),
          },
          body: 'grant_type=client_credentials',
        })

        if (response.status === 429) {
          tripSpotifyCooldown(response.headers.get('Retry-After'))
          return null
        }
        if (!response.ok) return null

        const data = (await response.json()) as SpotifyTokenResponse
        return { access_token: data.access_token, expires_in: data.expires_in }
      } catch {
        return null
      }
    }
  : null

async function getAccessToken(): Promise<string> {
  if (isSpotifyCoolingDown()) {
    throw new Error('Spotify em cooldown (429)')
  }

  const now = Date.now()

  if (cachedAccessToken && now < cachedExpiresAt) {
    return cachedAccessToken
  }

  const persisted = readPersistedToken()
  if (persisted && now < persisted.expiresAt) {
    cachedAccessToken = persisted.accessToken
    cachedExpiresAt = persisted.expiresAt
    return persisted.accessToken
  }

  if (inFlightTokenPromise) return inFlightTokenPromise

  inFlightTokenPromise = (async () => {
    let data = await requestBackendSpotifyToken()

    if (!data && requestDevFallbackSpotifyToken) {
      data = await requestDevFallbackSpotifyToken()
    }

    if (!data?.access_token) {
      throw new Error('Token do Spotify indisponível')
    }

    // Renova 60s antes do expires_in oficial
    const expiresAt = Date.now() + Math.max(30, data.expires_in - 60) * 1000
    persistToken(data.access_token, expiresAt)
    return data.access_token
  })().finally(() => {
    inFlightTokenPromise = null
  })

  return inFlightTokenPromise
}

function mapPlaylistItems(
  items: Array<{
    id: string
    name: string
    description: string | null
    images: Array<{ url: string }> | null
  } | null>,
): SpotifyPlaylist[] {
  return items
    .filter(
      (item): item is NonNullable<typeof item> =>
        item != null && Boolean(item.id) && Boolean(item.name),
    )
    .map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description ?? '',
      imageUrl: item.images?.[0]?.url ?? '',
    }))
}

function normalizePlaylistTrackItems(
  items: Array<SpotifyPlaylistTrackItem | null> | undefined,
): SpotifyPlaylistTrackItem[] {
  return (items ?? [])
    .filter((item): item is SpotifyPlaylistTrackItem => item != null)
    .map((item) => ({
      track: item.track ?? null,
    }))
    .filter((item) => Boolean(item.track?.id) && Boolean(item.track?.name))
}

export async function searchPlaylistsByQuery(
  query: string,
  limit: number = 6,
): Promise<SpotifyPlaylist[]> {
  try {
    if (isSpotifyCoolingDown()) return []

    const token = await getAccessToken()
    const safeLimit = clampSearchLimit(limit)
    const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=playlist&limit=${safeLimit}`

    const response = await spotifyApiFetch(url, {
      headers: {
        Authorization: 'Bearer ' + token,
      },
    })

    if (!response) return []

    if (!response.ok) {
      const errorBody = await response.text()
      console.error(errorBody)
      throw new Error(`Falha ao buscar playlists (${response.status})`)
    }

    const data = (await response.json()) as SpotifySearchPlaylistsResponse
    return mapPlaylistItems(data.playlists?.items ?? [])
  } catch (error) {
    console.error('Erro ao buscar playlists:', error)
    return []
  }
}

/** @deprecated Preferir `searchPlaylistsByQuery` com termos específicos. */
export async function getFeaturedPlaylists(): Promise<SpotifyPlaylist[]> {
  return searchPlaylistsByQuery('pop', 10)
}

export async function searchTracksByQuery(
  query: string,
  limit = 10,
): Promise<SpotifyTrack[]> {
  const normalized = normalizeQueryKey(query)
  if (!normalized) return []

  const cacheKey = `${SEARCH_TRACKS_CACHE_PREFIX}${normalized}|${clampSearchLimit(limit)}`
  const cached = readTimedCache<SpotifyTrack[]>(cacheKey, SEARCH_CACHE_TTL_MS)
  if (cached) return cached

  try {
    if (isSpotifyCoolingDown()) return []

    const token = await getAccessToken()
    const safeLimit = clampSearchLimit(limit)
    const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=${safeLimit}`

    const response = await spotifyApiFetch(url, {
      headers: {
        Authorization: 'Bearer ' + token,
      },
    })

    if (!response) return []

    if (!response.ok) {
      const errorBody = await response.text()
      console.error(errorBody)
      throw new Error(`Falha na pesquisa de faixas (${response.status})`)
    }

    const data = (await response.json()) as SpotifyCatalogApiResponse

    const tracks = (data.tracks?.items ?? [])
      .filter(
        (item): item is NonNullable<typeof item> =>
          item != null && Boolean(item.id) && Boolean(item.name),
      )
      .map((item) => {
        const artists = (item.artists ?? [])
          .filter((artist) => Boolean(artist.name))
          .map((artist, index) => ({
            id: artist.id || `artist-${item.id}-${index}`,
            name: artist.name,
          }))

        return {
          id: item.id,
          name: item.name,
          artistName: artists[0]?.name ?? 'Artista desconhecido',
          artists,
          albumCoverUrl: item.album?.images?.[0]?.url ?? '',
          albumName: item.album?.name,
          albumReleaseDate: item.album?.release_date,
          durationMs: item.duration_ms,
        }
      })

    writeTimedCache(cacheKey, tracks)
    return tracks
  } catch (error) {
    console.error('Erro ao buscar faixas relacionadas:', error)
    return []
  }
}

export interface ArtistTracksPageResult {
  tracks: ArtistProfileTrack[]
  nextOffset: number
  hasMore: boolean
}

function trackMatchesArtist(
  artists: Array<{ id?: string; name?: string }> | null | undefined,
  artistId: string,
  artistName: string,
): boolean {
  const exactId = artistId?.trim()
  const nameLower = artistName.trim().toLowerCase()

  return (artists ?? []).some(
    (a) =>
      (Boolean(exactId) && a.id === exactId) ||
      a.name?.toLowerCase() === nameLower,
  )
}

function mapSearchItemsToArtistTracks(
  rawItems: NonNullable<NonNullable<SpotifyCatalogApiResponse['tracks']>['items']>,
): ArtistProfileTrack[] {
  return rawItems
    .filter(
      (item): item is NonNullable<typeof item> =>
        item != null && Boolean(item.id) && Boolean(item.name),
    )
    .map((item) => ({
      id: item.id,
      name: item.name,
      artists: (item.artists ?? [])
        .filter((artist) => Boolean(artist.name))
        .map((artist, index) => ({
          id: artist.id || `artist-${item.id}-${index}`,
          name: artist.name,
        })),
      album: item.album
        ? {
            name: item.album.name,
            release_date: item.album.release_date,
            images: item.album.images,
          }
        : null,
      duration_ms: item.duration_ms,
    }))
}

async function searchTracksByQueryRaw(
  token: string,
  query: string,
  limit: number,
  offset: number = 0,
): Promise<NonNullable<NonNullable<SpotifyCatalogApiResponse['tracks']>['items']>> {
  if (isSpotifyCoolingDown()) return []

  const safeLimit = clampSearchLimit(limit)
  const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=${safeLimit}&offset=${offset}`
  const response = await spotifyApiFetch(url, {
    headers: { Authorization: 'Bearer ' + token },
  })

  if (!response) return []

  if (!response.ok) {
    const errorBody = await response.text()
    console.error(errorBody)
    throw new Error(`Falha na pesquisa de faixas (${response.status})`)
  }

  const data = (await response.json()) as SpotifyCatalogApiResponse
  return (data.tracks?.items ?? []).filter(
    (item): item is NonNullable<typeof item> =>
      item != null && Boolean(item.id) && Boolean(item.name),
  )
}

/**
 * Página de faixas do artista via /v1/search (limit máx. 10, offset ≥ 0).
 * Usa artist:"Nome" + busca simples; filtra por id ou nome exato.
 */
export async function searchArtistTracksPage(
  artistName: string,
  artistId: string,
  offset: number = 0,
  limit: number = 10,
): Promise<ArtistTracksPageResult> {
  const safeLimit = clampSearchLimit(limit)
  const safeOffset = Math.max(0, Math.floor(offset))
  const query = artistName.trim()

  if (!query) {
    return { tracks: [], nextOffset: safeOffset, hasMore: false }
  }

  try {
    const token = await getAccessToken()
    const filterQuery = `artist:"${query}"`

    let rawItems = await searchTracksByQueryRaw(
      token,
      filterQuery,
      safeLimit,
      safeOffset,
    )

    // Cascata: se o filtro artist: não trouxe página útil, tenta o nome simples
    if (rawItems.length === 0 && safeOffset === 0) {
      rawItems = await searchTracksByQueryRaw(
        token,
        query,
        safeLimit,
        safeOffset,
      )
    }

    const filtered = rawItems.filter((item) =>
      trackMatchesArtist(item?.artists, artistId, query),
    )

    const tracks = mapSearchItemsToArtistTracks(filtered)
    const nextOffset = safeOffset + safeLimit
    const hasMore = rawItems.length >= safeLimit

    return { tracks, nextOffset, hasMore }
  } catch (error) {
    console.error('Erro ao paginar catálogo do artista:', error)
    return { tracks: [], nextOffset: safeOffset, hasMore: false }
  }
}

type SoundCloudArtistTrackApi = {
  id: string
  name: string
  artistName: string
  durationMs: number
  artworkUrl: string | null
  permalinkUrl: string | null
  /** Metadados do publisher (álbum / data). */
  publisher_metadata?: {
    album_title?: string | null
    release_title?: string | null
    artist?: string | null
  } | null
  album_title?: string | null
  release_date?: string | number | null
  display_date?: string | number | null
  created_at?: string | number | null
  upload_date?: string | number | null
}

export type AllArtistTracksResult = {
  tracks: ArtistProfileTrack[]
  total: number
  soundcloudTotal: number
}

function normalizeTrackTitle(name: string): string {
  return name.toLowerCase().trim().replace(/\s+/g, ' ')
}

function mergeTracksByNormalizedTitle(
  preferred: ArtistProfileTrack[],
  extras: ArtistProfileTrack[],
): ArtistProfileTrack[] {
  const byTitle = new Map<string, ArtistProfileTrack>()
  const byId = new Set<string>()

  for (const track of preferred) {
    if (!track?.id || !track.name) continue
    byId.add(track.id)
    const key = normalizeTrackTitle(track.name)
    if (!byTitle.has(key)) byTitle.set(key, track)
  }

  for (const track of extras) {
    if (!track?.id || !track.name) continue
    if (byId.has(track.id)) continue
    const key = normalizeTrackTitle(track.name)
    if (byTitle.has(key)) continue
    byId.add(track.id)
    byTitle.set(key, track)
  }

  return [...byTitle.values()]
}

async function fetchSoundCloudArtistTracks(
  artistName: string,
): Promise<{ tracks: ArtistProfileTrack[]; total: number }> {
  try {
    const response = await fetch(
      `${STREAM_API_URL}/api/artist-tracks?name=${encodeURIComponent(artistName.trim())}`,
    )
    if (!response.ok) return { tracks: [], total: 0 }

    const data = (await response.json()) as {
      tracks?: SoundCloudArtistTrackApi[] | null
      total?: number
    }

    const tracks: ArtistProfileTrack[] = (data.tracks ?? [])
      .filter((item) => Boolean(item?.id) && Boolean(item?.name))
      .map((item) => {
        const albumTitle =
          item.publisher_metadata?.album_title?.trim() ||
          item.publisher_metadata?.release_title?.trim() ||
          item.album_title?.trim() ||
          undefined
        const releaseDate = normalizeReleaseDateYmd(
          item.release_date ??
            item.display_date ??
            item.created_at ??
            item.upload_date,
        )
        return {
          id: item.id,
          name: item.name,
          artists: [{ name: item.artistName || artistName }],
          duration_ms: item.durationMs || undefined,
          album: {
            name: albumTitle,
            release_date: releaseDate,
            images: item.artworkUrl ? [{ url: item.artworkUrl }] : null,
          },
        }
      })

    return {
      tracks,
      total:
        typeof data.total === 'number' && data.total > 0
          ? data.total
          : tracks.length,
    }
  } catch (error) {
    console.error('Erro ao buscar faixas SoundCloud do artista:', error)
    return { tracks: [], total: 0 }
  }
}

/** ID Spotify real (22 chars alfanuméricos). Bloqueia name: / sc- / lixo. */
export function isValidSpotifyId(id: string | null | undefined): boolean {
  if (!id?.trim()) return false
  return /^[a-zA-Z0-9]{22}$/.test(id.trim())
}

/** Token client-credentials (ou cache) — usado pelo metadataEnricher. */
export async function getSpotifyAccessToken(): Promise<string> {
  return getAccessToken()
}

/**
 * Fetch Spotify com circuit breaker 429 — usado pelo metadataEnricher.
 * Em cooldown retorna null silenciosamente (sem HTTP). Cache 30min para
 * GET /v1/artists/{id} e GET /v1/tracks/{id}.
 */
export async function fetchSpotifyApi(
  url: string,
  init?: RequestInit,
): Promise<Response | null> {
  if (isSpotifyCoolingDown()) {
    // Ainda serve cache de entidade se houver; senão null sem rede
    const entity = matchSpotifyEntityCache(url, init)
    if (entity) {
      const cached = readLocalTimedCache<unknown>(
        entity.key,
        SPOTIFY_ENTITY_CACHE_TTL_MS,
      )
      if (cached != null) return jsonAsOkResponse(cached)
    }
    return null
  }
  return spotifyApiFetch(url, init)
}

/** Normaliza datas ISO / unix / display_date → YYYY-MM-DD (ou YYYY). */
export function normalizeReleaseDateYmd(
  value: string | number | null | undefined,
): string | undefined {
  if (value == null) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value
    const d = new Date(ms)
    if (Number.isNaN(d.getTime())) return undefined
    return d.toISOString().slice(0, 10)
  }
  const raw = String(value).trim()
  if (!raw || raw === '—') return undefined
  // Já YYYY ou YYYY-MM-DD
  if (/^\d{4}$/.test(raw)) return raw
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10)
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return undefined
  return new Date(parsed).toISOString().slice(0, 10)
}

function artistNameFromSyntheticId(id: string): string {
  if (id.startsWith('name:')) return id.slice('name:'.length).trim()
  return ''
}

async function fetchSpotifyArtistAlbums(
  token: string,
  artistId: string,
  artistName: string,
): Promise<SpotifyAlbumItem[]> {
  const headers = { Authorization: `Bearer ${token}` }
  const albums: SpotifyAlbumItem[] = []
  const seen = new Set<string>()

  if (isSpotifyCoolingDown()) return albums

  // 1) Discografia oficial — só com ID Spotify real (nunca name: / sc-*)
  if (isValidSpotifyId(artistId)) {
    try {
      const res = await spotifyApiFetch(
        `https://api.spotify.com/v1/artists/${artistId}/albums?include_groups=album,single&limit=10&market=US`,
        { headers },
      )
      if (res?.ok) {
        const data = (await res.json()) as SpotifyAlbumsApiPayload
        for (const album of data.items ?? []) {
          if (!album?.id || !album.name || seen.has(album.id)) continue
          seen.add(album.id)
          albums.push(album)
        }
      }
    } catch (error) {
      console.warn('Falha albums por artistId:', error)
    }
  }

  if (isSpotifyCoolingDown()) return albums

  // 2) Complemento via search type=album
  try {
    const res = await spotifyApiFetch(
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(artistName.trim())}&type=album&limit=${clampSearchLimit(10)}`,
      { headers },
    )
    if (res?.ok) {
      const data = (await res.json()) as SpotifyArtistSearchApiPayload
      for (const album of data.albums?.items ?? []) {
        if (!album?.id || !album.name || seen.has(album.id)) continue
        if (!trackMatchesArtist(album.artists ?? [], artistId, artistName)) {
          continue
        }
        seen.add(album.id)
        albums.push(album)
      }
    }
  } catch (error) {
    console.warn('Falha albums via search:', error)
  }

  return albums
}

/**
 * Catálogo unificado do artista: Spotify (search paginado + discografia)
 * + SoundCloud (/api/artist-tracks), deduplicado por título normalizado.
 */
export async function getAllArtistTracks(
  artistId: string,
  artistName: string,
  options?: { artistImageUrl?: string | null; signal?: AbortSignal | null },
): Promise<AllArtistTracksResult> {
  const name = artistName.trim()
  if (!name) {
    return { tracks: [], total: 0, soundcloudTotal: 0 }
  }

  try {
    throwIfAborted(options?.signal)

    // IDs SoundCloud: só fontes locais / SC — evita 400 no Spotify.
    if (artistId.startsWith('sc-') || isSpotifyInCooldown()) {
      const soundcloud = await fetchSoundCloudArtistTracks(name)
      const avatarFallback = options?.artistImageUrl?.trim() || null
      const soundcloudTracks: ArtistProfileTrack[] = soundcloud.tracks.map(
        (track) => {
          const hasCover = Boolean(track.album?.images?.[0]?.url)
          if (hasCover || !avatarFallback) return track
          return {
            ...track,
            album: {
              name: track.album?.name,
              release_date: track.album?.release_date,
              images: [{ url: avatarFallback }],
            },
          }
        },
      )
      const localTracks = await collectLocalArtistTracks(artistId, name)
      const unified = mergeTracksByNormalizedTitle(localTracks, soundcloudTracks)
      const total = Math.max(unified.length, soundcloud.total)
      return { tracks: unified, total, soundcloudTotal: soundcloud.total }
    }

    throwIfAborted(options?.signal)
    const token = await getAccessToken()
    throwIfAborted(options?.signal)
    const filterQuery = `artist:"${name}"`

    const [page0, page10, page20, albums, soundcloud] = await Promise.all([
      searchTracksByQueryRaw(token, filterQuery, 10, 0).catch(() => []),
      searchTracksByQueryRaw(token, filterQuery, 10, 10).catch(() => []),
      searchTracksByQueryRaw(token, filterQuery, 10, 20).catch(() => []),
      fetchSpotifyArtistAlbums(token, artistId, name),
      fetchSoundCloudArtistTracks(name),
    ])
    throwIfAborted(options?.signal)

    const searchRaw = [...page0, ...page10, ...page20].filter((item) =>
      trackMatchesArtist(item?.artists, artistId, name),
    )
    const fromSearch = mapSearchItemsToArtistTracks(searchRaw)

    const fromDiscography = await fetchTracksFromDiscography(
      token,
      albums,
      Math.min(20, Math.max(albums.length, 1)),
    )

    const spotifyTracks = mergeTracksByNormalizedTitle(
      fromSearch,
      fromDiscography.filter((t) =>
        trackMatchesArtist(t.artists, artistId, name),
      ),
    )

    const avatarFallback = options?.artistImageUrl?.trim() || null
    const soundcloudTracks: ArtistProfileTrack[] = soundcloud.tracks.map(
      (track) => {
        const hasCover = Boolean(track.album?.images?.[0]?.url)
        if (hasCover || !avatarFallback) return track
        return {
          ...track,
          album: {
            name: track.album?.name,
            release_date: track.album?.release_date,
            images: [{ url: avatarFallback }],
          },
        }
      },
    )

    const unified = mergeTracksByNormalizedTitle(
      spotifyTracks,
      soundcloudTracks,
    )

    // Total sincronizado: catálogo unificado vs contagem SoundCloud
    const total = Math.max(unified.length, soundcloud.total)

    return {
      tracks: unified,
      total,
      soundcloudTotal: soundcloud.total,
    }
  } catch (error) {
    console.error('Erro ao unificar catálogo do artista:', error)
    return { tracks: [], total: 0, soundcloudTotal: 0 }
  }
}

export async function searchCatalog(
  query: string,
): Promise<SpotifyCatalogSearchResult> {
  const empty: SpotifyCatalogSearchResult = {
    tracks: [],
    artists: [],
    playlists: [],
  }

  const normalized = normalizeQueryKey(query)
  if (!normalized) return empty

  const cacheKey = `${SEARCH_CATALOG_CACHE_PREFIX}${normalized}`
  const cached = readTimedCache<SpotifyCatalogSearchResult>(
    cacheKey,
    SEARCH_CACHE_TTL_MS,
  )
  if (cached) return cached

  try {
    if (isSpotifyCoolingDown()) return empty

    const token = await getAccessToken()
    const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=artist,track&limit=10`

    const response = await spotifyApiFetch(url, {
      headers: {
        Authorization: 'Bearer ' + token,
      },
    })

    if (!response) return empty

    if (!response.ok) {
      const errorBody = await response.text()
      console.error(errorBody)
      throw new Error(`Falha na pesquisa (${response.status})`)
    }

    const data = (await response.json()) as SpotifyCatalogApiResponse

    const tracks: SpotifyTrack[] = (data.tracks?.items ?? [])
      .filter(
        (item): item is NonNullable<typeof item> =>
          item != null && Boolean(item.id) && Boolean(item.name),
      )
      .map((item) => {
        const artists = (item.artists ?? [])
          .filter((artist) => Boolean(artist.name))
          .map((artist, index) => ({
            id: artist.id || `artist-${item.id}-${index}`,
            name: artist.name,
          }))

        return {
          id: item.id,
          name: item.name,
          artistName: artists[0]?.name ?? 'Artista desconhecido',
          artists,
          albumCoverUrl: item.album?.images?.[0]?.url ?? '',
          albumName: item.album?.name,
          albumReleaseDate: item.album?.release_date,
          durationMs: item.duration_ms,
          previewUrl: item.preview_url || undefined,
        }
      })

    let artists: SpotifyArtist[] = (data.artists?.items ?? [])
      .filter(
        (item): item is NonNullable<typeof item> =>
          item != null && Boolean(item.id) && Boolean(item.name),
      )
      .map((item) => ({
        id: item.id,
        name: item.name,
        imageUrl: item.images?.[0]?.url ?? '',
      }))

    // Fallback: artistas underground podem não vir em artists, mas aparecem em tracks
    if (artists.length === 0 && tracks.length > 0) {
      const seen = new Set<string>()
      artists = []

      for (const item of data.tracks?.items ?? []) {
        if (!item) continue
        const coverUrl = item.album?.images?.[0]?.url ?? ''

        for (const artist of item.artists ?? []) {
          if (!artist.id || !artist.name || seen.has(artist.id)) continue
          seen.add(artist.id)
          artists.push({
            id: artist.id,
            name: artist.name,
            imageUrl: coverUrl,
          })
        }
      }
    }

    const result: SpotifyCatalogSearchResult = {
      tracks,
      artists,
      playlists: [],
    }
    writeTimedCache(cacheKey, result)
    return result
  } catch (error) {
    console.error('Erro na pesquisa oficial do Spotify:', error)
    return empty
  }
}

async function fetchPlaylistItems(
  token: string,
  playlistId: string,
): Promise<{ total: number; items: SpotifyPlaylistTrackItem[] }> {
  // Endpoint novo (migração Spotify): /items — com fallback para /tracks
  const endpoints = [
    `https://api.spotify.com/v1/playlists/${playlistId}/items?limit=50&market=US&additional_types=track`,
    `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=50&market=US&additional_types=track`,
  ]

  for (const url of endpoints) {
    try {
      if (isSpotifyCoolingDown()) return { total: 0, items: [] }

      const response = await spotifyApiFetch(url, {
        headers: {
          Authorization: 'Bearer ' + token,
        },
      })

      if (!response) return { total: 0, items: [] }

      if (!response.ok) {
        const errorBody = await response.text()
        console.warn(`Playlist items falhou (${response.status}):`, url, errorBody)
        continue
      }

      const data = (await response.json()) as SpotifyPlaylistItemsApiResponse
      const items: SpotifyPlaylistTrackItem[] = (data.items ?? [])
        .map((entry) => {
          const track = entry?.track ?? entry?.item ?? null
          return { track }
        })
        .filter((item) => Boolean(item.track?.id) && Boolean(item.track?.name))

      if (items.length > 0) {
        return {
          total: data.total ?? items.length,
          items,
        }
      }
    } catch (error) {
      console.warn('Erro ao buscar items da playlist:', error)
    }
  }

  return { total: 0, items: [] }
}

async function searchTracksAsPlaylistItems(
  query: string,
  limit = 20,
): Promise<{ total: number; items: SpotifyPlaylistTrackItem[] }> {
  const catalog = await searchCatalog(query)
  const items: SpotifyPlaylistTrackItem[] = catalog.tracks
    .slice(0, limit)
    .map((track) => ({
      track: {
        id: track.id,
        name: track.name,
        duration_ms: track.durationMs,
        artists: track.artists.map((artist) => ({
          id: artist.id,
          name: artist.name,
        })),
        album: {
          name: track.albumName,
          release_date: track.albumReleaseDate,
          images: track.albumCoverUrl ? [{ url: track.albumCoverUrl }] : [],
        },
      },
    }))

  return {
    total: items.length,
    items,
  }
}

export interface ArtistProfileAlbum {
  id: string
  name: string
  year: string
  imageUrl: string
  albumType: 'album' | 'single' | 'compilation' | string
}

export interface ArtistProfileTrack {
  id: string
  name: string
  artists: Array<{ id?: string; name: string }>
  album?: {
    id?: string
    name?: string
    release_date?: string
    images?: Array<{ url: string }> | null
  } | null
  duration_ms?: number
}

export interface ArtistProfile {
  id: string
  name: string
  images: Array<{ url: string }>
  bannerUrl: string | null
  followers: number
  genres: string[]
  popularity: number
  topTracks: ArtistProfileTrack[]
  albums: ArtistProfileAlbum[]
  /** Total de faixas (Spotify top + SoundCloud track_count). */
  totalTracksCount: number
  location: string | null
  description: string | null
  soundcloudUrl: string | null
  /** Perfil montado sem Spotify (cache local / multi-fonte) durante cooldown. */
  isFallback?: boolean
}

interface ArtistMetaResponse {
  bannerUrl?: string | null
  followersCount?: number | null
  trackCount?: number | null
  location?: string | null
  description?: string | null
  permalinkUrl?: string | null
}

interface SpotifyArtistApiPayload {
  id: string
  name: string
  images?: Array<{ url: string }> | null
  followers?: { total?: number } | null
  genres?: string[] | null
  popularity?: number | null
}

interface SpotifyTopTracksApiPayload {
  tracks?: Array<{
    id: string
    name: string
    duration_ms: number
    artists?: Array<{ id?: string; name: string }>
    album?: {
      id?: string
      name?: string
      release_date?: string
      images?: Array<{ url: string }> | null
    } | null
  } | null>
}

type SpotifyAlbumItem = {
  id: string
  name: string
  album_type?: string
  release_date?: string
  images?: Array<{ url: string }> | null
  artists?: Array<{ id?: string; name: string }> | null
}

interface SpotifyAlbumsApiPayload {
  items?: Array<SpotifyAlbumItem | null>
}

interface SpotifyArtistSearchApiPayload {
  artists?: {
    items?: Array<SpotifyArtistApiPayload | null>
  } | null
  tracks?: {
    items?: SpotifyTopTracksApiPayload['tracks']
  } | null
  albums?: {
    items?: Array<SpotifyAlbumItem | null>
  } | null
}

function mapArtistTopTracks(
  tracks: SpotifyTopTracksApiPayload['tracks'],
): ArtistProfileTrack[] {
  return (tracks ?? [])
    .filter(
      (track): track is NonNullable<typeof track> =>
        track != null && Boolean(track.id) && Boolean(track.name),
    )
    .map((track) => ({
      id: track.id,
      name: track.name,
      artists: (track.artists ?? []).map((a) => ({
        id: a.id,
        name: a.name,
      })),
      album: track.album ?? null,
      duration_ms: track.duration_ms,
    }))
}

/** Extrai a array de faixas do payload oficial `{ tracks: [...] }`. */
function extractTopTracksFromPayload(
  payload: SpotifyTopTracksApiPayload | ArtistProfileTrack[] | null | undefined,
): ArtistProfileTrack[] {
  if (!payload) return []

  // Defesa: se alguém passar a array direto
  if (Array.isArray(payload)) {
    return mapArtistTopTracks(payload as SpotifyTopTracksApiPayload['tracks'])
  }

  // Shape oficial do endpoint /v1/artists/{id}/top-tracks
  const topTracks = payload.tracks || []
  return mapArtistTopTracks(topTracks)
}

function mapArtistAlbums(
  items: SpotifyAlbumsApiPayload['items'],
): ArtistProfileAlbum[] {
  return (items ?? [])
    .filter(
      (album): album is NonNullable<typeof album> =>
        album != null && Boolean(album.id) && Boolean(album.name),
    )
    .map((album) => ({
      id: album.id,
      name: album.name,
      year: album.release_date?.slice(0, 4) ?? '—',
      imageUrl: album.images?.[0]?.url ?? '',
      albumType: album.album_type ?? 'album',
    }))
}

/** Popularidade estimada (35–85) quando a API Spotify devolve 0. */
function estimateArtistPopularity(
  followers: number,
  trackCount: number,
  albumCount: number,
): number {
  const followerScore = Math.min(35, Math.log10(Math.max(followers, 1)) * 12)
  const catalogScore = Math.min(25, Math.log10(Math.max(trackCount + albumCount, 1)) * 10)
  return Math.min(85, Math.max(35, Math.round(35 + followerScore + catalogScore)))
}

function buildArtistProfile(
  artist: SpotifyArtistApiPayload,
  topTracks: ArtistProfileTrack[],
  albums: ArtistProfileAlbum[],
  meta: ArtistMetaResponse | null = null,
  options?: { isFallback?: boolean },
): ArtistProfile {
  const followers =
    artist.followers?.total || meta?.followersCount || 0

  const trackCount = meta?.trackCount || 0
  const totalTracksCount = Math.max(topTracks.length, trackCount)
  const popularity =
    artist.popularity && artist.popularity > 0
      ? artist.popularity
      : estimateArtistPopularity(followers, totalTracksCount, albums.length)

  return {
    id: artist.id,
    name: artist.name,
    images: (artist.images ?? []).filter((img) => Boolean(img?.url)),
    bannerUrl: meta?.bannerUrl ?? null,
    followers,
    genres: artist.genres ?? [],
    popularity,
    topTracks,
    albums,
    totalTracksCount,
    location: meta?.location ?? null,
    description: meta?.description ?? null,
    soundcloudUrl: meta?.permalinkUrl ?? null,
    isFallback: options?.isFallback === true ? true : undefined,
  }
}

function artistProfileStorageKey(key: string): string {
  return `${ARTIST_PROFILE_CACHE_PREFIX}${normalizeQueryKey(key)}`
}

function readArtistProfileCache(keys: Array<string | undefined | null>): ArtistProfile | null {
  for (const key of keys) {
    if (!key?.trim()) continue
    try {
      const raw = localStorage.getItem(artistProfileStorageKey(key))
      if (!raw) continue
      const parsed = JSON.parse(raw) as TimedCachePayload<ArtistProfile>
      if (!parsed?.data || typeof parsed.savedAt !== 'number') continue
      if (Date.now() - parsed.savedAt > ARTIST_PROFILE_CACHE_TTL_MS) {
        localStorage.removeItem(artistProfileStorageKey(key))
        continue
      }
      return parsed.data
    } catch {
      // ignore corrupt entry
    }
  }
  return null
}

/** Leitura síncrona do cache 24h — stale-while-revalidate nas páginas. */
export function peekArtistProfileCache(
  id: string,
  artistName?: string | null,
): ArtistProfile | null {
  return readArtistProfileCache([id, artistName])
}

function albumDetailsStorageKey(id: string): string {
  return `${ALBUM_DETAILS_CACHE_PREFIX}${id.trim()}`
}

export type AlbumDetails = {
  id: string
  name: string
  album_type?: string
  release_date?: string
  total_tracks?: number
  label?: string
  images?: Array<{ url: string }> | null
  artists?: Array<{ id?: string; name?: string }>
  copyrights?: Array<{ text?: string }>
  tracks: Array<Record<string, unknown> & {
    id?: string
    name?: string
    duration_ms?: number
    artists?: Array<{ id?: string; name?: string }>
    album?: {
      id?: string
      name?: string
      images?: Array<{ url: string }> | null
    }
  }>
}

function readAlbumDetailsCache(id: string): AlbumDetails | null {
  if (!id?.trim()) return null
  return readLocalTimedCache<AlbumDetails>(
    albumDetailsStorageKey(id),
    ALBUM_DETAILS_CACHE_TTL_MS,
  )
}

function writeAlbumDetailsCache(album: AlbumDetails) {
  if (!album?.id) return
  writeLocalTimedCache(albumDetailsStorageKey(album.id), album)
}

/** Leitura síncrona do cache de álbum (TTL 24h). */
export function peekAlbumDetailsCache(id: string): AlbumDetails | null {
  return readAlbumDetailsCache(id)
}

function throwIfAborted(signal?: AbortSignal | null) {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  }
}

function writeArtistProfileCache(profile: ArtistProfile) {
  const keys = [profile.id, profile.name]
    .map((key) => key?.trim())
    .filter((key): key is string => Boolean(key))

  const unique = [...new Set(keys.map((key) => normalizeQueryKey(key)))]
  const payload: TimedCachePayload<ArtistProfile> = {
    savedAt: Date.now(),
    data: { ...profile, isFallback: undefined },
  }

  for (const key of unique) {
    try {
      localStorage.setItem(
        `${ARTIST_PROFILE_CACHE_PREFIX}${key}`,
        JSON.stringify(payload),
      )
    } catch {
      // ignore quota / private mode
    }
  }
}

function libraryTrackToArtistTrack(track: {
  id: string
  name: string
  artists?: Array<{ id?: string; name: string }>
  album?: ArtistProfileTrack['album']
  duration_ms?: number
}): ArtistProfileTrack {
  return {
    id: track.id,
    name: track.name,
    artists: (track.artists ?? []).map((artist) => ({
      id: artist.id,
      name: artist.name,
    })),
    album: track.album ?? null,
    duration_ms: track.duration_ms,
  }
}

function pickBestCoverUrl(tracks: ArtistProfileTrack[]): string | null {
  let best: string | null = null
  let bestScore = -1

  for (const track of tracks) {
    const images = track.album?.images ?? []
    for (const image of images) {
      const url = image?.url?.trim()
      if (!url || !/^https?:\/\//i.test(url)) continue
      // Heurística: URLs maiores / sem miniaturas explícitas pontuam mais
      let score = url.length
      if (/640|600|500|480|300x300|300x/i.test(url)) score += 400
      if (/100x100|64x64|60x60|small/i.test(url)) score -= 200
      if (score > bestScore) {
        bestScore = score
        best = url
      }
    }
  }

  return best
}

async function fetchBackendArtistTracks(
  artistName: string,
): Promise<ArtistProfileTrack[]> {
  if (!artistName.trim()) return []

  try {
    const response = await fetch(
      `${BACKEND_SEARCH_URL}?q=${encodeURIComponent(artistName.trim())}`,
    )
    if (!response.ok) return []

    const data = (await response.json()) as {
      tracks?: Array<{
        id?: string
        name?: string
        artistName?: string
        albumCoverUrl?: string
        albumName?: string
        albumReleaseDate?: string
        durationMs?: number
        artists?: Array<{ id?: string; name?: string }>
      } | null>
    }

    return (data.tracks ?? [])
      .filter(
        (item): item is NonNullable<typeof item> =>
          item != null && Boolean(item.id) && Boolean(item.name),
      )
      .map((item) => {
        const artists =
          item.artists && item.artists.length > 0
            ? item.artists
                .filter((a) => Boolean(a.name))
                .map((a) => ({ id: a.id, name: a.name! }))
            : [
                {
                  id: undefined,
                  name: item.artistName || artistName,
                },
              ]

        return {
          id: String(item.id),
          name: item.name!,
          artists,
          album: {
            name: item.albumName?.trim() || undefined,
            release_date: normalizeReleaseDateYmd(item.albumReleaseDate),
            images: item.albumCoverUrl ? [{ url: item.albumCoverUrl }] : null,
          },
          duration_ms: item.durationMs,
        } satisfies ArtistProfileTrack
      })
  } catch (error) {
    console.warn('Fallback /api/search indisponível no perfil:', error)
    return []
  }
}

async function collectLocalArtistTracks(
  artistId: string,
  artistName: string,
): Promise<ArtistProfileTrack[]> {
  const exactId = artistId.trim()
  const nameLower = artistName.trim().toLowerCase()
  const matches = (artists: Array<{ id?: string; name?: string }> | undefined) =>
    trackMatchesArtist(artists, exactId, artistName) ||
    (artists ?? []).some((a) => a.name?.toLowerCase().includes(nameLower))

  const byId = new Map<string, ArtistProfileTrack>()

  const push = (track: ArtistProfileTrack | null | undefined) => {
    if (!track?.id || !track.name) return
    if (!matches(track.artists)) return
    if (byId.has(track.id)) return
    byId.set(track.id, track)
  }

  try {
    const { getLikedTracks, getPlaylists, getRecentPlays } =
      await import('./libraryStorage')

    for (const liked of getLikedTracks()) {
      push(libraryTrackToArtistTrack(liked))
    }

    for (const playlist of getPlaylists()) {
      for (const track of playlist.tracks) {
        push(libraryTrackToArtistTrack(track))
      }
    }

    for (const recent of getRecentPlays(40)) {
      if (recent.kind !== 'track') continue
      push(
        libraryTrackToArtistTrack({
          id: recent.id,
          name: recent.name,
          artists: recent.artists,
          album: recent.album ?? {
            name: recent.name,
            images: recent.imageUrl ? [{ url: recent.imageUrl }] : null,
          },
          duration_ms: recent.duration_ms,
        }),
      )
    }
  } catch {
    // ignore library failures
  }

  try {
    const parsed = readListeningHistoryRaw() as Array<{
      trackId?: string
      id?: string
      type?: string
      name?: string
      title?: string
      artistId?: string
      artistName?: string
      subtitle?: string
      albumCoverUrl?: string
      coverUrl?: string
      artists?: Array<{ id?: string; name: string }>
    }>
    for (const entry of parsed) {
      const trackId = entry.trackId || (entry.type !== 'playlist' ? entry.id : undefined)
      const name = entry.name || entry.title
      if (!trackId || !name) continue
      push({
        id: trackId,
        name,
        artists: entry.artists?.length
          ? entry.artists
          : [
              {
                id: entry.artistId,
                name: entry.artistName || entry.subtitle || artistName,
              },
            ],
        album: {
          images:
            entry.albumCoverUrl || entry.coverUrl
              ? [{ url: entry.albumCoverUrl || entry.coverUrl || '' }]
              : null,
        },
      })
    }
  } catch {
    // ignore
  }

  try {
    const { getUserReleases } = await import('./creatorService')
    for (const release of getUserReleases()) {
      if (
        release.artistName.trim().toLowerCase() !== nameLower &&
        !release.artistName.toLowerCase().includes(nameLower)
      ) {
        continue
      }
      for (const track of release.tracks) {
        push({
          id: track.id,
          name: track.title,
          artists: [{ id: exactId || undefined, name: release.artistName }],
          album: {
            id: release.id,
            name: release.title,
            release_date: release.releaseDate,
            images: release.coverUrl ? [{ url: release.coverUrl }] : null,
          },
          duration_ms: track.durationMs,
        })
      }
    }
  } catch {
    // ignore studio catalog
  }

  try {
    const { usePlayerStore } = await import('../store/usePlayerStore')
    const current = usePlayerStore.getState().currentTrack
    if (current) push(libraryTrackToArtistTrack(current))
  } catch {
    // ignore player store
  }

  return [...byId.values()]
}

async function resolveLocalArtistName(
  id: string,
  artistName?: string,
): Promise<string> {
  if (artistName?.trim()) return artistName.trim()

  try {
    const { getFollowingArtists, getLikedTracks, getRecentPlays, getPlaylists } =
      await import('./libraryStorage')

    const followed = getFollowingArtists().find((artist) => artist.id === id)
    if (followed?.name) return followed.name

    for (const liked of getLikedTracks()) {
      const match = liked.artists?.find((a) => a.id === id)
      if (match?.name) return match.name
    }

    for (const recent of getRecentPlays(40)) {
      if (recent.kind === 'artist' && recent.id === id && recent.name) {
        return recent.name
      }
      if (recent.kind === 'track') {
        const match = recent.artists?.find((a) => a.id === id)
        if (match?.name) return match.name
      }
    }

    for (const playlist of getPlaylists()) {
      for (const track of playlist.tracks) {
        const match = track.artists?.find((a) => a.id === id)
        if (match?.name) return match.name
      }
    }
  } catch {
    // ignore
  }

  try {
    const parsed = readListeningHistoryRaw() as Array<{
      artistId?: string
      artistName?: string
      subtitle?: string
      artists?: Array<{ id?: string; name: string }>
      type?: string
    }>
    const hit = parsed.find((entry) => {
      if (entry.artistId === id) return true
      return entry.artists?.some((artist) => artist.id === id)
    })
    if (hit?.artistName) return hit.artistName
    const fromArtists = hit?.artists?.find((artist) => artist.id === id)?.name
    if (fromArtists) return fromArtists
    if (hit?.subtitle) return hit.subtitle
  } catch {
    // ignore
  }

  return id
}

async function buildFallbackArtistProfile(
  id: string,
  artistName?: string,
): Promise<ArtistProfile> {
  const resolvedName = await resolveLocalArtistName(id, artistName)
  const [localTracks, backendTracks] = await Promise.all([
    collectLocalArtistTracks(id, resolvedName),
    fetchBackendArtistTracks(resolvedName),
  ])

  const byId = new Map<string, ArtistProfileTrack>()
  for (const track of [...localTracks, ...backendTracks]) {
    if (!track.id || byId.has(track.id)) continue
    if (
      !trackMatchesArtist(track.artists, id, resolvedName) &&
      !track.artists.some((a) =>
        a.name?.toLowerCase().includes(resolvedName.toLowerCase()),
      )
    ) {
      // Ainda inclui se veio do backend com o mesmo termo de busca
      if (!backendTracks.some((b) => b.id === track.id)) continue
    }
    byId.set(track.id, track)
  }

  const topTracks = [...byId.values()]
  const coverUrl = pickBestCoverUrl(topTracks)
  const images = coverUrl ? [{ url: coverUrl }] : []

  const albumsMap = new Map<string, ArtistProfileAlbum>()
  for (const track of topTracks) {
    const albumName = track.album?.name?.trim()
    if (!albumName) continue
    const albumId = track.album?.id || `album-${albumName.toLowerCase()}`
    if (albumsMap.has(albumId)) continue
    albumsMap.set(albumId, {
      id: albumId,
      name: albumName,
      year: track.album?.release_date?.slice(0, 4) ?? '—',
      imageUrl: track.album?.images?.[0]?.url ?? coverUrl ?? '',
      albumType: 'album',
    })
  }

  return {
    id,
    name: resolvedName,
    images,
    bannerUrl: coverUrl,
    followers: 0,
    genres: [],
    popularity: estimateArtistPopularity(0, topTracks.length, albumsMap.size),
    topTracks,
    albums: [...albumsMap.values()],
    totalTracksCount: topTracks.length,
    location: null,
    description: null,
    soundcloudUrl: null,
    isFallback: true,
  }
}

async function getArtistProfileFromCacheOrFallback(
  id: string,
  artistName?: string,
): Promise<ArtistProfile | null> {
  const cached = readArtistProfileCache([id, artistName])
  if (cached) return cached

  try {
    return await buildFallbackArtistProfile(id, artistName)
  } catch (error) {
    console.error('Erro no fallback de perfil do artista:', error)
    return null
  }
}

/**
 * Cache 24h ou catálogo local/stream — usar em timeout / 429 sem travar a UI.
 */
export async function getArtistProfileStaleOrLocal(
  id: string,
  artistName?: string,
): Promise<ArtistProfile | null> {
  return getArtistProfileFromCacheOrFallback(id, artistName)
}

async function fetchArtistMeta(
  artistName: string,
): Promise<ArtistMetaResponse | null> {
  try {
    const response = await fetch(
      `${STREAM_API_URL}/api/artist-meta?name=${encodeURIComponent(artistName)}`,
    )
    if (!response.ok) return null
    return (await response.json()) as ArtistMetaResponse
  } catch (error) {
    console.error('Erro ao buscar metadados do artista:', error)
    return null
  }
}

interface SpotifyAlbumTracksApiPayload {
  items?: Array<{
    id: string
    name: string
    duration_ms?: number
    artists?: Array<{ id?: string; name: string }>
  } | null> | null
}

/** Busca faixas dos primeiros álbuns/singles da discografia (fallback garantido). */
async function fetchTracksFromDiscography(
  token: string,
  albums: SpotifyAlbumItem[],
  maxAlbums = 5,
): Promise<ArtistProfileTrack[]> {
  const selected = albums
    .filter((album) => Boolean(album?.id) && Boolean(album?.name))
    .slice(0, maxAlbums)

  if (selected.length === 0) return []

  const pages = await Promise.all(
    selected.map(async (album) => {
      try {
        if (isSpotifyCoolingDown()) return [] as ArtistProfileTrack[]

        const response = await spotifyApiFetch(
          `https://api.spotify.com/v1/albums/${album.id}/tracks?limit=50`,
          { headers: { Authorization: `Bearer ${token}` } },
        )

        if (!response) return [] as ArtistProfileTrack[]

        if (!response.ok) {
          const errorBody = await response.text()
          console.warn(
            `Falha ao buscar faixas do álbum ${album.id}:`,
            errorBody,
          )
          return [] as ArtistProfileTrack[]
        }

        const data = (await response.json()) as SpotifyAlbumTracksApiPayload

        return (data.items ?? [])
          .filter(
            (track): track is NonNullable<typeof track> =>
              track != null && Boolean(track.id) && Boolean(track.name),
          )
          .map((track) => ({
            id: track.id,
            name: track.name,
            artists: (track.artists ?? []).map((a) => ({
              id: a.id,
              name: a.name,
            })),
            duration_ms: track.duration_ms,
            album: {
              id: album.id,
              name: album.name,
              release_date: album.release_date,
              images: album.images ?? null,
            },
          }))
      } catch (error) {
        console.warn('Erro ao buscar faixas da discografia:', error)
        return [] as ArtistProfileTrack[]
      }
    }),
  )

  const seen = new Set<string>()
  const merged: ArtistProfileTrack[] = []

  for (const track of pages.flat()) {
    if (seen.has(track.id)) continue
    seen.add(track.id)
    merged.push(track)
  }

  return merged
}

export type ArtistProfileLoadOptions = {
  signal?: AbortSignal | null
}

export async function getArtistProfile(
  id: string,
  artistName?: string,
  options?: ArtistProfileLoadOptions,
): Promise<ArtistProfile | null> {
  if (!id?.trim()) return null
  const signal = options?.signal
  throwIfAborted(signal)

  const resolvedNameHint =
    artistName?.trim() || artistNameFromSyntheticId(id) || undefined

  // SoundCloud / name: / IDs inválidos — nunca GET /v1/artists/{id} (evita 400).
  if (id.startsWith('sc-') || id.startsWith('name:') || !isValidSpotifyId(id)) {
    if (
      resolvedNameHint &&
      !isSpotifyInCooldown() &&
      !isSpotifyCoolingDown()
    ) {
      try {
        throwIfAborted(signal)
        const token = await getAccessToken()
        throwIfAborted(signal)
        const searchRes = await spotifyApiFetch(
          `https://api.spotify.com/v1/search?q=${encodeURIComponent(resolvedNameHint)}&type=artist&limit=1`,
          { headers: { Authorization: `Bearer ${token}` }, signal: signal ?? undefined },
        )
        if (searchRes?.ok) {
          const searchData =
            (await searchRes.json()) as SpotifyArtistSearchApiPayload
          const found = (searchData.artists?.items ?? []).find(
            (item): item is SpotifyArtistApiPayload =>
              item != null && Boolean(item.id) && Boolean(item.name),
          )
          if (found?.id && isValidSpotifyId(found.id)) {
            // Continua o fluxo normal com o ID Spotify real
            return getArtistProfile(found.id, found.name || resolvedNameHint, options)
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error
        console.warn(
          '[spotify] Busca por nome (ID sintético) falhou:',
          error,
        )
      }
    }
    return getArtistProfileFromCacheOrFallback(id, resolvedNameHint)
  }

  // Nunca quebrar no cooldown: cache → multi-fonte local/backend
  if (isSpotifyInCooldown()) {
    return getArtistProfileFromCacheOrFallback(id, resolvedNameHint)
  }

  try {
    throwIfAborted(signal)
    const token = await getAccessToken()
    throwIfAborted(signal)
    const headers = { Authorization: `Bearer ${token}` }
    let artistData: SpotifyArtistApiPayload | null = null

    // 1. Tentar buscar pelo ID Spotify válido
    const artistRes = await spotifyApiFetch(
      `https://api.spotify.com/v1/artists/${id}`,
      { headers, signal: signal ?? undefined },
    )

    if (artistRes?.ok) {
      artistData = (await artistRes.json()) as SpotifyArtistApiPayload
    } else if (resolvedNameHint && !isSpotifyCoolingDown()) {
      // 2. Fallback: se o ID falhar (ex.: mock), pesquisar pelo nome
      const searchRes = await spotifyApiFetch(
        `https://api.spotify.com/v1/search?q=${encodeURIComponent(resolvedNameHint)}&type=artist&limit=1`,
        { headers },
      )
      if (searchRes?.ok) {
        const searchData =
          (await searchRes.json()) as SpotifyArtistSearchApiPayload
        const found = (searchData.artists?.items ?? []).find(
          (item): item is SpotifyArtistApiPayload =>
            item != null && Boolean(item.id) && Boolean(item.name),
        )

        if (found) {
          artistData = found
        }
      }
    }

    if (!artistData) {
      // Spotify sem resultado (ou 429 no meio) → cache / multi-fonte
      return getArtistProfileFromCacheOrFallback(id, resolvedNameHint)
    }

    // 3. ESTRATÉGIA DE BUSCA — catalog + artist:"Nome" + discografia
    //    + metadados SoundCloud (banner, seguidores, bio…) via backend Azuri
    let topTracks: ArtistProfileTrack[] = []
    let albums: SpotifyAlbumItem[] = []
    let artistMeta: ArtistMetaResponse | null = null

    try {
      const exactArtistId = artistData.id?.trim()
      const artistQuery = artistData.name.trim()

      const matchesArtist = (
        artists: Array<{ id?: string; name?: string }> = [],
      ) => trackMatchesArtist(artists, exactArtistId, artistQuery)

      const mergeUniqueTopTracks = (incoming: ArtistProfileTrack[]) => {
        const seen = new Set(topTracks.map((t) => t.id))
        for (const track of incoming) {
          if (!track.id || seen.has(track.id)) continue
          seen.add(track.id)
          topTracks.push(track)
        }
      }

      const [catalog, metaResult, searchAlbumsRes, artistFilterRaw] =
        await Promise.all([
          searchCatalog(artistQuery),
          fetchArtistMeta(artistQuery),
          isSpotifyCoolingDown()
            ? Promise.resolve(null)
            : spotifyApiFetch(
                `https://api.spotify.com/v1/search?q=${encodeURIComponent(artistQuery)}&type=album&limit=10`,
                { headers: { Authorization: 'Bearer ' + token } },
              ),
          searchTracksByQueryRaw(token, `artist:"${artistQuery}"`, 10, 0),
        ])

      artistMeta = metaResult

      mergeUniqueTopTracks(
        catalog.tracks
          .filter((t) => matchesArtist(t.artists))
          .map((t) => ({
            id: t.id,
            name: t.name,
            artists: t.artists,
            album: {
              name: t.albumName,
              release_date: t.albumReleaseDate,
              images: t.albumCoverUrl ? [{ url: t.albumCoverUrl }] : null,
            },
            duration_ms: t.durationMs,
          })),
      )

      mergeUniqueTopTracks(
        mapSearchItemsToArtistTracks(
          artistFilterRaw.filter((item) =>
            trackMatchesArtist(item?.artists, exactArtistId, artistQuery),
          ),
        ),
      )

      if (searchAlbumsRes && !searchAlbumsRes.ok) {
        const err = await searchAlbumsRes.json()
        console.error('Erro Spotify albums:', JSON.stringify(err))
      } else if (searchAlbumsRes?.ok) {
        const aData = (await searchAlbumsRes.json()) as SpotifyArtistSearchApiPayload
        const uniqueAlbums = Array.from(
          new Map(
            (aData.albums?.items || [])
              .filter(
                (a): a is SpotifyAlbumItem =>
                  a != null &&
                  Boolean(a.id) &&
                  Boolean(a.name) &&
                  matchesArtist(a.artists ?? []),
              )
              .map((item) => [item.name, item]),
          ).values(),
        )
        albums = uniqueAlbums
      }

      // Fallback obrigatório: discografia → faixas dos singles/álbuns
      if (topTracks.length === 0 && albums.length > 0) {
        const fromAlbums = await fetchTracksFromDiscography(
          token,
          albums,
          5,
        )
        mergeUniqueTopTracks(fromAlbums)
      }
    } catch (error) {
      console.error('Erro na busca segura do Spotify:', JSON.stringify(error, Object.getOwnPropertyNames(error as object)))
    }

    // 4. FALLBACK ITUNES (Apenas se o Spotify falhar completamente)
    if (topTracks.length === 0 && albums.length === 0) {
      console.warn('Recorrendo ao iTunes como último recurso...');
      try {
        const [itunesTracks, itunesAlbums] = await Promise.all([
          fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(artistData.name)}&entity=song&limit=50`),
          fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(artistData.name)}&entity=album&limit=50`)
        ]);

        if (itunesTracks.ok) {
          const data = await itunesTracks.json();
          topTracks = data.results.map((item: any) => ({
            id: item.trackId.toString(),
            name: item.trackName,
            artists: [{ id: item.artistId?.toString(), name: item.artistName }],
            duration_ms: item.trackTimeMillis,
            album: {
              id: item.collectionId?.toString(),
              name: item.collectionName || 'Single',
              release_date: normalizeReleaseDateYmd(item.releaseDate),
              images: [{ url: item.artworkUrl100?.replace('100x100bb', '300x300bb') }],
            },
          }));
        }
        
        if (itunesAlbums.ok) {
          const data = await itunesAlbums.json();
          albums = data.results.map((item: any) => ({
            id: item.collectionId.toString(),
            name: item.collectionName,
            album_type: 'album',
            release_date: normalizeReleaseDateYmd(item.releaseDate),
            images: [{ url: item.artworkUrl100?.replace('100x100bb', '300x300bb') }]
          }));
        }
      } catch (e) {
        console.error('Erro no fallback do iTunes:', e);
      }
    }

    // 5. Retornar objeto formatado para a UI + persistir cache 24h
    const profile = buildArtistProfile(
      artistData,
      extractTopTracksFromPayload(topTracks),
      mapArtistAlbums(albums),
      artistMeta,
    )
    writeArtistProfileCache(profile)
    return profile
  } catch (error) {
    if (signal?.aborted) throw error
    console.error('Erro ao carregar perfil:', error)
    return getArtistProfileFromCacheOrFallback(id, artistName)
  }
}

export async function getPlaylistDetails(
  playlistId: string,
): Promise<SpotifyPlaylistDetails | null> {
  try {
    if (isSpotifyCoolingDown()) return null

    const token = await getAccessToken()

    const response = await spotifyApiFetch(
      `https://api.spotify.com/v1/playlists/${playlistId}?market=US`,
      {
        headers: {
          Authorization: 'Bearer ' + token,
        },
      },
    )

    if (!response) return null

    if (!response.ok) {
      const errorBody = await response.text()
      console.error(errorBody)
      throw new Error(`Falha ao carregar playlist (${response.status})`)
    }

    const data = (await response.json()) as SpotifyPlaylistApiResponse

    let items = normalizePlaylistTrackItems(data.tracks?.items)
    let total = data.tracks?.total ?? items.length

    // Se a resposta da playlist vier sem items, tenta endpoints dedicados da API.
    if (items.length === 0) {
      const fetched = await fetchPlaylistItems(token, playlistId)
      items = fetched.items
      total = fetched.total || total
    }

    // Complemento via search oficial do Spotify quando a playlist não traz tracks.
    if (items.length === 0 && data.name) {
      const fallback = await searchTracksAsPlaylistItems(data.name, 20)
      items = fallback.items
      total = fallback.total
    }

    return {
      id: data.id,
      name: data.name,
      description: data.description ?? '',
      imageUrl: data.images?.[0]?.url ?? '',
      ownerName: data.owner?.display_name ?? 'Spotify',
      tracks: {
        total,
        items,
      },
    }
  } catch (error) {
    console.error('Erro ao carregar playlist:', error)
    return null
  }
}

export type AlbumDetailsLoadOptions = {
  signal?: AbortSignal | null
}

function normalizeAlbumDetails(data: {
  id?: string
  name?: string
  album_type?: string
  release_date?: string
  total_tracks?: number
  label?: string
  images?: Array<{ url: string }> | null
  artists?: Array<{ id?: string; name?: string }>
  copyrights?: Array<{ text?: string }>
  tracks?: {
    items?: Array<Record<string, unknown> | null> | null
  } | null
}): AlbumDetails | null {
  if (!data?.id || !data?.name) return null
  const tracks = (data.tracks?.items ?? [])
    .filter(
      (track): track is Record<string, unknown> =>
        track != null && Boolean((track as { id?: string }).id),
    )
    .map((track) => ({
      ...track,
      album: {
        id: data.id,
        name: data.name,
        images: data.images,
      },
    }))

  return {
    id: data.id,
    name: data.name,
    album_type: data.album_type,
    release_date: data.release_date,
    total_tracks: data.total_tracks ?? tracks.length,
    label: data.label,
    images: data.images,
    artists: data.artists,
    copyrights: data.copyrights,
    tracks,
  }
}

export async function getAlbumDetails(
  id: string,
  options?: AlbumDetailsLoadOptions,
): Promise<AlbumDetails | null> {
  if (!id?.trim()) return null
  const signal = options?.signal

  try {
    throwIfAborted(signal)

    // Cooldown 429: serve cache stale imediatamente
    if (isSpotifyCoolingDown()) {
      return readAlbumDetailsCache(id)
    }

    const token = await getAccessToken()
    throwIfAborted(signal)

    const res = await spotifyApiFetch(
      `https://api.spotify.com/v1/albums/${id}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: signal ?? undefined,
      },
    )

    throwIfAborted(signal)

    // null = cooldown a meio / sem resposta — fallback para cache
    if (!res) return readAlbumDetailsCache(id)
    if (!res.ok) throw new Error('Falha ao buscar álbum no Spotify')

    const data = (await res.json()) as Parameters<typeof normalizeAlbumDetails>[0]
    const album = normalizeAlbumDetails(data)
    if (album) writeAlbumDetailsCache(album)
    return album
  } catch (error) {
    if (signal?.aborted) throw error
    console.error('Erro ao buscar detalhes do álbum:', error)
    return readAlbumDetailsCache(id)
  }
}

/* ——— Novas Faixas (artistas seguidos) ——— */

const FOLLOWED_RELEASES_CACHE_PREFIX = 'azuri_followed_releases:'
const FOLLOWED_RELEASES_TTL_MS = 15 * 60 * 1000
const FOLLOWED_RELEASES_ARTIST_LIMIT = 12
const FOLLOWED_RELEASES_RESULT_LIMIT = 12

export type FollowedArtistRelease = {
  id: string
  name: string
  artistName: string
  artistId: string
  releaseDate: string
  albumCoverUrl: string
  albumType?: string
}

type FollowedArtistInput = {
  id: string
  name: string
}

type FollowedReleasesMemoryCache = {
  key: string
  savedAt: number
  data: FollowedArtistRelease[]
}

let followedReleasesMemoryCache: FollowedReleasesMemoryCache | null = null

function followedReleasesCacheKey(artists: FollowedArtistInput[]): string {
  const ids = artists
    .map((a) => a.id.trim())
    .filter(Boolean)
    .sort()
  return `${FOLLOWED_RELEASES_CACHE_PREFIX}${ids.join(',')}`
}

function releaseDateSortKey(date: string | undefined): number {
  if (!date?.trim()) return 0
  const parts = date.trim().split('-')
  const y = Number(parts[0]) || 0
  const m = Number(parts[1]) || 1
  const d = Number(parts[2]) || 1
  return y * 10_000 + m * 100 + d
}

/** Invalida cache de Novas Faixas (memória + sessionStorage). */
export function invalidateFollowedArtistsNewReleasesCache(): void {
  followedReleasesMemoryCache = null
  try {
    const keys: string[] = []
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i)
      if (key?.startsWith(FOLLOWED_RELEASES_CACHE_PREFIX)) keys.push(key)
    }
    for (const key of keys) sessionStorage.removeItem(key)
  } catch {
    // ignore
  }
}

async function resolveFollowedArtistSpotifyId(
  token: string,
  artist: FollowedArtistInput,
): Promise<{ id: string; name: string } | null> {
  const name = artist.name.trim()
  const rawId = artist.id.trim()

  if (isValidSpotifyId(rawId)) {
    return { id: rawId, name: name || rawId }
  }

  // SoundCloud / IDs sintéticos — tenta resolver pelo nome
  if (!name || isSpotifyCoolingDown()) return null

  try {
    const res = await spotifyApiFetch(
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(name)}&type=artist&limit=1`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!res?.ok) return null
    const data = (await res.json()) as SpotifyArtistSearchApiPayload
    const found = data.artists?.items?.[0]
    if (found?.id && isValidSpotifyId(found.id)) {
      return { id: found.id, name: found.name?.trim() || name }
    }
  } catch (error) {
    console.warn('[Azuri] Falha ao resolver artistId Spotify:', error)
  }
  return null
}

async function fetchArtistRecentAlbumsBr(
  token: string,
  artistId: string,
): Promise<SpotifyAlbumItem[]> {
  if (isSpotifyCoolingDown() || !isValidSpotifyId(artistId)) return []

  try {
    const res = await spotifyApiFetch(
      `https://api.spotify.com/v1/artists/${artistId}/albums?include_groups=album,single&market=BR&limit=5`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!res?.ok) return []
    const data = (await res.json()) as SpotifyAlbumsApiPayload
    return (data.items ?? []).filter(
      (album): album is SpotifyAlbumItem =>
        album != null && Boolean(album.id) && Boolean(album.name),
    )
  } catch (error) {
    console.warn('[Azuri] Falha albums seguidos:', error)
    return []
  }
}

/**
 * Lançamentos recentes dos artistas seguidos — cache 15min + anti-429.
 * Limita a 12 artistas mais recentes; retorna até 12 releases ordenados por data.
 */
export async function getFollowedArtistsNewReleases(
  followedArtists: FollowedArtistInput[],
): Promise<FollowedArtistRelease[]> {
  const artists = followedArtists
    .filter((a) => a?.id?.trim() && a?.name?.trim())
    .slice(0, FOLLOWED_RELEASES_ARTIST_LIMIT)

  if (artists.length === 0) return []

  const cacheKey = followedReleasesCacheKey(artists)
  const now = Date.now()

  if (
    followedReleasesMemoryCache &&
    followedReleasesMemoryCache.key === cacheKey &&
    now - followedReleasesMemoryCache.savedAt < FOLLOWED_RELEASES_TTL_MS
  ) {
    return followedReleasesMemoryCache.data.map((item) => ({ ...item }))
  }

  const sessionCached = readTimedCache<FollowedArtistRelease[]>(
    cacheKey,
    FOLLOWED_RELEASES_TTL_MS,
  )
  if (sessionCached) {
    followedReleasesMemoryCache = {
      key: cacheKey,
      savedAt: now,
      data: sessionCached,
    }
    return sessionCached.map((item) => ({ ...item }))
  }

  if (isSpotifyCoolingDown()) return []

  let token: string
  try {
    token = await getAccessToken()
  } catch {
    return []
  }

  const collected: FollowedArtistRelease[] = []
  const seenAlbumIds = new Set<string>()

  // Sequencial — reduz rajadas que disparam 429
  for (const artist of artists) {
    if (isSpotifyCoolingDown()) break

    const resolved = await resolveFollowedArtistSpotifyId(token, artist)
    if (!resolved) continue

    const albums = await fetchArtistRecentAlbumsBr(token, resolved.id)
    for (const album of albums) {
      if (seenAlbumIds.has(album.id)) continue
      seenAlbumIds.add(album.id)

      const primaryArtist =
        album.artists?.find((a) => a.id === resolved.id)?.name?.trim() ||
        album.artists?.[0]?.name?.trim() ||
        resolved.name

      collected.push({
        id: album.id,
        name: album.name,
        artistName: primaryArtist,
        artistId: resolved.id,
        releaseDate: normalizeReleaseDateYmd(album.release_date) ?? '',
        albumCoverUrl: album.images?.[0]?.url ?? '',
        albumType: album.album_type,
      })
    }
  }

  const sorted = collected
    .sort(
      (a, b) =>
        releaseDateSortKey(b.releaseDate) - releaseDateSortKey(a.releaseDate),
    )
    .slice(0, FOLLOWED_RELEASES_RESULT_LIMIT)

  followedReleasesMemoryCache = {
    key: cacheKey,
    savedAt: Date.now(),
    data: sorted,
  }
  writeTimedCache(cacheKey, sorted)

  return sorted.map((item) => ({ ...item }))
}

/** Cache em memória de avatares — indexado por id e por name (TTL 30 min). */
const ARTIST_AVATAR_MEMORY_TTL_MS = 30 * 60 * 1000
const artistAvatarMemoryCache = new Map<
  string,
  { url: string | null; at: number }
>()

function artistAvatarNameKey(name: string): string {
  return name.toLowerCase().trim()
}

function pickOfficialArtistImageUrl(
  images?: Array<{ url: string }> | null,
): string | null {
  const mid = images?.[1]?.url?.trim()
  if (mid) return mid
  const first = images?.[0]?.url?.trim()
  return first || null
}

function rememberArtistAvatar(
  artist: { id?: string; name: string },
  url: string | null,
  resolvedId?: string,
) {
  const entry = { url, at: Date.now() }
  if (resolvedId && isValidSpotifyId(resolvedId)) {
    artistAvatarMemoryCache.set(resolvedId, entry)
  }
  const id = artist.id?.trim()
  if (id && isValidSpotifyId(id)) {
    artistAvatarMemoryCache.set(id, entry)
  }
  const nameKey = artistAvatarNameKey(artist.name)
  if (nameKey) {
    artistAvatarMemoryCache.set(nameKey, entry)
  }
}

function lookupCachedArtistAvatar(artist: {
  id?: string
  name: string
}): string | null | undefined {
  const read = (key: string): string | null | undefined => {
    const hit = artistAvatarMemoryCache.get(key)
    if (!hit) return undefined
    if (Date.now() - hit.at > ARTIST_AVATAR_MEMORY_TTL_MS) {
      artistAvatarMemoryCache.delete(key)
      return undefined
    }
    return hit.url
  }
  const id = artist.id?.trim()
  if (id && isValidSpotifyId(id)) {
    const byId = read(id)
    if (byId !== undefined) return byId
  }
  const nameKey = artistAvatarNameKey(artist.name)
  if (nameKey) return read(nameKey)
  return undefined
}

/** Avatar via backend (Spotify + Deezer) — in-flight + cache compartilhado. */
async function fetchArtistAvatarFromBackend(artist: {
  id?: string
  name: string
}): Promise<string | null> {
  return fetchArtistAvatar(artist)
}

/** Pontuação de proximidade de nome para escolher o melhor hit da search. */
function artistNameProximityScore(requested: string, candidate: string): number {
  const a = artistAvatarNameKey(requested)
  const b = artistAvatarNameKey(candidate)
  if (!a || !b) return -1
  if (a === b) return 1000
  if (b.startsWith(a) || a.startsWith(b)) return 800
  if (b.includes(a) || a.includes(b)) return 600
  const aTokens = new Set(a.split(/\s+/).filter(Boolean))
  const bTokens = b.split(/\s+/).filter(Boolean)
  let overlap = 0
  for (const token of bTokens) {
    if (aTokens.has(token)) overlap += 1
  }
  if (overlap > 0) return 400 + overlap * 50
  return 0
}

function pickClosestSearchArtist(
  requestedName: string,
  items: Array<SpotifyArtistApiPayload | null | undefined>,
): SpotifyArtistApiPayload | null {
  let best: SpotifyArtistApiPayload | null = null
  let bestScore = -1
  for (const item of items) {
    if (!item?.id || !item.name) continue
    const score = artistNameProximityScore(requestedName, item.name)
    if (score > bestScore) {
      best = item
      bestScore = score
    }
  }
  return bestScore >= 0 ? best : null
}

async function fetchArtistAlbumCoverFallback(
  token: string,
  artistId: string,
  usedImageUrls: Set<string>,
): Promise<string | null> {
  if (isSpotifyCoolingDown() || !isValidSpotifyId(artistId)) return null

  try {
    const res = await spotifyApiFetch(
      `https://api.spotify.com/v1/artists/${artistId}/albums?include_groups=single,album&limit=1`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!res?.ok) return null
    const data = (await res.json()) as SpotifyAlbumsApiPayload
    const cover =
      data.items?.[0]?.images?.[1]?.url?.trim() ||
      data.items?.[0]?.images?.[0]?.url?.trim() ||
      ''
    if (!cover || usedImageUrls.has(cover)) return null
    return cover
  } catch (error) {
    console.warn('[spotify] fallback capa álbum falhou:', error)
    return null
  }
}

/**
 * Resolve foto oficial do artista (i.scdn.co) com cache em memória.
 * Usa GET /artists/{id} ou GET /search (nunca o lote GET /artists?ids=…,
 * descontinuado em Development Mode). Respeita cooldown anti-429.
 *
 * Fallback: artistas com images:[] usam capa do lançamento mais recente
 * somente se a URL ainda não estiver em usedImageUrls.
 */
export async function resolveArtistAvatar(
  artist: { id?: string; name: string },
  usedImageUrls: Set<string> = new Set(),
  /** Capa de álbum/faixa já carregada — usada se /api/artist/avatar falhar. */
  coverFallback?: string | null,
): Promise<string | null> {
  const name = artist.name?.trim() || ''
  if (!name && !artist.id) return null

  const useCoverFallback = (): string | null => {
    const cover = coverFallback?.trim() || ''
    if (!cover || usedImageUrls.has(cover)) return null
    return cover
  }

  // Memória local (id/nome) + serviço compartilhado (inclui falha/429 em cooldown)
  const cached = lookupCachedArtistAvatar(artist)
  if (cached !== undefined) {
    if (typeof cached === 'string' && cached) {
      return usedImageUrls.has(cached) ? null : cached
    }
    return useCoverFallback()
  }
  const sharedCached = peekArtistAvatarCache(artist)
  if (sharedCached !== undefined) {
    rememberArtistAvatar(artist, sharedCached)
    if (typeof sharedCached === 'string' && sharedCached) {
      return usedImageUrls.has(sharedCached) ? null : sharedCached
    }
    return useCoverFallback()
  }

  // Preferir backend (Spotify + Deezer) — in-flight + localStorage
  const fromBackend = await fetchArtistAvatarFromBackend(artist)
  rememberArtistAvatar(artist, fromBackend)
  if (fromBackend) {
    return usedImageUrls.has(fromBackend) ? null : fromBackend
  }
  // Backend cacheou falha/429: capa em memória, sem martelar Spotify
  if (peekArtistAvatarCache(artist) === null) {
    return useCoverFallback()
  }

  let resolvedId =
    artist.id?.trim() && isValidSpotifyId(artist.id) ? artist.id.trim() : ''
  /** true quando o Spotify confirmou artista sem images de perfil. */
  let sawEmptyProfileImages = false

  if (isSpotifyCoolingDown()) {
    rememberArtistAvatar(artist, null, resolvedId || undefined)
    return useCoverFallback()
  }

  let token: string
  try {
    token = await getAccessToken()
  } catch {
    return useCoverFallback()
  }

  const headers = { Authorization: `Bearer ${token}` }
  let foundOfficialUrl: string | null = null
  const hadValidId = Boolean(resolvedId)
  let artistFetchFailed = false

  // 1) ID Spotify válido → GET /artists/{id}
  if (resolvedId && cached !== null) {
    try {
      const res = await spotifyApiFetch(
        `https://api.spotify.com/v1/artists/${resolvedId}`,
        { headers },
      )
      if (res?.ok) {
        const data = (await res.json()) as SpotifyArtistApiPayload
        writeLocalTimedCache(
          `${SPOTIFY_ARTIST_ENTITY_PREFIX}${resolvedId}`,
          data,
        )
        const url = pickOfficialArtistImageUrl(data.images)
        if (url) {
          rememberArtistAvatar(artist, url, resolvedId)
          foundOfficialUrl = url
        } else {
          sawEmptyProfileImages = true
          rememberArtistAvatar(artist, null, resolvedId)
        }
      } else {
        artistFetchFailed = true
      }
    } catch (error) {
      artistFetchFailed = true
      console.warn('[spotify] resolveArtistAvatar GET artist falhou:', error)
    }
  }

  // 2) Sem id válido ou consulta falhou → search por nome (imagem da resposta)
  const shouldSearch =
    !foundOfficialUrl &&
    !sawEmptyProfileImages &&
    (!hadValidId || artistFetchFailed) &&
    Boolean(name) &&
    !isSpotifyCoolingDown()

  if (shouldSearch) {
    try {
      const res = await spotifyApiFetch(
        `https://api.spotify.com/v1/search?q=${encodeURIComponent(name)}&type=artist&limit=3`,
        { headers },
      )
      if (res?.ok) {
        const data = (await res.json()) as SpotifyArtistSearchApiPayload
        const match = pickClosestSearchArtist(name, data.artists?.items ?? [])
        if (match?.id && isValidSpotifyId(match.id)) {
          resolvedId = match.id
          writeLocalTimedCache(
            `${SPOTIFY_ARTIST_ENTITY_PREFIX}${match.id}`,
            match,
          )
          const url = pickOfficialArtistImageUrl(match.images)
          if (url) {
            rememberArtistAvatar(
              { id: match.id, name: match.name || name },
              url,
              match.id,
            )
            rememberArtistAvatar(artist, url, match.id)
            foundOfficialUrl = url
          } else {
            sawEmptyProfileImages = true
            rememberArtistAvatar(artist, null, match.id)
          }
        }
      }
    } catch (error) {
      console.warn('[spotify] resolveArtistAvatar search falhou:', error)
    }
  }

  if (foundOfficialUrl) {
    return usedImageUrls.has(foundOfficialUrl) ? null : foundOfficialUrl
  }

  // 3) Perfil sem foto → capa de lançamento única (não repetir na lista)
  if (sawEmptyProfileImages && resolvedId && !isSpotifyCoolingDown()) {
    const cover = await fetchArtistAlbumCoverFallback(
      token,
      resolvedId,
      usedImageUrls,
    )
    if (cover) return cover
  }

  rememberArtistAvatar(artist, null, resolvedId || undefined)
  return useCoverFallback()
}

/**
 * Substitui imageUrl por foto oficial do perfil (resolveArtistAvatar).
 * Processa em sequência para deduplicar URLs e respeitar cooldown.
 * Sem foto oficial → mantém capa já em `imageUrl` quando existir.
 */
export async function applyOfficialArtistImages<T extends SpotifyArtist>(
  artists: T[],
): Promise<T[]> {
  if (artists.length === 0) return artists

  const usedImageUrls = new Set<string>()
  const result: T[] = []

  for (const artist of artists) {
    const priorCover = artist.imageUrl?.trim() || ''
    // Sem cache em cooldown: mantém capa já carregada
    if (isSpotifyCoolingDown() && lookupCachedArtistAvatar(artist) === undefined) {
      result.push({ ...artist, imageUrl: priorCover })
      continue
    }

    const url = await resolveArtistAvatar(
      { id: artist.id, name: artist.name },
      usedImageUrls,
      priorCover || null,
    )
    if (url) usedImageUrls.add(url)
    result.push({
      ...artist,
      imageUrl: url ?? priorCover,
    })
  }

  return result
}
