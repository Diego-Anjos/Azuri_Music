import { Check } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { usePlayerStore } from '../store/usePlayerStore'

const COMPLETE_HOLD_MS = 400
const EXIT_MS = 320

type Phase = 'hidden' | 'loading' | 'complete' | 'exiting'

export type TrackLoadingRingVariant = 'inline' | 'floating'

type Props = {
  /** inline = barra desktop; floating = acima do Play no mobile */
  variant?: TrackLoadingRingVariant
  className?: string
}

/**
 * Indicador circular de carregamento da faixa.
 * - Desktop (`inline`): entre emoji e claquete na barra inferior.
 * - Mobile (`floating`): flutuando acima do Play/Pause.
 */
export function TrackLoadingRing({
  variant = 'inline',
  className = '',
}: Props) {
  const progress = usePlayerStore((s) => s.trackLoadProgress)
  const isTrackLoading = usePlayerStore((s) => s.isTrackLoading)
  const [phase, setPhase] = useState<Phase>('hidden')
  const [displayProgress, setDisplayProgress] = useState(0)
  const exitTimerRef = useRef<number | null>(null)
  const holdTimerRef = useRef<number | null>(null)
  const gradId = useId().replace(/:/g, '')

  const floating = variant === 'floating'
  const size = floating ? 24 : 26
  const stroke = 2.5
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius

  useEffect(() => {
    return () => {
      if (exitTimerRef.current != null) window.clearTimeout(exitTimerRef.current)
      if (holdTimerRef.current != null) window.clearTimeout(holdTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (isTrackLoading) {
      if (exitTimerRef.current != null) {
        window.clearTimeout(exitTimerRef.current)
        exitTimerRef.current = null
      }
      if (holdTimerRef.current != null) {
        window.clearTimeout(holdTimerRef.current)
        holdTimerRef.current = null
      }
      setPhase('loading')
      setDisplayProgress(Math.max(0, Math.min(100, progress)))
      return
    }

    if (progress >= 100 && (phase === 'loading' || phase === 'complete')) {
      setDisplayProgress(100)
      setPhase('complete')
      if (holdTimerRef.current != null) window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = window.setTimeout(() => {
        setPhase('exiting')
        exitTimerRef.current = window.setTimeout(() => {
          setPhase('hidden')
          setDisplayProgress(0)
          exitTimerRef.current = null
        }, EXIT_MS)
        holdTimerRef.current = null
      }, COMPLETE_HOLD_MS)
      return
    }

    if (!isTrackLoading && phase === 'loading') {
      setPhase('exiting')
      if (exitTimerRef.current != null) window.clearTimeout(exitTimerRef.current)
      exitTimerRef.current = window.setTimeout(() => {
        setPhase('hidden')
        setDisplayProgress(0)
        exitTimerRef.current = null
      }, EXIT_MS)
    }
  }, [isTrackLoading, progress, phase])

  useEffect(() => {
    if (phase !== 'loading') return
    setDisplayProgress((prev) => Math.max(prev, Math.min(100, progress)))
  }, [progress, phase])

  if (phase === 'hidden') return null

  const clamped = Math.max(0, Math.min(100, displayProgress))
  const dashOffset = circumference * (1 - clamped / 100)
  const exiting = phase === 'exiting'
  const showCheck = phase === 'complete' || (phase === 'exiting' && clamped >= 100)

  const exitMotion = exiting
    ? 'pointer-events-none scale-75 opacity-0'
    : 'scale-100 opacity-100'

  const ring = (
    <div
      className={`relative flex items-center justify-center overflow-visible ${
        floating ? 'size-6' : `size-[26px] transition-all duration-300 ease-out ${exitMotion}`
      }`}
      role="progressbar"
      aria-label="Carregando faixa"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      aria-busy={phase === 'loading'}
    >
      <span
        className="pointer-events-none absolute inset-0 rounded-full"
        aria-hidden
        style={{
          boxShadow:
            phase === 'loading' || showCheck
              ? '0 0 10px rgba(34,211,238,0.55), 0 0 4px rgba(34,211,238,0.35)'
              : 'none',
        }}
      />

      {phase === 'loading' && (
        <span
          className="pointer-events-none absolute inset-[-2px] rounded-full bg-cyan-400/15 opacity-50 animate-ping"
          aria-hidden
          style={{ animationDuration: '1.8s' }}
        />
      )}

      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="relative z-[1] -rotate-90 overflow-visible"
        aria-hidden
      >
        <defs>
          <linearGradient
            id={`azuri-track-load-grad-${gradId}`}
            x1="0%"
            y1="0%"
            x2="100%"
            y2="100%"
          >
            <stop offset="0%" stopColor="#06b6d4" />
            <stop offset="100%" stopColor="#22d3ee" />
          </linearGradient>
        </defs>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="transparent"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="transparent"
          stroke={`url(#azuri-track-load-grad-${gradId})`}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          style={{
            transition: 'stroke-dashoffset 180ms ease-out',
          }}
        />
      </svg>

      <span className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center text-cyan-300">
        {showCheck ? (
          <Check
            className="size-3 animate-in fade-in zoom-in-75 duration-200"
            strokeWidth={2.5}
          />
        ) : (
          <span
            className="flex h-3 w-3 items-end justify-center gap-[1.5px]"
            aria-hidden
          >
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className="azuri-track-load-eq w-[2px] rounded-full bg-cyan-400"
                style={{ animationDelay: `${i * 0.14}s` }}
              />
            ))}
          </span>
        )}
      </span>
    </div>
  )

  if (floating) {
    return (
      <div
        className={`flex size-8 items-center justify-center rounded-full border border-cyan-400/30 bg-[#08121c]/90 backdrop-blur-md transition-all duration-300 ease-out ${exitMotion} ${className}`}
      >
        {ring}
      </div>
    )
  }

  return (
    <div
      className={`mx-3 flex shrink-0 -translate-y-2 items-center justify-center self-center overflow-visible ${className}`}
    >
      {ring}
    </div>
  )
}
