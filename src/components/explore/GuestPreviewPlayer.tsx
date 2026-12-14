import { Headphones, Loader2, Pause, Play, UserPlus } from 'lucide-react'
import type { ReactNode } from 'react'
import type { GuestPreview } from '../../hooks/useGuestPreview'
import { trackArtistLabel } from '../../services/exploreCatalog'
import { CoverImage } from '../CoverImage'
import { YoutubeEmbedHost } from '../layout/YoutubeEmbedHost'
import type { GuestGateReason } from './GuestConversionModal'
import { PreviewTag, StudioBadge } from './GuestTrackActions'
import { PreviewProgressBar } from './PreviewProgressBar'

type GuestPreviewPlayerProps = {
  preview: GuestPreview
  onSeek: (seconds: number) => void
  onGate: (reason: GuestGateReason) => void
}

export function GuestPreviewPlayer({ preview, onSeek, onGate }: GuestPreviewPlayerProps) {
  const { track, status, isPlaying, currentTime, previewWindow, isLimited } = preview

  // Host do YT.Player sempre montado (mesmo sem faixa) — nunca display:none / unmount.
  if (!track) {
    return <YoutubeEmbedHost />
  }

  const isLoading = status === 'loading'
  const isEnded = status === 'limit'

  let subtitle = (
    <span className="truncate">{trackArtistLabel(track)}</span>
  )
  if (isEnded) {
    subtitle = (
      <span className="truncate font-medium text-[#00E5FF]">Prévia encerrada (0:30)</span>
    )
  } else if (isLoading && currentTime === 0) {
    subtitle = (
      <span className="flex min-w-0 items-center gap-1.5 text-[#00E5FF]">
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" strokeWidth={2} />
        <span className="truncate">Carregando prévia...</span>
      </span>
    )
  } else if (status === 'error') {
    subtitle = (
      <span className="truncate text-rose-300">Prévia indisponível</span>
    )
  }

  const playButton = (
    <button
      type="button"
      onClick={preview.toggle}
      aria-label={isPlaying ? 'Pausar prévia' : 'Tocar prévia'}
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#F8FAFC] text-[#0B0F19] transition-transform hover:scale-105"
    >
      {isLoading ? (
        <Loader2 className="h-5 w-5 animate-spin" strokeWidth={2} />
      ) : isPlaying ? (
        <Pause className="h-4 w-4" fill="currentColor" strokeWidth={0} />
      ) : (
        <Play className="h-4 w-4 translate-x-[1px]" fill="currentColor" strokeWidth={0} />
      )}
    </button>
  )

  const fullTrackButton = (label: ReactNode, className: string) => (
    <button
      type="button"
      onClick={() => onGate('full-track')}
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-[#00E5FF] font-bold text-[#0B0F19] shadow-[0_0_20px_rgba(0,229,255,0.4)] transition-colors hover:bg-cyan-300 ${className}`}
    >
      <Headphones className="h-4 w-4" strokeWidth={2} />
      {label}
    </button>
  )

  return (
    <div
      className="fixed inset-x-0 bottom-0 z-40 border-t border-cyan-400/20 bg-[#111827]/95 pb-[env(safe-area-inset-bottom)] shadow-[0_-10px_40px_rgba(0,0,0,0.5)] backdrop-blur-xl"
      role="region"
      aria-label="Player de prévia (Modo Visitante)"
    >
      {/* Host do YT.Player (fallback youtube-embed) — Explorar não monta o MusicPlayer */}
      <YoutubeEmbedHost />
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/60 to-transparent" />

      <div className="mx-auto grid w-full max-w-7xl gap-2 px-3 py-2.5 sm:px-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)] md:items-center md:gap-6 md:py-3 lg:px-8">
        {/* Faixa */}
        <div className="flex min-w-0 items-center gap-3">
          <CoverImage
            src={track.coverUrl}
            alt=""
            className={`h-11 w-11 shrink-0 rounded-lg md:h-14 md:w-14 ${
              isPlaying ? 'ring-2 ring-cyan-400/70' : 'ring-1 ring-white/10'
            }`}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <p className="truncate text-sm font-semibold text-[#F8FAFC]">{track.title}</p>
              {track.isStudio && (
                <span className="hidden shrink-0 sm:flex">
                  <StudioBadge />
                </span>
              )}
            </div>
            <div className="flex min-w-0 items-center gap-2 text-xs text-[#94A3B8]">
              {subtitle}
              {!track.isGlobal && (
                <button
                  type="button"
                  onClick={() => onGate('follow')}
                  className="hidden shrink-0 items-center gap-1 text-[11px] font-medium text-[#94A3B8] transition-colors hover:text-[#00E5FF] lg:inline-flex"
                >
                  <UserPlus className="h-3 w-3" strokeWidth={2} />
                  Seguir @{track.artistNick}
                </button>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 md:hidden">
            {playButton}
            {fullTrackButton('Completa', 'px-3 py-2 text-xs')}
          </div>
        </div>

        {/* Controles + progresso limitado a 0:30 */}
        <div className="flex min-w-0 items-center gap-3">
          <div className="hidden md:block">{playButton}</div>
          <div className="min-w-0 flex-1">
            <PreviewProgressBar
              currentTime={currentTime}
              previewWindow={previewWindow}
              isLimited={isLimited}
              onSeek={onSeek}
              onLockedClick={() => onGate('seek')}
              disabled={status === 'error'}
            />
          </div>
          {isLimited && (
            <span className="hidden sm:flex">
              <PreviewTag />
            </span>
          )}
        </div>

        {/* CTA */}
        <div className="hidden min-w-0 items-center justify-end gap-2 md:flex">
          {fullTrackButton(
            <>
              Ouvir completa<span className="hidden lg:inline"> (Grátis)</span>
            </>,
            'px-4 py-2.5 text-sm',
          )}
        </div>
      </div>
    </div>
  )
}
