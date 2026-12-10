import type { LucideProps } from 'lucide-react'
import { forwardRef, useId } from 'react'

const DEFAULT_CLASS = 'w-4 h-4 shrink-0'

/**
 * CD azul girando. Compatível com a assinatura de `LucideIcon`, então pode ser
 * passado em props `icon` que esperam um ícone do lucide-react.
 */
export const SpinningDisc = forwardRef<SVGSVGElement, Omit<LucideProps, 'ref'>>(
  function SpinningDisc(
    {
      className = DEFAULT_CLASS,
      size,
      color: _color,
      strokeWidth: _strokeWidth,
      absoluteStrokeWidth: _absoluteStrokeWidth,
      nonScalingStroke: _nonScalingStroke,
      ...rest
    },
    ref,
  ) {
    // SVG ids precisam ser seletores válidos dentro de url(#...)
    const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
    const baseId = `azuri-disc-base-${uid}`
    const depthId = `azuri-disc-depth-${uid}`
    const cyanFanId = `azuri-disc-fan-cyan-${uid}`
    const indigoFanId = `azuri-disc-fan-indigo-${uid}`

    return (
      <svg
        ref={ref}
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden
        {...(size != null ? { width: size, height: size } : {})}
        {...rest}
        className={`${className} drop-shadow-[0_0_6px_rgba(34,211,238,0.45)] animate-[spin_2.8s_linear_infinite] motion-reduce:animate-none`}
      >
        <defs>
          <linearGradient id={baseId} x1="3" y1="3" x2="29" y2="29" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#082f49" />
            <stop offset="0.4" stopColor="#0284c7" />
            <stop offset="0.72" stopColor="#06b6d4" />
            <stop offset="1" stopColor="#22d3ee" />
          </linearGradient>
          <radialGradient id={depthId} cx="16" cy="16" r="14.5" gradientUnits="userSpaceOnUse">
            <stop offset="0.3" stopColor="#082f49" stopOpacity="0.35" />
            <stop offset="0.75" stopColor="#082f49" stopOpacity="0" />
            <stop offset="1" stopColor="#082f49" stopOpacity="0.3" />
          </radialGradient>
          <radialGradient id={cyanFanId} cx="16" cy="16" r="14.5" gradientUnits="userSpaceOnUse">
            <stop offset="0.25" stopColor="#a5f3fc" stopOpacity="0" />
            <stop offset="0.7" stopColor="#a5f3fc" stopOpacity="1" />
            <stop offset="1" stopColor="#a5f3fc" stopOpacity="0.7" />
          </radialGradient>
          <radialGradient id={indigoFanId} cx="16" cy="16" r="14.5" gradientUnits="userSpaceOnUse">
            <stop offset="0.25" stopColor="#818cf8" stopOpacity="0" />
            <stop offset="0.7" stopColor="#818cf8" stopOpacity="1" />
            <stop offset="1" stopColor="#818cf8" stopOpacity="0.7" />
          </radialGradient>
        </defs>

        <circle cx="16" cy="16" r="14.5" fill={`url(#${baseId})`} />
        <circle cx="16" cy="16" r="14.5" fill={`url(#${depthId})`} />

        <g fill={`url(#${cyanFanId})`} opacity="0.45">
          <path d="M16 16 L20.96 2.37 A14.5 14.5 0 0 1 27.11 6.68 Z" />
          <path d="M16 16 L11.04 29.63 A14.5 14.5 0 0 1 4.89 25.32 Z" />
        </g>
        <g fill={`url(#${indigoFanId})`} opacity="0.25">
          <path d="M16 16 L27.11 6.68 A14.5 14.5 0 0 1 29.63 11.04 Z" />
          <path d="M16 16 L4.89 25.32 A14.5 14.5 0 0 1 2.37 20.96 Z" />
        </g>

        <g stroke="#a5f3fc" strokeOpacity="0.28" strokeWidth="0.45">
          <circle cx="16" cy="16" r="11.5" />
          <circle cx="16" cy="16" r="9.2" />
          <circle cx="16" cy="16" r="7.0" />
        </g>

        <circle
          cx="16"
          cy="16"
          r="4.8"
          fill="#080d17"
          fillOpacity="0.55"
          stroke="#67e8f9"
          strokeOpacity="0.75"
          strokeWidth="0.85"
        />
        <circle cx="16" cy="16" r="2.1" fill="#080d17" />

        <circle cx="16" cy="16" r="14.5" stroke="#22d3ee" strokeOpacity="0.85" strokeWidth="0.9" />
      </svg>
    )
  },
)
