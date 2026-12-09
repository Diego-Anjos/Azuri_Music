export function PreviewTag({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-md border border-cyan-400/30 bg-cyan-400/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-[#00E5FF] ${className}`}
    >
      Prévia 30s
    </span>
  )
}

export function StudioBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md bg-[#00E5FF] px-1.5 py-0.5 text-[9px] font-black uppercase tracking-[0.15em] text-[#0B0F19] shadow-[0_0_12px_rgba(0,229,255,0.55)] ${className}`}
    >
      Studio
    </span>
  )
}

/** Mini equalizador animado da faixa em reprodução. */
export function NowPlayingBars({ className = '' }: { className?: string }) {
  return (
    <span className={`flex h-3.5 items-end gap-0.5 ${className}`} aria-hidden>
      {['h-2', 'h-3.5', 'h-2.5'].map((h, i) => (
        <span
          key={i}
          className={`azuri-boot-eq-bar w-0.5 rounded-full bg-[#00E5FF] ${h}`}
          style={{ animationDelay: `${i * 120}ms`, animationDuration: '0.85s' }}
        />
      ))}
    </span>
  )
}
