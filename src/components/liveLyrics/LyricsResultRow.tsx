import { FileText, Loader2, Radio, TextQuote } from 'lucide-react'
import { formatPreviewTime } from '../../hooks/useGuestPreview'
import { trackArtistLabel } from '../../services/exploreCatalog'
import type { LiveLyricsTrack, LyricsAvailability } from '../../services/liveLyricsService'
import { CoverImage } from '../CoverImage'

const BADGE_BASE =
  'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.12em]'

export function LyricsAvailabilityBadge({ availability }: { availability: LyricsAvailability }) {
  switch (availability) {
    case 'synced':
      return (
        <span className={`${BADGE_BASE} border-cyan-400/50 bg-cyan-400/10 text-cyan-300 shadow-[0_0_10px_rgba(34,211,238,0.25)]`}>
          <Radio className="h-3 w-3" strokeWidth={2.25} />
          Sync ao vivo
        </span>
      )
    case 'plain':
      return (
        <span className={`${BADGE_BASE} border-white/15 bg-white/[0.06] text-[#F8FAFC]`}>
          <FileText className="h-3 w-3" strokeWidth={2.25} />
          Letra completa
        </span>
      )
    case 'none':
      return (
        <span className={`${BADGE_BASE} border-white/5 bg-transparent text-[#94A3B8]/70`}>
          <TextQuote className="h-3 w-3" strokeWidth={2.25} />
          Sem letra
        </span>
      )
    case 'checking':
      return (
        <span className={`${BADGE_BASE} border-white/5 bg-white/[0.03] text-[#94A3B8]`}>
          <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2.25} />
          Verificando
        </span>
      )
    case 'unknown':
    default:
      // Sem probe automático no lrclib — badge só após o clique / letra Studio.
      return null
  }
}

type LyricsResultRowProps = {
  track: LiveLyricsTrack
  availability: LyricsAvailability
  isSelected: boolean
  onSelect: () => void
}

export function LyricsResultRow({ track, availability, isSelected, onSelect }: LyricsResultRowProps) {
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={isSelected}
        className={`flex w-full min-w-0 items-center gap-3 rounded-2xl border p-2 pr-3 text-left transition-all sm:p-2.5 ${
          isSelected
            ? 'border-cyan-400/50 bg-cyan-400/[0.07] shadow-[0_0_18px_rgba(34,211,238,0.12)]'
            : 'border-white/5 bg-white/[0.02] hover:border-white/15 hover:bg-white/[0.04]'
        }`}
      >
        <CoverImage src={track.coverUrl} alt="" className="h-12 w-12 shrink-0 rounded-xl sm:h-14 sm:w-14" />
        <div className="min-w-0 flex-1">
          <p
            className={`truncate text-sm font-semibold sm:text-[15px] ${
              isSelected ? 'text-cyan-300' : 'text-[#F8FAFC]'
            }`}
          >
            {track.title}
          </p>
          <p className="mt-0.5 truncate text-xs text-[#94A3B8]">{trackArtistLabel(track)}</p>
          {(availability !== 'unknown' || track.isStudio) && (
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2">
              <LyricsAvailabilityBadge availability={availability} />
              {track.isStudio && (
                <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#94A3B8]">
                  Azuri Studio
                </span>
              )}
            </div>
          )}
        </div>
        <span className="shrink-0 self-start pt-0.5 text-xs tabular-nums text-[#94A3B8]">
          {track.durationSec > 0 ? formatPreviewTime(track.durationSec) : '—'}
        </span>
      </button>
    </li>
  )
}
