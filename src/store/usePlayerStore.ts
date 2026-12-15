import { create } from 'zustand'
import {
  buildStreamProxyUrl,
  getAudioSettings,
  isStreamProxyUrl,
} from '../services/audioSettingsService'
import { pushRecentPlay } from '../services/libraryStorage'
import {
  persistPlaybackForCurrentUser,
  flushUserLastPlayedSave,
  loadPlayerPreferences,
  savePlayerPreferences,
  type PlayerPreferences,
} from '../services/playbackStateService'
import { searchTracksByQuery } from '../services/spotify'
import {
  absolutizeStreamProxyUrl,
  isStreamResolveTerminalFailure,
  resolveAudioStream,
  resolveYoutubeVideoId,
  type ResolvedAudioMatch,
} from '../services/youtubeResolveService'
import {
  extractYoutubeVideoId,
  resolveOfficialMusicVideo,
  writePinnedVideoId,
  type OfficialVideoAlternative,
  type VideoKind,
} from '../services/videoService'
import {
  ensureAudioCrossOrigin,
  ensureInitialized,
  unlockAudioEngine,
} from '../services/audioEngine'
import {
  beginPlayRequest,
  getPlaybackAudioElement,
  getStreamAbortSignal,
  isPlayRequestCurrent,
  resetNativeAudioElement,
} from '../services/playbackGuard'
import {
  playYoutubeEmbed,
  preinitYoutubeEmbedPlayer,
} from '../services/youtubeEmbedPlayer'
import { showToast } from './useToastStore'

/**
 * 1ª linha síncrona de playTrack / togglePlay —
 * cria/resume AudioContext e o iframe do YT.Player sem await
 * (antes de fetch /api/stream/resolve).
 */
function unlockEngineOnPlayGesture() {
  const audio = getPlaybackAudioElement()
  ensureAudioCrossOrigin(audio)
  unlockAudioEngine(audio)
  void ensureInitialized(audio)
  preinitYoutubeEmbedPlayer()
}

/** Faixa cujo startPlayback (resolve) ainda está em andamento. */
let startingTrackId: string | null = null

/** videoIds restantes do fallback youtube-embed da faixa atual. */
let youtubeEmbedAlternatives: string[] = []

/**
 * fallbackVideoId do último /resolve mode:proxy (SoundCloud direto).
 * Se o proxy CORS falhar, cai no youtube-embed sem novo resolve.
 */
let proxyFallbackVideoId: string | null = null
let proxyFallbackTrackId: string | null = null

/** YT.Player: 100 (removido/privado), 101/150 (incorporação bloqueada pelo dono). */
const YOUTUBE_EMBED_BLOCKED_CODES = new Set([100, 101, 150])
const MAX_YOUTUBE_EMBED_RERESOLVES = 4

/** videoIds que falharam no YT.Player, acumulados por faixa. */
let youtubeEmbedFailed: { trackId: string; videoIds: string[] } | null = null
let youtubeEmbedReresolveInFlight = false

function rememberFailedEmbedVideo(trackId: string, videoId: string): string[] {
  if (youtubeEmbedFailed?.trackId !== trackId) {
    youtubeEmbedFailed = { trackId, videoIds: [] }
  }
  if (!youtubeEmbedFailed.videoIds.includes(videoId)) {
    youtubeEmbedFailed.videoIds.push(videoId)
  }
  return [...youtubeEmbedFailed.videoIds]
}

/** Timer do creep 15%→~42% durante /api/stream/resolve. */
let resolveLoadTimer: number | null = null

function clearResolveLoadTimer() {
  if (resolveLoadTimer != null) {
    window.clearTimeout(resolveLoadTimer)
    resolveLoadTimer = null
  }
}

/** Inicia o anel: 15% e creep suave até ~42% enquanto resolve. */
export function beginTrackLoad() {
  clearResolveLoadTimer()
  usePlayerStore.setState({
    isTrackLoading: true,
    trackLoadProgress: 15,
  })
  const started = performance.now()
  const tick = () => {
    const state = usePlayerStore.getState()
    if (!state.isTrackLoading || state.trackLoadProgress >= 45) {
      resolveLoadTimer = null
      return
    }
    const elapsed = performance.now() - started
    const t = Math.min(1, elapsed / 7500)
    const eased = 15 + (42 - 15) * (1 - (1 - t) * (1 - t))
    if (eased > state.trackLoadProgress) {
      usePlayerStore.setState({ trackLoadProgress: eased })
    }
    resolveLoadTimer = window.setTimeout(tick, 90)
  }
  resolveLoadTimer = window.setTimeout(tick, 90)
}

/** Resolve concluído → garante ≥45% (fase de buffering). */
export function markTrackLoadResolved() {
  clearResolveLoadTimer()
  const state = usePlayerStore.getState()
  if (!state.isTrackLoading) return
  usePlayerStore.setState({
    trackLoadProgress: Math.max(state.trackLoadProgress, 45),
  })
}

/** Só sobe o progresso enquanto isTrackLoading (buffering 45→90). */
export function bumpTrackLoadProgress(percent: number) {
  const state = usePlayerStore.getState()
  if (!state.isTrackLoading) return
  const next = Math.max(0, Math.min(100, percent))
  if (next <= state.trackLoadProgress + 0.05) return
  usePlayerStore.setState({ trackLoadProgress: next })
}

/** Evento playing / YT PLAYING → 100% e encerra o loading. */
export function completeTrackLoad() {
  clearResolveLoadTimer()
  const state = usePlayerStore.getState()
  if (!state.isTrackLoading && state.trackLoadProgress < 100) return
  usePlayerStore.setState({
    isTrackLoading: false,
    trackLoadProgress: 100,
  })
}

/** Pause no meio do load ou falha → esconde o anel. */
export function cancelTrackLoad() {
  clearResolveLoadTimer()
  usePlayerStore.setState({
    isTrackLoading: false,
    trackLoadProgress: 0,
  })
}

/**
 * Servidor sob anti-bot do YouTube: toca o videoId pelo player YouTube IFrame
 * (ReactPlayer oculto no MusicPlayer) em vez do <audio> + /api/stream.
 */
function applyYoutubeEmbedPlayback(
  match: ResolvedAudioMatch,
  options: { autoplay: boolean; durationFallback?: number },
) {
  youtubeEmbedAlternatives = [...(match.alternatives ?? [])]
  resetNativeAudioElement()
  const duration =
    match.duration && match.duration > 0
      ? match.duration
      : (options.durationFallback ?? 0)
  if (!usePlayerStore.getState().isTrackLoading) beginTrackLoad()
  markTrackLoadResolved()
  usePlayerStore.setState({
    localAudioUrl: null,
    youtubeVideoId: match.videoId,
    isEqActive: false,
    isPlaying: options.autoplay,
    progress: 0,
    duration,
    lastStreamSource: 'youtube',
  })
}

export type VideoDisplayMode = 'stage' | 'split-lyrics' | 'pip'
export type RepeatMode = 'off' | 'all' | 'one'

export interface PlayerTrack {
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
  /** URL direta de áudio (upload local / data URL / CDN futuro). */
  audioUrl?: string
  /** Link do videoclipe oficial (YouTube) — uploads do Studio. */
  videoUrl?: string
}

const PLAY_HISTORY_KEY = 'azuri_play_history'
const PLAY_HISTORY_MAX = 50
const PREV_RESTART_WINDOW_MS = 2500
const DEFAULT_VOLUME = 0.5

/** Evita empilhar a faixa atual ao navegar com playPrevious. */
let suppressHistoryPush = false
/** Timestamp do último clique que reiniciou a faixa (>3s → 0:00). */
let lastPrevClickAt = 0

/** Preferências hidratadas de forma síncrona (sem flash no 1º render). */
const initialPlayerPrefs: PlayerPreferences = loadPlayerPreferences()

/** Normaliza volume para [0, 1] — evita IndexSizeError em audio.volume. */
export function clampVolume(value: unknown, fallback = DEFAULT_VOLUME): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  // Aceita acidentalmente escala 0–100 (ex.: slider sem /100)
  const normalized = n > 1 && n <= 100 ? n / 100 : n
  return Math.min(1, Math.max(0, normalized))
}

function readPrefsSnapshot(state?: {
  volume: number
  isMuted: boolean
  shuffle: boolean
  repeatMode: RepeatMode
}): PlayerPreferences {
  const src = state ?? {
    volume: initialPlayerPrefs.volume,
    isMuted: initialPlayerPrefs.isMuted,
    shuffle: initialPlayerPrefs.shuffle,
    repeatMode: initialPlayerPrefs.repeat,
  }
  return {
    volume: clampVolume(src.volume),
    isMuted: Boolean(src.isMuted),
    shuffle: Boolean(src.shuffle),
    repeat:
      src.repeatMode === 'all' || src.repeatMode === 'one'
        ? src.repeatMode
        : 'off',
  }
}

/** Espelho local imediato — sync Appwrite fica no PlayerContext (debounce de volume). */
function persistPlayerPrefs(state: {
  volume: number
  isMuted: boolean
  shuffle: boolean
  repeatMode: RepeatMode
}) {
  savePlayerPreferences(readPrefsSnapshot(state))
}

function loadPlayHistory(): PlayerTrack[] {
  try {
    const raw = sessionStorage.getItem(PLAY_HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is PlayerTrack =>
        Boolean(item && typeof item === 'object' && 'id' in item && 'name' in item),
    )
  } catch {
    return []
  }
}

function persistPlayHistory(history: PlayerTrack[]) {
  try {
    sessionStorage.setItem(PLAY_HISTORY_KEY, JSON.stringify(history))
  } catch {
    // quota / private mode
  }
}

let playHistory: PlayerTrack[] = loadPlayHistory()

function pushToPlayHistory(track: PlayerTrack) {
  const top = playHistory[playHistory.length - 1]
  if (top?.id === track.id) return
  playHistory = [...playHistory, track].slice(-PLAY_HISTORY_MAX)
  persistPlayHistory(playHistory)
}

function popFromPlayHistory(): PlayerTrack | undefined {
  const track = playHistory.pop()
  persistPlayHistory(playHistory)
  return track
}

/**
 * Contexto completo (playlist/álbum/prateleira) da última seleção manual.
 * A fila é fatiada a cada avanço, então o "repetir tudo" recomeça daqui.
 */
let repeatContext: PlayerTrack[] = []

/** Logout: o "anterior" e o contexto de repetição não podem vazar para a próxima conta. */
export function clearPlaybackHistory() {
  playHistory = []
  repeatContext = []
  suppressHistoryPush = false
  lastPrevClickAt = 0
  try {
    sessionStorage.removeItem(PLAY_HISTORY_KEY)
  } catch {
    // ignore
  }
}

/** Recém-tocadas (UI imediata) + última faixa; histórico de escuta só após 15s reais. */
function notePlaybackStart(track: PlayerTrack) {
  queueMicrotask(() => {
    try {
      pushRecentPlay({
        kind: 'track',
        id: track.id,
        name: track.name,
        imageUrl: track.album?.images?.[0]?.url ?? '',
        artists: track.artists,
        album: track.album,
        duration_ms: track.duration_ms,
        audioUrl: track.audioUrl,
      })
    } catch {
      // ignore storage failures
    }
    try {
      persistPlaybackForCurrentUser(track, 0)
    } catch {
      // ignore last-played persistence failures
    }
  })
}

interface PlayerState {
  currentTrack: PlayerTrack | null
  youtubeVideoId: string | null
  localAudioUrl: string | null
  /** MediaElementSource conectado sem bloqueio CORS. */
  isEqActive: boolean
  isPlaying: boolean
  volume: number
  /** Mute independente do valor do slider (volume permanece ao mutar). */
  isMuted: boolean
  /** Modo aleatório da fila. */
  shuffle: boolean
  progress: number
  duration: number
  /** Fração 0–1 pedida ao ReactPlayer/audio; consumida e limpa pelo MusicPlayer. */
  seekRequest: number | null
  queue: PlayerTrack[]
  isLyricsOpen: boolean
  /** Modo Vídeo — palco / split / PiP. */
  isVideoMode: boolean
  videoDisplayMode: VideoDisplayMode
  currentVideoId: string | null
  isLoadingVideo: boolean
  /** true = clipe real; false = fallback Art Track / capa. */
  isOfficialClip: boolean
  /** Tipo visual encontrado pelo resolver mode=video. */
  videoKind: VideoKind
  videoAlternatives: OfficialVideoAlternative[]
  videoChannel: string | null
  /** off | all — usado por playPrevious no fim/início da fila. */
  repeatMode: RepeatMode
  /**
   * Monotonic id da última playTrack (activeRequestId).
   * beginPlayRequest() aborta o AbortController de /api/stream/resolve anterior
   * e a UI descarta respostas cujo requestId ≠ faixa ativa.
   */
  playRequestId: number
  /**
   * true = faixa iniciada por clique explícito do usuário.
   * false = avanço automático da fila/playlist (permite auto-skip).
   */
  manualSelection: boolean
  /** Já tentou recovery com excludeSource nesta seleção/faixa. */
  streamRecoveryAttempted: boolean
  /** Já tentou 1ª recovery SC com forceTranscode (sem excluir SoundCloud). */
  streamScForceTranscodeAttempted: boolean
  /** Fonte do último resolve bem-sucedido (youtube | soundcloud). */
  lastStreamSource: 'youtube' | 'soundcloud' | null
  /** 0–100: progresso visual do carregamento da faixa (TrackLoadingRing). */
  trackLoadProgress: number
  /** true enquanto resolve/buffering até o 1º 'playing'. */
  isTrackLoading: boolean
  playTrack: (
    track: PlayerTrack,
    newQueue?: PlayerTrack[],
    options?: { manualSelection?: boolean },
  ) => Promise<void>
  /**
   * Falha de stream (resolve / onError / travado em 0:00).
   * Manual SC: 1º forceTranscode; 2º excludeSource=soundcloud; senão pausa + toast.
   * Manual YT: 1× recovery com excludeSource; Automático: nextTrack.
   * Fonte desconhecida: recovery só com bypassCache (sem excludeSource).
   * `requestId` da faixa que falhou: se já trocou de faixa, ignora (cancelamento).
   */
  handleStreamLoadFailure: (options?: { requestId?: number }) => Promise<void>
  /**
   * Erro do player YouTube IFrame (fallback youtube-embed). 100/101/150: novo
   * /api/stream/resolve com excludeVideoIds acumulados da faixa; depois tenta
   * os videoIds alternativos e, sem nenhum, cai em handleStreamLoadFailure.
   */
  handleYoutubeEmbedError: (code?: number) => Promise<void>
  /**
   * Restaura a última faixa (F5 / boot) em estado pausado, com progresso
   * na barra — sem autoplay.
   */
  restoreLastPlayed: (
    track: PlayerTrack,
    progressSeconds?: number,
  ) => Promise<void>
  addToQueue: (track: PlayerTrack) => void
  playNext: (track: PlayerTrack) => Promise<void>
  startTrackStation: (track: PlayerTrack) => Promise<void>
  togglePlay: () => void
  /** Interrompe reprodução e limpa faixa/fila (ex.: logout). */
  stopPlayback: () => void
  setVolume: (value: number) => void
  setMuted: (muted: boolean) => void
  toggleMute: () => void
  setShuffle: (enabled: boolean) => void
  toggleShuffle: () => void
  setProgress: (value: number) => void
  setDuration: (value: number) => void
  seekTo: (fraction: number) => void
  clearSeekRequest: () => void
  handleNextTrack: () => Promise<void>
  /** Alias Spotify-like: reinício >3s / histórico / fila anterior. */
  handlePreviousTrack: () => Promise<void>
  playPrevious: () => Promise<void>
  setRepeatMode: (mode: RepeatMode) => void
  toggleRepeat: () => void
  /** Mescla metadados (álbum / release) na faixa atual + item da fila. */
  patchCurrentTrackAlbum: (album: NonNullable<PlayerTrack['album']>) => void
  toggleLyrics: () => void
  closeLyrics: () => void
  setEqActive: (active: boolean) => void
  /** Fallback para iframe YouTube quando o proxy CORS falha. */
  fallbackToYoutube: () => Promise<void>
  /** Recarrega URL do proxy quando a qualidade muda. */
  refreshStreamQuality: () => void
  setVideoMode: (enabled: boolean) => Promise<void>
  toggleVideoMode: () => Promise<void>
  setVideoDisplayMode: (mode: VideoDisplayMode) => void
  /** Resolve / atualiza o videoclipe da faixa atual (sem mudar o modo). */
  resolveCurrentVideo: (options?: { refresh?: boolean }) => Promise<string | null>
  /** Troca o clipe atual (e opcionalmente fixa no localStorage). */
  selectVideoClip: (
    videoId: string,
    options?: {
      pin?: boolean
      isOfficialClip?: boolean
      videoKind?: VideoKind
    },
  ) => void
}

function toPlayerTrackFromSearch(track: {
  id: string
  name: string
  artists: Array<{ id: string; name: string }>
  albumCoverUrl: string
  albumName?: string
  albumReleaseDate?: string
  durationMs: number
}): PlayerTrack {
  return {
    id: track.id,
    name: track.name,
    artists: track.artists,
    duration_ms: track.durationMs,
    album: {
      name: track.albumName,
      release_date: track.albumReleaseDate,
      images: track.albumCoverUrl ? [{ url: track.albumCoverUrl }] : null,
    },
  }
}

/** Duração em segundos para /api/stream[/resolve] — omite se indisponível (nunca envia 0). */
function trackDurationSec(track: PlayerTrack): number | undefined {
  const ms = track.duration_ms
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
    return ms / 1000
  }
  return undefined
}

function trackStreamParams(track: PlayerTrack) {
  const artistName = track.artists?.[0]?.name ?? ''
  const title = track.name ?? ''
  const query = `${title} ${artistName}`.trim()
  const durationSec = trackDurationSec(track)

  return {
    query,
    title: title || undefined,
    artist: artistName || undefined,
    ...(durationSec != null ? { duration: durationSec } : {}),
    mode: 'audio' as const,
  }
}

const AUDIO_UNAVAILABLE_TOAST =
  'Não foi possível carregar o áudio desta faixa'

/** Limite de auto-skips seguidos em falhas de fila contínua. */
const MAX_CONSECUTIVE_AUTO_SKIPS = 5
let consecutiveAutoSkipFails = 0
/** Evita double-fire (MusicPlayer timeout + PlayerContext watchdog). */
let streamFailureInFlight = false

function pauseUnavailableKeepTrack(_track?: PlayerTrack) {
  cancelTrackLoad()
  usePlayerStore.setState({
    localAudioUrl: null,
    youtubeVideoId: null,
    isEqActive: false,
    isPlaying: false,
    progress: 0,
  })
  showToast({
    title: AUDIO_UNAVAILABLE_TOAST,
    variant: 'default',
    durationMs: 3200,
  })
}

async function startPlayback(
  track: PlayerTrack,
  requestId: number,
  options?: { autoplay?: boolean },
): Promise<void> {
  if (!isPlayRequestCurrent(requestId)) return
  const autoplay = options?.autoplay !== false
  const manualSelection = usePlayerStore.getState().manualSelection

  // URL direta (release_tracks / upload Appwrite / blob / data) — <audio> sem YouTube/SC
  if (track.audioUrl?.trim()) {
    const url = track.audioUrl.trim()
    if (!isPlayRequestCurrent(requestId)) return

    consecutiveAutoSkipFails = 0
    markTrackLoadResolved()
    usePlayerStore.setState({
      localAudioUrl: url,
      youtubeVideoId: null,
      isEqActive: false,
      isPlaying: autoplay,
      duration: track.duration_ms ? track.duration_ms / 1000 : 0,
      lastStreamSource: null,
    })
    return
  }

  // Valida resolução antes de atribuir src / chamar play() (evita NotSupportedError)
  const resolved = await resolveAudioStream(track, getStreamAbortSignal())
  if (!isPlayRequestCurrent(requestId)) return

  // youtube-embed: videoId direto ao YT.Player — sem recovery nem proxy /api/stream
  if (resolved?.mode === 'youtube-embed') {
    proxyFallbackVideoId = null
    proxyFallbackTrackId = null
    consecutiveAutoSkipFails = 0
    markTrackLoadResolved()
    applyYoutubeEmbedPlayback(resolved, {
      autoplay,
      durationFallback: trackDurationSec(track) ?? 0,
    })
    return
  }

  // Resolve sem videoId (404/429/vazio): NÃO chama GET /api/stream?query=…
  // (dobra a espera no Render). Encerra a tentativa desta faixa.
  if (!resolved?.videoId) {
    proxyFallbackVideoId = null
    proxyFallbackTrackId = null
    if (!autoplay) {
      cancelTrackLoad()
      usePlayerStore.setState({
        localAudioUrl: null,
        youtubeVideoId: null,
        isPlaying: false,
      })
      return
    }

    if (manualSelection || isStreamResolveTerminalFailure()) {
      pauseUnavailableKeepTrack(track)
      return
    }

    consecutiveAutoSkipFails += 1
    if (consecutiveAutoSkipFails > MAX_CONSECUTIVE_AUTO_SKIPS) {
      consecutiveAutoSkipFails = 0
      pauseUnavailableKeepTrack(track)
      return
    }
    await usePlayerStore.getState().handleNextTrack()
    return
  }

  const resolvedSource =
    resolved?.source === 'soundcloud' || resolved?.source === 'youtube'
      ? resolved.source
      : null

  proxyFallbackVideoId = resolved.fallbackVideoId?.trim() || null
  proxyFallbackTrackId = proxyFallbackVideoId ? track.id : null

  // Streams externos via proxy CORS → permite EQ / Web Audio
  // Prefere streamUrl do /resolve (mode:proxy → /api/stream/proxy)
  const proxyUrl =
    absolutizeStreamProxyUrl(resolved.streamUrl) ||
    buildStreamProxyUrl(trackStreamParams(track))
  if (!isPlayRequestCurrent(requestId)) return

  consecutiveAutoSkipFails = 0
  markTrackLoadResolved()
  usePlayerStore.setState({
    localAudioUrl: proxyUrl,
    youtubeVideoId: null,
    isEqActive: false,
    isPlaying: autoplay,
    lastStreamSource: resolvedSource,
  })
}

export const usePlayerStore = create<PlayerState>((set, get) => ({
  currentTrack: null,
  youtubeVideoId: null,
  localAudioUrl: null,
  isEqActive: false,
  isPlaying: false,
  volume: clampVolume(initialPlayerPrefs.volume),
  isMuted: Boolean(initialPlayerPrefs.isMuted),
  shuffle: Boolean(initialPlayerPrefs.shuffle),
  progress: 0,
  duration: 0,
  seekRequest: null,
  queue: [],
  isLyricsOpen: false,
  isVideoMode: false,
  videoDisplayMode: 'stage',
  currentVideoId: null,
  isLoadingVideo: false,
  isOfficialClip: true,
  videoKind: 'official_clip',
  videoAlternatives: [],
  videoChannel: null,
  repeatMode: initialPlayerPrefs.repeat === 'all' ? 'all' : 'off',
  playRequestId: 0,
  manualSelection: false,
  streamRecoveryAttempted: false,
  streamScForceTranscodeAttempted: false,
  lastStreamSource: null,
  trackLoadProgress: 0,
  isTrackLoading: false,
  setEqActive: (active) => set({ isEqActive: active }),
  handleStreamLoadFailure: async (options) => {
    // Falha de uma play request já substituída (troca de faixa) não é falha da fonte
    if (
      options?.requestId != null &&
      !isPlayRequestCurrent(options.requestId)
    ) {
      return
    }
    if (streamFailureInFlight) return
    streamFailureInFlight = true
    try {
      const state = get()
      const track = state.currentTrack
      if (!track) return

      // 404/429 no /api/stream/resolve: nunca dispara GET /api/stream?query=…
      if (isStreamResolveTerminalFailure()) {
        pauseUnavailableKeepTrack(track)
        return
      }

      const requestId = state.playRequestId
      const trackId = track.id

      // Erro de rede/codec no <audio> com fallbackVideoId → youtube-embed imediato
      // (mode:proxy SoundCloud / stream CORS). Sem pausar nem nextTrack.
      if (
        state.localAudioUrl &&
        proxyFallbackTrackId === trackId &&
        proxyFallbackVideoId
      ) {
        const embedId = proxyFallbackVideoId
        proxyFallbackVideoId = null
        proxyFallbackTrackId = null
        applyYoutubeEmbedPlayback(
          {
            videoId: embedId,
            source: 'youtube',
            mode: 'youtube-embed',
            alternatives: [],
          },
          { autoplay: true },
        )
        return
      }

      // Seleção manual: recovery em etapas; sem nextTrack
      if (state.manualSelection) {
        // youtube-embed: sem recovery SoundCloud nem proxy /api/stream
        if (track.audioUrl || (state.youtubeVideoId && !state.localAudioUrl)) {
          pauseUnavailableKeepTrack(track)
          return
        }

        // Resolve inicial vazio / sem fonte que chegou a tocar: encerra
        if (!state.lastStreamSource) {
          pauseUnavailableKeepTrack(track)
          return
        }

        const failedSource = state.lastStreamSource

        // 1ª falha SC (score já >= 180): forceTranscode, NÃO excluir SoundCloud
        if (
          failedSource === 'soundcloud' &&
          !state.streamScForceTranscodeAttempted
        ) {
          set({ streamScForceTranscodeAttempted: true })

          const resolved = await resolveAudioStream(track, {
            signal: getStreamAbortSignal(),
            preferSource: 'soundcloud',
            bypassCache: true,
            forceTranscode: true,
          })

          if (!isPlayRequestCurrent(requestId)) return
          if (get().currentTrack?.id !== trackId) return

          if (resolved?.mode === 'youtube-embed') {
            applyYoutubeEmbedPlayback(resolved, { autoplay: true })
            return
          }
          if (resolved?.videoId) {
            const proxyUrl = buildStreamProxyUrl({
              ...trackStreamParams(track),
              preferSource: 'soundcloud',
              bypassCache: true,
              forceTranscode: true,
            })
            resetNativeAudioElement()
            if (!get().isTrackLoading) beginTrackLoad()
            markTrackLoadResolved()
            set({
              localAudioUrl: proxyUrl,
              youtubeVideoId: null,
              isEqActive: false,
              isPlaying: true,
              progress: 0,
              duration: 0,
              lastStreamSource: 'soundcloud',
            })
            return
          }
          // Resolve forceTranscode falhou → cai no exclude abaixo
        }

        // 2ª falha SC (ou 1ª falha YT): excludeSource só da fonte que realmente falhou.
        // Desconhecida (ex.: resolve vazio, nada chegou a tocar): só bypassCache.
        if (!state.streamRecoveryAttempted) {
          set({ streamRecoveryAttempted: true })

          const recovery: {
            preferSource?: 'youtube' | 'soundcloud'
            excludeSource?: 'youtube' | 'soundcloud'
            bypassCache: true
          } =
            failedSource === 'soundcloud'
              ? {
                  preferSource: 'youtube',
                  excludeSource: 'soundcloud',
                  bypassCache: true,
                }
              : failedSource === 'youtube'
                ? {
                    preferSource: 'soundcloud',
                    excludeSource: 'youtube',
                    bypassCache: true,
                  }
                : { bypassCache: true }

          const resolved = await resolveAudioStream(track, {
            signal: getStreamAbortSignal(),
            ...recovery,
          })

          if (!isPlayRequestCurrent(requestId)) return
          if (get().currentTrack?.id !== trackId) return

          if (resolved?.mode === 'youtube-embed') {
            applyYoutubeEmbedPlayback(resolved, { autoplay: true })
            return
          }
          if (resolved?.videoId) {
            const nextSource =
              resolved.source === 'soundcloud' || resolved.source === 'youtube'
                ? resolved.source
                : (recovery.preferSource ?? null)
            const proxyUrl = buildStreamProxyUrl({
              ...trackStreamParams(track),
              preferSource: recovery.preferSource,
              excludeSource: recovery.excludeSource,
              bypassCache: true,
            })
            resetNativeAudioElement()
            if (!get().isTrackLoading) beginTrackLoad()
            markTrackLoadResolved()
            set({
              localAudioUrl: proxyUrl,
              youtubeVideoId: null,
              isEqActive: false,
              isPlaying: true,
              progress: 0,
              duration: 0,
              lastStreamSource: nextSource,
            })
            return
          }

          pauseUnavailableKeepTrack(track)
          return
        }

        pauseUnavailableKeepTrack(track)
        return
      }

      // Reprodução contínua da fila: auto-skip
      consecutiveAutoSkipFails += 1
      if (consecutiveAutoSkipFails > MAX_CONSECUTIVE_AUTO_SKIPS) {
        consecutiveAutoSkipFails = 0
        pauseUnavailableKeepTrack(track)
        return
      }
      await get().handleNextTrack()
    } finally {
      streamFailureInFlight = false
    }
  },
  handleYoutubeEmbedError: async (code) => {
    const state = get()
    const track = state.currentTrack
    const failedVideoId = state.youtubeVideoId
    if (!failedVideoId || state.localAudioUrl || !track) return

    if (code != null && YOUTUBE_EMBED_BLOCKED_CODES.has(code)) {
      if (youtubeEmbedReresolveInFlight) return
      youtubeEmbedReresolveInFlight = true
      try {
        const failedIds = rememberFailedEmbedVideo(track.id, failedVideoId)
        youtubeEmbedAlternatives = youtubeEmbedAlternatives.filter(
          (id) => !failedIds.includes(id),
        )
        if (failedIds.length <= MAX_YOUTUBE_EMBED_RERESOLVES) {
          const requestId = state.playRequestId
          console.warn(
            `[Azuri] YouTube embed ${failedVideoId} bloqueado (erro ${code}) — novo resolve sem ${failedIds.join(',')}`,
          )
          const resolved = await resolveAudioStream(track, {
            signal: getStreamAbortSignal(),
            preferSource: 'youtube',
            bypassCache: true,
            excludeVideoIds: failedIds,
          })
          if (!isPlayRequestCurrent(requestId)) return
          if (get().currentTrack?.id !== track.id) return

          if (resolved?.videoId && !failedIds.includes(resolved.videoId)) {
            if (resolved.mode === 'youtube-embed') {
              applyYoutubeEmbedPlayback(
                {
                  ...resolved,
                  alternatives: (resolved.alternatives ?? []).filter(
                    (id) => !failedIds.includes(id),
                  ),
                },
                {
                  autoplay: true,
                  durationFallback: trackDurationSec(track) ?? 0,
                },
              )
              return
            }
            // Servidor voltou a entregar áudio: proxy /api/stream (sem iframe)
            resetNativeAudioElement()
            set({
              localAudioUrl: buildStreamProxyUrl(trackStreamParams(track)),
              youtubeVideoId: null,
              isEqActive: false,
              isPlaying: true,
              progress: 0,
              duration: 0,
              lastStreamSource:
                resolved.source === 'soundcloud' ? 'soundcloud' : 'youtube',
            })
            return
          }
        }
      } finally {
        youtubeEmbedReresolveInFlight = false
      }
    }

    const next = youtubeEmbedAlternatives.shift()
    if (next) {
      console.warn(
        `[Azuri] YouTube embed ${state.youtubeVideoId} falhou — alternativa ${next}`,
      )
      set({ youtubeVideoId: next, progress: 0, isPlaying: true })
      return
    }
    await get().handleStreamLoadFailure()
  },
  setRepeatMode: (mode) => {
    set({ repeatMode: mode })
    persistPlayerPrefs({ ...get(), repeatMode: mode })
  },
  toggleRepeat: () => {
    const next: RepeatMode = get().repeatMode === 'off' ? 'all' : 'off'
    set({ repeatMode: next })
    persistPlayerPrefs({ ...get(), repeatMode: next })
  },
  patchCurrentTrackAlbum: (albumPatch) => {
    const { currentTrack, queue } = get()
    if (!currentTrack) return
    const nextAlbum = {
      ...currentTrack.album,
      ...albumPatch,
      images:
        currentTrack.album?.images?.length
          ? currentTrack.album.images
          : albumPatch.images ?? currentTrack.album?.images ?? null,
    }
    const nextTrack: PlayerTrack = { ...currentTrack, album: nextAlbum }
    const nextQueue = queue.map((item) =>
      item.id === currentTrack.id ? { ...item, album: nextAlbum } : item,
    )
    set({ currentTrack: nextTrack, queue: nextQueue })
  },
  setShuffle: (enabled) => {
    set({ shuffle: enabled })
    persistPlayerPrefs({ ...get(), shuffle: enabled })
  },
  toggleShuffle: () => {
    const next = !get().shuffle
    set({ shuffle: next })
    persistPlayerPrefs({ ...get(), shuffle: next })
  },
  setMuted: (muted) => {
    set({ isMuted: muted })
    persistPlayerPrefs({ ...get(), isMuted: muted })
  },
  toggleMute: () => {
    const next = !get().isMuted
    set({ isMuted: next })
    persistPlayerPrefs({ ...get(), isMuted: next })
  },
  setVideoDisplayMode: (mode) => {
    set({ videoDisplayMode: mode })
    if (mode === 'split-lyrics') {
      set({ isLyricsOpen: false })
    }
  },
  selectVideoClip: (videoId, options) => {
    const { currentTrack } = get()
    if (!videoId) return
    if (options?.pin && currentTrack) {
      const artist = currentTrack.artists?.[0]?.name ?? ''
      writePinnedVideoId(currentTrack.name, artist, videoId)
    }
    const videoKind = options?.videoKind ?? 'official_clip'
    set({
      currentVideoId: videoId,
      isOfficialClip:
        options?.isOfficialClip ??
        (videoKind === 'official_clip' || videoKind === 'visualizer'),
      videoKind,
      isLoadingVideo: false,
    })
  },
  resolveCurrentVideo: async (options) => {
    const { currentTrack } = get()
    if (!currentTrack) return null

    const fromUpload = currentTrack.videoUrl
      ? extractYoutubeVideoId(currentTrack.videoUrl)
      : null
    if (fromUpload) {
      set({
        currentVideoId: fromUpload,
        isLoadingVideo: false,
        isOfficialClip: true,
        videoKind: 'official_clip',
        videoAlternatives: [],
        videoChannel: null,
      })
      return fromUpload
    }

    set({ isLoadingVideo: true })
    try {
      // Envia todos os artistas para o backend higienizar (feat / hololive Advent…)
      const artist =
        currentTrack.artists?.map((a) => a.name).filter(Boolean).join(', ') ??
        ''
      const durationSec =
        currentTrack.duration_ms && currentTrack.duration_ms > 0
          ? currentTrack.duration_ms / 1000
          : get().duration > 0
            ? get().duration
            : undefined
      const result = await resolveOfficialMusicVideo({
        title: currentTrack.name,
        artist,
        trackId: currentTrack.id,
        durationSec,
        signal: getStreamAbortSignal(),
        refresh: Boolean(options?.refresh),
      })
      if (get().currentTrack?.id !== currentTrack.id) return null
      const videoId = result?.videoId ?? null
      set({
        currentVideoId: videoId,
        isLoadingVideo: false,
        isOfficialClip: result?.isOfficialClip ?? true,
        videoKind: result?.videoKind ?? 'other',
        videoAlternatives: result?.alternatives ?? [],
        videoChannel: result?.channel ?? null,
      })
      return videoId
    } catch {
      // Mantém o modal aberto; só encerra o loading
      if (get().currentTrack?.id === currentTrack.id) {
        set({ isLoadingVideo: false, currentVideoId: null })
      }
      return null
    }
  },
  setVideoMode: async (enabled) => {
    // Gesto do usuário (abrir/fechar equalizador de clipe / Fechar Vídeo)
    unlockEngineOnPlayGesture()

    const state = get()
    if (enabled === state.isVideoMode) {
      if (enabled && !state.currentVideoId) {
        await get().resolveCurrentVideo()
      }
      return
    }

    if (!enabled) {
      // Vídeo → Áudio: sincroniza currentTime e retoma o <audio> de fundo
      const { progress, isPlaying, volume } = get()
      set({
        isVideoMode: false,
        videoDisplayMode: 'stage',
        isLoadingVideo: false,
      })
      const audio = getPlaybackAudioElement()
      if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
        const targetTime = Math.min(
          audio.duration,
          Math.max(0, progress * audio.duration),
        )
        try {
          audio.currentTime = targetTime
        } catch {
          // ignore seek race
        }
        const safeVol = clampVolume(volume)
        audio.volume = safeVol
        audio.muted = false
        if (safeVol <= 0) audio.muted = true
        if (isPlaying) {
          void audio.play().catch(() => undefined)
        }
      } else {
        get().seekTo(progress)
      }
      return
    }

    if (!state.currentTrack) return

    // Áudio → Vídeo: silencia <audio>, sincroniza tempo e resolve mode=video
    const audio = getPlaybackAudioElement()
    let handoffProgress = state.progress
    if (audio) {
      if (Number.isFinite(audio.currentTime) && audio.duration > 0) {
        handoffProgress = Math.min(
          1,
          Math.max(0, audio.currentTime / audio.duration),
        )
      }
      audio.muted = true
      audio.pause()
    }

    set({
      isVideoMode: true,
      videoDisplayMode: 'stage',
      isLoadingVideo: true,
      progress: handoffProgress,
      seekRequest: handoffProgress,
    })

    const videoId = await get().resolveCurrentVideo()
    // Sem clipe: NÃO fecha o modal — mantém Clipe / Clipe + Letra aberto
    // e retoma o <audio> para a letra continuar sincronizada.
    if (!videoId) {
      set({ isLoadingVideo: false, currentVideoId: null })
      if (audio) {
        const safeVol = clampVolume(state.volume)
        audio.volume = safeVol
        audio.muted = state.isMuted || safeVol <= 0
        if (state.isPlaying) {
          void audio.play().catch(() => undefined)
        }
      }
    }
  },
  toggleVideoMode: async () => {
    await get().setVideoMode(!get().isVideoMode)
  },
  refreshStreamQuality: () => {
    const { localAudioUrl, currentTrack } = get()
    if (!currentTrack || !isStreamProxyUrl(localAudioUrl)) return
    const nextUrl = buildStreamProxyUrl(trackStreamParams(currentTrack))
    if (nextUrl === localAudioUrl) return
    set({
      localAudioUrl: nextUrl,
      progress: 0,
      isEqActive: false,
    })
  },
  fallbackToYoutube: async () => {
    const { currentTrack, playRequestId } = get()
    if (!currentTrack || currentTrack.audioUrl) return

    const requestId = playRequestId
    const trackSnapshot = currentTrack
    const videoId = await resolveYoutubeVideoId(
      trackSnapshot,
      getStreamAbortSignal(),
    )

    // Impede que um fallback antigo atropelo a faixa atual
    if (!isPlayRequestCurrent(requestId)) return
    if (get().currentTrack?.id !== trackSnapshot.id) return

    if (!videoId) {
      pauseUnavailableKeepTrack(trackSnapshot)
      return
    }

    set({
      youtubeVideoId: videoId,
      localAudioUrl: null,
      isEqActive: false,
      isPlaying: true,
    })
  },
  playTrack: async (track, newQueue, options) => {
    // Primeira linha: resume síncrono — não perde o token de gesto do browser
    unlockEngineOnPlayGesture()

    // Mesma faixa ainda resolvendo (duplo clique / Play + prefetch): não reinicia
    if (
      startingTrackId === track.id &&
      get().currentTrack?.id === track.id &&
      !get().localAudioUrl
    ) {
      return
    }

    const { currentTrack } = get()
    const skipHistory = suppressHistoryPush
    suppressHistoryPush = false
    const isManual = options?.manualSelection !== false

    if (
      currentTrack &&
      currentTrack.id !== track.id &&
      !skipHistory
    ) {
      pushToPlayHistory(currentTrack)
    }

    const { requestId } = beginPlayRequest()
    resetNativeAudioElement()
    youtubeEmbedFailed = null
    proxyFallbackVideoId = null
    proxyFallbackTrackId = null

    // Nova música fora do modal de vídeo → desativa modo vídeo e devolve áudio ao <audio>
    // Clique explícito → manualSelection (bloqueia auto-skip em falha de stream)
    const nextState: Partial<PlayerState> = {
      currentTrack: track,
      youtubeVideoId: null,
      localAudioUrl: null,
      isEqActive: false,
      isPlaying: false,
      progress: 0,
      duration: 0,
      seekRequest: null,
      isVideoMode: false,
      videoDisplayMode: 'stage',
      currentVideoId: null,
      isLoadingVideo: false,
      isOfficialClip: true,
      videoKind: 'official_clip',
      videoAlternatives: [],
      videoChannel: null,
      playRequestId: requestId,
      manualSelection: isManual,
      streamRecoveryAttempted: false,
      streamScForceTranscodeAttempted: false,
      lastStreamSource: null,
    }

    // Voltar ("anterior") dentro do mesmo contexto não redefine o "repetir tudo"
    const keepRepeatContext =
      skipHistory && repeatContext.some((item) => item.id === track.id)
    if (newQueue) {
      const index = newQueue.findIndex((item) => item.id === track.id)
      // Faixa fora do contexto informado entra no topo para o "próxima" funcionar
      const context = index >= 0 ? newQueue : [track, ...newQueue]
      nextState.queue = index >= 0 ? newQueue.slice(index) : context
      if (isManual && !keepRepeatContext) repeatContext = context
    } else if (isManual && !keepRepeatContext) {
      repeatContext = [track]
    }

    set(nextState)
    // 15% ao iniciar a seleção; creep até ~45% durante /api/stream/resolve
    beginTrackLoad()

    // Stream primeiro — histórico/Appwrite nunca bloqueiam audio.play()
    if (!isPlayRequestCurrent(requestId)) return
    startingTrackId = track.id
    try {
      await startPlayback(track, requestId)
    } finally {
      if (isPlayRequestCurrent(requestId)) startingTrackId = null
    }
    if (isPlayRequestCurrent(requestId)) notePlaybackStart(track)
  },
  restoreLastPlayed: async (track, progressSeconds = 0) => {
    const state = get()
    // Não atropela reprodução já em andamento (corrida boot × clique do usuário)
    if (state.isPlaying) return
    if (state.currentTrack && state.currentTrack.id !== track.id) return

    const durationSec =
      track.duration_ms && track.duration_ms > 0
        ? track.duration_ms / 1000
        : 0
    const safeSeconds = Math.max(
      0,
      Number.isFinite(progressSeconds) ? progressSeconds : 0,
    )
    const progress =
      durationSec > 0 ? Math.min(1, Math.max(0, safeSeconds / durationSec)) : 0

    const { requestId } = beginPlayRequest()
    resetNativeAudioElement()

    set({
      currentTrack: track,
      youtubeVideoId: null,
      localAudioUrl: null,
      isEqActive: false,
      isPlaying: false,
      progress,
      duration: durationSec,
      seekRequest: progress > 0 ? progress : null,
      queue: state.queue.length > 0 ? state.queue : [track],
      isVideoMode: false,
      videoDisplayMode: 'stage',
      currentVideoId: null,
      isLoadingVideo: false,
      isOfficialClip: true,
      videoKind: 'official_clip',
      videoAlternatives: [],
      videoChannel: null,
      playRequestId: requestId,
      manualSelection: false,
      streamRecoveryAttempted: false,
      streamScForceTranscodeAttempted: false,
      lastStreamSource: null,
    })

    beginTrackLoad()
    if (!isPlayRequestCurrent(requestId)) return
    await startPlayback(track, requestId, { autoplay: false })

    // Reaplica progresso após o stream (startPlayback não zera, mas reforça seek)
    if (!isPlayRequestCurrent(requestId)) return
    if (get().currentTrack?.id !== track.id) return
    if (progress > 0) {
      set({
        progress,
        seekRequest: progress,
        isPlaying: false,
        duration:
          get().duration > 0
            ? get().duration
            : durationSec,
      })
    }
  },
  addToQueue: (track) => {
    const { queue, currentTrack } = get()

    if (!currentTrack || queue.length === 0) {
      set({ queue: [...queue, track] })
      return
    }

    const currentIndex = queue.findIndex((item) => item.id === currentTrack.id)
    if (currentIndex < 0) {
      set({ queue: [...queue, track] })
      return
    }

    const nextQueue = [...queue]
    nextQueue.splice(currentIndex + 1, 0, track)
    set({ queue: nextQueue })
  },
  playNext: async (track) => {
    const { currentTrack, queue } = get()

    if (!currentTrack || queue.length === 0) {
      await get().playTrack(track, [track])
      return
    }

    get().addToQueue(track)
  },
  startTrackStation: async (track) => {
    const seedArtist = track.artists?.[0]?.name?.trim()
    const query = seedArtist || track.name
    // Toca já (resolve só precisa de title/artist/duration); Spotify só completa a fila
    const relatedPromise = searchTracksByQuery(query, 16).catch(() => [])
    const playing = get().playTrack(track, [track])
    const requestIdAtStart = get().playRequestId

    const related = await relatedPromise
    // Outra faixa foi escolhida enquanto a busca rodava — não atropela
    if (get().playRequestId === requestIdAtStart && related.length > 0) {
      const relatedPlayerTracks = related
        .filter((item) => item.id !== track.id)
        .slice(0, 15)
        .map(toPlayerTrackFromSearch)
      const { queue } = get()
      const known = new Set(queue.map((item) => item.id))
      set({
        queue: [
          ...queue,
          ...relatedPlayerTracks.filter((item) => !known.has(item.id)),
        ],
      })
      repeatContext = [track, ...relatedPlayerTracks]
    }
    await playing
  },
  togglePlay: () => {
    // Primeira linha: resume síncrono no gesto do usuário
    unlockEngineOnPlayGesture()
    const prev = get()
    const nextPlaying = !prev.isPlaying
    // Pause no meio do carregamento → reinicia/esconde o anel
    if (!nextPlaying && prev.isTrackLoading) {
      cancelTrackLoad()
    }
    set({ isPlaying: nextPlaying })
    // playVideo ainda dentro do gesto (o efeito do hook só roda após o render)
    if (
      nextPlaying &&
      prev.youtubeVideoId &&
      !prev.localAudioUrl &&
      !prev.isVideoMode
    ) {
      playYoutubeEmbed()
    }

    // Pause → flush da posição atual; play da mesma faixa → espelha progresso
    if (prev.currentTrack) {
      const progressSeconds =
        prev.duration > 0 ? prev.progress * prev.duration : 0
      if (!nextPlaying) {
        flushUserLastPlayedSave()
        persistPlaybackForCurrentUser(prev.currentTrack, progressSeconds)
      } else {
        persistPlaybackForCurrentUser(prev.currentTrack, progressSeconds)
      }
    }
  },
  stopPlayback: () => {
    const { currentTrack, progress, duration } = get()
    if (currentTrack) {
      const progressSeconds = duration > 0 ? progress * duration : 0
      flushUserLastPlayedSave()
      persistPlaybackForCurrentUser(currentTrack, progressSeconds)
    }

    const { requestId } = beginPlayRequest()
    resetNativeAudioElement()
    cancelTrackLoad()
    set({
      currentTrack: null,
      youtubeVideoId: null,
      localAudioUrl: null,
      isEqActive: false,
      isPlaying: false,
      progress: 0,
      duration: 0,
      seekRequest: null,
      queue: [],
      isLyricsOpen: false,
      isVideoMode: false,
      videoDisplayMode: 'stage',
      currentVideoId: null,
      isLoadingVideo: false,
      isOfficialClip: true,
      videoKind: 'official_clip',
      videoAlternatives: [],
      videoChannel: null,
      playRequestId: requestId,
      manualSelection: false,
      streamRecoveryAttempted: false,
      streamScForceTranscodeAttempted: false,
      lastStreamSource: null,
    })
  },
  setVolume: (value) => {
    const nextVolume = clampVolume(value)
    const prev = get()
    // Slider em 0 → mute preservando o último volume audível.
    if (nextVolume <= 0) {
      const kept = prev.volume > 0 ? prev.volume : 0.5
      set({ volume: kept, isMuted: true })
      persistPlayerPrefs({ ...prev, volume: kept, isMuted: true })
      return
    }
    set({ volume: nextVolume, isMuted: false })
    persistPlayerPrefs({ ...prev, volume: nextVolume, isMuted: false })
  },
  setProgress: (value) => set({ progress: value }),
  setDuration: (value) => set({ duration: value }),
  seekTo: (fraction) => {
    const clamped = Math.min(1, Math.max(0, fraction))
    set({ progress: clamped, seekRequest: clamped })
  },
  clearSeekRequest: () => set({ seekRequest: null }),
  toggleLyrics: () => set((state) => ({ isLyricsOpen: !state.isLyricsOpen })),
  closeLyrics: () => set({ isLyricsOpen: false }),
  handlePreviousTrack: async () => {
    const { progress, duration, seekTo, queue, currentTrack, repeatMode } =
      get()
    const currentTime = duration > 0 ? progress * duration : 0
    const now = Date.now()
    const recentRestart = now - lastPrevClickAt < PREV_RESTART_WINDOW_MS

    // 1) Reinício: >3s e sem double-click recente
    if (currentTime > 3 && !recentRestart) {
      seekTo(0)
      lastPrevClickAt = now
      return
    }

    lastPrevClickAt = now

    if (!currentTrack) {
      seekTo(0)
      return
    }

    const currentIndex = queue.findIndex((item) => item.id === currentTrack.id)

    // 2) Faixa anterior na fila atual
    if (queue.length > 1 && currentIndex > 0) {
      const prevTrack = queue[currentIndex - 1]
      suppressHistoryPush = true
      await get().playTrack(prevTrack, queue.slice(currentIndex - 1))
      return
    }

    // 3) Histórico real de reprodução
    const fromHistory = popFromPlayHistory()
    if (fromHistory) {
      suppressHistoryPush = true
      const nextQueue = [
        fromHistory,
        ...queue.filter((item) => item.id !== fromHistory.id),
      ]
      await get().playTrack(fromHistory, nextQueue)
      return
    }

    // 4) Repeat all no início da fila → última faixa
    if (repeatMode === 'all' && queue.length > 1 && currentIndex <= 0) {
      const lastTrack = queue[queue.length - 1]
      suppressHistoryPush = true
      await get().playTrack(lastTrack, queue)
      return
    }

    // 5) Sem anterior — reinicia a atual
    seekTo(0)
  },
  playPrevious: async () => {
    await get().handlePreviousTrack()
  },
  handleNextTrack: async () => {
    const { queue, currentTrack, repeatMode, shuffle } = get()

    if (queue.length === 0 || !currentTrack) {
      set({ isPlaying: false, progress: 0, isEqActive: false })
      return
    }

    const currentIndex = queue.findIndex((item) => item.id === currentTrack.id)

    // Shuffle: escolhe outra faixa aleatória da fila (se houver).
    if (shuffle && queue.length > 1) {
      const others = queue.filter((item) => item.id !== currentTrack.id)
      if (others.length > 0) {
        const pick = others[Math.floor(Math.random() * others.length)]
        const pickIndex = queue.findIndex((item) => item.id === pick.id)
        pushToPlayHistory(currentTrack)
        suppressHistoryPush = true
        const rotated =
          pickIndex >= 0
            ? [...queue.slice(pickIndex), ...queue.slice(0, pickIndex)]
            : queue
        await get().playTrack(pick, rotated, { manualSelection: false })
        return
      }
    }

    // Faixa atual fora da fila (tocada avulsa): segue para o início da fila restante
    const nextTrack =
      currentIndex >= 0
        ? currentIndex < queue.length - 1
          ? queue[currentIndex + 1]
          : undefined
        : queue.find((item) => item.id !== currentTrack.id)

    if (!nextTrack) {
      if (repeatMode === 'all') {
        const context = repeatContext.length > 0 ? repeatContext : queue
        pushToPlayHistory(currentTrack)
        suppressHistoryPush = true
        await get().playTrack(context[0], context, { manualSelection: false })
        return
      }

      const { autoplaySimilar } = getAudioSettings()
      if (autoplaySimilar) {
        const seedArtist = currentTrack.artists?.[0]?.name?.trim()
        const query = seedArtist || currentTrack.name
        const requestIdAtStart = get().playRequestId
        try {
          const related = await searchTracksByQuery(query, 16)
          // Usuário escolheu outra faixa durante a busca
          if (get().playRequestId !== requestIdAtStart) return
          const relatedPlayerTracks = related
            .filter((item) => item.id !== currentTrack.id)
            .slice(0, 15)
            .map(toPlayerTrackFromSearch)

          if (relatedPlayerTracks.length > 0) {
            await get().playTrack(relatedPlayerTracks[0], relatedPlayerTracks, {
              manualSelection: false,
            })
            return
          }
        } catch (error) {
          console.error('Falha no autoplay de semelhantes:', error)
        }
      }

      set({ isPlaying: false, progress: 0, isEqActive: false })
      return
    }

    pushToPlayHistory(currentTrack)

    unlockEngineOnPlayGesture()

    const { requestId } = beginPlayRequest()
    resetNativeAudioElement()

    const stayInVideo = get().isVideoMode

    set({
      currentTrack: nextTrack,
      youtubeVideoId: null,
      localAudioUrl: null,
      isEqActive: false,
      isPlaying: false,
      progress: 0,
      duration: 0,
      currentVideoId: null,
      isLoadingVideo: stayInVideo,
      isOfficialClip: true,
      videoKind: 'official_clip',
      videoAlternatives: [],
      videoChannel: null,
      playRequestId: requestId,
      queue: queue.slice(Math.max(0, queue.indexOf(nextTrack))),
      // Avanço automático da fila — permite auto-skip em falhas seguintes
      manualSelection: false,
      streamRecoveryAttempted: false,
      streamScForceTranscodeAttempted: false,
      lastStreamSource: null,
    })

    if (!isPlayRequestCurrent(requestId)) return
    await startPlayback(nextTrack, requestId)

    if (stayInVideo && isPlayRequestCurrent(requestId)) {
      void get().resolveCurrentVideo()
    }

    if (isPlayRequestCurrent(requestId)) notePlaybackStart(nextTrack)
  },
}))

/** Próxima faixa determinística da fila (mesma regra de handleNextTrack). */
function peekUpcomingTrack(state: PlayerState): PlayerTrack | null {
  const { queue, currentTrack, repeatMode, shuffle } = state
  if (!currentTrack || queue.length === 0) return null
  // Shuffle sorteia na hora da troca — não há como prever a próxima
  if (shuffle && queue.length > 1) return null

  const currentIndex = queue.findIndex((item) => item.id === currentTrack.id)
  const next =
    currentIndex >= 0
      ? queue[currentIndex + 1]
      : queue.find((item) => item.id !== currentTrack.id)
  if (next) return next
  if (repeatMode === 'all') {
    const context = repeatContext.length > 0 ? repeatContext : queue
    return context[0] ?? null
  }
  return null
}

/** Uma pré-carga por play request (evita repetir a cada tick de progresso). */
let prefetchedForRequestId = -1
let prefetchDelayTimer: ReturnType<typeof setTimeout> | null = null

/** Segundos estáveis de reprodução antes do prefetch da próxima da fila. */
export const UPCOMING_PREFETCH_AFTER_SEC = 5

/**
 * Atraso de rede para o prefetch: prioriza stream atual + página ativa.
 */
export const UPCOMING_PREFETCH_NETWORK_DELAY_MS = 2000

/**
 * Libera o slot de prefetch para nova tentativa (ex.: após abort por navegação).
 */
export function resetUpcomingPrefetchSlot(): void {
  prefetchedForRequestId = -1
  if (prefetchDelayTimer != null) {
    clearTimeout(prefetchDelayTimer)
    prefetchDelayTimer = null
  }
}

/**
 * Pré-carrega o resolve da próxima faixa da fila com &prefetch=1.
 * Não interrompe o stream atual; grava no cache em memória do resolve.
 * Chamar após ~5s de reprodução estável (não no 1º frame de `playing`).
 * Rede só dispara após UPCOMING_PREFETCH_NETWORK_DELAY_MS (prioridade ao atual).
 * Abortável via prioritizePageNavigation() (pedido secundário).
 */
export function prefetchUpcomingTrack(): void {
  const state = usePlayerStore.getState()
  const requestId = state.playRequestId
  if (prefetchedForRequestId === requestId) return
  if (!state.isPlaying || !state.currentTrack) return
  // Precisa de fonte ativa (proxy ou youtube-embed)
  if (!state.localAudioUrl && !state.youtubeVideoId) return

  const upcoming = peekUpcomingTrack(state)
  if (!upcoming || upcoming.id === state.currentTrack?.id) return
  if (upcoming.audioUrl?.trim()) return

  prefetchedForRequestId = requestId
  if (prefetchDelayTimer != null) clearTimeout(prefetchDelayTimer)
  prefetchDelayTimer = setTimeout(() => {
    prefetchDelayTimer = null
    const latest = usePlayerStore.getState()
    if (latest.playRequestId !== requestId || !latest.isPlaying) {
      prefetchedForRequestId = -1
      return
    }
    const stillUpcoming = peekUpcomingTrack(latest)
    if (
      !stillUpcoming ||
      stillUpcoming.id !== upcoming.id ||
      stillUpcoming.id === latest.currentTrack?.id
    ) {
      prefetchedForRequestId = -1
      return
    }
    void resolveAudioStream(stillUpcoming, { prefetch: true })
      .catch(() => undefined)
      .finally(() => {
        // Se abortou por navegação, permite retry quando a reprodução continuar
        const stillSame = usePlayerStore.getState().playRequestId === requestId
        if (!stillSame) {
          prefetchedForRequestId = -1
        }
      })
  }, UPCOMING_PREFETCH_NETWORK_DELAY_MS)
}

/** Aplica preferências externas (user_last_played / local) no store + localStorage. */
export function applyPlayerPreferencesToStore(prefs: PlayerPreferences) {
  const volume = clampVolume(prefs.volume)
  const isMuted = Boolean(prefs.isMuted)
  const shuffle = Boolean(prefs.shuffle)
  const repeatMode: RepeatMode =
    prefs.repeat === 'all' || prefs.repeat === 'one' ? prefs.repeat : 'off'
  savePlayerPreferences({ volume, isMuted, shuffle, repeat: repeatMode })
  usePlayerStore.setState({ volume, isMuted, shuffle, repeatMode })
}
