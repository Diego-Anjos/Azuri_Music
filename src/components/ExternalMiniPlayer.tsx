import {
  Heart,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  getExistingGraph,
  getOrCreateAnalyser,
  hasAudioUserGesture,
} from '../services/audioEngine'
import {
  isTrackLiked,
  toggleLikedTrack,
} from '../services/libraryStorage'
import { STREAM_API_URL } from '../lib/apiConfig'
import { getPlaybackAudioElement } from '../services/playbackGuard'
import { usePlayerStore } from '../store/usePlayerStore'
import { WaveformProgress } from './WaveformProgress'

const ICON_STROKE = 1.5
const VIDEO_STREAM_BASE = `${STREAM_API_URL}/api/video/stream`
/** Intensidade de repouso do LED ciano quando pausado. */
const REST_GLOW = 0.15

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function impactEnergy(normalized: number): number {
  return Math.pow(clamp01(normalized), 1.35)
}

function averageBins(bins: Uint8Array, start: number, end: number): number {
  const from = Math.max(0, start)
  const to = Math.min(bins.length, end)
  if (to <= from) return 0
  let sum = 0
  for (let i = from; i < to; i += 1) sum += bins[i] ?? 0
  return sum / ((to - from) * 255)
}

function hzToBinIndex(hz: number, sampleRate: number, fftSize: number): number {
  return Math.round((hz * fftSize) / sampleRate)
}

/** Banda de energia 0–1 a partir de bins do Analyser (Hz → índice). */
function bandEnergy(
  bins: Uint8Array,
  sampleRate: number,
  fftSize: number,
  hzLow: number,
  hzHigh: number,
): number {
  const start = Math.max(0, hzToBinIndex(hzLow, sampleRate, fftSize))
  const end = Math.min(
    bins.length,
    Math.max(start + 1, hzToBinIndex(hzHigh, sampleRate, fftSize)),
  )
  return impactEnergy(averageBins(bins, start, end))
}

function binsAreSilent(bins: Uint8Array): boolean {
  let peak = 0
  for (let i = 0; i < bins.length; i += 1) {
    const v = bins[i] ?? 0
    if (v > peak) peak = v
    if (peak > 2) return false
  }
  return true
}

/** Curva rítmica multi-harmônica (fallback CORS / stream externo). */
function syntheticBands(t: number): {
  bass: number
  mid: number
  treble: number
} {
  const kickPulse =
    0.42 +
    0.38 * Math.sin(t * 2.15) +
    0.18 * Math.sin(t * 4.3 + 0.4) +
    0.1 * Math.sin(t * 8.6 + 1.2)
  const vocalFlow =
    0.36 +
    0.34 * Math.sin(t * 2.85 + 1.6) +
    0.16 * Math.sin(t * 5.7 + 2.2) +
    0.08 * Math.sin(t * 11.4 + 0.7)
  const sparkle =
    0.28 +
    0.3 * Math.sin(t * 3.55 + 3.1) +
    0.18 * Math.sin(t * 7.1 + 4.5) +
    0.12 * Math.sin(t * 14.2 + 2.8)
  return {
    bass: impactEnergy(kickPulse),
    mid: impactEnergy(vocalFlow),
    treble: impactEnergy(sparkle),
  }
}

type RhythmBands = { bass: number; mid: number; treble: number }

/**
 * Fundo LED perimetral + aura + ondas acústicas — exclusivo da janela PiP.
 * Não altera NowPlayingCard / Sidebar.
 */
function PipAcousticBackdrop({
  isPlaying,
  children,
}: {
  isPlaying: boolean
  children: ReactNode
}) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const ledRef = useRef<HTMLDivElement | null>(null)
  const auraARef = useRef<HTMLDivElement | null>(null)
  const auraBRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rafRef = useRef(0)
  const smoothRef = useRef<RhythmBands>({
    bass: REST_GLOW,
    mid: REST_GLOW,
    treble: REST_GLOW,
  })
  const rotationRef = useRef(0)
  const isPlayingRef = useRef(isPlaying)

  useEffect(() => {
    isPlayingRef.current = isPlaying
  }, [isPlaying])

  useEffect(() => {
    const root = rootRef.current
    const led = ledRef.current
    const auraA = auraARef.current
    const auraB = auraBRef.current
    const canvas = canvasRef.current
    if (!root || !led || !auraA || !auraB || !canvas) return

    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let alive = true
    let bins: Uint8Array<ArrayBuffer> | null = null
    let analyser: AnalyserNode | null = null

    const ensureAnalyser = () => {
      if (analyser && bins) return
      const audio = getPlaybackAudioElement()
      if (!audio || !hasAudioUserGesture() || !getExistingGraph(audio)) return
      analyser = getOrCreateAnalyser(audio)
      if (analyser) {
        bins = new Uint8Array(analyser.frequencyBinCount)
      }
    }
    ensureAnalyser()

    const resizeCanvas = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const w = root.clientWidth
      const h = root.clientHeight
      canvas.width = Math.max(1, Math.floor(w * dpr))
      canvas.height = Math.max(1, Math.floor(h * dpr))
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resizeCanvas()
    const ro = new ResizeObserver(resizeCanvas)
    ro.observe(root)

    const stop = () => {
      alive = false
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = 0
      }
    }

    const onPageHide = () => stop()
    window.addEventListener('pagehide', onPageHide)

    const tick = (now: number) => {
      if (!alive) return

      const playing = isPlayingRef.current
      let bass = 0
      let mid = 0
      let treble = 0
      let usedAnalyser = false

      if (playing) ensureAnalyser()

      if (playing && analyser && bins) {
        try {
          analyser.getByteFrequencyData(bins)
          if (!binsAreSilent(bins)) {
            const sr = analyser.context.sampleRate
            const fft = analyser.fftSize
            bass = bandEnergy(bins, sr, fft, 20, 120)
            mid = bandEnergy(bins, sr, fft, 120, 2000)
            treble = bandEnergy(bins, sr, fft, 2000, 16000)
            usedAnalyser = true
          }
        } catch {
          usedAnalyser = false
        }
      }

      if (playing && !usedAnalyser) {
        const audioEl = getPlaybackAudioElement()
        const t =
          audioEl && Number.isFinite(audioEl.currentTime)
            ? audioEl.currentTime
            : now / 1000
        const syn = syntheticBands(t)
        bass = syn.bass
        mid = syn.mid
        treble = syn.treble
      }

      const target: RhythmBands = playing
        ? { bass, mid, treble }
        : { bass: REST_GLOW, mid: REST_GLOW, treble: REST_GLOW }

      const smooth = smoothRef.current
      const lerp = playing ? 0.28 : 0.08
      smooth.bass += (target.bass - smooth.bass) * lerp
      smooth.mid += (target.mid - smooth.mid) * lerp
      smooth.treble += (target.treble - smooth.treble) * lerp

      const b = clamp01(smooth.bass)
      const m = clamp01(smooth.mid)
      const h = clamp01(smooth.treble)
      const pulse = b * 0.55 + m * 0.3 + h * 0.15

      // Rotação da fita LED — acelera com graves
      rotationRef.current =
        (rotationRef.current + 0.35 + b * 2.8 + (playing ? 0.15 : 0)) % 360
      const rot = rotationRef.current
      const glowPx = 12 + b * 22 // 12 → 34
      const edgeThickness = 1.5 + b * 2.5 + h * 0.8

      led.style.setProperty('--pip-led-rot', `${rot.toFixed(2)}deg`)
      led.style.setProperty('--pip-led-glow', `${glowPx.toFixed(1)}px`)
      led.style.setProperty('--pip-led-thick', `${edgeThickness.toFixed(2)}px`)
      led.style.setProperty('--pip-led-alpha', (0.35 + pulse * 0.65).toFixed(3))
      led.style.setProperty('--pip-led-spark', (0.2 + h * 0.8).toFixed(3))

      // Aura ambiental atrás da capa
      const auraScale = 1 + b * 0.55 + m * 0.12
      const auraOpacity = (playing ? 0.35 : REST_GLOW) + b * 0.55
      auraA.style.transform = `translate(-30%, -20%) scale(${auraScale.toFixed(3)})`
      auraA.style.opacity = clamp01(auraOpacity).toFixed(3)
      auraB.style.transform = `translate(25%, 30%) scale(${(auraScale * 0.92).toFixed(3)})`
      auraB.style.opacity = clamp01(auraOpacity * 0.85 + h * 0.15).toFixed(3)

      // Canvas: ondas espelhadas + halo espectral
      const w = root.clientWidth
      const ch = root.clientHeight
      ctx.clearRect(0, 0, w, ch)

      const tSec = now / 1000
      const waveAmp = 6 + m * 22 + b * 10
      const waveY = ch * 0.62
      const drawWave = (phase: number, alpha: number, invert: boolean) => {
        ctx.beginPath()
        for (let x = 0; x <= w; x += 3) {
          const nx = x / w
          const y =
            waveY +
            (invert ? -1 : 1) *
              (Math.sin(nx * Math.PI * 2 * (1.4 + m) + tSec * (1.8 + b * 2) + phase) *
                waveAmp +
                Math.sin(nx * Math.PI * 4 + tSec * 2.6 + phase * 1.7) *
                  (waveAmp * 0.35 * (0.4 + h)))
          if (x === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = `rgba(0, 212, 255, ${alpha})`
        ctx.lineWidth = 1.4 + b * 1.2
        ctx.stroke()
      }
      drawWave(0, 0.35 + m * 0.35, false)
      drawWave(Math.PI, 0.22 + h * 0.3, true)

      // Halo circular em volta da capa
      const cover = root.querySelector<HTMLElement>('[data-pip-cover]')
      if (cover) {
        const rootRect = root.getBoundingClientRect()
        const coverRect = cover.getBoundingClientRect()
        const cx = coverRect.left - rootRect.left + coverRect.width / 2
        const cy = coverRect.top - rootRect.top + coverRect.height / 2
        const baseR = Math.min(coverRect.width, coverRect.height) * 0.52
        const r = baseR * (1 + b * 0.12 + m * 0.04)

        ctx.save()
        ctx.beginPath()
        const steps = 64
        for (let i = 0; i <= steps; i += 1) {
          const ang = (i / steps) * Math.PI * 2
          const wobble =
            1 +
            b * 0.08 * Math.sin(ang * 3 + tSec * 4) +
            m * 0.05 * Math.sin(ang * 5 - tSec * 3) +
            h * 0.04 * Math.sin(ang * 9 + tSec * 6)
          const px = cx + Math.cos(ang) * r * wobble
          const py = cy + Math.sin(ang) * r * wobble
          if (i === 0) ctx.moveTo(px, py)
          else ctx.lineTo(px, py)
        }
        ctx.closePath()
        ctx.strokeStyle = `rgba(139, 92, 246, ${0.18 + h * 0.35 + b * 0.2})`
        ctx.lineWidth = 1.2 + h * 1.5
        ctx.shadowColor = `rgba(0, 212, 255, ${0.25 + b * 0.45})`
        ctx.shadowBlur = 8 + b * 16
        ctx.stroke()
        ctx.restore()
      }

      rafRef.current = requestAnimationFrame(tick)
    }

    rafRef.current = requestAnimationFrame(tick)

    return () => {
      stop()
      ro.disconnect()
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [])

  return (
    <div
      ref={rootRef}
      className="relative h-full min-h-[160px] w-full overflow-hidden bg-[#050b12] text-[#F8FAFC]"
    >
      {/* Painel glass — aura/ondas atrás da capa; LED na borda por cima */}
      <div className="relative z-10 flex h-full w-full flex-col bg-[#050b12]/85 backdrop-blur-xl">
        {/* Aura LED ambiental — atrás da capa */}
        <div
          className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
          aria-hidden
        >
          <div
            ref={auraARef}
            className="absolute left-1/2 top-[28%] h-44 w-44 -translate-x-1/2 rounded-full bg-[#00d4ff]/50 blur-3xl will-change-transform"
            style={{ opacity: REST_GLOW }}
          />
          <div
            ref={auraBRef}
            className="absolute left-1/2 top-[36%] h-40 w-40 -translate-x-1/2 rounded-full bg-[#8b5cf6]/45 blur-3xl will-change-transform"
            style={{ opacity: REST_GLOW * 0.85 }}
          />
        </div>

        {/* Ondas acústicas / halo espectral */}
        <canvas
          ref={canvasRef}
          className="pointer-events-none absolute inset-0 z-[1] opacity-45"
          aria-hidden
        />

        <div className="relative z-[2] flex h-full w-full flex-col">
          {children}
        </div>
      </div>

      {/* Fita LED perimetral 360° — acima do conteúdo, sem bloquear cliques */}
      <div
        ref={ledRef}
        className="pointer-events-none absolute inset-0 z-20"
        aria-hidden
        style={{
          padding: 'var(--pip-led-thick, 2px)',
          background: `conic-gradient(from var(--pip-led-rot, 0deg),
            #00d4ff 0deg,
            #2563eb 90deg,
            #8b5cf6 180deg,
            #00d4ff 270deg,
            #2563eb 360deg)`,
          opacity: 'var(--pip-led-alpha, 0.5)',
          WebkitMask:
            'linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)',
          WebkitMaskComposite: 'xor',
          mask: 'linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)',
          maskComposite: 'exclude',
          boxShadow: `
            inset 0 0 var(--pip-led-glow, 16px) rgba(0, 212, 255, calc(0.35 + var(--pip-led-spark, 0.3) * 0.4)),
            0 0 var(--pip-led-glow, 16px) rgba(37, 99, 235, calc(0.2 + var(--pip-led-spark, 0.3) * 0.35)),
            0 0 calc(var(--pip-led-glow, 16px) * 1.35) rgba(139, 92, 246, calc(0.15 + var(--pip-led-spark, 0.3) * 0.3))
          `,
        }}
      />
    </div>
  )
}

/** Origin HTTP real do app (PiP Document usa about:blank → origin inválida). */
function getAppOrigin(): string {
  const fromDataset = document.documentElement.dataset.azuriOrigin
  if (fromDataset && /^https?:\/\//i.test(fromDataset)) return fromDataset
  if (
    typeof window !== 'undefined' &&
    window.location.protocol.startsWith('http')
  ) {
    return window.location.origin
  }
  try {
    const openerOrigin = window.opener?.location?.origin
    if (openerOrigin && /^https?:\/\//i.test(openerOrigin)) return openerOrigin
  } catch {
    // ignore cross-origin
  }
  return 'http://localhost:5173'
}

/** UI do mini-player dentro da janela Document Picture-in-Picture. */
export function ExternalMiniPlayer() {
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const isPlaying = usePlayerStore((s) => s.isPlaying)
  const progress = usePlayerStore((s) => s.progress)
  const duration = usePlayerStore((s) => s.duration)
  const volume = usePlayerStore((s) => s.volume)
  const isMuted = usePlayerStore((s) => s.isMuted)
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)
  const currentVideoId = usePlayerStore((s) => s.currentVideoId)
  const seekRequest = usePlayerStore((s) => s.seekRequest)
  const togglePlay = usePlayerStore((s) => s.togglePlay)
  const seekTo = usePlayerStore((s) => s.seekTo)
  const handleNextTrack = usePlayerStore((s) => s.handleNextTrack)
  const playPrevious = usePlayerStore((s) => s.playPrevious)
  const setProgress = usePlayerStore((s) => s.setProgress)
  const setDuration = usePlayerStore((s) => s.setDuration)
  const clearSeekRequest = usePlayerStore((s) => s.clearSeekRequest)

  const [liked, setLiked] = useState(false)
  const [nativeFailed, setNativeFailed] = useState(false)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const pendingSeekRef = useRef<number | null>(null)
  const handoffProgressRef = useRef(progress)
  const videoReadyRef = useRef(false)

  useEffect(() => {
    setLiked(currentTrack ? isTrackLiked(currentTrack.id) : false)
  }, [currentTrack])

  useEffect(() => {
    handoffProgressRef.current = progress
    pendingSeekRef.current = progress > 0 ? progress : null
    videoReadyRef.current = false
    setNativeFailed(false)
  }, [currentVideoId])

  function applyNativeSeek(fraction: number) {
    const el = videoRef.current
    if (!el || !(el.duration > 0)) return false
    el.currentTime = Math.min(
      el.duration,
      Math.max(0, fraction * el.duration),
    )
    return true
  }

  useEffect(() => {
    if (seekRequest == null) return
    pendingSeekRef.current = seekRequest
    if (videoReadyRef.current && applyNativeSeek(seekRequest)) {
      pendingSeekRef.current = null
      clearSeekRequest()
    }
  }, [seekRequest, clearSeekRequest])

  useEffect(() => {
    const el = videoRef.current
    if (!el || nativeFailed) return
    const n = Number(volume)
    const clamped =
      Number.isFinite(n) ? Math.min(1, Math.max(0, n > 1 && n <= 100 ? n / 100 : n)) : 0.5
    const muted = isMuted || clamped <= 0
    try {
      el.volume = muted ? 0 : clamped
    } catch {
      el.volume = muted ? 0 : 0.5
    }
    el.muted = muted
  }, [volume, isMuted, nativeFailed, currentVideoId])

  useEffect(() => {
    const el = videoRef.current
    if (!el || nativeFailed || !videoReadyRef.current) return
    if (isPlaying) {
      void el.play().catch(() => undefined)
    } else {
      el.pause()
    }
  }, [isPlaying, nativeFailed, currentVideoId])

  const title = currentTrack?.name ?? 'Nenhuma música'
  const artist =
    currentTrack?.artists?.map((a) => a.name).join(', ') ?? '—'
  const coverUrl = currentTrack?.album?.images?.[0]?.url
  const elapsed = duration > 0 ? progress * duration : 0

  function handleToggleLike() {
    if (!currentTrack) return
    setLiked(toggleLikedTrack(currentTrack))
  }

  function handleNativeReady() {
    const el = videoRef.current
    if (!el) return
    videoReadyRef.current = true
    if (el.duration > 0) setDuration(el.duration)

    const target =
      pendingSeekRef.current ??
      (handoffProgressRef.current > 0 ? handoffProgressRef.current : null)

    if (target != null && el.duration > 0) {
      applyNativeSeek(target)
      pendingSeekRef.current = null
      clearSeekRequest()
    }

    if (isPlaying) {
      void el.play().catch(() => undefined)
    } else {
      el.pause()
    }
  }

  if (isVideoMode && currentVideoId) {
    const streamSrc = `${VIDEO_STREAM_BASE}?videoId=${encodeURIComponent(currentVideoId)}`
    const startFraction = pendingSeekRef.current ?? progress
    const startSec =
      duration > 0 ? Math.floor(Math.max(0, startFraction) * duration) : 0
    const embedSrc = `${getAppOrigin()}/video-embed?v=${encodeURIComponent(currentVideoId)}&t=${startSec}`

    return (
      <div className="flex h-full min-h-[180px] w-full flex-col overflow-hidden bg-[#070d14] text-[#F8FAFC]">
        <div className="relative min-h-0 flex-1 bg-black">
          {!nativeFailed ? (
            <video
              key={currentVideoId}
              ref={videoRef}
              src={streamSrc}
              className="absolute inset-0 h-full w-full object-contain"
              playsInline
              autoPlay={isPlaying}
              controls={false}
              onLoadedMetadata={handleNativeReady}
              onDurationChange={() => {
                const el = videoRef.current
                if (el && el.duration > 0) {
                  setDuration(el.duration)
                  const target = pendingSeekRef.current
                  if (target != null && applyNativeSeek(target)) {
                    pendingSeekRef.current = null
                    clearSeekRequest()
                  }
                }
              }}
              onTimeUpdate={() => {
                const el = videoRef.current
                if (!el || !(el.duration > 0)) return
                setProgress(el.currentTime / el.duration)
              }}
              onEnded={() => void handleNextTrack()}
              onError={() => {
                videoReadyRef.current = false
                setNativeFailed(true)
              }}
            />
          ) : (
            <iframe
              key={`embed-${currentVideoId}`}
              title={title}
              src={embedSrc}
              className="absolute inset-0 h-full w-full border-0"
              allow="autoplay; encrypted-media; picture-in-picture"
              referrerPolicy="strict-origin-when-cross-origin"
            />
          )}
        </div>
        <div className="flex items-center gap-2 border-t border-cyan-400/15 bg-[#111827]/95 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-white">{title}</p>
            <p className="truncate text-[10px] text-[#94A3B8]">{artist}</p>
          </div>
          <TransportButtons
            isPlaying={isPlaying}
            onPrev={() => void playPrevious()}
            onToggle={togglePlay}
            onNext={() => void handleNextTrack()}
          />
        </div>
      </div>
    )
  }

  return (
    <PipAcousticBackdrop isPlaying={isPlaying}>
      <div className="relative z-10 flex h-full w-full select-none flex-col items-center gap-2 px-3.5 pb-3.5 pt-2.5">
        {/* Capa ocupa toda a altura livre acima do bloco inferior */}
        <div className="flex min-h-0 w-full flex-1 items-center justify-center">
          {coverUrl ? (
            <img
              data-pip-cover
              src={coverUrl}
              alt=""
              className={`aspect-square h-full max-w-full w-auto rounded-2xl border border-cyan-400/30 object-cover shadow-[0_14px_40px_rgba(34,211,238,0.28)] transition-transform duration-500 ${
                isPlaying ? 'scale-[1.03]' : 'scale-100'
              }`}
            />
          ) : (
            <div
              data-pip-cover
              className={`aspect-square h-full max-w-full w-auto rounded-2xl border border-cyan-400/30 bg-white/10 shadow-[0_14px_40px_rgba(34,211,238,0.28)] transition-transform duration-500 ${
                isPlaying ? 'scale-[1.03]' : 'scale-100'
              }`}
            />
          )}
        </div>

        {/* Título, progresso e controles compactos na base */}
        <div className="flex w-full shrink-0 flex-col items-center gap-2">
          <div className="flex w-full min-w-0 flex-col items-center gap-0.5 text-center">
            <div className="flex max-w-full items-center justify-center gap-2">
              <p className="max-w-full truncate text-base font-bold text-slate-50 drop-shadow-[0_1px_8px_rgba(5,11,18,0.9)]">
                {title}
              </p>
              <button
                type="button"
                onClick={handleToggleLike}
                disabled={!currentTrack}
                aria-label={liked ? 'Remover dos favoritos' : 'Favoritar'}
                className={`shrink-0 rounded-full p-1.5 transition-colors disabled:opacity-40 ${
                  liked
                    ? 'text-cyan-400'
                    : 'text-slate-400 hover:text-slate-50'
                }`}
              >
                <Heart
                  className="size-4"
                  strokeWidth={ICON_STROKE}
                  fill={liked ? 'currentColor' : 'none'}
                />
              </button>
            </div>
            <p className="max-w-full truncate text-xs text-slate-400 drop-shadow-[0_1px_6px_rgba(5,11,18,0.85)]">
              {artist}
            </p>
          </div>

          <div className="w-full space-y-1">
            {currentTrack ? (
              <WaveformProgress
                trackId={currentTrack.id}
                trackName={currentTrack.name}
                durationMs={
                  currentTrack.duration_ms ??
                  (duration > 0 ? duration * 1000 : 0)
                }
                progress={progress}
                onSeek={seekTo}
                barCount={52}
              />
            ) : (
              <div className="h-8 w-full rounded-lg border border-white/[0.05] bg-white/[0.04]" />
            )}
            <div className="flex justify-between text-[11px] tabular-nums text-slate-400">
              <span>{formatTime(elapsed)}</span>
              <span>{formatTime(duration)}</span>
            </div>
          </div>

          <div className="flex items-center justify-center">
            <TransportButtons
              isPlaying={isPlaying}
              onPrev={() => void playPrevious()}
              onToggle={togglePlay}
              onNext={() => void handleNextTrack()}
            />
          </div>
        </div>
      </div>
    </PipAcousticBackdrop>
  )
}

function TransportButtons({
  isPlaying,
  onPrev,
  onToggle,
  onNext,
}: {
  isPlaying: boolean
  onPrev: () => void
  onToggle: () => void
  onNext: () => void
}) {
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={onPrev}
        aria-label="Faixa anterior"
        className="cursor-pointer rounded-full p-1.5 text-[#94A3B8] transition-transform transition-colors hover:text-white active:scale-90"
      >
        <SkipBack className="size-4" strokeWidth={ICON_STROKE} />
      </button>
      <button
        type="button"
        onClick={onToggle}
        aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
        className="flex size-9 items-center justify-center rounded-full bg-cyan-400 text-[#0B0F19] shadow-[0_0_14px_rgba(34,211,238,0.4)] transition-transform hover:scale-105"
      >
        {isPlaying ? (
          <Pause className="size-4" strokeWidth={ICON_STROKE} fill="currentColor" />
        ) : (
          <Play
            className="size-4 translate-x-px"
            strokeWidth={ICON_STROKE}
            fill="currentColor"
          />
        )}
      </button>
      <button
        type="button"
        onClick={onNext}
        aria-label="Próxima faixa"
        className="rounded-full p-1.5 text-[#94A3B8] transition-colors hover:text-white"
      >
        <SkipForward className="size-4" strokeWidth={ICON_STROKE} />
      </button>
    </div>
  )
}
