import { getFallbackMusicCover } from '../constants/defaultCovers'
import type { SpotifyTrack } from './spotify'
import { normalizeGenreToken } from '../utils/genreMatch'
import { getPublicNick } from '../utils/userIdentity'
import type { ReleaseType, UserRelease } from './creatorService'
import { getPublicReleases } from './releasesService'

export type ExploreTrack = {
  id: string
  title: string
  /** Nick público sem `@` — nunca o nome pessoal. */
  artistNick: string
  coverUrl: string
  audioUrl: string
  /** 0 = desconhecida (assume-se > 30s até o metadata carregar). */
  durationSec: number
  genre: string
  tags: string[]
  plays: number
  releaseId: string
  releaseTitle: string
  releaseType: ReleaseType
  releaseDate: string
  /** true = lançamento real publicado no Azuri Studio. */
  isStudio: boolean
  /** Faixa do catálogo global (Spotify): sem audioUrl, resolvida ao tocar. */
  isGlobal?: boolean
  /** ID original no Spotify — chave do cache do resolvedor de áudio. */
  externalId?: string
  /** Nomes reais dos artistas (catálogo global não tem @nick). */
  artistNames?: string[]
  /** Trecho de 30s do Spotify — fallback quando o :3001 não acha fonte. */
  previewUrl?: string
}

export type ExploreRelease = {
  id: string
  title: string
  type: ReleaseType
  artistNick: string
  coverUrl: string
  genre: string
  releaseDate: string
  isStudio: boolean
  tracks: ExploreTrack[]
}

export type ExploreCatalog = {
  tracks: ExploreTrack[]
  releases: ExploreRelease[]
  /** Quantos itens vieram do Appwrite (antes do fallback de vitrine). */
  studioTrackCount: number
  studioReleaseCount: number
}

export type GenreFilterId =
  | 'all'
  | 'pop'
  | 'hiphop'
  | 'trap'
  | 'eletronica'
  | 'lofi'
  | 'indie'

export type GenreFilter = {
  id: GenreFilterId
  label: string
  /** Tokens normalizados (sem acento, minúsculos) comparados por palavra. */
  tokens: string[]
  gradient: string
}

export const GENRE_FILTERS: GenreFilter[] = [
  { id: 'all', label: 'Todos', tokens: [], gradient: '' },
  {
    id: 'pop',
    label: 'Pop',
    tokens: ['pop'],
    gradient: 'from-fuchsia-500/40 via-pink-500/20 to-transparent',
  },
  {
    id: 'hiphop',
    label: 'Hip-Hop / Rap',
    tokens: ['hip hop', 'hiphop', 'rap', 'boom bap'],
    gradient: 'from-amber-500/40 via-orange-500/20 to-transparent',
  },
  {
    id: 'trap',
    label: 'Trap',
    tokens: ['trap', 'drill'],
    gradient: 'from-violet-500/40 via-purple-500/20 to-transparent',
  },
  {
    id: 'eletronica',
    label: 'Eletrônica',
    tokens: ['eletronica', 'electronic', 'edm', 'house', 'techno', 'synthwave'],
    gradient: 'from-cyan-400/40 via-sky-500/20 to-transparent',
  },
  {
    id: 'lofi',
    label: 'Lo-Fi',
    tokens: ['lo fi', 'lofi', 'chill', 'chillhop'],
    gradient: 'from-emerald-400/40 via-teal-500/20 to-transparent',
  },
  {
    id: 'indie',
    label: 'Indie',
    tokens: ['indie', 'alternativo', 'alternative'],
    gradient: 'from-blue-500/40 via-indigo-500/20 to-transparent',
  },
]

/** Com menos lançamentos públicos que isso, o catálogo é completado com a vitrine. */
const MIN_PUBLIC_RELEASES = 8
const PUBLIC_RELEASES_LIMIT = 40

const SHOWCASE_AUDIO = (n: number) =>
  `https://www.soundhelix.com/examples/mp3/SoundHelix-Song-${n}.mp3`

const SHOWCASE_COVER = (photoId: string) =>
  `https://images.unsplash.com/${photoId}?auto=format&fit=crop&w=600&q=80`

const SHOWCASE_SEED: Array<{
  title: string
  nick: string
  genre: string
  photo: string
  plays: number
  type: ReleaseType
}> = [
  { title: 'Neon na Madrugada', nick: 'luna.vox', genre: 'Pop', photo: 'photo-1514525253161-7a46d19cd819', plays: 48210, type: 'single' },
  { title: 'Rimas de Concreto', nick: 'mc.azulado', genre: 'Hip-Hop / Rap', photo: 'photo-1493225457124-a3eb161ffa5f', plays: 39870, type: 'single' },
  { title: 'Drip Ciano', nick: 'kael.trap', genre: 'Trap', photo: 'photo-1598488035139-bdbb2231ce04', plays: 36540, type: 'ep' },
  { title: 'Pulso Digital', nick: 'synthk', genre: 'Eletrônica', photo: 'photo-1470225620780-dba8ba36b745', plays: 31200, type: 'single' },
  { title: 'Chuva no Estúdio', nick: 'beatsdanoite', genre: 'Lo-Fi', photo: 'photo-1511671782779-c97d3d27a1d4', plays: 27650, type: 'album' },
  { title: 'Céu de Fita K7', nick: 'os.mares', genre: 'Indie', photo: 'photo-1508700115892-45ecd05ae2ad', plays: 22980, type: 'single' },
  { title: 'Linha de Frente', nick: 'vulgo.zion', genre: 'Hip-Hop / Rap', photo: 'photo-1518609878373-06d740f60d8b', plays: 19440, type: 'ep' },
  { title: 'Holograma', nick: 'aurora.fm', genre: 'Pop', photo: 'photo-1501386761578-eac5c94b800a', plays: 15730, type: 'single' },
]

function buildShowcaseTracks(): ExploreTrack[] {
  return SHOWCASE_SEED.map((seed, index) => ({
    id: `showcase-${index + 1}`,
    title: seed.title,
    artistNick: seed.nick,
    coverUrl: SHOWCASE_COVER(seed.photo),
    audioUrl: SHOWCASE_AUDIO(index + 1),
    durationSec: 0,
    genre: seed.genre,
    tags: [],
    plays: seed.plays,
    releaseId: `showcase-release-${index + 1}`,
    releaseTitle: seed.title,
    releaseType: seed.type,
    releaseDate: '2026-11-01',
    isStudio: false,
  }))
}

function releaseArtistNick(release: UserRelease): string {
  return (
    getPublicNick(release.artistHandle, '') ||
    getPublicNick(release.artistName, '') ||
    'artista.azuri'
  )
}

export function mapPublicRelease(release: UserRelease): ExploreRelease | null {
  const artistNick = releaseArtistNick(release)
  const coverUrl = release.coverUrl || getFallbackMusicCover(release.id)
  const tracks: ExploreTrack[] = release.tracks
    .filter((track) => track.audioUrl)
    .map((track) => ({
      id: track.id,
      title: track.title,
      artistNick,
      coverUrl,
      audioUrl: track.audioUrl,
      durationSec: Math.round(track.durationMs / 1000),
      genre: release.genre,
      tags: release.tags,
      plays: track.plays,
      releaseId: release.id,
      releaseTitle: release.title,
      releaseType: release.type,
      releaseDate: release.releaseDate,
      isStudio: true,
    }))
  if (tracks.length === 0) return null
  return {
    id: release.id,
    title: release.title,
    type: release.type,
    artistNick,
    coverUrl,
    genre: release.genre,
    releaseDate: release.releaseDate,
    isStudio: true,
    tracks,
  }
}

export function globalTrackToExplore(track: SpotifyTrack): ExploreTrack {
  const artistNames = track.artists.map((artist) => artist.name).filter(Boolean)
  if (artistNames.length === 0) artistNames.push(track.artistName)
  return {
    id: `global-${track.id}`,
    title: track.name,
    artistNick: artistNames[0],
    coverUrl: track.albumCoverUrl || getFallbackMusicCover(track.id),
    audioUrl: '',
    durationSec: Math.round(track.durationMs / 1000),
    genre: '',
    tags: [],
    plays: 0,
    releaseId: `global-${track.id}`,
    releaseTitle: track.albumName || track.name,
    releaseType: 'single',
    releaseDate: track.albumReleaseDate || '',
    isStudio: false,
    isGlobal: true,
    externalId: track.id,
    artistNames,
    previewUrl: track.previewUrl,
  }
}

/** "@nick" para criadores do Studio/vitrine; nomes reais para o catálogo global. */
export function trackArtistLabel(track: ExploreTrack): string {
  if (track.isGlobal) return (track.artistNames ?? [track.artistNick]).join(', ')
  return `@${track.artistNick}`
}

function showcaseRelease(track: ExploreTrack): ExploreRelease {
  return {
    id: track.releaseId,
    title: track.releaseTitle,
    type: track.releaseType,
    artistNick: track.artistNick,
    coverUrl: track.coverUrl,
    genre: track.genre,
    releaseDate: track.releaseDate,
    isStudio: false,
    tracks: [track],
  }
}

/** Catálogo público do Azuri Studio + vitrine quando ainda há poucos itens. */
export async function loadExploreCatalog({
  asGuest = true,
}: { asGuest?: boolean } = {}): Promise<ExploreCatalog> {
  let releases: ExploreRelease[] = []
  try {
    const publicReleases = await getPublicReleases(PUBLIC_RELEASES_LIMIT, { asGuest })
    releases = publicReleases
      .map(mapPublicRelease)
      .filter((release): release is ExploreRelease => release != null)
  } catch (error) {
    console.warn('[Azuri] Explorar: falha ao carregar catálogo público:', error)
  }

  const studioTracks = releases.flatMap((release) => release.tracks)
  const tracks = [...studioTracks]
  const allReleases = [...releases]

  if (releases.length < MIN_PUBLIC_RELEASES) {
    for (const track of buildShowcaseTracks()) {
      tracks.push(track)
      allReleases.push(showcaseRelease(track))
    }
  }

  return {
    tracks,
    releases: allReleases,
    studioTrackCount: studioTracks.length,
    studioReleaseCount: releases.length,
  }
}

function containsToken(haystack: string, token: string): boolean {
  if (!haystack || !token) return false
  return new RegExp(`(^|\\s)${token}(\\s|$)`).test(haystack)
}

export function matchesGenreFilter(
  item: { genre: string; tags?: string[] },
  filterId: GenreFilterId,
): boolean {
  if (filterId === 'all') return true
  const filter = GENRE_FILTERS.find((f) => f.id === filterId)
  if (!filter) return true
  const haystack = normalizeGenreToken(
    [item.genre, ...(item.tags ?? [])].join(' '),
  )
  return filter.tokens.some((token) => containsToken(haystack, token))
}

/** Busca por título (faixa/lançamento) ou @nick do artista. */
export function matchesSearch(
  item: { title: string; artistNick: string; releaseTitle?: string },
  query: string,
): boolean {
  const q = normalizeGenreToken(query.replace(/^@+/, ''))
  if (!q) return true
  const fields = [item.title, item.artistNick, item.releaseTitle ?? '']
  return fields.some((field) => normalizeGenreToken(field).includes(q))
}

export function formatPlays(plays: number): string {
  if (plays >= 1_000_000) return `${(plays / 1_000_000).toFixed(1).replace('.', ',')} mi`
  if (plays >= 1_000) return `${(plays / 1_000).toFixed(1).replace('.', ',')} mil`
  return String(plays)
}

export const RELEASE_TYPE_LABEL: Record<ReleaseType, string> = {
  single: 'Single',
  ep: 'EP',
  album: 'Álbum',
}
