import {
  ChevronDown,
  Clapperboard,
  ExternalLink,
  Mic2,
  RefreshCw,
  Search,
} from 'lucide-react'
import { SpinningDisc } from './SpinningDisc'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { getPlayerAudioElement } from '../contexts/PlayerContext'
import {
  YOUTUBE_EMBED_METADATA_EVENT,
  YT_STATE,
  type YoutubeEmbedMetadataDetail,
  getYoutubeEmbedPlayerState,
  getYoutubeEmbedProgress,
  isYoutubeEmbedPlaying,
} from '../services/youtubeEmbedPlayer'
import { STREAM_API_URL } from '../lib/apiConfig'
import {
  AI_LYRICS_SYNCED_EVENT,
  buildExternalLyricsSearchUrl,
  buildLyricsTrackKey,
  clearLyricsCache,
  clearLyricsSession,
  ensureSuggestedOffsetApplied,
  fetchLyrics,
  fetchLyricsFromCandidate,
  getPlainLyricLines,
  isAiSyncCoverageStale,
  normalizeTrackQuery,
  peekLyricsSession,
  recalculateSmartSyncWithAudio,
  saveCustomLrc,
  saveCustomLyrics,
  searchLyricsCandidates,
  shouldUpgradeWithGemini,
  syncLyricsWithGemini,
  type AiLyricsSyncedDetail,
  type LyricLine,
  type LyricsResult,
  type LyricsSearchCandidate,
} from '../services/lyricsService'
import { usePlayerStore } from '../store/usePlayerStore'

function backendHostLabel(): string {
  try {
    return new URL(STREAM_API_URL).host || STREAM_API_URL
  } catch {
    return STREAM_API_URL
  }
}

type AiSyncUiStatus = 'idle' | 'listening' | 'done' | 'error' | 'mismatch'

const ICON_STROKE = 1.5

/** Selo único de sincronização (.lrc nativo ou Azuri AI). */
const AZURI_SYNC_SEAL_LABEL = 'Letras Sincronizadas com Azuri AI'

function AzuriSyncSeal({ emphasized = false }: { emphasized?: boolean }) {
  return (
    <span
      title={AZURI_SYNC_SEAL_LABEL}
      aria-label={AZURI_SYNC_SEAL_LABEL}
      className={
        emphasized
          ? 'inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-cyan-400/40 bg-cyan-400/15 px-3 py-1 text-[11px] font-semibold tracking-wide text-cyan-300 shadow-[0_0_14px_rgba(34,211,238,0.25)]'
          : 'inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-cyan-400/25 bg-cyan-400/10 px-3 py-1 text-[11px] font-medium tracking-wide text-cyan-300'
      }
    >
      <SpinningDisc className="size-3.5 shrink-0" />
      <span className="truncate">{AZURI_SYNC_SEAL_LABEL}</span>
    </span>
  )
}

/** Glifos só nas laterais — fora da coluna central de letras. */
const LYRICS_SIDE_NOTES = [
  {
    symbol: '♪',
    className: 'left-[2.5%] top-[16%] text-3xl text-cyan-400/20 md:left-[3.5%] md:text-4xl',
    delay: '0s',
    variant: 'a' as const,
  },
  {
    symbol: '♫',
    className: 'left-[4%] top-[42%] text-2xl text-cyan-300/18 md:left-[5%] md:text-3xl',
    delay: '0.7s',
    variant: 'b' as const,
  },
  {
    symbol: '♬',
    className: 'left-[3%] bottom-[22%] text-2xl text-cyan-400/15 md:left-[4%] md:text-3xl',
    delay: '1.3s',
    variant: 'a' as const,
  },
  {
    symbol: '𝄞',
    className: 'left-[5%] top-[68%] hidden text-4xl text-cyan-300/15 lg:block',
    delay: '1.8s',
    variant: 'b' as const,
  },
  {
    symbol: '♪',
    className: 'right-[2.5%] top-[18%] text-3xl text-cyan-300/20 md:right-[3.5%] md:text-4xl',
    delay: '0.35s',
    variant: 'b' as const,
  },
  {
    symbol: '♫',
    className: 'right-[4%] top-[48%] text-2xl text-cyan-400/18 md:right-[5%] md:text-3xl',
    delay: '1s',
    variant: 'a' as const,
  },
  {
    symbol: '♬',
    className: 'right-[3%] bottom-[20%] text-2xl text-cyan-300/15 md:right-[4%] md:text-3xl',
    delay: '1.5s',
    variant: 'b' as const,
  },
  {
    symbol: '𝄞',
    className: 'right-[5%] top-[64%] hidden text-4xl text-cyan-400/15 lg:block',
    delay: '2.1s',
    variant: 'a' as const,
  },
] as const

const SIDE_EQ_LEFT = [18, 28, 14, 32, 20, 26, 16]
const SIDE_EQ_RIGHT = [22, 14, 30, 18, 28, 12, 24]

/** Barras do equalizador central — busca de letra reativa ao ritmo. */
const LYRICS_SEARCH_EQ_BARS = [
  { h: 'h-4', delay: '0ms', duration: '0.78s' },
  { h: 'h-7', delay: '70ms', duration: '0.86s' },
  { h: 'h-10', delay: '130ms', duration: '0.72s' },
  { h: 'h-14', delay: '40ms', duration: '0.92s' },
  { h: 'h-9', delay: '150ms', duration: '0.8s' },
  { h: 'h-6', delay: '90ms', duration: '0.84s' },
  { h: 'h-4', delay: '180ms', duration: '0.74s' },
] as const

/** Skeleton de versos — larguras variadas, barra central destacada. */
const LYRICS_SEARCH_SKELETON = [
  { w: 'w-48', h: 'h-5', active: false },
  { w: 'w-72', h: 'h-6', active: false },
  { w: 'w-60', h: 'h-5', active: false },
  { w: 'w-80', h: 'h-6', active: true },
  { w: 'w-52', h: 'h-5', active: false },
  { w: 'w-64', h: 'h-5', active: false },
  { w: 'w-56', h: 'h-5', active: false },
] as const

function SoundWaveGlyph({
  className,
  style,
}: {
  className?: string
  style?: CSSProperties
}) {
  return (
    <svg
      viewBox="0 0 32 24"
      fill="none"
      aria-hidden
      className={className}
      style={style}
    >
      <path
        d="M4 12c2-4 4-4 6 0s4 4 6 0 4-4 6 0 4 4 6 0"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
      <path
        d="M4 18c2-3 4-3 6 0s4 3 6 0 4-3 6 0 4 3 6 0"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
        opacity="0.55"
      />
    </svg>
  )
}

function SideEqBars({
  heights,
  isPlaying,
  isSearching = false,
  side,
}: {
  heights: number[]
  isPlaying: boolean
  isSearching?: boolean
  side: 'left' | 'right'
}) {
  const animate = isPlaying || isSearching
  return (
    <div
      className={`absolute top-1/2 hidden -translate-y-1/2 items-end gap-[3px] md:flex ${
        side === 'left' ? 'left-3 lg:left-5' : 'right-3 lg:right-5'
      } ${isSearching ? '' : isPlaying ? 'opacity-80' : 'opacity-30'}`}
      style={
        isSearching
          ? {
              opacity: 'calc(0.4 + var(--led-mid, 0.28) * 0.55)',
              transform:
                'translateY(-50%) scale(calc(0.96 + var(--led-mid, 0.25) * 0.1))',
            }
          : undefined
      }
    >
      {heights.map((h, i) => (
        <span
          key={`${side}-${i}`}
          className={`w-[3px] rounded-full bg-[#00d4ff]/70 shadow-[0_0_10px_rgba(0,212,255,0.35)] ${
            animate
              ? isSearching
                ? 'azuri-lyrics-eq-bar'
                : 'azuri-wave-bar'
              : ''
          }`}
          style={{
            height: h,
            animationDelay: animate ? `${i * 0.11}s` : undefined,
            animationDuration: animate
              ? `${0.85 + (i % 3) * 0.12}s`
              : undefined,
            transform: animate ? undefined : 'scaleY(0.35)',
            transformOrigin: 'bottom',
          }}
        />
      ))}
    </div>
  )
}

function ActiveLinePulseEq({ active }: { active: boolean }) {
  return (
    <span
      className="mt-1.5 flex h-5 w-3.5 shrink-0 items-end justify-center gap-[2px] sm:mt-2"
      aria-hidden
    >
      {active
        ? [0.45, 1, 0.65].map((scale, i) => (
            <span
              key={i}
              className="azuri-wave-bar w-[2px] rounded-full bg-[#00d4ff]"
              style={{
                height: `${10 * scale}px`,
                animationDelay: `${i * 0.14}s`,
                animationDuration: `${0.75 + i * 0.08}s`,
                boxShadow: '0 0 8px rgba(0,212,255,0.55)',
              }}
            />
          ))
        : null}
    </span>
  )
}

/** Camada ambiental fullscreen — laterais decorativas, sem interferir na leitura. */
function LyricsAmbientLayer({
  coverUrl,
  isPlaying,
  isSearching = false,
}: {
  coverUrl?: string
  isPlaying: boolean
  isSearching?: boolean
}) {
  const notesAlive = isPlaying || isSearching

  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      aria-hidden="true"
    >
      {/* Aura da capa — intensificada durante a busca */}
      {coverUrl ? (
        <div
          className={`absolute inset-0 scale-125 bg-cover bg-center blur-3xl transition-opacity duration-700 ${
            isSearching
              ? isPlaying
                ? 'opacity-28'
                : 'opacity-20'
              : isPlaying
                ? 'opacity-15'
                : 'opacity-10'
          }`}
          style={{
            backgroundImage: `url(${coverUrl})`,
            ...(isSearching
              ? {
                  filter:
                    'blur(64px) brightness(calc(1.08 + var(--led-kick, 0.15) * 0.22))',
                }
              : undefined),
          }}
        />
      ) : null}

      {/* Gradiente abyssal Azuri */}
      <div
        className="absolute inset-0"
        style={{
          background:
            'linear-gradient(165deg, #091016 0%, #0d1b24 48%, #091016 100%)',
        }}
      />

      {/* Brilho ciano difuso central (baixo contraste) */}
      <div
        className={`absolute top-1/3 left-1/2 h-[55%] w-[70%] -translate-x-1/2 rounded-full bg-[radial-gradient(ellipse_at_center,rgba(0,212,255,0.12),transparent_68%)] blur-2xl transition-opacity duration-700 ${
          isSearching
            ? 'opacity-100'
            : isPlaying
              ? 'opacity-90'
              : 'opacity-45'
        }`}
        style={
          isSearching
            ? {
                opacity:
                  'calc(0.7 + var(--led-kick, 0.2) * 0.35)',
                transform:
                  'translateX(-50%) scale(calc(1 + var(--led-kick, 0.15) * 0.06))',
              }
            : undefined
        }
      />

      {/* Vinheta nas bordas */}
      <div
        className="absolute inset-0"
        style={{
          background:
            'radial-gradient(ellipse at center, transparent 42%, rgba(5,10,16,0.72) 100%)',
        }}
      />

      {/* Símbolos musicais flutuantes — só laterais; durante busca seguem --led-mid */}
      {LYRICS_SIDE_NOTES.map((note, index) => (
        <span
          key={`${note.symbol}-${index}`}
          className={`absolute select-none font-serif ${note.className}`}
          style={
            isSearching
              ? {
                  opacity: 'calc(0.42 + var(--led-mid, 0.25) * 0.58)',
                  transform:
                    'scale(calc(0.94 + var(--led-mid, 0.25) * 0.14))',
                }
              : undefined
          }
        >
          <span
            className={`inline-block transition-opacity duration-500 ${
              notesAlive
                ? note.variant === 'a'
                  ? 'azuri-note-float-a'
                  : 'azuri-note-float-b'
                : 'opacity-40'
            }`}
            style={{
              animationDelay: note.delay,
              animationDuration: notesAlive
                ? note.variant === 'a'
                  ? '5.8s'
                  : '6.6s'
                : undefined,
            }}
          >
            {note.symbol}
          </span>
        </span>
      ))}

      {/* Ondas sonoras SVG finas nas laterais */}
      <SoundWaveGlyph
        className={`absolute top-[30%] left-[3%] h-7 w-9 text-[#00d4ff]/20 transition-opacity duration-500 md:left-[4%] ${
          notesAlive ? 'azuri-wave-pulse' : 'opacity-30'
        }`}
        style={
          isSearching
            ? {
                opacity: 'calc(0.35 + var(--led-mid, 0.25) * 0.55)',
              }
            : notesAlive
              ? { opacity: 1 }
              : undefined
        }
      />
      <SoundWaveGlyph
        className={`absolute right-[3%] bottom-[32%] h-7 w-9 text-[#00d4ff]/18 transition-opacity duration-500 md:right-[4%] ${
          notesAlive ? 'azuri-wave-pulse' : 'opacity-25'
        }`}
        style={
          isSearching
            ? {
                opacity: 'calc(0.3 + var(--led-mid, 0.25) * 0.5)',
              }
            : notesAlive
              ? { opacity: 1 }
              : undefined
        }
      />

      {/* Barras equalizador — assinatura Azuri */}
      <SideEqBars
        heights={SIDE_EQ_LEFT}
        isPlaying={isPlaying}
        isSearching={isSearching}
        side="left"
      />
      <SideEqBars
        heights={SIDE_EQ_RIGHT}
        isPlaying={isPlaying}
        isSearching={isSearching}
        side="right"
      />
    </div>
  )
}

/** Loader reativo — equalizador + sonar + skeleton de versos (modal e Clipe + Letra). */
function LyricsSearchLoader() {
  return (
    <div
      className="relative mx-auto flex min-h-[52vh] w-full max-w-3xl flex-col items-center justify-center px-2"
      role="status"
      aria-live="polite"
      aria-label="A procurar letra"
    >
      {/* Skeleton de versos sincronizados ao fundo */}
      <div
        className="pointer-events-none absolute inset-x-0 top-1/2 flex -translate-y-1/2 flex-col items-center gap-4 opacity-90 sm:gap-5"
        aria-hidden
        style={{
          maskImage:
            'linear-gradient(to bottom, transparent 0%, black 18%, black 82%, transparent 100%)',
          WebkitMaskImage:
            'linear-gradient(to bottom, transparent 0%, black 18%, black 82%, transparent 100%)',
        }}
      >
        {LYRICS_SEARCH_SKELETON.map((line, index) => (
          <div
            key={index}
            className={`flex items-center gap-2.5 sm:gap-3 ${line.w}`}
          >
            {line.active ? (
              <span
                className="mt-0.5 flex h-5 w-3.5 shrink-0 items-end justify-center gap-[2px]"
                aria-hidden
              >
                {[0.45, 1, 0.65].map((scale, i) => (
                  <span
                    key={i}
                    className="azuri-lyrics-eq-bar w-[2px] rounded-full bg-[#00d4ff]"
                    style={{
                      height: `${10 * scale}px`,
                      animationDelay: `${i * 0.14}s`,
                      animationDuration: `${0.75 + i * 0.08}s`,
                    }}
                  />
                ))}
              </span>
            ) : (
              <span className="w-3.5 shrink-0" aria-hidden />
            )}
            <div
              className={`${line.h} flex-1 rounded-full ${
                line.active
                  ? 'bg-cyan-400/20 shadow-[0_0_24px_rgba(0,212,255,0.25)]'
                  : 'bg-white/[0.07]'
              }`}
              style={
                line.active
                  ? {
                      opacity:
                        'calc(0.75 + var(--led-mid, 0.25) * 0.35)',
                    }
                  : {
                      opacity:
                        'calc(0.35 + var(--led-high, 0.15) * 0.25)',
                    }
              }
            />
          </div>
        ))}
      </div>

      {/* Indicador central — equalizador + sonar Azuri AI */}
      <div className="relative z-10 flex flex-col items-center">
        <div
          className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
          aria-hidden
        >
          <div className="azuri-sonar-ring absolute left-1/2 top-1/2 h-36 w-36 -translate-x-1/2 -translate-y-1/2 rounded-full border border-cyan-400/25 sm:h-40 sm:w-40" />
          <div className="azuri-sonar-ring-delay absolute left-1/2 top-1/2 h-52 w-52 -translate-x-1/2 -translate-y-1/2 rounded-full border border-cyan-400/25 sm:h-56 sm:w-56" />
          <div
            className="azuri-aura-breath absolute left-1/2 top-1/2 h-64 w-64 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#00d4ff]/10 blur-2xl sm:h-72 sm:w-72"
            style={{
              opacity:
                'calc(0.35 + var(--led-kick, 0.2) * 0.45)',
            }}
          />
        </div>

        <div
          className="relative flex h-14 items-end justify-center gap-1.5 sm:h-16 sm:gap-2"
          aria-hidden
        >
          {LYRICS_SEARCH_EQ_BARS.map((bar, i) => (
            <span
              key={i}
              className={`azuri-lyrics-eq-bar w-1.5 rounded-full bg-[#00d4ff] sm:w-2 ${bar.h}`}
              style={{
                animationDelay: bar.delay,
                animationDuration: bar.duration,
              }}
            />
          ))}
        </div>

        <div className="relative z-10 mt-7 inline-flex items-center gap-2 rounded-full border border-cyan-400/30 bg-[#07131c]/80 px-4 py-1.5 shadow-[0_0_24px_rgba(0,212,255,0.12)] backdrop-blur-md">
          <SpinningDisc
            className="size-3.5 shrink-0"
            style={{
              opacity: 'calc(0.7 + var(--led-high, 0.2) * 0.3)',
              filter:
                'drop-shadow(0 0 6px rgba(0, 212, 255, calc(0.35 + var(--led-mid, 0.25) * 0.45)))',
            }}
          />
          <span className="azuri-lyrics-shimmer text-sm font-medium tracking-wide">
            A procurar letra...
          </span>
        </div>
      </div>
    </div>
  )
}

/** Antecipação perceptiva mínima — destaque ciano no ataque da sílaba. */
const LYRICS_PERCEPTUAL_LEAD_SEC = 0.12

/** Busca binária — O(log n) para destacar o verso ativo. */
function findActiveLineIndex(lines: LyricLine[], currentTime: number): number {
  if (lines.length === 0) return -1
  let lo = 0
  let hi = lines.length - 1
  let active = 0

  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].time <= currentTime) {
      active = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  return active
}

/** <audio> nativo realmente em reprodução (não o stub parado do fallback YouTube). */
function isActiveNativeAudio(
  audio: HTMLAudioElement | null,
): audio is HTMLAudioElement {
  return Boolean(
    audio &&
      !audio.paused &&
      !audio.muted &&
      audio.readyState >= 2 &&
      Number.isFinite(audio.currentTime),
  )
}

type StoreClockSample = {
  baseTime: number
  basePerf: number
  duration: number
  isPlaying: boolean
  /** No Clipe + Letra o tempo vem do vídeo (store), não do <audio> silenciado. */
  preferStoreClock: boolean
}

/**
 * Relógio híbrido:
 * 1) <audio> nativo tocando
 * 2) iframe youtube-embed em PLAYING → getCurrentTime() ao vivo
 * 3) Clipe / store (progress × duration) com interpolação performance.now()
 */
function readHybridClock(store: StoreClockSample): {
  currentTime: number
  duration: number
} {
  const audio = getPlayerAudioElement()

  const audioDuration =
    audio && Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : 0
  const duration =
    store.duration > 0
      ? store.duration
      : audioDuration > 0
        ? audioDuration
        : 0

  // 1) <audio> real (stream local) — não no Clipe + Letra (áudio silenciado)
  if (!store.preferStoreClock && isActiveNativeAudio(audio)) {
    return {
      currentTime: audio.currentTime,
      duration: audioDuration || duration,
    }
  }

  // 2) youtube-embed PLAYING: lê getCurrentTime() a cada ciclo (também no Clipe + Letra)
  if (
    isYoutubeEmbedPlaying() ||
    getYoutubeEmbedPlayerState() === YT_STATE.PLAYING
  ) {
    const yt = getYoutubeEmbedProgress()
    if (yt.currentTime > 0 || yt.duration > 0) {
      return {
        currentTime: yt.currentTime,
        duration: yt.duration > 0 ? yt.duration : duration,
      }
    }
  }

  // 3) Clipe (ReactPlayer) / store + interpolação
  let currentTime = store.baseTime
  if (store.isPlaying) {
    currentTime += (performance.now() - store.basePerf) / 1000
  }

  if (duration > 0) {
    currentTime = Math.min(Math.max(0, currentTime), duration)
  } else {
    currentTime = Math.max(0, currentTime)
  }

  return { currentTime, duration }
}

/** Compat: leituras pontuais a partir do estado Zustand (progress 0–1). */
function readAudioClock(
  storeProgress: number,
  storeDuration: number,
  playing = false,
  preferStoreClock = false,
): { currentTime: number; duration: number } {
  const baseTime =
    storeDuration > 0 && Number.isFinite(storeProgress)
      ? storeProgress * storeDuration
      : 0
  return readHybridClock({
    baseTime,
    basePerf: performance.now(),
    duration: storeDuration,
    isPlaying: playing,
    preferStoreClock,
  })
}

type LyricsViewProps = {
  /** Painel embutido no Modo Vídeo (Clipe + Letra) — sem overlay fullscreen. */
  embedded?: boolean
}

export function LyricsView({ embedded = false }: LyricsViewProps) {
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const progress = usePlayerStore((s) => s.progress)
  const duration = usePlayerStore((s) => s.duration)
  const isPlaying = usePlayerStore((s) => s.isPlaying)
  const seekTo = usePlayerStore((s) => s.seekTo)
  const closeLyrics = usePlayerStore((s) => s.closeLyrics)
  const setVideoMode = usePlayerStore((s) => s.setVideoMode)
  const setVideoDisplayMode = usePlayerStore((s) => s.setVideoDisplayMode)
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)

  const [lyrics, setLyrics] = useState<LyricsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showPaste, setShowPaste] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [tapSyncActive, setTapSyncActive] = useState(false)
  const [tapIndex, setTapIndex] = useState(0)
  const [manualTitle, setManualTitle] = useState('')
  const [manualArtist, setManualArtist] = useState('')
  const [manualSearching, setManualSearching] = useState(false)
  const [manualLoadingId, setManualLoadingId] = useState<string | null>(null)
  const [manualCandidates, setManualCandidates] = useState<
    LyricsSearchCandidate[]
  >([])
  const [manualError, setManualError] = useState<string | null>(null)
  const [activeLineIndex, setActiveLineIndex] = useState(-1)
  const [clockTime, setClockTime] = useState(0)
  const [syncOffset, setSyncOffset] = useState(0)
  const [aiSyncStatus, setAiSyncStatus] = useState<AiSyncUiStatus>('idle')
  const [isAiSyncing, setIsAiSyncing] = useState(false)
  const [backendOffline, setBackendOffline] = useState(false)

  const lineRefs = useRef<(HTMLButtonElement | null)[]>([])
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const lastActiveRef = useRef(-1)
  const isProgrammaticScrollRef = useRef(false)
  const tapIndexRef = useRef(0)
  const tapSyncActiveRef = useRef(false)
  const tappedLinesRef = useRef<LyricLine[]>([])
  const lyricsRef = useRef<LyricsResult | null>(null)
  /** Sempre a lista mais recente — o clock nunca fica preso em closure antiga. */
  const linesRef = useRef<LyricLine[]>([])
  const currentTimeRef = useRef(0)
  const trackIdRef = useRef<string | null>(null)
  /** Faixa ativa para a qual a UI pode aplicar resultados de letra/AI-sync. */
  const activeTrackIdRef = useRef<string | null>(null)
  /** Garante uma busca automática por trackKey (não por currentTime/abas). */
  const lastFetchedKeyRef = useRef<string | null>(null)
  const lastSmartDurationRef = useRef(0)
  const autoAiKeyRef = useRef<string | null>(null)
  const aiSyncInFlightRef = useRef(false)
  const storeClockRef = useRef<StoreClockSample>({
    baseTime: 0,
    basePerf: performance.now(),
    duration: 0,
    isPlaying: false,
    preferStoreClock: false,
  })
  /** Offset automático (LRC / Azuri AI) — sem ajuste manual na UI. */
  const syncOffsetRef = useRef(0)
  /** Controla o loop rAF sem depender de lyrics.isAiSynced (evita kill no meio da faixa). */
  const clockLoopRef = useRef<{
    rafId: number
    running: boolean
    lastUiFrame: number
  }>({ rafId: 0, running: false, lastUiFrame: 0 })
  const isPlayingRef = useRef(isPlaying)
  const [retryNonce, setRetryNonce] = useState(0)
  /** Re-dispara o efeito de AI-Sync quando o anterior ainda estava em voo. */
  const [aiSyncRetryTick, setAiSyncRetryTick] = useState(0)
  const forceRefreshRef = useRef(false)

  isPlayingRef.current = isPlaying

  const coverUrl = currentTrack?.album?.images?.[0]?.url
  const title = currentTrack?.name ?? 'Nenhuma música'
  const artistName =
    currentTrack?.artists?.map((a) => a.name).join(', ') ?? ''
  const localAudioUrl = usePlayerStore((s) => s.localAudioUrl)
  // Chave de disparo: APENAS id + title + artist (nunca duration — evita 233↔234)
  const trackId = currentTrack?.id ?? null
  const trackName = currentTrack?.name ?? ''
  const trackArtistKey = useMemo(
    () => currentTrack?.artists?.map((a) => a.name).join(', ') ?? '',
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentTrack?.id, currentTrack?.name, artistName],
  )
  const trackKey = useMemo(
    () =>
      trackId
        ? buildLyricsTrackKey(trackId, trackName, trackArtistKey)
        : null,
    [trackId, trackName, trackArtistKey],
  )
  /** Duração estável da metadata da faixa (não o clock YouTube que oscila 1s). */
  const stableDurationMs = currentTrack?.duration_ms ?? 0
  const lyricsRequestIdRef = useRef(0)

  function applyManualQueryDefaults(
    trackName: string,
    trackArtist: string,
  ) {
    const query = normalizeTrackQuery(trackName, trackArtist)
    // Título limpo (query.title): CORE//UNBREAKABLE → CORE UNBREAKABLE, sem truncar
    setManualTitle(query.title || query.titleExact || trackName)
    setManualArtist(query.artistExact || query.artist || trackArtist)
  }
  const hasLiveSync = Boolean(lyrics?.synced && lyrics.lines.length > 0)
  const isAiSynced = Boolean(lyrics?.isAiSynced)
  const isExactSync =
    Boolean(lyrics) &&
    !lyrics!.isEstimated &&
    !isAiSynced &&
    (lyrics!.source === 'custom-lrc' ||
      lyrics!.source === 'custom' ||
      Boolean(lyrics!.source?.includes('lrclib-synced')))

  lyricsRef.current = lyrics
  linesRef.current = lyrics?.lines ?? []
  tapIndexRef.current = tapIndex
  tapSyncActiveRef.current = tapSyncActive
  currentTimeRef.current = clockTime
  trackIdRef.current = currentTrack?.id ?? null
  syncOffsetRef.current = syncOffset

  // Offset automático reinicia ao trocar faixa (Azuri AI calibra os timestamps)
  useEffect(() => {
    setSyncOffset(0)
    syncOffsetRef.current = 0
  }, [currentTrack?.id])

  // Só rebases quando o player store muda — NÃO a cada frame do RAF
  useEffect(() => {
    storeClockRef.current = {
      baseTime:
        duration > 0 && Number.isFinite(progress) ? progress * duration : 0,
      basePerf: performance.now(),
      duration: duration > 0 ? duration : 0,
      isPlaying,
      // Clipe + Letra (embedded) ou modo vídeo: tempo do clipe via store
      preferStoreClock: embedded || isVideoMode,
    }
  }, [progress, duration, isPlaying, currentTrack?.id, embedded, isVideoMode])

  useEffect(() => {
    // Troca de faixa: libera flag local. NÃO aborta fetch/AI-Sync em voo —
    // inFlightRequests / inFlightAiSync completam e o requestId descarta setState.
    aiSyncInFlightRef.current = false

    if (!currentTrack || !trackKey) {
      lyricsRequestIdRef.current += 1
      activeTrackIdRef.current = null
      lastFetchedKeyRef.current = null
      setLyrics(null)
      setError(null)
      setLoading(false)
      setShowPaste(false)
      setTapSyncActive(false)
      setTapIndex(0)
      setActiveLineIndex(-1)
      setClockTime(0)
      setManualTitle('')
      setManualArtist('')
      setManualCandidates([])
      setManualError(null)
      setManualSearching(false)
      setManualLoadingId(null)
      setAiSyncStatus('idle')
      setIsAiSyncing(false)
      setBackendOffline(false)
      tappedLinesRef.current = []
      lastSmartDurationRef.current = 0
      return
    }

    const targetTrackId = currentTrack.id
    const targetTrackKey = trackKey
    const targetTrackName = currentTrack.name
    const targetArtistName =
      currentTrack.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
      currentTrack.artists?.[0]?.name ||
      ''
    const targetAlbumName = currentTrack.album?.name
    // Metadata estável — NÃO usar usePlayerStore.duration (oscila 233↔234)
    const targetDurationMs =
      stableDurationMs > 0 ? stableDurationMs : currentTrack.duration_ms
    activeTrackIdRef.current = targetTrackId

    setShowPaste(false)
    setPasteText('')
    setTapSyncActive(false)
    setTapIndex(0)
    tappedLinesRef.current = []
    lastActiveRef.current = -1
    lastSmartDurationRef.current = 0
    setAiSyncStatus('idle')
    setIsAiSyncing(false)
    setActiveLineIndex(-1)
    applyManualQueryDefaults(targetTrackName, targetArtistName)
    setManualCandidates([])
    setManualError(null)
    autoAiKeyRef.current = null

    const forceRefresh = forceRefreshRef.current
    if (forceRefresh) {
      forceRefreshRef.current = false
      clearLyricsSession(targetTrackKey)
      lastFetchedKeyRef.current = null
    }

    // Hit de sessão → UI imediata (troca Clipe ↔ Letras sem nova rede)
    if (!forceRefresh) {
      const sessionHit = peekLyricsSession(targetTrackKey)
      if (sessionHit === 'not_found') {
        lastFetchedKeyRef.current = targetTrackKey
        setLyrics(null)
        setError('Letra indisponível para esta faixa')
        setLoading(false)
        return
      }
      if (sessionHit && sessionHit.lines.length > 0) {
        lastFetchedKeyRef.current = targetTrackKey
        setLyrics(sessionHit)
        setError(null)
        setLoading(false)
        if (sessionHit.isAiSynced) setAiSyncStatus('done')
        if (!sessionHit.isAiSynced) {
          const applied = ensureSuggestedOffsetApplied(
            targetTrackId,
            sessionHit.suggestedOffset,
          )
          setSyncOffset(applied)
          syncOffsetRef.current = applied
        }
        return
      }

      // Já concluímos busca desta faixa (id+title+artist) — ignore duration flicker
      if (lastFetchedKeyRef.current === targetTrackKey) {
        setLoading(false)
        return
      }
    }

    const requestId = ++lyricsRequestIdRef.current
    setLyrics(null)
    setError(null)
    setLoading(true)

    async function load() {
      try {
        // Busca paralela (LRCLIB exact + search + /api/lyrics) sem AbortSignal
        // do effect — completa mesmo com remount / duration flicker.
        let result = await fetchLyrics({
          trackId: targetTrackId,
          trackName: targetTrackName,
          artistName: targetArtistName,
          albumName: targetAlbumName,
          durationMs: targetDurationMs,
          trackKey: targetTrackKey,
          forceRefresh,
          videoId: usePlayerStore.getState().youtubeVideoId,
        })

        if (
          requestId !== lyricsRequestIdRef.current ||
          activeTrackIdRef.current !== targetTrackId
        ) {
          return
        }

        const liveDuration = usePlayerStore.getState().duration
        const audioDuration =
          liveDuration > 0
            ? liveDuration
            : targetDurationMs && targetDurationMs > 0
              ? targetDurationMs / 1000
              : 0

        if (result?.isEstimated && audioDuration > 0) {
          result = await recalculateSmartSyncWithAudio(result, audioDuration, {
            audioUrl: usePlayerStore.getState().localAudioUrl,
            audioElement: getPlayerAudioElement(),
          })
          if (
            requestId !== lyricsRequestIdRef.current ||
            activeTrackIdRef.current !== targetTrackId
          ) {
            return
          }
          lastSmartDurationRef.current = audioDuration
        }

        if (
          requestId !== lyricsRequestIdRef.current ||
          activeTrackIdRef.current !== targetTrackId
        ) {
          return
        }

        const hasVerses = Boolean(result && result.lines.length > 0)
        setLyrics(hasVerses ? result : null)
        if (!hasVerses) {
          setError('Letra indisponível para esta faixa')
        } else if (result?.isAiSynced) {
          setAiSyncStatus('done')
        }
        if (hasVerses && result && !result.isAiSynced) {
          const applied = ensureSuggestedOffsetApplied(
            targetTrackId,
            result.suggestedOffset,
          )
          setSyncOffset(applied)
          syncOffsetRef.current = applied
        }
        lastFetchedKeyRef.current = targetTrackKey
      } catch (error) {
        console.warn('[Azuri Lyrics]', 'LyricsView.load', error)
        if (
          requestId !== lyricsRequestIdRef.current ||
          activeTrackIdRef.current !== targetTrackId
        ) {
          return
        }
        setLyrics(null)
        setError('Letra indisponível para esta faixa')
        lastFetchedKeyRef.current = targetTrackKey
      } finally {
        if (requestId === lyricsRequestIdRef.current) {
          setLoading(false)
        }
      }
    }

    void load()

    return () => {
      // Não abortar a cascata — só invalidar setState via requestId na troca de faixa
    }
    // deps: apenas trackKey (id+title+artist) + retry — NUNCA duration
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey, retryNonce])

  function scrollActiveLineIntoView(index: number) {
    if (index < 0) return
    const lineEl = lineRefs.current[index]
    const container = scrollContainerRef.current
    if (!lineEl || !container) return

    isProgrammaticScrollRef.current = true
    lastActiveRef.current = index

    // Preferência: scrollIntoView no verso; fallback no container
    try {
      lineEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    } catch {
      const containerRect = container.getBoundingClientRect()
      const lineRect = lineEl.getBoundingClientRect()
      const nextTop =
        container.scrollTop +
        (lineRect.top - containerRect.top) -
        containerRect.height / 2 +
        lineRect.height / 2
      container.scrollTo({ top: nextTop, behavior: 'smooth' })
    }

    window.setTimeout(() => {
      isProgrammaticScrollRef.current = false
    }, 450)
  }

  /** Tempo efetivo da letra: áudio + offset automático (Azuri AI) + lead perceptivo. */
  function resolveLyricsClockTime(rawTime: number): number {
    return (
      rawTime + syncOffsetRef.current + LYRICS_PERCEPTUAL_LEAD_SEC
    )
  }

  /** Atualiza storeClockRef com o progresso mais recente do player. */
  function refreshStoreClockSample() {
    const state = usePlayerStore.getState()
    storeClockRef.current = {
      baseTime:
        state.duration > 0 && Number.isFinite(state.progress)
          ? state.progress * state.duration
          : storeClockRef.current.baseTime,
      basePerf: performance.now(),
      duration: state.duration > 0 ? state.duration : storeClockRef.current.duration,
      isPlaying: state.isPlaying,
      preferStoreClock: embedded || state.isVideoMode,
    }
  }

  function applyHighlightForLines(lines: LyricLine[], rawTime: number) {
    const lyricTime = resolveLyricsClockTime(rawTime)
    currentTimeRef.current = rawTime
    setClockTime(rawTime)
    if (tapSyncActiveRef.current) {
      setActiveLineIndex(
        Math.min(tapIndexRef.current, Math.max(lines.length - 1, 0)),
      )
      return -1
    }
    if (lines.length === 0 || !lyricsRef.current?.synced) {
      setActiveLineIndex(-1)
      return -1
    }
    const nextActive = findActiveLineIndex(lines, lyricTime)
    setActiveLineIndex(nextActive)
    return nextActive
  }

  /**
   * Reinicia o loop rAF se ele tiver sido encerrado na troca de estado
   * (ex.: plain-instant-proportional → ai-sync no meio da faixa).
   */
  function ensureClockLoopRunning() {
    const loop = clockLoopRef.current
    if (loop.running) return
    if (!isPlayingRef.current && !tapSyncActiveRef.current) return

    loop.running = true
    const tick = (frameTime: number) => {
      if (!clockLoopRef.current.running) return
      const { currentTime: raw } = readHybridClock(storeClockRef.current)
      currentTimeRef.current = raw

      if (frameTime - clockLoopRef.current.lastUiFrame >= 16) {
        clockLoopRef.current.lastUiFrame = frameTime
        applyHighlightForLines(linesRef.current, raw)
      }

      if (isPlayingRef.current || tapSyncActiveRef.current) {
        clockLoopRef.current.rafId = requestAnimationFrame(tick)
      } else {
        clockLoopRef.current.running = false
        clockLoopRef.current.rafId = 0
      }
    }
    clockLoopRef.current.rafId = requestAnimationFrame(tick)
  }

  /** Recalcula destaque + rolagem com o currentTime atual (pós ai-sync). */
  function resyncHighlightToPlayerClock(lines: LyricLine[]) {
    refreshStoreClockSample()
    const { currentTime: raw } = readHybridClock(storeClockRef.current)
    lastActiveRef.current = -1
    const nextActive = applyHighlightForLines(lines, raw)
    // Garante que o rAF continue após a troca de payload (não fica congelado)
    ensureClockLoopRunning()
    if (nextActive >= 0) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          scrollActiveLineIntoView(nextActive)
        })
      })
    }
  }

  // Clock ~60fps via rAF — NÃO depende de isAiSynced/lines (evita kill no ai-sync)
  useEffect(() => {
    const loop = clockLoopRef.current
    if (loop.rafId) cancelAnimationFrame(loop.rafId)
    loop.running = false
    loop.rafId = 0
    loop.lastUiFrame = 0

    const tick = (frameTime: number) => {
      if (!clockLoopRef.current.running) return
      const { currentTime: raw } = readHybridClock(storeClockRef.current)
      currentTimeRef.current = raw

      if (frameTime - clockLoopRef.current.lastUiFrame >= 16) {
        clockLoopRef.current.lastUiFrame = frameTime
        applyHighlightForLines(linesRef.current, raw)
      }

      if (isPlayingRef.current || tapSyncActiveRef.current) {
        clockLoopRef.current.rafId = requestAnimationFrame(tick)
      } else {
        clockLoopRef.current.running = false
        clockLoopRef.current.rafId = 0
      }
    }

    // Tick imediato (pause também atualiza uma vez)
    {
      refreshStoreClockSample()
      const { currentTime: raw } = readHybridClock(storeClockRef.current)
      applyHighlightForLines(linesRef.current, raw)
    }

    if (isPlaying || tapSyncActive) {
      loop.running = true
      loop.rafId = requestAnimationFrame(tick)
    }

    return () => {
      clockLoopRef.current.running = false
      if (clockLoopRef.current.rafId) {
        cancelAnimationFrame(clockLoopRef.current.rafId)
        clockLoopRef.current.rafId = 0
      }
    }
  }, [isPlaying, tapSyncActive, embedded, isVideoMode, syncOffset])

  // Quando o AI-Sync substitui proportional mid-song → reaplica highlight + reinicia rAF
  useEffect(() => {
    const onAiSynced = (event: Event) => {
      const detail = (event as CustomEvent<AiLyricsSyncedDetail>).detail
      if (!detail?.lyrics?.lines?.length) return
      if (detail.trackId !== activeTrackIdRef.current) return

      const merged: LyricsResult = {
        ...detail.lyrics,
        isEstimated: false,
        needsGeminiSync: false,
        isAiSynced: true,
      }
      linesRef.current = merged.lines
      lyricsRef.current = merged
      setLyrics(merged)
      setSyncOffset(0)
      syncOffsetRef.current = 0
      setAiSyncStatus('done')
      setIsAiSyncing(false)
      resyncHighlightToPlayerClock(merged.lines)
    }

    window.addEventListener(AI_LYRICS_SYNCED_EVENT, onAiSynced)
    return () => window.removeEventListener(AI_LYRICS_SYNCED_EVENT, onAiSynced)
  }, [embedded, isVideoMode])

  // Quando o player revela a duração real, recalcula smart sync (sem depender de progress)
  useEffect(() => {
    const targetTrackId = currentTrack?.id ?? null
    const { duration: audioDuration } = readAudioClock(
      usePlayerStore.getState().progress,
      duration,
    )
    if (audioDuration <= 0) return
    if (Math.abs(audioDuration - lastSmartDurationRef.current) < 0.5) return

    let cancelled = false
    lastSmartDurationRef.current = audioDuration

    void (async () => {
      const prev = lyricsRef.current
      if (!prev?.isEstimated || prev.isAiSynced || !prev.plainText) return
      const next = await recalculateSmartSyncWithAudio(prev, audioDuration, {
        audioUrl: localAudioUrl,
        audioElement: getPlayerAudioElement(),
      })
      // Não sobrescrever se o Gemini já alinhou ou a faixa mudou
      if (
        cancelled ||
        activeTrackIdRef.current !== targetTrackId ||
        lyricsRef.current?.isAiSynced
      ) {
        return
      }
      setLyrics(next)
      linesRef.current = next.lines
      resyncHighlightToPlayerClock(next.lines)
    })()

    return () => {
      cancelled = true
    }
  }, [duration, currentTrack?.id, localAudioUrl])

  // Scroll suave para o verso ativo — apenas no container rolável das letras
  useEffect(() => {
    if (!isPlaying && !tapSyncActive) return
    if (activeLineIndex < 0 || activeLineIndex === lastActiveRef.current) return
    scrollActiveLineIntoView(activeLineIndex)
  }, [activeLineIndex, isPlaying, tapSyncActive])

  function resolveTrackDurationSec(): number {
    const { duration: audioDuration } = readAudioClock(
      progress,
      duration,
      isPlaying,
      embedded || isVideoMode,
    )
    if (audioDuration > 0) return audioDuration
    if (duration > 0) return duration
    if ((currentTrack?.duration_ms ?? 0) > 0) {
      return currentTrack!.duration_ms! / 1000
    }
    return 0
  }

  function resolveCurrentAudioSrc(): string | null {
    const audio = getPlayerAudioElement()
    const fromElement = (audio?.currentSrc || audio?.src || '').trim()
    if (fromElement && !/^blob:/i.test(fromElement)) return fromElement

    const fromStore = localAudioUrl?.trim()
    if (fromStore && !/^blob:/i.test(fromStore)) return fromStore

    const trackAny = currentTrack as
      | (typeof currentTrack & {
          streamUrl?: string
          previewUrl?: string
          audioUrl?: string
        })
      | null
    const fromTrack = (
      trackAny?.streamUrl ||
      trackAny?.previewUrl ||
      trackAny?.audioUrl ||
      ''
    ).trim()
    if (fromTrack && !/^blob:/i.test(fromTrack)) return fromTrack

    // Vazio → backend resolve stream por title+artist
    return ''
  }

  /**
   * Fonte que está tocando agora: audioUrl só para stream HTTP no <audio>,
   * videoId para youtube-embed (ou clipe no Modo Vídeo) e a duração real do player.
   */
  function resolveAiSyncContext(): {
    audioUrl: string
    videoId: string | null
    durationSec: number
  } {
    const state = usePlayerStore.getState()
    const clipActive = state.isVideoMode && Boolean(state.currentVideoId)
    const embedActive = Boolean(state.youtubeVideoId) && !state.localAudioUrl
    const audio = getPlayerAudioElement()

    const src = !clipActive && !embedActive ? resolveCurrentAudioSrc() ?? '' : ''
    const audioUrl = /^https?:\/\//i.test(src) ? src : ''
    const videoId = clipActive
      ? state.currentVideoId
      : embedActive
        ? state.youtubeVideoId
        : null

    let liveDuration = 0
    if (embedActive && !clipActive) {
      liveDuration = getYoutubeEmbedProgress().duration
    } else if (audioUrl && audio && Number.isFinite(audio.duration)) {
      liveDuration = audio.duration
    }
    if (!(liveDuration > 0) && state.duration > 0) liveDuration = state.duration

    return {
      audioUrl,
      videoId,
      durationSec: liveDuration > 0 ? liveDuration : resolveTrackDurationSec(),
    }
  }

  /** Dispara AI-Sync em background; atualiza UI + cache v7 ao concluir. */
  async function runAiSync(
    options?: { force?: boolean },
  ): Promise<'done' | 'skipped' | 'failed' | 'mismatch'> {
    if (!currentTrack || !lyrics) return 'skipped'
    if (aiSyncInFlightRef.current) return 'skipped'

    const trackDurationSec = resolveTrackDurationSec()
    const staleAi = isAiSyncCoverageStale(
      lyrics,
      trackDurationSec > 0 ? trackDurationSec : undefined,
    )
    if (!options?.force && lyrics.isAiSynced && !staleAi) return 'skipped'

    const targetTrackId = currentTrack.id
    const plainLines = getPlainLyricLines(lyrics)
    if (plainLines.length === 0) {
      setAiSyncStatus('error')
      return 'failed'
    }

    const syncContext = resolveAiSyncContext()
    aiSyncInFlightRef.current = true
    setIsAiSyncing(true)
    setAiSyncStatus('listening')
    setBackendOffline(false)

    try {
      // Sem AbortSignal do React — timeout 60s interno em lyricsService
      const outcome = await syncLyricsWithGemini(
        currentTrack,
        plainLines,
        syncContext.audioUrl,
        {
          force: options?.force === true || staleAi,
          durationSec:
            syncContext.durationSec > 0 ? syncContext.durationSec : undefined,
          videoId: syncContext.videoId,
        },
      )

      // Faixa mudou: sync gravou cache; UI da faixa nova será coberta pelo efeito
      if (activeTrackIdRef.current !== targetTrackId) return 'done'

      if (outcome.status === 'mismatch') {
        setAiSyncStatus('mismatch')
        setError(
          outcome.reason ||
            'A letra encontrada não corresponde ao áudio desta faixa. Troque ou busque outra versão.',
        )
        return 'mismatch'
      }

      if (outcome.status !== 'ok') {
        setAiSyncStatus('error')
        return 'failed'
      }

      // Atualiza timestamps imediatamente (badge Azuri AI + scroll sync)
      // syncLyricsWithGemini já persistiu azuri_lyrics_v7_* + sessão
      const next = outcome.lyrics
      const mergedLines =
        lyricsRef.current &&
        lyricsRef.current.lines.length === next.lines.length &&
        lyricsRef.current.lines.every(
          (line, i) => line.text === next.lines[i]?.text,
        )
          ? next.lines.map((line, i) => ({
              text: lyricsRef.current!.lines[i]?.text ?? line.text,
              time: line.time,
            }))
          : next.lines

      const merged: LyricsResult = {
        ...next,
        isEstimated: false,
        needsGeminiSync: false,
        isAiSynced: true,
        lines: mergedLines,
      }

      linesRef.current = merged.lines
      lyricsRef.current = merged
      setLyrics(merged)
      // AI já alinhou ao áudio — zera offset fino (syncLyricsWithGemini também persiste 0)
      setSyncOffset(0)
      syncOffsetRef.current = 0
      // Destaca o verso certo no currentTime atual (evita freeze no índice antigo)
      resyncHighlightToPlayerClock(merged.lines)
      setAiSyncStatus('done')
      setError(null)
      return 'done'
    } catch (error) {
      if (activeTrackIdRef.current !== targetTrackId) return 'failed'
      const message =
        error instanceof Error ? error.message : String(error ?? '')
      const offline =
        /failed to fetch|networkerror|load failed|err_connection/i.test(
          message,
        ) || error instanceof TypeError

      if (offline) {
        setBackendOffline(true)
      }
      setAiSyncStatus('error')
      return 'failed'
    } finally {
      aiSyncInFlightRef.current = false
      if (activeTrackIdRef.current === targetTrackId) {
        setIsAiSyncing(false)
      }
    }
  }

  // Upgrade automático: needsGeminiSync / ovh / Genius → AI-Sync em segundo plano
  // Ao concluir, setLyrics aplica timestamps refinados na tela + cache v7
  useEffect(() => {
    if (!currentTrack || loading || !lyrics) return
    const trackDurationSec = resolveTrackDurationSec()
    const wantsAiSync =
      lyrics.needsGeminiSync === true ||
      lyrics.isEstimated === true ||
      shouldUpgradeWithGemini(lyrics, trackDurationSec || undefined)
    if (!wantsAiSync) return
    if (isExactSync && !isAiSyncCoverageStale(lyrics, trackDurationSec || undefined)) {
      return
    }

    const stale = isAiSyncCoverageStale(lyrics, trackDurationSec || undefined)
    const key = `${currentTrack.id}::${lyrics.source ?? ''}::${lyrics.lines.length}::${stale ? 'stale' : 'fresh'}::${Math.round(trackDurationSec || 0)}`
    if (autoAiKeyRef.current === key) return

    console.debug('[Azuri Lyrics]', 'gemini.sync', 'start', {
      source: lyrics.source,
      lines: lyrics.lines.length,
      durationSec: trackDurationSec,
      force: stale,
      needsGeminiSync: Boolean(lyrics.needsGeminiSync ?? lyrics.isEstimated),
    })

    let cancelled = false
    let retryTimer: number | null = null

    void (async () => {
      // Só marca a key se o sync de fato iniciou — senão re-tenta (troca de faixa)
      const status = await runAiSync({ force: stale })
      if (cancelled) return
      if (status === 'skipped') {
        // Outro sync em voo (faixa anterior) — tenta de novo em breve
        retryTimer = window.setTimeout(() => {
          if (cancelled) return
          autoAiKeyRef.current = null
          setAiSyncRetryTick((n) => n + 1)
        }, 1200)
        return
      }
      autoAiKeyRef.current = key
      console.debug('[Azuri Lyrics]', 'gemini.sync', status)
    })()

    return () => {
      cancelled = true
      if (retryTimer != null) window.clearTimeout(retryTimer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentTrack?.id,
    // Metadata estável — não o clock YouTube (233↔234)
    stableDurationMs,
    loading,
    lyrics?.isEstimated,
    lyrics?.needsGeminiSync,
    lyrics?.isAiSynced,
    lyrics?.source,
    lyrics?.lines?.length,
    localAudioUrl,
    aiSyncRetryTick,
  ])

  // YT.Player revelou a duração real: letra só proporcional → novo AI-Sync com ela
  useEffect(() => {
    const onMetadata = (event: Event) => {
      const { videoId } = (event as CustomEvent<YoutubeEmbedMetadataDetail>).detail
      if (videoId !== usePlayerStore.getState().youtubeVideoId) return
      const current = lyricsRef.current
      if (!current || current.isAiSynced || isExactSync) return
      if (!current.isEstimated && !current.needsGeminiSync) return
      autoAiKeyRef.current = null
      setAiSyncRetryTick((n) => n + 1)
    }
    window.addEventListener(YOUTUBE_EMBED_METADATA_EVENT, onMetadata)
    return () => window.removeEventListener(YOUTUBE_EMBED_METADATA_EVENT, onMetadata)
  }, [isExactSync])

  function markTapAtCurrentTime() {
    const current = lyricsRef.current
    if (!current || !tapSyncActiveRef.current) return

    const index = tapIndexRef.current
    if (index >= current.lines.length) return

    const nextLine: LyricLine = {
      time: Number(currentTimeRef.current.toFixed(3)),
      text: current.lines[index].text,
    }

    const updated = [...tappedLinesRef.current]
    updated[index] = nextLine
    tappedLinesRef.current = updated

    const nextIndex = index + 1
    tapIndexRef.current = nextIndex
    setTapIndex(nextIndex)

    if (nextIndex >= current.lines.length) {
      const trackId = trackIdRef.current
      const finalLines = current.lines.map((line, i) => updated[i] ?? line)
      if (trackId) {
        // Converte para LRC e persiste em azuri_custom_lrc_${trackId}
        const saved = saveCustomLrc(trackId, finalLines)
        if (saved) setLyrics(saved)
      }
      tapSyncActiveRef.current = false
      setTapSyncActive(false)
      setTapIndex(0)
      tappedLinesRef.current = []
      lastActiveRef.current = -1
    }
  }

  useEffect(() => {
    if (!tapSyncActive) return

    function onKeyDown(event: KeyboardEvent) {
      if (event.code !== 'Space' && event.key !== ' ') return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable)
      ) {
        return
      }
      event.preventDefault()
      markTapAtCurrentTime()
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [tapSyncActive])

  useEffect(() => {
    function onEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable)
      ) {
        return
      }
      closeLyrics()
    }

    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [closeLyrics])

  function handleLineClick(line: LyricLine) {
    if (tapSyncActive || !hasLiveSync) return
    const audioDuration = resolveTrackDurationSec()
    if (audioDuration <= 0) return
    // LRC time → áudio: compensa offset automático (Azuri AI / LRC)
    const targetTime = Math.max(0, line.time - syncOffsetRef.current)
    seekTo(Math.min(1, Math.max(0, targetTime / audioDuration)))
  }

  function cancelTapSync() {
    tapSyncActiveRef.current = false
    setTapSyncActive(false)
    setTapIndex(0)
    tappedLinesRef.current = []
  }

  function handleSaveCustom() {
    if (!currentTrack) return
    const { duration: audioDuration } = readAudioClock(progress, duration)
    const saved = saveCustomLyrics(
      currentTrack.id,
      pasteText,
      audioDuration > 0 ? audioDuration : undefined,
    )
    const hasVerses = Boolean(saved && saved.lines.length > 0)
    setLyrics(hasVerses ? saved : null)
    setShowPaste(false)
    setError(hasVerses ? null : 'Letra não encontrada')
    lastActiveRef.current = -1
  }

  async function handleManualSearch() {
    const q = `${manualArtist.trim()} ${manualTitle.trim()}`.trim()
    if (!q) {
      setManualError('Indica título e artista para pesquisar.')
      return
    }
    if (!currentTrack) return

    // Limpa not_found em memória + caches; força nova cascata de rede
    if (trackKey) clearLyricsSession(trackKey)
    clearLyricsCache(currentTrack.id, trackKey ?? undefined)
    lastFetchedKeyRef.current = null

    setManualSearching(true)
    setManualError(null)
    setManualCandidates([])
    setError(null)
    setLoading(true)

    const playerDuration = usePlayerStore.getState().duration
    const durationMs =
      playerDuration > 0
        ? Math.round(playerDuration * 1000)
        : currentTrack.duration_ms

    const direct = await fetchLyrics({
      trackId: currentTrack.id,
      trackName: manualTitle.trim() || currentTrack.name,
      artistName:
        manualArtist.trim() ||
        currentTrack.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
        '',
      albumName: currentTrack.album?.name,
      durationMs,
      trackKey: trackKey ?? undefined,
      forceRefresh: true,
      videoId: usePlayerStore.getState().youtubeVideoId,
    })

    if (direct && direct.lines.length > 0) {
      setLyrics(direct)
      setError(null)
      setLoading(false)
      lastFetchedKeyRef.current = trackKey
      if (direct.isAiSynced) setAiSyncStatus('done')
    } else {
      setLyrics(null)
      setLoading(false)
    }

    const candidates = await searchLyricsCandidates(q)
    setManualCandidates(candidates)
    setManualSearching(false)

    if ((!direct || direct.lines.length === 0) && candidates.length === 0) {
      setManualError(
        'Nenhum resultado. Ajusta o nome ou tenta colar a letra manualmente.',
      )
      setError('Letra indisponível para esta faixa')
    }
  }

  async function handleSelectCandidate(candidate: LyricsSearchCandidate) {
    if (!currentTrack) return

    setManualLoadingId(candidate.id)
    setManualError(null)

    const playerDuration = usePlayerStore.getState().duration
    const durationMs =
      playerDuration > 0
        ? Math.round(playerDuration * 1000)
        : currentTrack.duration_ms

    const result = await fetchLyricsFromCandidate({
      trackId: currentTrack.id,
      candidate,
      durationMs,
    })

    setManualLoadingId(null)

    if (!result || result.lines.length === 0) {
      setManualError('Não foi possível carregar esta versão da letra.')
      return
    }

    setLyrics(result)
    setError(null)
    setShowPaste(false)
    lastActiveRef.current = -1
    setAiSyncStatus('idle')
    autoAiKeyRef.current = null
    if (playerDuration > 0) lastSmartDurationRef.current = playerDuration
  }

  function handleRetryLyricsSearch() {
    if (!currentTrack || !trackKey) return
    clearLyricsCache(currentTrack.id, trackKey)
    clearLyricsSession(trackKey)
    lastFetchedKeyRef.current = null
    forceRefreshRef.current = true
    setError(null)
    setLyrics(null)
    setRetryNonce((value) => value + 1)
  }

  function handleSwapLyrics() {
    if (!currentTrack) return

    clearLyricsCache(currentTrack.id, trackKey ?? undefined)
    lastFetchedKeyRef.current = null
    setLyrics(null)
    setError('Escolhe outra versão da letra ou cola o texto correto.')
    setShowPaste(false)
    setPasteText('')
    setTapSyncActive(false)
    setTapIndex(0)
    tappedLinesRef.current = []
    lastActiveRef.current = -1
    setManualCandidates([])
    setManualError(null)
    setAiSyncStatus('idle')
    autoAiKeyRef.current = null
    applyManualQueryDefaults(
      currentTrack.name,
      currentTrack.artists?.map((a) => a.name).join(', ') ?? '',
    )
  }

  const searchUrl = buildExternalLyricsSearchUrl(title, artistName)
  const syncedLines = lyrics?.lines ?? []
  const hasSyncedVerses = syncedLines.length > 0
  // Toolbar só com versos reais; lista vazia = painel de busca (nunca tela preta)
  const showSyncToolbar = Boolean(hasSyncedVerses && !tapSyncActive)
  const showManualFallback =
    Boolean(currentTrack) && !loading && !hasSyncedVerses
  const trackDurationSec = resolveTrackDurationSec()
  const lastSyncedTime = syncedLines[syncedLines.length - 1]?.time ?? 0
  const lyricClockTime = clockTime + syncOffset
  const showInstrumentalOutro =
    !tapSyncActive &&
    hasLiveSync &&
    hasSyncedVerses &&
    activeLineIndex === syncedLines.length - 1 &&
    lyricClockTime >= lastSyncedTime &&
    trackDurationSec > 0 &&
    trackDurationSec - lastSyncedTime > 2.5 &&
    clockTime < trackDurationSec - 0.25

  async function handleOpenVideoClip() {
    closeLyrics()
    if (!isVideoMode) {
      await setVideoMode(true)
    }
    setVideoDisplayMode('split-lyrics')
  }

  return (
    <div
      className={
        embedded
          ? 'relative flex h-full min-h-0 flex-col overflow-hidden bg-[#080B12]/60'
          : 'fixed top-0 right-0 bottom-[calc(7.5rem+env(safe-area-inset-bottom))] left-0 z-40 flex flex-col overflow-hidden bg-[#091016] backdrop-blur-2xl md:left-60 md:bottom-20 md:max-lg:bottom-[calc(5rem+env(safe-area-inset-bottom))] lg:left-64'
      }
    >
      {!embedded && (
        <LyricsAmbientLayer
          coverUrl={coverUrl}
          isPlaying={isPlaying}
          isSearching={loading}
        />
      )}

      {/* Cabeçalho fixo — nunca rola com as letras */}
      <header
        className={`relative z-20 shrink-0 border-b border-cyan-400/10 ${
          embedded
            ? 'bg-[#080B12]/95 px-3 pt-3 pb-2'
            : 'bg-[#0d1b24]/55 px-4 pt-4 pb-3 shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl max-sm:pt-[calc(1rem+env(safe-area-inset-top))] sm:px-8 sm:pt-5 sm:max-lg:pt-[calc(1.25rem+env(safe-area-inset-top))]'
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
          {coverUrl ? (
            <img
              src={coverUrl}
              alt=""
              className="h-11 w-11 shrink-0 rounded-lg object-cover shadow-lg sm:h-12 sm:w-12"
            />
          ) : (
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-white/10 sm:h-12 sm:w-12">
              <Mic2 className="size-5 text-[#94A3B8]" strokeWidth={ICON_STROKE} />
            </div>
          )}

          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-bold text-white sm:text-base">
              {title}
            </h2>
            <p className="truncate text-xs text-gray-400 sm:text-sm">
              {artistName || '—'}
            </p>
          </div>

          {!embedded && (
            <button
              type="button"
              onClick={() => void handleOpenVideoClip()}
              title="Ver clipe com letra"
              aria-label="Ver clipe"
              disabled={!currentTrack}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2.5 py-2 text-cyan-300 transition-all hover:border-cyan-400/60 hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40 sm:px-3"
            >
              <Clapperboard className="size-4" strokeWidth={ICON_STROKE} />
              <span className="hidden text-xs font-semibold sm:inline">
                Ver Clipe
              </span>
            </button>
          )}

          {!embedded && (
            <button
              type="button"
              onClick={closeLyrics}
              title="Fechar letras (Esc)"
              aria-label="Fechar letras"
              className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-white/10 bg-white/10 px-2.5 py-2 text-white transition-all hover:border-cyan-400/50 hover:bg-cyan-500/20 hover:text-cyan-300 sm:px-3.5"
            >
              <ChevronDown className="size-4" strokeWidth={ICON_STROKE} />
              <span className="hidden text-xs font-semibold sm:inline">Fechar</span>
            </button>
          )}
        </div>

        {backendOffline && (
          <p
            role="status"
            className="mt-2 text-[11px] text-amber-200/80"
          >
            Backend offline ({backendHostLabel()}) — verifique VITE_STREAM_API_URL
            / VITE_API_URL e se o servidor está no ar para usar a IA.
          </p>
        )}

        {showSyncToolbar && (
          <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-3 sm:gap-3">
            <div className="min-w-0 flex-1 overflow-hidden">
              {isAiSyncing || aiSyncStatus === 'listening' ? (
                <span
                  title="Ouvindo faixa..."
                  aria-label="Ouvindo faixa..."
                  className="inline-flex max-w-full animate-pulse items-center gap-1.5 truncate rounded-full border border-violet-400/50 bg-gradient-to-r from-cyan-400/20 to-violet-500/25 px-3 py-1 text-[11px] font-semibold text-cyan-100"
                >
                  <SpinningDisc className="size-3.5 shrink-0" />
                  <span className="truncate">Ouvindo faixa...</span>
                </span>
              ) : aiSyncStatus === 'mismatch' ? (
                <span
                  title="Letra ≠ áudio"
                  aria-label="Letra ≠ áudio"
                  className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-amber-400/50 bg-amber-400/10 px-3 py-1 text-[11px] font-semibold text-amber-200"
                >
                  <span className="truncate">Letra ≠ áudio</span>
                </span>
              ) : shouldUpgradeWithGemini(lyrics, trackDurationSec || undefined) &&
                !isAiSynced &&
                aiSyncStatus !== 'done' &&
                aiSyncStatus !== 'error' &&
                !isExactSync ? (
                <span
                  title="Sincronizando com IA..."
                  aria-label="Sincronizando com IA..."
                  className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-violet-400/40 bg-gradient-to-r from-cyan-400/10 to-violet-500/15 px-3 py-1 text-[11px] font-semibold text-cyan-200"
                >
                  <SpinningDisc className="size-3.5 shrink-0" />
                  <span className="truncate">Sincronizando com IA...</span>
                </span>
              ) : (
                <AzuriSyncSeal
                  emphasized={isAiSynced || aiSyncStatus === 'done'}
                />
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={handleSwapLyrics}
                title="Remover esta letra e buscar outra versão"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-[#94A3B8] transition-colors hover:border-cyan-400/40 hover:text-cyan-300 sm:px-3"
              >
                <RefreshCw className="size-3" strokeWidth={ICON_STROKE} />
                <span className="max-[360px]:hidden">Trocar letra</span>
                <span className="min-[360px]:hidden">Trocar</span>
              </button>
            </div>
          </div>
        )}

        {tapSyncActive && lyrics && (
          <div className="no-scrollbar mt-3 flex items-center gap-3 overflow-x-auto border-t border-cyan-400/20 pt-3">
            <p className="shrink-0 text-sm whitespace-nowrap text-[#F8FAFC]">
              Marca o verso{' '}
              <span className="font-bold text-cyan-400">
                {Math.min(tapIndex + 1, lyrics.lines.length)}/
                {lyrics.lines.length}
              </span>
              <span className="text-[#94A3B8]"> · Espaço</span>
            </p>
            <button
              type="button"
              onClick={markTapAtCurrentTime}
              className="shrink-0 rounded-full bg-cyan-400 px-4 py-1.5 text-sm font-bold whitespace-nowrap text-gray-900 transition-transform hover:scale-105"
            >
              Marcar verso atual
            </button>
            <button
              type="button"
              onClick={cancelTapSync}
              className="shrink-0 rounded-full border border-white/15 px-3 py-1.5 text-sm whitespace-nowrap text-[#94A3B8] hover:text-white"
            >
              Cancelar
            </button>
          </div>
        )}
      </header>

      {/* Só esta área rola — máscara suave no topo/base */}
      <div
        ref={scrollContainerRef}
        className="relative z-10 min-h-0 flex-1 overflow-y-auto scroll-smooth px-5 py-20 pb-28 sm:px-12 sm:py-28 sm:pb-28 md:px-20"
        style={{
          maskImage:
            'linear-gradient(to bottom, transparent 0%, black 14%, black 86%, transparent 100%)',
          WebkitMaskImage:
            'linear-gradient(to bottom, transparent 0%, black 14%, black 86%, transparent 100%)',
        }}
      >
        {!currentTrack && (
          <p className="text-center text-lg text-[#94A3B8]">
            Reproduza uma faixa para ver a letra.
          </p>
        )}

        {currentTrack && loading && <LyricsSearchLoader />}

        {currentTrack && !loading && hasSyncedVerses && (
          <div className="mx-auto max-w-3xl space-y-5 pb-4 sm:space-y-6">
            {syncedLines.map((line, index) => {
              const isLastLine = index === syncedLines.length - 1
              const isActive = index === activeLineIndex && !tapSyncActive
              const isPendingTap = tapSyncActive && index === tapIndex
              const isTapped = tapSyncActive && index < tapIndex
              const softLast =
                Boolean(showInstrumentalOutro && isLastLine && isActive)

              const className =
                isActive || isPendingTap
                  ? softLast
                    ? 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-[#00d4ff]/80 opacity-90 transition-colors duration-300 sm:text-2xl md:text-3xl'
                    : 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-[#00d4ff] opacity-100 drop-shadow-[0_0_16px_rgba(34,211,238,0.45)] transition-colors duration-100 sm:text-2xl md:text-3xl'
                  : isTapped
                    ? 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-white/50 transition-colors duration-100 sm:text-2xl md:text-3xl'
                    : 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-white/30 transition-colors duration-100 hover:text-white/70 sm:text-2xl md:text-3xl'

              return (
                <div
                  key={`${line.text}-${index}`}
                  className="relative flex flex-col items-stretch"
                >
                  <div className="flex items-start gap-2.5 sm:gap-3">
                    <ActiveLinePulseEq active={isActive && !softLast} />
                    <button
                      type="button"
                      ref={(el) => {
                        lineRefs.current[index] = el
                      }}
                      onClick={() =>
                        tapSyncActive
                          ? markTapAtCurrentTime()
                          : handleLineClick(line)
                      }
                      className={className}
                    >
                      {line.text}
                    </button>
                  </div>
                  {showInstrumentalOutro && isLastLine && (
                    <div
                      role="status"
                      aria-label="Trecho instrumental"
                      className="mt-5 inline-flex w-fit items-center gap-2 self-start rounded-full border border-white/10 bg-white/5 px-3.5 py-1.5 text-[11px] font-medium tracking-wide text-[#94A3B8] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl"
                    >
                      <span aria-hidden className="text-[#00d4ff]/80">
                        ♪
                      </span>
                      Instrumental
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {showManualFallback && (
          <div className="mx-auto flex w-full max-w-lg flex-col items-center gap-5 px-2 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full border border-white/10 bg-white/5 backdrop-blur-xl">
              <Mic2
                className="size-7 text-[#94A3B8]"
                strokeWidth={ICON_STROKE}
              />
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 px-5 py-4 shadow-[0_0_40px_rgba(34,211,238,0.08)] backdrop-blur-xl">
              <h3 className="mb-2 text-xl font-bold text-[#F8FAFC]">
                Letra indisponível para esta faixa
              </h3>
              <p className="text-sm text-[#94A3B8]">
                {error && error !== 'Letra indisponível para esta faixa'
                  ? error
                  : 'Não encontrámos a letra automaticamente. Podes tentar de novo ou ajustar o título/artista.'}
              </p>
              <button
                type="button"
                onClick={handleRetryLyricsSearch}
                className="mt-4 inline-flex items-center justify-center gap-2 rounded-full border border-cyan-400/40 bg-cyan-400/10 px-4 py-2 text-sm font-semibold text-cyan-300 transition-colors hover:border-cyan-400/70 hover:bg-cyan-400/20"
              >
                <RefreshCw className="size-4" strokeWidth={ICON_STROKE} />
                Tentar novamente
              </button>
            </div>

            <div className="w-full rounded-2xl border border-white/10 bg-white/5 p-4 text-left shadow-[0_0_40px_rgba(34,211,238,0.08)] backdrop-blur-xl sm:p-5">
              <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-cyan-300/80">
                Buscador Azuri
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-left">
                  <span className="mb-1.5 block text-[11px] font-medium uppercase tracking-wider text-[#94A3B8]">
                    Título
                  </span>
                  <input
                    type="text"
                    value={manualTitle}
                    onChange={(e) => setManualTitle(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-2.5 text-sm text-white outline-none placeholder:text-gray-600 focus:border-cyan-400/50"
                    placeholder="Nome da faixa"
                  />
                </label>
                <label className="block text-left">
                  <span className="mb-1.5 block text-[11px] font-medium uppercase tracking-wider text-[#94A3B8]">
                    Artista
                  </span>
                  <input
                    type="text"
                    value={manualArtist}
                    onChange={(e) => setManualArtist(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-2.5 text-sm text-white outline-none placeholder:text-gray-600 focus:border-cyan-400/50"
                    placeholder="Artista principal"
                  />
                </label>
              </div>
              <button
                type="button"
                onClick={() => void handleManualSearch()}
                disabled={manualSearching}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-full bg-cyan-400 px-5 py-2.5 text-sm font-bold text-[#080B12] transition-all hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Search className="size-4" strokeWidth={ICON_STROKE} />
                {manualSearching ? 'A buscar…' : 'Buscar no Azuri'}
              </button>

              {manualError && (
                <p className="mt-3 text-sm text-amber-300/90">{manualError}</p>
              )}

              {manualCandidates.length > 0 && (
                <ul className="mt-4 max-h-64 space-y-2 overflow-y-auto pr-1">
                  {manualCandidates.map((candidate) => {
                    const loadingThis = manualLoadingId === candidate.id
                    return (
                      <li key={`${candidate.source}-${candidate.id}`}>
                        <button
                          type="button"
                          onClick={() => void handleSelectCandidate(candidate)}
                          disabled={manualLoadingId != null}
                          className="flex w-full items-start justify-between gap-3 rounded-xl border border-white/10 bg-black/30 px-3 py-3 text-left transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/5 disabled:opacity-60"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-white">
                              {candidate.title}
                            </p>
                            <p className="truncate text-xs text-[#94A3B8]">
                              {candidate.artist}
                            </p>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              <span className="rounded-full border border-white/10 px-2 py-0.5 text-[10px] uppercase tracking-wide text-gray-400">
                                {candidate.source === 'genius'
                                  ? 'Genius'
                                  : 'LRCLIB'}
                              </span>
                              {candidate.hasSynced && (
                                <span className="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-cyan-300">
                                  Sincronizada
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="shrink-0 text-xs font-medium text-cyan-300">
                            {loadingThis ? '…' : 'Usar'}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            {!showPaste ? (
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setShowPaste(true)}
                  className="rounded-full border border-white/15 px-5 py-2.5 text-sm font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-cyan-400"
                >
                  Colar letra manualmente
                </button>
                <a
                  href={searchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-full border border-white/15 px-5 py-2.5 text-sm font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-cyan-400"
                >
                  Pesquisar no Google
                  <ExternalLink
                    className="size-3.5"
                    strokeWidth={ICON_STROKE}
                  />
                </a>
              </div>
            ) : (
              <div className="w-full space-y-3 text-left">
                <label className="block text-xs font-medium uppercase tracking-wider text-[#94A3B8]">
                  Cola a letra (texto simples ou formato LRC)
                </label>
                <textarea
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  rows={10}
                  placeholder={
                    '[00:12.00] Primeira linha\n[00:16.50] Segunda linha'
                  }
                  className="w-full resize-y rounded-xl border border-white/10 bg-black/40 px-4 py-3 text-sm text-[#F8FAFC] outline-none placeholder:text-[#94A3B8]/60 focus:border-cyan-400/50"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleSaveCustom}
                    disabled={!pasteText.trim()}
                    className="rounded-full bg-cyan-400 px-5 py-2.5 text-sm font-bold text-gray-900 transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
                  >
                    Guardar letra
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPaste(false)}
                    className="rounded-full border border-white/15 px-5 py-2.5 text-sm font-medium text-[#94A3B8] hover:text-white"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
