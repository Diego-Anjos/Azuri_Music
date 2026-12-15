import {
  ChevronUp,
  Clapperboard,
  Heart,
  Mic2,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  Repeat,
  Shuffle,
  SkipBack,
  SkipForward,
  Smile,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../../contexts/AuthContext'
import {
  PlayerProvider,
  usePlayerAudio,
} from '../../contexts/PlayerContext'
import { useExternalPiP } from '../../hooks/useExternalPiP'
import { useTrackLoadProgress } from '../../hooks/useTrackLoadProgress'
import { useYoutubeEmbedPlayback } from '../../hooks/useYoutubeEmbedPlayback'
import { seekYoutubeEmbed } from '../../services/youtubeEmbedPlayer'
import { TrackLoadingRing } from '../TrackLoadingRing'
import { YoutubeEmbedHost } from './YoutubeEmbedHost'
import { formatHandle } from '../../utils/userIdentity'
import {
  addTrackReaction,
  displayReactionUserLabel,
  getTrackReactions,
  loadLocalTrackReactions,
  resolveTrackReactionKey,
  saveLocalTrackReactions,
  type TrackReaction,
} from '../../services/reactionService'
import {
  getAudioSettings,
  getQualityBadgeLabel,
  subscribeAudioSettings,
  type AudioSettings,
} from '../../services/audioSettingsService'
import { formatReleaseDateForDisplay } from '../../services/metadataEnricher'
import {
  assignAudioElementSrc,
  ensureAudioCrossOrigin,
  ensureInitialized,
  getExistingGraph,
  getOrCreateAnalyser,
  hasAudioUserGesture,
  unlockAudioEngine,
  unlockAudioEngineAsync,
} from '../../services/audioEngine'
import {
  attachHlsSource,
  destroyHls,
  needsHlsJs,
} from '../../services/hlsPlayback'
import {
  isTrackLiked,
  subscribeLibraryUpdates,
  toggleLikedTrack,
} from '../../services/libraryStorage'
import { prefetchTrackLyrics } from '../../services/lyricsService'
import {
  clampVolume,
  completeTrackLoad,
  prefetchUpcomingTrack,
  UPCOMING_PREFETCH_AFTER_SEC,
  usePlayerStore,
} from '../../store/usePlayerStore'
import { AddToPlaylistModal } from '../AddToPlaylistModal'
import { showToast } from '../AzuriToast'
import { TrackWaveform } from '../TrackWaveform'

const RHYTHM_ICONS = [
  {
    kind: 'note' as const,
    symbol: '♪',
    band: 'bass' as const,
    className: 'left-[18%] top-[18%] text-[11px] md:left-[22%] md:top-[22%]',
    delay: '0s',
  },
  {
    kind: 'note' as const,
    symbol: '♫',
    band: 'mid' as const,
    className: 'left-[32%] bottom-[14%] text-[10px] md:left-[36%]',
    delay: '0.35s',
  },
  {
    kind: 'note' as const,
    symbol: '♬',
    band: 'bass' as const,
    className: 'right-[38%] top-[16%] text-[12px] md:right-[34%]',
    delay: '0.7s',
  },
  {
    kind: 'note' as const,
    symbol: '♪',
    band: 'mid' as const,
    className: 'right-[22%] bottom-[18%] text-[10px] md:right-[26%]',
    delay: '1.1s',
  },
  {
    kind: 'note' as const,
    symbol: '♫',
    band: 'bass' as const,
    className: 'left-[48%] top-[12%] hidden text-[9px] sm:block',
    delay: '0.2s',
  },
  {
    kind: 'wave' as const,
    band: 'bass' as const,
    className: 'left-[8%] top-1/2 -translate-y-1/2 md:left-[12%]',
    delay: '0.15s',
    heights: [6, 11, 8, 13, 7],
  },
  {
    kind: 'wave' as const,
    band: 'mid' as const,
    className: 'right-[10%] top-1/2 -translate-y-1/2 md:right-[14%]',
    delay: '0.55s',
    heights: [8, 5, 12, 7, 10],
  },
  {
    kind: 'note' as const,
    symbol: '♬',
    band: 'mid' as const,
    className: 'right-[48%] bottom-[12%] hidden text-[10px] md:block',
    delay: '0.9s',
  },
] as const

function bandVar(band: 'bass' | 'mid'): string {
  return band === 'bass' ? 'var(--led-kick, 0)' : 'var(--led-mid, 0)'
}

function SoundWaveGlyph({
  heights,
  delay,
  band,
}: {
  heights: readonly number[]
  delay: string
  band: 'bass' | 'mid'
}) {
  const energy = bandVar(band)
  return (
    <span
      className="player-rhythm-note inline-flex items-end gap-[2px]"
      style={{ animationDelay: delay }}
    >
      <span
        className="inline-flex items-end gap-[2px] text-cyan-400"
        style={{
          transform: `scale(calc(0.88 + ${energy} * 0.22))`,
          opacity: `calc(0.18 + ${energy} * 0.55)`,
          filter: `drop-shadow(0 0 6px rgba(0, 212, 255, calc(0.15 + ${energy} * 0.45)))`,
        }}
      >
        {heights.map((h, i) => (
          <span
            key={i}
            className="w-[1.5px] rounded-full bg-current origin-bottom"
            style={{
              height: h,
              transform: `scaleY(calc(0.55 + ${energy} * ${0.45 + (i % 3) * 0.12}))`,
            }}
          />
        ))}
      </span>
    </span>
  )
}

function PlayerRhythmLayer({ active }: { active: boolean }) {
  return (
    <div
      className={`pointer-events-none absolute inset-0 z-0 overflow-hidden transition-opacity duration-500 ${
        active ? 'opacity-100' : 'opacity-0'
      }`}
      aria-hidden
    >
      {/* Filete LED superior — intacto */}
      <div
        className="absolute inset-x-0 top-0 h-[2px] bg-[#00d4ff]"
        style={{
          boxShadow:
            '0 0 12px rgba(0, 212, 255, calc(0.35 + var(--led-kick, 0) * 0.55)), 0 0 22px rgba(0, 212, 255, calc(0.2 + var(--led-kick, 0) * 0.4))',
          opacity: 'calc(0.55 + var(--led-kick, 0) * 0.45)',
        }}
      />

      {/* Fitas LED horizontais internas — kick / mid / high */}
      <div
        className="player-led-beam-a absolute top-[28%] left-[-10%] h-[1px] w-[120%]"
        style={{
          background:
            'linear-gradient(90deg, transparent 0%, rgba(0, 212, 255, 0.85) 50%, transparent 100%)',
          opacity: 'calc(0.08 + var(--led-kick, 0) * 0.57)',
          boxShadow:
            '0 0 10px rgba(0, 212, 255, calc(var(--led-kick, 0) * 0.85))',
        }}
      />
      <div
        className="player-led-beam-b absolute top-[52%] left-[-10%] h-[1px] w-[120%]"
        style={{
          background:
            'linear-gradient(90deg, transparent 0%, rgba(0, 212, 255, 0.85) 50%, transparent 100%)',
          opacity: 'calc(0.06 + var(--led-mid, 0) * 0.44)',
          boxShadow:
            '0 0 8px rgba(0, 180, 255, calc(var(--led-mid, 0) * 0.7))',
        }}
      />
      <div
        className="player-led-beam-c absolute top-[74%] left-[-10%] h-[1px] w-[120%]"
        style={{
          background:
            'linear-gradient(90deg, transparent 0%, rgba(0, 212, 255, 0.85) 50%, transparent 100%)',
          opacity: 'calc(0.05 + var(--led-high, 0) * 0.35)',
          boxShadow:
            '0 0 6px rgba(0, 212, 255, calc(var(--led-high, 0) * 0.6))',
        }}
      />

      {/* Ícones musicais + mini EQ — escala/brilho em bass/mid */}
      {RHYTHM_ICONS.map((item, index) =>
        item.kind === 'wave' ? (
          <span
            key={`wave-${index}`}
            className={`absolute ${item.className}`}
          >
            <SoundWaveGlyph
              heights={item.heights}
              delay={item.delay}
              band={item.band}
            />
          </span>
        ) : (
          <span
            key={`note-${index}`}
            className={`player-rhythm-note absolute select-none font-serif text-cyan-400 ${item.className}`}
            style={{
              animationDelay: item.delay,
              opacity: `calc(0.14 + ${bandVar(item.band)} * 0.42)`,
              filter: `drop-shadow(0 0 7px rgba(0, 212, 255, calc(0.12 + ${bandVar(item.band)} * 0.4)))`,
            }}
          >
            <span
              className="inline-block"
              style={{
                transform: `scale(calc(0.92 + ${bandVar(item.band)} * 0.16))`,
              }}
            >
              {item.symbol}
            </span>
          </span>
        ),
      )}
    </div>
  )
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** Curva de impacto — realça transientes/batidas sem saturar o floor. */
function impactEnergy(normalized: number): number {
  return Math.pow(clamp01(normalized), 1.35)
}

function averageBins(
  bins: Uint8Array,
  start: number,
  end: number,
): number {
  const from = Math.max(0, start)
  const to = Math.min(bins.length, end)
  if (to <= from) return 0
  let sum = 0
  for (let i = from; i < to; i += 1) sum += bins[i] ?? 0
  return sum / ((to - from) * 255)
}

const EXPAND_BAR_COUNT = 18

function applyRhythmCssVars(
  el: HTMLElement,
  kick: number,
  mid: number,
  high: number,
  volume = 0,
  spectrum?: readonly number[],
) {
  el.style.setProperty('--led-kick', clamp01(kick).toFixed(3))
  el.style.setProperty('--led-mid', clamp01(mid).toFixed(3))
  el.style.setProperty('--led-high', clamp01(high).toFixed(3))
  el.style.setProperty('--led-volume', clamp01(volume).toFixed(3))

  if (!spectrum) return
  for (let i = 0; i < EXPAND_BAR_COUNT; i += 1) {
    el.style.setProperty(
      `--led-bar-${i}`,
      clamp01(spectrum[i] ?? 0).toFixed(3),
    )
  }
}

function resetSpectrumCssVars(el: HTMLElement) {
  for (let i = 0; i < EXPAND_BAR_COUNT; i += 1) {
    el.style.setProperty(`--led-bar-${i}`, '0')
  }
}

function buildSpectrumFromBins(bins: Uint8Array): number[] {
  const n = bins.length
  const out = new Array<number>(EXPAND_BAR_COUNT)
  for (let i = 0; i < EXPAND_BAR_COUNT; i += 1) {
    const start = Math.floor((i / EXPAND_BAR_COUNT) * n)
    const end = Math.max(
      start + 1,
      Math.floor(((i + 1) / EXPAND_BAR_COUNT) * n),
    )
    out[i] = impactEnergy(averageBins(bins, start, end))
  }
  return out
}

function buildSpectrumFallback(t: number): number[] {
  const out = new Array<number>(EXPAND_BAR_COUNT)
  for (let i = 0; i < EXPAND_BAR_COUNT; i += 1) {
    const phase = i * 0.55
    out[i] = impactEnergy(
      0.28 +
        0.38 * Math.sin(t * (2.1 + i * 0.07) + phase) +
        0.22 * Math.sin(t * 3.4 + phase * 1.7),
    )
  }
  return out
}

function ExpandedTrackLedLayer({ active }: { active: boolean }) {
  return (
    <div
      className={`pointer-events-none absolute inset-0 z-0 overflow-hidden rounded-2xl transition-opacity duration-500 ${
        active ? 'opacity-100' : 'opacity-0'
      }`}
      aria-hidden
    >
      {/* Colunas LED laterais (estilo speaker) */}
      <div
        className="absolute top-5 bottom-5 left-1.5 w-[3px] origin-bottom rounded-full"
        style={{
          background:
            'linear-gradient(to top, rgba(0, 212, 255, 0.12), rgba(0, 212, 255, 0.95), rgba(0, 180, 255, 0.2))',
          opacity:
            'calc(0.28 + var(--led-volume, 0) * 0.45 + var(--led-kick, 0) * 0.35)',
          transform:
            'scaleY(calc(0.5 + var(--led-volume, 0) * 0.35 + var(--led-kick, 0) * 0.2))',
          boxShadow:
            '0 0 14px rgba(0, 212, 255, calc(0.25 + var(--led-kick, 0) * 0.7))',
        }}
      />
      <div
        className="absolute top-5 right-1.5 bottom-5 w-[3px] origin-bottom rounded-full"
        style={{
          background:
            'linear-gradient(to top, rgba(0, 212, 255, 0.12), rgba(0, 212, 255, 0.95), rgba(0, 180, 255, 0.2))',
          opacity:
            'calc(0.28 + var(--led-volume, 0) * 0.45 + var(--led-mid, 0) * 0.3)',
          transform:
            'scaleY(calc(0.5 + var(--led-volume, 0) * 0.35 + var(--led-high, 0) * 0.2))',
          boxShadow:
            '0 0 14px rgba(0, 212, 255, calc(0.25 + var(--led-mid, 0) * 0.65))',
        }}
      />

      {/* Espectro por banda individual (--led-bar-N) */}
      <div className="absolute inset-x-5 bottom-0 flex h-[58%] items-end justify-between gap-[2px] px-1">
        {Array.from({ length: EXPAND_BAR_COUNT }, (_, index) => {
          const energy = `var(--led-bar-${index}, 0)`
          return (
            <span
              key={index}
              className="w-[3px] min-w-[2px] flex-1 rounded-t-sm bg-gradient-to-t from-blue-600/80 via-cyan-400/90 to-cyan-200"
              style={{
                height: `calc(8% + ${energy} * 92%)`,
                opacity: `calc(0.18 + ${energy} * 0.82)`,
                boxShadow: `0 0 10px rgba(0, 212, 255, calc(${energy} * 0.85)), 0 0 18px rgba(0, 180, 255, calc(${energy} * 0.35))`,
              }}
            />
          )
        })}
      </div>

      {/* Aura de sala — ilumina o interior no kick */}
      <div
        className="absolute top-[6%] left-1/2 h-[56%] w-[92%] -translate-x-1/2"
        style={{
          background:
            'radial-gradient(circle, rgba(0, 212, 255, calc(0.25 + var(--led-kick, 0) * 0.55)) 0%, rgba(0, 110, 255, 0.18) 45%, transparent 72%)',
          opacity: 'calc(0.55 + var(--led-volume, 0) * 0.45)',
        }}
      />
    </div>
  )
}

const ARTIST_LINK_CLASS =
  'cursor-pointer text-sm text-gray-400 transition-colors hover:text-cyan-400 hover:underline'

const ICON_STROKE = 1.5

const REACTION_EMOJIS = ['🔥', '🚀', '🎵', '💙', '🤯'] as const
const REACTION_PIN_WINDOW_S = 0.4
const REACTION_START_THRESHOLD_PCT = 1.5
const REACTION_GROUP_WINDOW_PCT = 2.5

const REACTION_EMOJI_GLOW: Record<string, string> = {
  '🔥': 'drop-shadow(0 0 10px rgba(255, 110, 40, 0.95))',
  '🚀': 'drop-shadow(0 0 10px rgba(120, 190, 255, 0.95))',
  '🎵': 'drop-shadow(0 0 10px rgba(210, 120, 255, 0.95))',
  '💙': 'drop-shadow(0 0 10px rgba(60, 150, 255, 0.95))',
  '🤯': 'drop-shadow(0 0 10px rgba(255, 210, 70, 0.95))',
}

type ReactionBurstParticle = {
  id: string
  emoji: string
  origin: 'waveform' | 'button'
  progressPercent: number
  dx: number
  rot: number
  delayMs: number
  durationMs: number
  sizeClass: string
}

type ReactionShockwave = {
  id: string
  progressPercent: number
}

/** Explosão ao clicar num emoji da waveform (portal fixed). */
type WaveformClickBurst = {
  id: string
  emoji: string
  x: number
  y: number
  satellites: Array<{
    id: string
    dx: number
    dy: number
    rot: number
    delayMs: number
  }>
  sparks: Array<{
    id: string
    dx: number
    dy: number
    color: string
    delayMs: number
  }>
}

type ReactionCluster = {
  id: string
  progressPercent: number
  emoji: string
  count: number
  memberIds: string[]
  reactions: TrackReaction[]
}

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

function createReactionBurst(
  emoji: string,
  progressPercent: number,
  origin: 'waveform' | 'button',
): ReactionBurstParticle[] {
  const count = 6 + Math.floor(Math.random() * 3) // 6–8
  const sizes = ['text-sm', 'text-base', 'text-lg'] as const
  return Array.from({ length: count }, (_, index) => ({
    id: `burst-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
    emoji,
    origin,
    progressPercent,
    dx: randomBetween(-36, 36),
    rot: randomBetween(-25, 25),
    delayMs: randomBetween(0, 180),
    durationMs: randomBetween(1100, 1600),
    sizeClass: index === 0 ? 'text-2xl' : sizes[index % sizes.length],
  }))
}

/** Agrupa pins vizinhos (≤ 2.5% da waveform) num marcador compacto. */
function clusterTrackReactions(pins: TrackReaction[]): ReactionCluster[] {
  if (pins.length === 0) return []

  const sorted = [...pins].sort(
    (a, b) => a.progressPercent - b.progressPercent,
  )
  const groups: TrackReaction[][] = []

  for (const pin of sorted) {
    const current = groups[groups.length - 1]
    if (!current) {
      groups.push([pin])
      continue
    }
    const anchor = current[0]?.progressPercent ?? pin.progressPercent
    if (Math.abs(pin.progressPercent - anchor) <= REACTION_GROUP_WINDOW_PCT) {
      current.push(pin)
    } else {
      groups.push([pin])
    }
  }

  return groups.map((reactions) => {
    const newest = [...reactions].sort((a, b) => {
      if (a.timestampSeconds !== b.timestampSeconds) {
        return b.timestampSeconds - a.timestampSeconds
      }
      return b.id.localeCompare(a.id)
    })[0]
    const progressPercent =
      reactions.reduce((sum, item) => sum + item.progressPercent, 0) /
      reactions.length

    return {
      id: `cluster-${reactions.map((item) => item.id).join('-')}`,
      progressPercent,
      emoji: newest?.emoji ?? reactions[0]?.emoji ?? '🎵',
      count: reactions.length,
      memberIds: reactions.map((item) => item.id),
      reactions,
    }
  })
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

function getCrossfadeMultiplier(
  progressRatio: number,
  durationSeconds: number,
  crossfadeSeconds: number,
): number {
  if (crossfadeSeconds <= 0 || durationSeconds <= 0) return 1
  const remaining = (1 - progressRatio) * durationSeconds
  const elapsed = progressRatio * durationSeconds
  const fadeOut =
    remaining < crossfadeSeconds
      ? Math.max(0.05, remaining / crossfadeSeconds)
      : 1
  const fadeIn =
    elapsed < Math.min(crossfadeSeconds, durationSeconds / 2)
      ? Math.max(0.05, elapsed / Math.min(crossfadeSeconds, durationSeconds / 2))
      : 1
  return Math.min(fadeOut, fadeIn)
}

function MusicPlayerInner({
  audioRef,
}: {
  audioRef: RefObject<HTMLAudioElement | null>
}) {
  const navigate = useNavigate()
  const { user, profile, isAuthenticated } = useAuth()
  const { markExternalFallback } = usePlayerAudio()
  const {
    isPlaying,
    volume,
    isMuted: storeMuted,
    shuffle,
    currentTrack,
    youtubeVideoId,
    localAudioUrl,
    progress,
    duration,
    seekRequest,
    playRequestId,
    togglePlay,
    setVolume,
    toggleMute: toggleStoreMute,
    toggleShuffle,
    setProgress,
    setDuration,
    clearSeekRequest,
    handleNextTrack,
    playPrevious,
    isLyricsOpen,
    toggleLyrics,
    seekTo,
    handleStreamLoadFailure,
    refreshStreamQuality,
    isVideoMode,
    currentVideoId,
    toggleVideoMode,
    repeatMode,
    toggleRepeat,
  } = usePlayerStore()
  const {
    isOpen: isExternalPipOpen,
    isSupported: isExternalPipSupported,
    toggle: toggleExternalPip,
  } = useExternalPiP()
  /**
   * Espelha playRequestId do store (AbortController + resolve).
   * Respostas/efeitos com id antigo são descartados ao trocar de faixa.
   */
  const playRequestIdRef = useRef(playRequestId)
  const isLoadingTrackRef = useRef(false)
  const abortRetryTimeoutRef = useRef<number | null>(null)
  const safeVolume = clampVolume(volume)
  const previousVolumeRef = useRef(safeVolume > 0 ? safeVolume : 0.7)
  const [liked, setLiked] = useState(false)
  const [playlistModalOpen, setPlaylistModalOpen] = useState(false)
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(() =>
    getAudioSettings(),
  )
  const audioQualityRef = useRef(audioSettings.quality)

  const clearAbortRetry = useCallback(() => {
    if (abortRetryTimeoutRef.current != null) {
      window.clearTimeout(abortRetryTimeoutRef.current)
      abortRetryTimeoutRef.current = null
    }
  }, [])

  const waitForAudioCanPlay = useCallback((audio: HTMLAudioElement) => {
    if (audio.readyState >= 2) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        window.clearTimeout(timeoutId)
        audio.removeEventListener('canplay', finish)
        audio.removeEventListener('error', onError)
        resolve()
      }
      const onError = () => {
        if (settled) return
        settled = true
        window.clearTimeout(timeoutId)
        audio.removeEventListener('canplay', finish)
        audio.removeEventListener('error', onError)
        reject(new Error('audio_error_before_canplay'))
      }
      // Travado em 0:00 (readyState < 2) → falha após 7s
      const timeoutId = window.setTimeout(() => {
        if (settled) return
        settled = true
        audio.removeEventListener('canplay', finish)
        audio.removeEventListener('error', onError)
        reject(new Error('audio_stuck_timeout'))
      }, 7000)
      audio.addEventListener('canplay', finish, { once: true })
      audio.addEventListener('error', onError, { once: true })
    })
  }, [])

  const prepareAudioOutput = useCallback((audio: HTMLAudioElement) => {
    // Sempre antes de play/src — MediaElementSource / EQ precisam de CORS
    ensureAudioCrossOrigin(audio)
    const state = usePlayerStore.getState()
    const vol = clampVolume(state.volume)
    const intentionalMute = state.isMuted || vol <= 0
    try {
      audio.volume = intentionalMute ? 0 : vol > 0 ? vol : clampVolume(0.5)
    } catch {
      audio.volume = intentionalMute ? 0 : clampVolume(0.5)
    }
    // Nunca deixar muted preso — só muta se o usuário pediu / volume 0
    audio.muted = intentionalMute
  }, [])

  /**
   * Não bloqueia o play(): o unlock aguarda resume() em background e só então
   * liga MediaElementSource + analyser (senão saída nativa do <audio>).
   */
  const unlockEngineForPlayback = useCallback(() => {
    const audio = audioRef.current
    void unlockAudioEngineAsync(audio).then((graph) => {
      if (graph && audio) getOrCreateAnalyser(audio)
    })
  }, [audioRef])

  const markUnavailableAndPause = useCallback(
    (_reason: string, requestId: number) => {
      isLoadingTrackRef.current = false
      // Delega ao fluxo unificado: SC → forceTranscode antes de excludeSource
      void usePlayerStore.getState().handleStreamLoadFailure({ requestId })
    },
    [],
  )

  const tryPlayAudio = useCallback(
    async (audio: HTMLAudioElement, requestId: number) => {
      if (
        requestId !== playRequestIdRef.current ||
        requestId !== usePlayerStore.getState().playRequestId
      ) {
        return
      }
      // Com clipe ativo o som vem do YouTube; sem clipe o áudio segue no modal aberto.
      const videoState = usePlayerStore.getState()
      if (videoState.isVideoMode && videoState.currentVideoId) return

      const wantsPlay = usePlayerStore.getState().isPlaying
      if (!wantsPlay) {
        isLoadingTrackRef.current = false
        return
      }

      const src = (audio.currentSrc || audio.src || '').trim()
      if (!src || src === window.location.href) {
        markUnavailableAndPause('Nenhuma fonte de áudio resolvida', requestId)
        return
      }

      // Sem fonte suportada / erro de rede prévio — não chama play()
      if (
        audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE ||
        audio.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
      ) {
        markUnavailableAndPause('Fonte de áudio não suportada ou 404', requestId)
        return
      }

      // Unlock síncrono em paralelo — não await resume() antes do play()
      unlockEngineForPlayback()
      prepareAudioOutput(audio)

      if (requestId !== playRequestIdRef.current) return
      if (!usePlayerStore.getState().isPlaying) {
        isLoadingTrackRef.current = false
        return
      }
      {
        const latestVideo = usePlayerStore.getState()
        if (latestVideo.isVideoMode && latestVideo.currentVideoId) return
      }

      try {
        prepareAudioOutput(audio)
        unlockEngineForPlayback()
        await audio.play()
        if (requestId === playRequestIdRef.current) {
          isLoadingTrackRef.current = false
        }
      } catch (error) {
        const name =
          error && typeof error === 'object' && 'name' in error
            ? String((error as { name: unknown }).name)
            : 'Error'

        // AbortError: interrupção normal (troca de faixa, pause rápido, modo Clipe)
        if (name === 'AbortError') {
          if (
            usePlayerStore.getState().isPlaying &&
            (audio.currentSrc || audio.src)
          ) {
            clearAbortRetry()
            isLoadingTrackRef.current = true
            const retry = async () => {
              if (requestId !== playRequestIdRef.current) return
              if (!usePlayerStore.getState().isPlaying) {
                isLoadingTrackRef.current = false
                return
              }
              const retryVideo = usePlayerStore.getState()
              if (retryVideo.isVideoMode && retryVideo.currentVideoId) return
              try {
                if (audio.readyState < 2) {
                  await waitForAudioCanPlay(audio)
                }
                if (requestId !== playRequestIdRef.current) return
                if (!usePlayerStore.getState().isPlaying) {
                  isLoadingTrackRef.current = false
                  return
                }
                const retrySrc = (audio.currentSrc || audio.src || '').trim()
                if (
                  !retrySrc ||
                  audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE ||
                  audio.error?.code ===
                    MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
                ) {
                  markUnavailableAndPause('Fonte de áudio indisponível', requestId)
                  return
                }
                unlockEngineForPlayback()
                prepareAudioOutput(audio)
                await audio.play()
                if (requestId === playRequestIdRef.current) {
                  isLoadingTrackRef.current = false
                }
              } catch (retryError) {
                const retryName =
                  retryError &&
                  typeof retryError === 'object' &&
                  'name' in retryError
                    ? String((retryError as { name: unknown }).name)
                    : 'Error'
                if (retryName === 'AbortError') {
                  // Interrupção normal de novo — silencioso
                  return
                }
                if (
                  retryName === 'NotSupportedError' ||
                  audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE
                ) {
                  markUnavailableAndPause('Fonte de áudio indisponível', requestId)
                  return
                }
                console.error(
                  `[Azuri] audio.play() retry falhou (${retryName}):`,
                  retryError,
                )
                isLoadingTrackRef.current = false
                if (usePlayerStore.getState().isPlaying) {
                  usePlayerStore.setState({ isPlaying: false })
                }
              }
            }

            const onCanPlay = () => {
              audio.removeEventListener('canplay', onCanPlay)
              void retry()
            }
            audio.addEventListener('canplay', onCanPlay, { once: true })
            abortRetryTimeoutRef.current = window.setTimeout(() => {
              audio.removeEventListener('canplay', onCanPlay)
              void retry()
            }, 120)
            return
          }
          // Abort sem intenção de tocar — ignore silenciosamente
          return
        }

        if (
          name === 'NotSupportedError' ||
          audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE
        ) {
          markUnavailableAndPause('Fonte de áudio indisponível', requestId)
          return
        }

        // Erros reais de decodificação / rede / autoplay
        console.error(
          `[Azuri] audio.play() falhou (${name}):`,
          error,
          { src: audio.currentSrc || audio.src || localAudioUrl },
        )
        isLoadingTrackRef.current = false
        if (usePlayerStore.getState().isPlaying) {
          usePlayerStore.setState({ isPlaying: false })
        }
      }
    },
    [
      clearAbortRetry,
      localAudioUrl,
      markUnavailableAndPause,
      prepareAudioOutput,
      unlockEngineForPlayback,
      waitForAudioCanPlay,
    ],
  )

  const currentTrackId = currentTrack?.id
  useEffect(() => {
    const sync = () =>
      setLiked(currentTrackId ? isTrackLiked(currentTrackId) : false)
    sync()
    // Curtidas feitas em Home/Artista/Perfil/sync remoto refletem no coração.
    return subscribeLibraryUpdates(sync)
  }, [currentTrackId])

  useEffect(() => {
    return subscribeAudioSettings(() => {
      const next = getAudioSettings()
      const qualityChanged = audioQualityRef.current !== next.quality
      audioQualityRef.current = next.quality
      setAudioSettings(next)
      // Fora do updater de setState — evita "Cannot update TrackWaveform while rendering MusicPlayerInner".
      if (qualityChanged) {
        queueMicrotask(() => {
          refreshStreamQuality()
        })
      }
    })
  }, [refreshStreamQuality])

  const [isExpanded, setIsExpanded] = useState(false)
  const trackInfoRef = useRef<HTMLDivElement>(null)
  const playerBarRef = useRef<HTMLElement>(null)
  const rhythmRafRef = useRef(0)
  const [showReactions, setShowReactions] = useState(false)
  const [reactionBursts, setReactionBursts] = useState<ReactionBurstParticle[]>(
    [],
  )
  const [reactionShockwaves, setReactionShockwaves] = useState<
    ReactionShockwave[]
  >([])
  const [clickBursts, setClickBursts] = useState<WaveformClickBurst[]>([])
  const [clickedPinIds, setClickedPinIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [reactionPins, setReactionPins] = useState<TrackReaction[]>([])
  const [poppingEmoji, setPoppingEmoji] = useState<string | null>(null)
  const [bouncingPinIds, setBouncingPinIds] = useState<Set<string>>(
    () => new Set(),
  )
  const firedPinsRef = useRef<Set<string>>(new Set())
  const prevElapsedRef = useRef(0)
  const reactionCloseTimerRef = useRef<number | null>(null)
  const poppingTimerRef = useRef<number | null>(null)
  const reactionTrackKey = currentTrack
    ? resolveTrackReactionKey(currentTrack)
    : ''
  const reactionClusters = clusterTrackReactions(reactionPins)

  useEffect(() => {
    if (!currentTrack || !reactionTrackKey) {
      setReactionPins([])
      firedPinsRef.current.clear()
      prevElapsedRef.current = 0
      return
    }

    // Cache local imediato + sync Appwrite em background
    setReactionPins(loadLocalTrackReactions(reactionTrackKey))
    firedPinsRef.current.clear()
    prevElapsedRef.current = 0

    let cancelled = false
    void getTrackReactions(reactionTrackKey).then((remote) => {
      if (cancelled) return
      setReactionPins((prev) => {
        const pendingOptimistic = prev.filter(
          (pin) =>
            pin.id.startsWith('temp-') || pin.id.startsWith('local-'),
        )
        const remoteIds = new Set(remote.map((pin) => pin.id))
        const merged = [
          ...remote,
          ...pendingOptimistic.filter((pin) => !remoteIds.has(pin.id)),
        ]
        return merged.sort(
          (a, b) => a.timestampSeconds - b.timestampSeconds,
        )
      })
    })

    return () => {
      cancelled = true
    }
  }, [currentTrack?.id, reactionTrackKey])

  useEffect(() => {
    return () => {
      if (reactionCloseTimerRef.current != null) {
        window.clearTimeout(reactionCloseTimerRef.current)
      }
      if (poppingTimerRef.current != null) {
        window.clearTimeout(poppingTimerRef.current)
      }
    }
  }, [])
  const syncRhythmCssVars = useCallback(
    (
      kick: number,
      mid: number,
      high: number,
      volume: number,
      spectrum?: readonly number[],
    ) => {
      const bar = playerBarRef.current
      if (bar) applyRhythmCssVars(bar, kick, mid, high, volume, spectrum)
      // Card expandido é portal — mesmas vars + espectro por barra
      const card = trackInfoRef.current
      if (card) applyRhythmCssVars(card, kick, mid, high, volume, spectrum)
      // Global (:root) — Artist page e qualquer consumidor CSS da app
      applyRhythmCssVars(
        document.documentElement,
        kick,
        mid,
        high,
        volume,
        spectrum,
      )
    },
    [],
  )

  const resetRhythmCssVars = useCallback(() => {
    const zeros = Array.from({ length: EXPAND_BAR_COUNT }, () => 0)
    syncRhythmCssVars(0, 0, 0, 0, zeros)
    const card = trackInfoRef.current
    if (card) resetSpectrumCssVars(card)
    const bar = playerBarRef.current
    if (bar) resetSpectrumCssVars(bar)
    resetSpectrumCssVars(document.documentElement)
  }, [syncRhythmCssVars])

  // Ritmo por banda + espectro individual (--led-bar-N) via rAF (sem re-render)
  useEffect(() => {
    const stopLoop = () => {
      if (rhythmRafRef.current) {
        cancelAnimationFrame(rhythmRafRef.current)
        rhythmRafRef.current = 0
      }
    }

    if (!isPlaying) {
      stopLoop()
      // Decaimento suave até zero (evita corte seco no perfil do artista)
      const root = document.documentElement
      const readVar = (name: string) => {
        const raw = root.style.getPropertyValue(name).trim()
        const n = Number(raw)
        return Number.isFinite(n) ? n : 0
      }
      const startKick = readVar('--led-kick')
      const startMid = readVar('--led-mid')
      const startHigh = readVar('--led-high')
      const startVol = readVar('--led-volume')
      if (
        startKick <= 0.001 &&
        startMid <= 0.001 &&
        startHigh <= 0.001 &&
        startVol <= 0.001
      ) {
        resetRhythmCssVars()
        return
      }

      const startedAt = performance.now()
      const FADE_MS = 280
      const fade = (now: number) => {
        const t = Math.min(1, (now - startedAt) / FADE_MS)
        const ease = 1 - t
        syncRhythmCssVars(
          startKick * ease,
          startMid * ease,
          startHigh * ease,
          startVol * ease,
        )
        if (t < 1) {
          rhythmRafRef.current = requestAnimationFrame(fade)
          return
        }
        resetRhythmCssVars()
      }
      rhythmRafRef.current = requestAnimationFrame(fade)
      return () => stopLoop()
    }

    const canTapLocalAudio = Boolean(localAudioUrl) && !isVideoMode
    let analyser: AnalyserNode | null = null
    let bins: Uint8Array<ArrayBuffer> | null = null

    if (canTapLocalAudio && hasAudioUserGesture()) {
      const audio = audioRef.current
      // Só toca o grafo se já existe — nunca cria/resume AudioContext no mount
      if (audio && getExistingGraph(audio)) {
        analyser = getOrCreateAnalyser(audio)
      }
      if (analyser) bins = new Uint8Array(analyser.frequencyBinCount)
    }

    const useSineFallback = !analyser || !bins
    const startedAt = performance.now()
    const volumeLevel = clamp01(safeVolume)

    const tick = (now: number) => {
      let kick = 0
      let mid = 0
      let high = 0
      let spectrum: number[]

      if (!useSineFallback && analyser && bins) {
        analyser.getByteFrequencyData(bins)
        // fftSize 128 → 64 bins: kick / mid / high + barras individuais
        const n = bins.length
        const kickEnd = Math.max(1, Math.floor(n * 0.18))
        const midEnd = Math.max(kickEnd + 1, Math.floor(n * 0.58))
        kick = impactEnergy(averageBins(bins, 0, kickEnd))
        mid = impactEnergy(averageBins(bins, kickEnd, midEnd))
        high = impactEnergy(averageBins(bins, midEnd, n))
        spectrum = buildSpectrumFromBins(bins)
      } else {
        const t = (now - startedAt) / 1000
        // Fallback orgânico — só sem acesso ao <audio> (iframe/YouTube)
        kick = impactEnergy(0.38 + 0.42 * Math.sin(t * 2.35))
        mid = impactEnergy(0.34 + 0.4 * Math.sin(t * 2.9 + 2.05))
        high = impactEnergy(0.28 + 0.36 * Math.sin(t * 3.6 + 4.1))
        spectrum = buildSpectrumFallback(t)
      }

      const signal = kick * 0.45 + mid * 0.35 + high * 0.2
      const ledVolume = clamp01(volumeLevel * (0.22 + signal * 0.78))
      syncRhythmCssVars(kick, mid, high, ledVolume, spectrum)

      rhythmRafRef.current = requestAnimationFrame(tick)
    }

    rhythmRafRef.current = requestAnimationFrame(tick)

    return () => {
      stopLoop()
    }
  }, [
    isPlaying,
    isVideoMode,
    localAudioUrl,
    audioRef,
    safeVolume,
    resetRhythmCssVars,
    syncRhythmCssVars,
  ])

  // Ao abrir o card com a faixa tocando, copia as vars do player imediatamente
  useEffect(() => {
    if (!isExpanded || !isPlaying) return
    const bar = playerBarRef.current
    const card = trackInfoRef.current
    if (!bar || !card) return
    for (const name of [
      '--led-kick',
      '--led-mid',
      '--led-high',
      '--led-volume',
    ] as const) {
      card.style.setProperty(name, bar.style.getPropertyValue(name) || '0')
    }
    for (let i = 0; i < EXPAND_BAR_COUNT; i += 1) {
      const key = `--led-bar-${i}`
      card.style.setProperty(key, bar.style.getPropertyValue(key) || '0')
    }
  }, [isExpanded, isPlaying])

  const title = currentTrack?.name ?? 'Nenhuma música'
  const artists = currentTrack?.artists ?? []
  const coverUrl = currentTrack?.album?.images?.[0]?.url
  const albumNameRaw = currentTrack?.album?.name?.trim()
  const albumName =
    albumNameRaw && albumNameRaw !== '—' ? albumNameRaw : null
  const releaseDate = formatReleaseDateForDisplay(
    currentTrack?.album?.release_date,
  )
  const elapsedSeconds = duration > 0 ? progress * duration : 0

  useEffect(() => {
    if (!currentTrack || reactionPins.length === 0) {
      prevElapsedRef.current = elapsedSeconds
      return
    }

    const prev = prevElapsedRef.current
    const current = elapsedSeconds
    const jumpedBack = current + 0.15 < prev
    const seekedForward = current - prev > 1

    if (jumpedBack) {
      for (const pin of reactionPins) {
        if (pin.timestampSeconds > current) {
          firedPinsRef.current.delete(pin.id)
        }
      }
    }

    if (seekedForward || !isPlaying) {
      for (const pin of reactionPins) {
        if (pin.timestampSeconds <= current) {
          firedPinsRef.current.add(pin.id)
        }
      }
      prevElapsedRef.current = current
      return
    }

    for (const pin of reactionPins) {
      if (firedPinsRef.current.has(pin.id)) continue
      const reached =
        current >= pin.timestampSeconds &&
        current <= pin.timestampSeconds + REACTION_PIN_WINDOW_S &&
        prev < pin.timestampSeconds + REACTION_PIN_WINDOW_S
      if (!reached) continue
      if (prev > pin.timestampSeconds + 0.02 && current - prev > REACTION_PIN_WINDOW_S) {
        continue
      }
      firedPinsRef.current.add(pin.id)
      setBouncingPinIds((prevIds) => {
        const next = new Set(prevIds)
        next.add(pin.id)
        return next
      })
      window.setTimeout(() => {
        setBouncingPinIds((prevIds) => {
          const next = new Set(prevIds)
          next.delete(pin.id)
          return next
        })
      }, 420)
      setReactionBursts((prevBursts) => [
        ...prevBursts,
        {
          id: `pin-float-${pin.id}-${Date.now()}`,
          emoji: pin.emoji,
          origin: 'waveform' as const,
          progressPercent: pin.progressPercent,
          dx: randomBetween(-18, 18),
          rot: randomBetween(-18, 18),
          delayMs: 0,
          durationMs: randomBetween(1100, 1400),
          sizeClass: 'text-sm',
        },
      ])
    }

    prevElapsedRef.current = current
  }, [elapsedSeconds, isPlaying, currentTrack?.id, reactionPins])

  const isMuted = storeMuted || safeVolume <= 0
  const volumePercent = Math.round(isMuted ? 0 : safeVolume * 100)
  const usingLocalAudio = Boolean(localAudioUrl)
  const canPlay = Boolean(youtubeVideoId || localAudioUrl)
  const qualityBadge = getQualityBadgeLabel(audioSettings)
  const crossfadeMul = getCrossfadeMultiplier(
    progress,
    duration,
    audioSettings.crossfadeSeconds,
  )
  const effectiveVolume = clampVolume(
    (isMuted ? 0 : safeVolume) *
      (Number.isFinite(crossfadeMul) ? crossfadeMul : 1),
    0,
  )

  // Mantém youtube-embed ativo no Clipe + Letra se ainda não há clipe
  // (continua getCurrentTime); só cede quando o ReactPlayer do clipe assume.
  const youtubeEmbedActive =
    !usingLocalAudio &&
    Boolean(youtubeVideoId) &&
    !(isVideoMode && Boolean(currentVideoId))

  useYoutubeEmbedPlayback({
    active: youtubeEmbedActive,
    videoId: youtubeVideoId,
    isPlaying,
    volume: effectiveVolume,
    muted: isMuted,
    onEnded: handleNextTrack,
  })
  useTrackLoadProgress()

  // Prefetch da próxima da fila após 5s de reprodução estável (sem matar o stream)
  useEffect(() => {
    if (!isPlaying || !currentTrack) return
    if (!localAudioUrl && !youtubeVideoId) return

    let cancelled = false
    let fired = false
    const tick = () => {
      if (cancelled || fired) return
      const state = usePlayerStore.getState()
      if (
        state.playRequestId !== playRequestId ||
        !state.isPlaying ||
        state.currentTrack?.id !== currentTrack.id
      ) {
        return
      }
      const elapsed =
        state.duration > 0
          ? state.progress * state.duration
          : audioRef.current && Number.isFinite(audioRef.current.currentTime)
            ? audioRef.current.currentTime
            : 0
      if (elapsed < UPCOMING_PREFETCH_AFTER_SEC) return
      fired = true
      prefetchUpcomingTrack()
    }

    const intervalId = window.setInterval(tick, 500)
    tick()
    return () => {
      cancelled = true
      window.clearInterval(intervalId)
    }
  }, [
    isPlaying,
    currentTrack?.id,
    playRequestId,
    localAudioUrl,
    youtubeVideoId,
    audioRef,
  ])

  useEffect(() => {
    if (seekRequest == null) return
    // Com clipe ativo o seek é aplicado pelo VideoStageView; sem clipe usa o <audio>
    if (isVideoMode && currentVideoId) return

    if (usingLocalAudio && audioRef.current) {
      const dur = audioRef.current.duration
      if (Number.isFinite(dur) && dur > 0) {
        audioRef.current.currentTime = seekRequest * dur
      }
      clearSeekRequest()
      return
    }

    if (!youtubeEmbedActive) return
    if (seekYoutubeEmbed(seekRequest)) clearSeekRequest()
  }, [
    seekRequest,
    clearSeekRequest,
    usingLocalAudio,
    isVideoMode,
    currentVideoId,
    youtubeEmbedActive,
  ])

  // Troca de faixa: pause/reset → espera canplay → play (sem corrida com isPlaying)
  useEffect(() => {
    const audio = audioRef.current
    // Fonte de verdade: store.playRequestId (abort de /api/stream/resolve)
    playRequestIdRef.current = playRequestId
    const requestId = playRequestId
    clearAbortRetry()

    if (
      !audio ||
      !localAudioUrl ||
      !currentTrack ||
      (isVideoMode && Boolean(currentVideoId))
    ) {
      isLoadingTrackRef.current = false
      return
    }

    isLoadingTrackRef.current = true

    try {
      audio.pause()
      audio.currentTime = 0
    } catch {
      // ignore reset race
    }

    // .m3u8 sem suporte nativo (Chrome/Firefox/Edge) → hls.js; senão src direto
    const useHlsJs = needsHlsJs(audio, localAudioUrl)
    if (!useHlsJs) {
      destroyHls(audio)
      // crossOrigin ANTES do src — Web Audio / EQ exigem CORS (proxy + Appwrite)
      assignAudioElementSrc(audio, localAudioUrl)
    } else {
      ensureAudioCrossOrigin(audio)
    }

    let cancelled = false
    const isStale = () =>
      cancelled ||
      requestId !== playRequestIdRef.current ||
      requestId !== usePlayerStore.getState().playRequestId

    void (async () => {
      try {
        if (useHlsJs) {
          let reachedCanPlay = false
          let rejectFatal: (error: Error) => void = () => undefined
          const fatal = new Promise<never>((_, reject) => {
            rejectFatal = reject
          })
          fatal.catch(() => undefined)
          const attached = await attachHlsSource(audio, localAudioUrl, (detail) => {
            if (!reachedCanPlay) {
              rejectFatal(new Error(`hls_fatal:${detail}`))
              return
            }
            if (isStale()) return
            isLoadingTrackRef.current = false
            void usePlayerStore.getState().handleStreamLoadFailure({ requestId })
          })
          if (isStale()) return
          if (!attached) throw new Error('hls_unsupported')
          await Promise.race([waitForAudioCanPlay(audio), fatal])
          reachedCanPlay = true
        } else {
          await waitForAudioCanPlay(audio)
        }
        if (
          cancelled ||
          requestId !== playRequestIdRef.current ||
          requestId !== usePlayerStore.getState().playRequestId
        ) {
          return
        }

        const store = usePlayerStore.getState()
        // Restauração F5 / última faixa: aplica progresso sem autoplay
        if (!store.isPlaying) {
          const fraction =
            store.seekRequest != null ? store.seekRequest : store.progress
          if (
            Number.isFinite(fraction) &&
            fraction > 0 &&
            Number.isFinite(audio.duration) &&
            audio.duration > 0
          ) {
            try {
              audio.currentTime = Math.min(
                audio.duration,
                Math.max(0, fraction * audio.duration),
              )
            } catch {
              // ignore seek race
            }
            store.clearSeekRequest()
            if (Number.isFinite(audio.duration) && audio.duration > 0) {
              store.setDuration(audio.duration)
              store.setProgress(audio.currentTime / audio.duration)
            }
          }
          isLoadingTrackRef.current = false
          // Restore F5 / pausado: encerra o anel sem esperar 'playing'
          completeTrackLoad()
          return
        }

        await tryPlayAudio(audio, requestId)
      } catch {
        if (
          cancelled ||
          requestId !== playRequestIdRef.current ||
          requestId !== usePlayerStore.getState().playRequestId
        ) {
          return
        }
        isLoadingTrackRef.current = false
        // timeout 7s em readyState < 2 → recovery (SC: forceTranscode antes de exclude)
        void usePlayerStore.getState().handleStreamLoadFailure({ requestId })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [
    currentTrack?.id,
    localAudioUrl,
    playRequestId,
    isVideoMode,
    currentVideoId,
    clearAbortRetry,
    tryPlayAudio,
    waitForAudioCanPlay,
  ])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !usingLocalAudio) return

    const clamped = clampVolume(effectiveVolume, 0)
    const videoClipActive = isVideoMode && Boolean(currentVideoId)
    try {
      audio.volume = isMuted || videoClipActive ? 0 : clamped
    } catch (error) {
      console.error('[Azuri] audio.volume inválido:', clamped, error)
      audio.volume = isMuted || videoClipActive ? 0 : clampVolume(0.5)
    }
    // Modo Vídeo com clipe: silencia e pausa o <audio> (som vem do YouTube).
    // Sem clipe encontrado: mantém o áudio para letra/progresso no modal aberto.
    if (videoClipActive) {
      audio.muted = true
      audio.pause()
      return
    }

    audio.muted = isMuted

    // Enquanto o stream da faixa nova carrega, não chamar play()/pause() aqui
    if (isLoadingTrackRef.current) return

    if (isPlaying) {
      unlockEngineForPlayback()
      prepareAudioOutput(audio)
      void tryPlayAudio(audio, playRequestIdRef.current)
    } else {
      audio.pause()
    }
  }, [
    isPlaying,
    isVideoMode,
    currentVideoId,
    effectiveVolume,
    safeVolume,
    isMuted,
    usingLocalAudio,
    unlockEngineForPlayback,
    prepareAudioOutput,
    tryPlayAudio,
  ])

  useEffect(() => {
    return () => clearAbortRetry()
  }, [clearAbortRetry])

  /**
   * Progresso ~60fps a partir de audioRef.currentTime (não só onTimeUpdate ~4Hz).
   * Mantém o relógio do store alinhado às letras / seek bar.
   */
  useEffect(() => {
    const videoClipActive = isVideoMode && Boolean(currentVideoId)
    if (!usingLocalAudio || videoClipActive || !isPlaying) return

    let rafId = 0
    let running = true
    let lastWrite = 0

    const tick = (now: number) => {
      if (!running) return
      const el = audioRef.current
      if (
        el &&
        Number.isFinite(el.duration) &&
        el.duration > 0 &&
        Number.isFinite(el.currentTime) &&
        now - lastWrite >= 16
      ) {
        lastWrite = now
        setProgress(el.currentTime / el.duration)
        if (Number.isFinite(el.duration) && el.duration > 0) {
          const storeDur = usePlayerStore.getState().duration
          if (Math.abs(storeDur - el.duration) > 0.35) {
            setDuration(el.duration)
          }
        }
      }
      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => {
      running = false
      cancelAnimationFrame(rafId)
    }
  }, [
    usingLocalAudio,
    isVideoMode,
    currentVideoId,
    isPlaying,
    audioRef,
    setProgress,
    setDuration,
  ])

  const toggleMute = useCallback(() => {
    const state = usePlayerStore.getState()
    if (!state.isMuted && state.volume > 0) {
      previousVolumeRef.current = clampVolume(state.volume)
    }
    toggleStoreMute()
  }, [toggleStoreMute])

  const handleVolumeChange = useCallback(
    (next: number) => {
      const clamped = clampVolume(next, 0)
      if (clamped > 0) previousVolumeRef.current = clamped
      setVolume(clamped)
    },
    [setVolume],
  )

  useEffect(() => {
    function handleMuteKey(event: KeyboardEvent) {
      if (event.key !== 'm' && event.key !== 'M') return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (!target) return
      const tag = target.tagName
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target.isContentEditable
      ) {
        return
      }
      event.preventDefault()
      toggleMute()
    }

    document.addEventListener('keydown', handleMuteKey)
    return () => document.removeEventListener('keydown', handleMuteKey)
  }, [toggleMute])

  useEffect(() => {
    if (youtubeVideoId && !localAudioUrl) {
      markExternalFallback()
    }
  }, [youtubeVideoId, localAudioUrl, markExternalFallback])

  function renderArtistLinks(options?: {
    onNavigate?: () => void
    className?: string
  }) {
    if (artists.length === 0) {
      return (
        <span className={options?.className ?? 'text-sm text-gray-400'}>
          Selecione uma faixa
        </span>
      )
    }

    return artists.map((artist, index) => (
      <span key={`${artist.id ?? artist.name}-${index}`}>
        {index > 0 && (
          <span className={options?.className ?? 'text-sm text-gray-400'}>, </span>
        )}
        {artist.id ? (
          <Link
            to={`/artist/${artist.id}`}
            state={{ artistName: artist.name }}
            onClick={options?.onNavigate}
            className={options?.className ?? ARTIST_LINK_CLASS}
          >
            {artist.name}
          </Link>
        ) : (
          <span className={options?.className ?? 'text-sm text-gray-400'}>
            {artist.name}
          </span>
        )}
      </span>
    ))
  }

  function removeBurstParticle(id: string) {
    setReactionBursts((prev) => prev.filter((item) => item.id !== id))
  }

  function removeShockwave(id: string) {
    setReactionShockwaves((prev) => prev.filter((item) => item.id !== id))
  }

  function removeClickBurst(id: string) {
    setClickBursts((prev) => prev.filter((item) => item.id !== id))
  }

  /**
   * Explosão multi-camada ao clicar no emoji da waveform.
   * Posição via getBoundingClientRect + portal fixed (não corta no player).
   */
  function triggerEmojiBurst(
    reaction: Pick<TrackReaction, 'id' | 'emoji'>,
    target: HTMLElement,
    clusterMemberIds: string[] = [reaction.id],
  ) {
    const rect = target.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const burstId = `click-burst-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

    const satelliteSlots = [-38, -19, 0, 19, 38]
    const satellites = satelliteSlots.map((dx, index) => ({
      id: `${burstId}-sat-${index}`,
      dx: dx + randomBetween(-4, 4),
      dy: randomBetween(-92, -68),
      rot: randomBetween(-22, 22),
      delayMs: index * 28,
    }))

    const sparks = Array.from({ length: 6 }, (_, index) => ({
      id: `${burstId}-spark-${index}`,
      dx: randomBetween(-30, 30),
      dy: randomBetween(-52, -14),
      color: index % 2 === 0 ? '#00d4ff' : '#ffffff',
      delayMs: index * 18,
    }))

    setClickBursts((prev) => [
      ...prev,
      {
        id: burstId,
        emoji: reaction.emoji,
        x,
        y,
        satellites,
        sparks,
      },
    ])

    setClickedPinIds((prev) => {
      const next = new Set(prev)
      for (const id of clusterMemberIds) next.add(id)
      return next
    })

    window.setTimeout(() => {
      setClickedPinIds((prev) => {
        const next = new Set(prev)
        for (const id of clusterMemberIds) next.delete(id)
        return next
      })
    }, 460)

    window.setTimeout(() => {
      removeClickBurst(burstId)
    }, 1000)
  }

  function handleReaction(emoji: string) {
    if (!currentTrack || !reactionTrackKey) return

    const progressPercent = Math.min(
      100,
      Math.max(0, (Number.isFinite(progress) ? progress : 0) * 100),
    )
    const timestampSeconds =
      duration > 0 && Number.isFinite(duration)
        ? Math.max(0, progress * duration)
        : 0
    const fromStart = progressPercent < REACTION_START_THRESHOLD_PCT
    const origin: 'waveform' | 'button' = fromStart ? 'button' : 'waveform'

    const userId = isAuthenticated ? (user?.$id ?? profile.userId ?? '') : ''
    const userName = formatHandle({
      ...profile,
      name: profile.name || user?.name,
    })

    setPoppingEmoji(emoji)
    if (poppingTimerRef.current != null) {
      window.clearTimeout(poppingTimerRef.current)
    }
    poppingTimerRef.current = window.setTimeout(() => {
      setPoppingEmoji(null)
      poppingTimerRef.current = null
    }, 250)

    // Mantém a pílula aberta para spam; só agenda fechamento após 250ms ocioso
    setShowReactions(true)
    if (reactionCloseTimerRef.current != null) {
      window.clearTimeout(reactionCloseTimerRef.current)
    }
    reactionCloseTimerRef.current = window.setTimeout(() => {
      setShowReactions(false)
      reactionCloseTimerRef.current = null
    }, 250)

    const burst = createReactionBurst(emoji, progressPercent, origin)
    setReactionBursts((prev) => [...prev, ...burst])

    const shockId = `shock-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    setReactionShockwaves((prev) => [
      ...prev,
      { id: shockId, progressPercent },
    ])

    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const optimistic: TrackReaction = {
      id: tempId,
      trackId: reactionTrackKey,
      userId,
      userName,
      emoji,
      timestampSeconds,
      progressPercent,
    }

    // Evita replay imediato no instante em que a reação é criada
    firedPinsRef.current.add(tempId)
    setReactionPins((prev) => {
      const next = [...prev, optimistic]
      saveLocalTrackReactions(reactionTrackKey, next)
      return next
    })

    void addTrackReaction({
      trackId: reactionTrackKey,
      userId,
      userName,
      emoji,
      timestampSeconds,
      progressPercent,
    }).then((saved) => {
      if (saved.id === tempId) return
      firedPinsRef.current.delete(tempId)
      firedPinsRef.current.add(saved.id)
      setBouncingPinIds((prev) => {
        if (!prev.has(tempId)) return prev
        const next = new Set(prev)
        next.delete(tempId)
        next.add(saved.id)
        return next
      })
      setReactionPins((prev) => {
        const next = prev.map((pin) => (pin.id === tempId ? saved : pin))
        saveLocalTrackReactions(reactionTrackKey, next)
        return next
      })
    })
  }

  function handleToggleLike() {
    if (!currentTrack) return
    const next = toggleLikedTrack(currentTrack)
    setLiked(next)
    showToast({
      title: next ? 'Adicionada aos favoritos' : 'Removida dos favoritos',
      subtitle: currentTrack.name,
      variant: 'success',
    })
  }

  function handleProgressBarClick(event: MouseEvent<HTMLDivElement>) {
    if (!currentTrack) return
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    )
    seekTo(ratio)
  }

  function handleTogglePlay() {
    // Gesture: unlock síncrono + ensureInitialized (resume se suspended)
    const audio = audioRef.current
    ensureAudioCrossOrigin(audio)
    unlockAudioEngine(audio)
    void ensureInitialized(audio)
    togglePlay()
  }

  async function handleAudioError(requestId = playRequestIdRef.current) {
    markExternalFallback()
    await handleStreamLoadFailure({ requestId })
  }

  // <audio> permanece montado (estável para MediaElementSource / StrictMode).
  // crossOrigin antes do src — AnalyserNode / MediaElementSource exigem CORS.
  const mediaElements = (
    <>
      <audio
        ref={audioRef}
        crossOrigin="anonymous"
        src={
          usingLocalAudio && !needsHlsJs(audioRef.current, localAudioUrl)
            ? (localAudioUrl ?? undefined)
            : undefined
        }
        preload="auto"
        muted={isMuted}
        className="hidden"
        onTimeUpdate={(event) => {
          if (!usingLocalAudio || (isVideoMode && currentVideoId)) return
          const el = event.currentTarget
          if (!Number.isFinite(el.duration) || el.duration <= 0) return
          const next = el.currentTime / el.duration
          const prev = usePlayerStore.getState().progress
          if (Math.abs(prev - next) < 0.0005) return
          setProgress(next)
        }}
        onLoadedMetadata={(event) => {
          if (!usingLocalAudio) return
          const el = event.currentTarget
          if (Number.isFinite(el.duration)) setDuration(el.duration)
        }}
        onPlaying={() => {
          if (!usingLocalAudio || (isVideoMode && currentVideoId)) return
          isLoadingTrackRef.current = false
          completeTrackLoad()
          unlockEngineForPlayback()
          if (audioRef.current) prepareAudioOutput(audioRef.current)
          if (!usePlayerStore.getState().isPlaying) {
            queueMicrotask(() => {
              usePlayerStore.setState({ isPlaying: true })
            })
          }
          // Prefetch silencioso da letra (próxima da fila: após 5s estáveis)
          const playing = usePlayerStore.getState().currentTrack
          if (playing) {
            prefetchTrackLyrics({
              trackId: playing.id,
              trackName: playing.name,
              artistName:
                playing.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
                '',
              albumName: playing.album?.name,
              durationMs: playing.duration_ms,
            })
          }
        }}
        onPause={() => {
          if (!usingLocalAudio || (isVideoMode && currentVideoId)) return
          // Pause intencional durante carga/retry — não trava o botão em Pause
          if (isLoadingTrackRef.current) return
          if (usePlayerStore.getState().isPlaying) {
            queueMicrotask(() => {
              usePlayerStore.setState({ isPlaying: false })
            })
          }
        }}
        onEnded={() => {
          if (!usingLocalAudio || (isVideoMode && currentVideoId)) return
          isLoadingTrackRef.current = false
          queueMicrotask(() => {
            const el = audioRef.current
            const state = usePlayerStore.getState()
            // Stream vazio / fantasma / falha precoce após clique manual → sem nextTrack
            const ghostOrBroken =
              !el ||
              !Number.isFinite(el.duration) ||
              el.duration < 1 ||
              el.currentTime < 0.35 ||
              (state.manualSelection &&
                el.currentTime < 2 &&
                el.duration > 5)
            if (ghostOrBroken) {
              void handleAudioError()
              return
            }
            usePlayerStore.setState({ isPlaying: false })
            void handleNextTrack()
          })
        }}
        onError={(event) => {
          if (!usingLocalAudio || (isVideoMode && currentVideoId)) return
          const el = event.currentTarget
          const src = (el.currentSrc || el.getAttribute('src') || '').trim()
          // Abort / src limpo pelo reset da troca de faixa: cancelamento, não falha da fonte
          if (el.error?.code === MediaError.MEDIA_ERR_ABORTED || !src) return
          const requestId = playRequestIdRef.current
          isLoadingTrackRef.current = false
          // Erro de <audio> → handleStreamLoadFailure:
          // SC 1º forceTranscode (sem excludeSource); só exclui SC na 2ª falha.
          // NUNCA nextTrack em manualSelection.
          queueMicrotask(() => {
            void handleAudioError(requestId)
          })
        }}
      />
      {/* YT.Player do fallback youtube-embed: sempre montado (pré-init no 1º gesto) */}
      <YoutubeEmbedHost />
    </>
  )

  return (
    <footer
      ref={playerBarRef}
      className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-40 h-16 overflow-visible border-t border-white/10 bg-[#0B0F19]/95 px-3 backdrop-blur-xl md:bottom-0 md:h-20 md:px-6 md:max-lg:h-[calc(5rem+env(safe-area-inset-bottom))] md:max-lg:pb-[env(safe-area-inset-bottom)]"
    >
      {mediaElements}

      <PlayerRhythmLayer active={isPlaying} />

      {/* Mobile progress bar */}
      <div
        role="slider"
        aria-label="Progresso da faixa"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        tabIndex={0}
        onClick={handleProgressBarClick}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') seekTo(Math.min(1, progress + 0.02))
          if (event.key === 'ArrowLeft') seekTo(Math.max(0, progress - 0.02))
        }}
        className="absolute top-0 right-0 left-0 z-10 h-1 cursor-pointer touch-none bg-white/10 before:absolute before:inset-x-0 before:-top-2 before:h-4 before:content-['] md:hidden"
      >
        <div
          className="h-full bg-cyan-400 transition-[width] duration-150"
          style={{ width: `${Math.min(100, Math.max(0, progress * 100))}%` }}
        />
      </div>

      {/* ——— Mobile layout ——— */}
      <div className="relative z-10 flex h-full min-w-0 items-center justify-between gap-0.5 min-[360px]:gap-1.5 sm:gap-3 md:hidden">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={() => setIsExpanded((prev) => !prev)}
            disabled={!currentTrack}
            aria-label={
              isExpanded ? 'Recolher Now Playing' : 'Expandir Now Playing'
            }
            aria-expanded={isExpanded}
            className="shrink-0 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 disabled:cursor-default"
          >
            {coverUrl ? (
              <img
                src={coverUrl}
                alt={title}
                className="h-10 w-10 shrink-0 rounded-lg object-cover"
              />
            ) : (
              <div className="h-10 w-10 shrink-0 rounded-lg bg-white/10" />
            )}
          </button>
          <div className="min-w-0 flex-1 overflow-hidden sm:max-w-[260px]">
            <p className="truncate text-sm font-medium text-[#F8FAFC]">{title}</p>
            <p className="truncate text-xs text-[#94A3B8]">
              {renderArtistLinks({
                className: 'text-xs text-[#94A3B8]',
              })}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 min-[360px]:gap-1.5 sm:gap-3">
          <button
            type="button"
            onClick={() => setIsExpanded((prev) => !prev)}
            disabled={!currentTrack}
            aria-label={
              isExpanded ? 'Recolher Now Playing' : 'Expandir Now Playing'
            }
            aria-expanded={isExpanded}
            className={`relative z-[90] hidden min-[380px]:inline-flex shrink-0 rounded-full p-1.5 min-[360px]:p-2 transition-all disabled:cursor-not-allowed disabled:opacity-40 ${
              isExpanded
                ? 'rotate-180 text-cyan-400'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <ChevronUp className="size-5" strokeWidth={ICON_STROKE} />
          </button>

          <button
            type="button"
            title="Modo Vídeo"
            aria-label="Modo Vídeo"
            aria-pressed={isVideoMode}
            onClick={() => void toggleVideoMode()}
            disabled={!currentTrack}
            className={`hidden shrink-0 rounded-full p-1.5 min-[360px]:p-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 sm:inline-flex ${
              isVideoMode
                ? 'text-cyan-400 drop-shadow-[0_0_8px_rgba(34,211,238,0.7)]'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Clapperboard className="size-5" strokeWidth={ICON_STROKE} />
          </button>

          <button
            type="button"
            title="Letras"
            aria-label="Letras"
            aria-pressed={isLyricsOpen}
            onClick={toggleLyrics}
            disabled={!currentTrack}
            className={`shrink-0 rounded-full p-1.5 min-[360px]:p-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              isLyricsOpen
                ? 'text-cyan-400'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Mic2 className="size-5" strokeWidth={ICON_STROKE} />
          </button>

          {isExternalPipSupported && (
            <button
              type="button"
              title="Janela Flutuante (Fora do Navegador)"
              aria-label="Janela Flutuante (Fora do Navegador)"
              aria-pressed={isExternalPipOpen}
              onClick={() => void toggleExternalPip()}
              disabled={!currentTrack}
              className={`hidden shrink-0 rounded-full p-1.5 min-[360px]:p-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 sm:inline-flex ${
                isExternalPipOpen
                  ? 'text-cyan-400 drop-shadow-[0_0_8px_rgba(34,211,238,0.7)]'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <PictureInPicture2 className="size-5" strokeWidth={ICON_STROKE} />
            </button>
          )}

          <button
            type="button"
            onClick={handleToggleLike}
            disabled={!currentTrack}
            aria-label={liked ? 'Remover dos favoritos' : 'Favoritar'}
            className={`shrink-0 rounded-full p-1.5 min-[360px]:p-2 transition-colors disabled:opacity-40 ${
              liked ? 'text-cyan-400' : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Heart
              className="size-5"
              strokeWidth={ICON_STROKE}
              fill={liked ? 'currentColor' : 'none'}
            />
          </button>

          <button
            type="button"
            onClick={() => setPlaylistModalOpen(true)}
            disabled={!currentTrack}
            aria-label="Adicionar faixa atual à playlist"
            title="Adicionar à playlist"
            className="hidden min-[360px]:inline-flex shrink-0 rounded-full p-1.5 text-[#94A3B8] transition-colors hover:text-[#F8FAFC] disabled:cursor-not-allowed disabled:opacity-40 min-[360px]:p-2"
          >
            <Plus className="size-5" strokeWidth={ICON_STROKE} />
          </button>

          <div className="relative shrink-0">
            <div className="pointer-events-none absolute bottom-[calc(100%+14px)] left-1/2 z-50 -translate-x-1/2">
              <TrackLoadingRing variant="floating" />
            </div>
            <button
              type="button"
              onClick={handleTogglePlay}
              aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
              disabled={!canPlay}
              className="relative flex h-9 w-9 min-[360px]:h-10 min-[360px]:w-10 shrink-0 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
            >
              {isPlaying ? (
                <Pause
                  className="size-4"
                  strokeWidth={ICON_STROKE}
                  fill="currentColor"
                />
              ) : (
                <Play
                  className="size-4 translate-x-px"
                  strokeWidth={ICON_STROKE}
                  fill="currentColor"
                />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* ——— Desktop layout ——— */}
      <div className="relative z-10 hidden h-full items-center justify-between gap-4 md:flex">
        <div className="relative flex min-w-0 flex-1 items-center gap-3">
          {isExpanded &&
            createPortal(
              <>
              <div
                aria-hidden
                onClick={() => setIsExpanded(false)}
                className="fixed inset-0 z-[79] bg-black/40 backdrop-blur-[2px] md:hidden"
              />
              <div
                ref={trackInfoRef}
                role="dialog"
                aria-label="Detalhes da faixa"
                className="fixed inset-x-4 bottom-[calc(7.75rem+env(safe-area-inset-bottom))] z-[80] mx-auto w-auto max-w-[360px] max-h-[70dvh] overflow-x-hidden overflow-y-auto rounded-2xl border border-cyan-400/75 bg-[#0b1326]/95 p-4 backdrop-blur-2xl md:inset-x-auto md:bottom-24 md:left-4 md:mx-0 md:w-[320px] md:max-w-[calc(100vw-2rem)] md:max-h-[calc(100dvh-8rem)]"
                style={{
                  boxShadow:
                    '0 0 30px rgba(0, 212, 255, calc(0.22 + var(--led-kick, 0) * 0.55)), inset 0 0 22px rgba(0, 180, 255, calc(0.12 + var(--led-volume, 0) * 0.30)), 0 20px 50px rgba(0, 0, 0, 0.75)',
                }}
              >
                <ExpandedTrackLedLayer active={isPlaying} />

                <div className="relative z-10">
                  {/* Cone / subwoofer — capa + anel LED no kick */}
                  <div className="relative mb-4 flex items-center justify-center">
                    <div
                      className={`pointer-events-none absolute inset-[-18%] z-0 rounded-full transition-opacity duration-500 ${
                        isPlaying ? 'opacity-100' : 'opacity-0'
                      }`}
                      style={{
                        background:
                          'radial-gradient(circle, rgba(0, 212, 255, calc(0.25 + var(--led-kick, 0) * 0.55)) 0%, rgba(0, 110, 255, 0.18) 45%, transparent 72%)',
                        transform:
                          'scale(calc(1 + var(--led-kick, 0) * 0.06))',
                        transition: 'transform 75ms linear, opacity 500ms',
                      }}
                      aria-hidden
                    />
                    {coverUrl ? (
                      <img
                        src={coverUrl}
                        alt={title}
                        className="relative z-10 aspect-square w-full max-w-[min(100%,36dvh)] rounded-xl object-cover shadow-lg transition-transform duration-75 md:max-w-none"
                        style={{
                          transform:
                            'scale(calc(1 + var(--led-kick, 0) * 0.035))',
                        }}
                      />
                    ) : (
                      <div
                        className="relative z-10 flex aspect-square w-full max-w-[min(100%,36dvh)] items-center justify-center rounded-xl bg-white/10 text-sm text-[#94A3B8] shadow-lg transition-transform duration-75 md:max-w-none"
                        style={{
                          transform:
                            'scale(calc(1 + var(--led-kick, 0) * 0.035))',
                        }}
                      >
                        Sem capa
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-cyan-400/20 bg-[#071017]/70 p-2 backdrop-blur-md">
                    <h3 className="break-words text-lg font-bold text-[#F8FAFC]">
                      {title}
                    </h3>
                    <p className="mb-3 break-words">{renderArtistLinks()}</p>
                    <div className="space-y-2 border-t border-white/10 pt-3 text-xs">
                      <div className="flex items-start justify-between gap-3">
                        <span className="shrink-0 text-[#94A3B8]">Álbum</span>
                        <span className="min-w-0 break-words text-right text-[#F8FAFC]">
                          {albumName ?? '—'}
                        </span>
                      </div>
                      <div className="flex items-start justify-between gap-3">
                        <span className="shrink-0 text-[#94A3B8]">
                          Lançamento
                        </span>
                        <span className="min-w-0 break-words text-right text-[#F8FAFC]">
                          {releaseDate ?? '—'}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              </>,
              document.body,
            )}

          {coverUrl ? (
            <img
              src={coverUrl}
              alt={title}
              className="h-14 w-14 shrink-0 rounded-md object-cover shadow-lg shadow-black/40"
            />
          ) : (
            <div className="h-14 w-14 shrink-0 rounded-md bg-white/10" />
          )}
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-[#F8FAFC] transition-colors hover:text-cyan-400">
              {title}
            </p>
            <p className="truncate">{renderArtistLinks()}</p>
          </div>
          <button
            type="button"
            onClick={handleToggleLike}
            aria-label={liked ? 'Remover dos favoritos' : 'Favoritar'}
            className={`shrink-0 transition-colors duration-200 ${
              liked ? 'text-cyan-400' : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Heart
              className="size-5"
              strokeWidth={ICON_STROKE}
              fill={liked ? 'currentColor' : 'none'}
            />
          </button>
          <button
            type="button"
            onClick={() => setPlaylistModalOpen(true)}
            disabled={!currentTrack}
            aria-label="Adicionar faixa atual à playlist"
            title="Adicionar à playlist"
            className="shrink-0 text-[#94A3B8] transition-colors duration-200 hover:text-[#F8FAFC] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="size-5" strokeWidth={ICON_STROKE} />
          </button>
          <button
            type="button"
            onClick={() => setIsExpanded((prev) => !prev)}
            aria-label={
              isExpanded ? 'Recolher Now Playing' : 'Expandir Now Playing'
            }
            aria-expanded={isExpanded}
            className={`relative z-[90] cursor-pointer text-gray-400 transition-transform hover:text-white ${
              isExpanded ? 'rotate-180' : ''
            }`}
          >
            <ChevronUp className="size-5" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="flex max-w-xl flex-[1.4] flex-col items-center gap-1.5 overflow-visible">
          <div className="mt-1.5 flex items-center justify-center gap-4 pt-0.5">
            <button
              type="button"
              aria-label="Aleatório"
              aria-pressed={shuffle}
              onClick={toggleShuffle}
              className={`transition-colors duration-200 ${
                shuffle
                  ? 'text-cyan-400'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <Shuffle className="size-4" strokeWidth={ICON_STROKE} />
            </button>

            <button
              type="button"
              aria-label="Faixa anterior"
              onClick={() => void playPrevious()}
              className="cursor-pointer text-[#94A3B8] transition-transform transition-colors duration-200 hover:text-[#F8FAFC] active:scale-90"
            >
              <SkipBack className="size-5" strokeWidth={ICON_STROKE} />
            </button>

            <button
              type="button"
              onClick={handleTogglePlay}
              aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
              disabled={!canPlay}
              className="flex size-10 items-center justify-center rounded-full bg-cyan-400 text-gray-900 shadow-[0_0_20px_rgba(34,211,238,0.35)] transition-transform duration-200 hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
            >
              {isPlaying ? (
                <Pause
                  className="size-5"
                  strokeWidth={ICON_STROKE}
                  fill="currentColor"
                />
              ) : (
                <Play
                  className="size-5 translate-x-px"
                  strokeWidth={ICON_STROKE}
                  fill="currentColor"
                />
              )}
            </button>

            <button
              type="button"
              aria-label="Próxima faixa"
              onClick={handleNextTrack}
              className="text-[#94A3B8] transition-colors duration-200 hover:text-[#F8FAFC]"
            >
              <SkipForward className="size-5" strokeWidth={ICON_STROKE} />
            </button>

            <button
              type="button"
              aria-label="Repetir"
              aria-pressed={repeatMode === 'all'}
              onClick={toggleRepeat}
              className={`cursor-pointer transition-colors duration-200 ${
                repeatMode === 'all'
                  ? 'text-cyan-400'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <Repeat className="size-4" strokeWidth={ICON_STROKE} />
            </button>
          </div>

          <div className="flex w-full items-center gap-2.5 self-center overflow-visible">
            <span className="w-9 shrink-0 self-center text-right text-[10px] tabular-nums text-[#94A3B8]">
              {formatTime(elapsedSeconds)}
            </span>
            <div className="group relative z-40 h-5 flex-1 overflow-visible sm:h-6">
              <div className="h-full overflow-hidden rounded-md bg-white/5 transition-transform hover:scale-y-110">
                {currentTrack ? (
                  <TrackWaveform
                    trackId={currentTrack.id}
                    trackName={currentTrack.name}
                    durationMs={currentTrack.duration_ms ?? duration * 1000}
                    barCount={72}
                    variant="player"
                    className="h-full"
                  />
                ) : (
                  <div className="h-full w-full rounded-md bg-white/10" />
                )}
              </div>

              <div className="pointer-events-none absolute inset-0 z-50 overflow-visible">
                {reactionShockwaves.map((wave) => (
                  <span
                    key={wave.id}
                    aria-hidden
                    className="animate-reaction-shockwave absolute top-1/2 h-[140%] w-[3px] -translate-y-1/2 rounded-full bg-[#00d4ff]"
                    style={{
                      left: `${wave.progressPercent}%`,
                      boxShadow:
                        '0 0 10px 2px rgba(0, 212, 255, 0.95), 0 0 22px 6px rgba(0, 212, 255, 0.45)',
                    }}
                    onAnimationEnd={() => removeShockwave(wave.id)}
                  />
                ))}

                {reactionClusters.map((cluster) => {
                  const isBouncing = cluster.memberIds.some((id) =>
                    bouncingPinIds.has(id),
                  )
                  const isClickPulsing = cluster.memberIds.some((id) =>
                    clickedPinIds.has(id),
                  )
                  const isGrouped = cluster.count > 1
                  const leadReaction =
                    [...cluster.reactions].sort((a, b) => {
                      if (a.timestampSeconds !== b.timestampSeconds) {
                        return b.timestampSeconds - a.timestampSeconds
                      }
                      return b.id.localeCompare(a.id)
                    })[0] ?? cluster.reactions[0]

                  return (
                    <div
                      key={cluster.id}
                      className={`group/pin absolute bottom-0 z-50 ${
                        isClickPulsing
                          ? 'animate-reaction-click-pin-elastic'
                          : isBouncing
                            ? 'animate-reaction-pin-bounce'
                            : ''
                      }`}
                      style={{
                        left: `${cluster.progressPercent}%`,
                        transform:
                          isClickPulsing || isBouncing
                            ? undefined
                            : 'translate(-50%, 18%)',
                      }}
                    >
                      <button
                        type="button"
                        aria-label={`Explodir reação ${cluster.emoji}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          e.preventDefault()
                          if (!leadReaction) return
                          triggerEmojiBurst(
                            leadReaction,
                            e.currentTarget,
                            cluster.memberIds,
                          )
                        }}
                        onPointerDown={(e) => {
                          // Evita seek da waveform ao clicar no emoji
                          e.stopPropagation()
                        }}
                        className={`pointer-events-auto flex cursor-pointer items-center gap-0.5 select-none transition-transform hover:scale-125 ${
                          isGrouped
                            ? 'rounded-full border border-white/10 bg-[#0B0F19]/75 px-1.5 py-0.5 shadow-[0_2px_8px_rgba(0,0,0,0.45)] backdrop-blur-md'
                            : ''
                        }`}
                      >
                        <span
                          className="text-[13px] leading-none"
                          style={{
                            textShadow:
                              '0 1px 2px rgba(0,0,0,0.85), 0 0 6px rgba(0,0,0,0.55)',
                            filter:
                              'drop-shadow(0 0 3px rgba(11, 15, 25, 0.75))',
                          }}
                        >
                          {cluster.emoji}
                        </span>
                        {isGrouped && (
                          <span className="text-[10px] font-medium tabular-nums text-[#E2E8F0]/90">
                            {cluster.count}
                          </span>
                        )}
                      </button>

                      <div
                        role="tooltip"
                        className="pointer-events-none absolute bottom-[calc(100%+8px)] left-1/2 z-50 hidden w-max -translate-x-1/2 whitespace-nowrap rounded-lg border border-white/10 bg-[#0B0F19]/95 px-2.5 py-1.5 shadow-lg shadow-black/40 backdrop-blur-md group-hover/pin:block"
                      >
                        <ul className="space-y-1">
                          {[...cluster.reactions]
                            .sort(
                              (a, b) =>
                                a.timestampSeconds - b.timestampSeconds,
                            )
                            .map((reaction) => (
                              <li
                                key={reaction.id}
                                className="pointer-events-none z-50 whitespace-nowrap text-[11px] text-[#F8FAFC]"
                              >
                                <span className="mr-1" aria-hidden>
                                  {reaction.emoji}
                                </span>
                                <span className="font-medium text-cyan-300">
                                  {displayReactionUserLabel(reaction.userName)}
                                </span>
                                <span className="text-[#94A3B8]">
                                  {' '}
                                  • {formatTime(reaction.timestampSeconds)}
                                </span>
                              </li>
                            ))}
                        </ul>
                      </div>
                    </div>
                  )
                })}

                {reactionBursts
                  .filter((particle) => particle.origin === 'waveform')
                  .map((particle) => (
                    <span
                      key={particle.id}
                      aria-hidden
                      className={`animate-reaction-burst absolute top-1/2 select-none ${particle.sizeClass}`}
                      style={
                        {
                          left: `${particle.progressPercent}%`,
                          '--rx': `${particle.dx}px`,
                          '--rrot': `${particle.rot}deg`,
                          animationDuration: `${particle.durationMs}ms`,
                          animationDelay: `${particle.delayMs}ms`,
                          filter:
                            REACTION_EMOJI_GLOW[particle.emoji] ??
                            'drop-shadow(0 0 8px rgba(0, 212, 255, 0.7))',
                        } as CSSProperties
                      }
                      onAnimationEnd={() => removeBurstParticle(particle.id)}
                    >
                      {particle.emoji}
                    </span>
                  ))}
              </div>
            </div>
            <span className="w-9 shrink-0 self-center text-[10px] tabular-nums text-[#94A3B8]">
              {formatTime(duration)}
            </span>

            <div className="relative ml-3 flex items-center self-center overflow-visible">
              <button
                type="button"
                onClick={() => {
                  if (reactionCloseTimerRef.current != null) {
                    window.clearTimeout(reactionCloseTimerRef.current)
                    reactionCloseTimerRef.current = null
                  }
                  setShowReactions((open) => !open)
                }}
                aria-label="Reagir"
                aria-expanded={showReactions}
                className="cursor-pointer text-gray-400 transition-all hover:scale-110 hover:text-cyan-400"
              >
                <Smile className="size-5" strokeWidth={ICON_STROKE} />
              </button>

              {reactionBursts
                .filter((particle) => particle.origin === 'button')
                .map((particle) => (
                  <span
                    key={particle.id}
                    className={`animate-reaction-burst pointer-events-none absolute bottom-1 left-1/2 z-50 select-none ${particle.sizeClass}`}
                    style={
                      {
                        '--rx': `${particle.dx}px`,
                        '--rrot': `${particle.rot}deg`,
                        animationDuration: `${particle.durationMs}ms`,
                        animationDelay: `${particle.delayMs}ms`,
                        filter:
                          REACTION_EMOJI_GLOW[particle.emoji] ??
                          'drop-shadow(0 0 8px rgba(0, 212, 255, 0.7))',
                      } as CSSProperties
                    }
                    onAnimationEnd={() => removeBurstParticle(particle.id)}
                  >
                    {particle.emoji}
                  </span>
                ))}

              {showReactions && (
                <div className="absolute right-[-10px] bottom-8 flex animate-in fade-in slide-in-from-bottom-2 gap-2 rounded-full border border-gray-700 bg-[#0B0F19]/95 p-2 shadow-lg shadow-cyan-500/20 backdrop-blur-md">
                  {REACTION_EMOJIS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => handleReaction(emoji)}
                      aria-label={`Reagir com ${emoji}`}
                      className={`cursor-pointer text-xl transition-all hover:-translate-y-1 hover:scale-125 ${
                        poppingEmoji === emoji ? 'animate-reaction-pop' : ''
                      }`}
                      style={{
                        filter:
                          poppingEmoji === emoji
                            ? REACTION_EMOJI_GLOW[emoji]
                            : undefined,
                      }}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <TrackLoadingRing variant="inline" />
          </div>

        </div>

        <div className="flex flex-1 items-center justify-end gap-3">
          <button
            type="button"
            title="Modo Vídeo"
            aria-label="Modo Vídeo"
            aria-pressed={isVideoMode}
            onClick={() => void toggleVideoMode()}
            disabled={!currentTrack}
            className={`relative flex flex-col items-center gap-1 transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
              isVideoMode
                ? 'text-cyan-400 drop-shadow-[0_0_10px_rgba(34,211,238,0.75)]'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Clapperboard className="size-5" strokeWidth={ICON_STROKE} />
            {isVideoMode && (
              <span
                className="absolute -bottom-1 h-1 w-1 rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]"
                aria-hidden
              />
            )}
          </button>

          <button
            type="button"
            title="Letras"
            aria-label="Letras"
            aria-pressed={isLyricsOpen}
            onClick={toggleLyrics}
            disabled={!currentTrack}
            className={`relative flex flex-col items-center gap-1 transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
              isLyricsOpen
                ? 'text-cyan-400'
                : 'text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            <Mic2 className="size-5" strokeWidth={ICON_STROKE} />
            {isLyricsOpen && (
              <span
                className="absolute -bottom-1 h-1 w-1 rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]"
                aria-hidden
              />
            )}
          </button>

          {isExternalPipSupported && (
            <button
              type="button"
              title="Janela Flutuante (Fora do Navegador)"
              aria-label="Janela Flutuante (Fora do Navegador)"
              aria-pressed={isExternalPipOpen}
              onClick={() => void toggleExternalPip()}
              disabled={!currentTrack}
              className={`relative flex flex-col items-center gap-1 transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
                isExternalPipOpen
                  ? 'text-cyan-400 drop-shadow-[0_0_10px_rgba(34,211,238,0.75)]'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <PictureInPicture2 className="size-5" strokeWidth={ICON_STROKE} />
              {isExternalPipOpen && (
                <span
                  className="absolute -bottom-1 h-1 w-1 rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]"
                  aria-hidden
                />
              )}
            </button>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleMute}
              title={isMuted ? 'Ativar som (M)' : 'Mutar (M)'}
              aria-label={isMuted ? 'Ativar som' : 'Mutar'}
              aria-pressed={isMuted}
              className={`cursor-pointer rounded p-0.5 transition-colors ${
                isMuted
                  ? 'text-cyan-400 hover:text-cyan-300'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              {isMuted ? (
                <VolumeX className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
              ) : safeVolume < 0.5 ? (
                <Volume1 className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
              ) : (
                <Volume2 className="size-4 shrink-0" strokeWidth={ICON_STROKE} />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={volumePercent}
              onChange={(e) => handleVolumeChange(Number(e.target.value) / 100)}
              aria-label="Volume"
              style={{
                background: `linear-gradient(to right, #22d3ee 0%, #22d3ee ${volumePercent}%, rgba(255,255,255,0.15) ${volumePercent}%, rgba(255,255,255,0.15) 100%)`,
              }}
              className="h-1.5 w-28 cursor-pointer appearance-none rounded-full outline-none md:max-lg:hidden [&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:appearance-none [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:shadow-[0_0_8px_rgba(34,211,238,0.6)]"
            />
          </div>

          <button
            type="button"
            title="Configurações de áudio"
            aria-label={`Qualidade: ${qualityBadge}. Abrir configurações`}
            onClick={() => {
              unlockAudioEngine(audioRef.current)
              navigate('/settings')
            }}
            className="rounded-md border border-cyan-400/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-semibold tracking-wider text-cyan-300 transition-colors hover:border-cyan-400/60 hover:bg-cyan-500/20 hover:text-cyan-200"
          >
            {qualityBadge}
          </button>
        </div>
      </div>

      {typeof document !== 'undefined' &&
        clickBursts.length > 0 &&
        createPortal(
          <div
            aria-hidden
            className="pointer-events-none fixed inset-0 z-[80] overflow-visible"
          >
            {clickBursts.map((burst) => (
              <div
                key={burst.id}
                className="pointer-events-none absolute"
                style={{ left: burst.x, top: burst.y }}
              >
                {/* Onda de choque neon */}
                <span
                  className="animate-reaction-click-ring absolute left-0 top-0 h-10 w-10 rounded-full border-2 border-cyan-400 shadow-[0_0_18px_#00d4ff]"
                  style={{
                    boxShadow:
                      '0 0 18px #00d4ff, 0 0 28px rgba(0, 212, 255, 0.45)',
                  }}
                />

                {/* Micro-faíscas */}
                {burst.sparks.map((spark) => (
                  <span
                    key={spark.id}
                    className="animate-reaction-click-spark absolute left-0 top-0 h-1.5 w-1.5 rounded-full"
                    style={
                      {
                        backgroundColor: spark.color,
                        boxShadow: `0 0 8px ${spark.color}`,
                        animationDelay: `${spark.delayMs}ms`,
                        '--sx': `${spark.dx}px`,
                        '--sy': `${spark.dy}px`,
                      } as CSSProperties
                    }
                  />
                ))}

                {/* Emoji principal */}
                <span
                  className="animate-reaction-click-main absolute left-0 top-0 select-none text-3xl leading-none"
                  style={{
                    filter:
                      'drop-shadow(0 0 12px rgba(0, 212, 255, 0.65))',
                    textShadow:
                      '0 0 18px rgba(0, 212, 255, 0.55), 0 2px 6px rgba(0,0,0,0.45)',
                  }}
                  onAnimationEnd={() => removeClickBurst(burst.id)}
                >
                  {burst.emoji}
                </span>

                {/* Mini-emojis satélites em arco */}
                {burst.satellites.map((sat) => (
                  <span
                    key={sat.id}
                    className="animate-reaction-click-satellite absolute left-0 top-0 select-none text-base leading-none"
                    style={
                      {
                        animationDelay: `${sat.delayMs}ms`,
                        '--sx': `${sat.dx}px`,
                        '--sy': `${sat.dy}px`,
                        '--srot': `${sat.rot}deg`,
                        filter:
                          REACTION_EMOJI_GLOW[burst.emoji] ??
                          'drop-shadow(0 0 8px rgba(0, 212, 255, 0.7))',
                      } as CSSProperties
                    }
                  >
                    {burst.emoji}
                  </span>
                ))}
              </div>
            ))}
          </div>,
          document.body,
        )}

      {currentTrack && (
        <AddToPlaylistModal
          open={playlistModalOpen}
          track={currentTrack}
          onClose={() => setPlaylistModalOpen(false)}
        />
      )}
    </footer>
  )
}

export function MusicPlayer() {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const localAudioUrl = usePlayerStore((s) => s.localAudioUrl)

  return (
    <PlayerProvider audioRef={audioRef} streamUrl={localAudioUrl}>
      <MusicPlayerInner audioRef={audioRef} />
    </PlayerProvider>
  )
}
