import { Loader2, Lock, Pause, Play, UserPlus } from 'lucide-react'
import {
  RELEASE_TYPE_LABEL,
  formatPlays,
  trackArtistLabel,
  type ExploreRelease,
  type ExploreTrack,
} from '../../services/exploreCatalog'
import { CoverImage } from '../CoverImage'
import type { GuestGateReason } from './GuestConversionModal'
import { NowPlayingBars, PreviewTag, StudioBadge } from './GuestTrackActions'
import { formatPreviewTime, type TrackPreviewState } from '../../hooks/useGuestPreview'

function PlayGlyph({ state, className }: { state: TrackPreviewState; className: string }) {
  if (state.isCurrent && state.isLoading) {
    return <Loader2 className={`${className} animate-spin`} strokeWidth={2} />
  }
  if (state.isCurrent && state.isPlaying) {
    return <Pause className={className} fill="currentColor" strokeWidth={0} />
  }
  return <Play className={`${className} translate-x-[1px]`} fill="currentColor" strokeWidth={0} />
}

function playLabel(track: ExploreTrack, state: TrackPreviewState): string {
  if (state.isCurrent && state.isPlaying) return `Pausar prévia de ${track.title}`
  return `Ouvir prévia de ${track.title}`
}

function EndedOverlay({ compact = false }: { compact?: boolean }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[#0B0F19]/80 text-center backdrop-blur-[2px]">
      <Lock className={compact ? 'h-3.5 w-3.5 text-[#00E5FF]' : 'h-5 w-5 text-[#00E5FF]'} strokeWidth={2} />
      {!compact && (
        <span className="px-2 text-[11px] font-semibold leading-tight text-[#F8FAFC]">
          Prévia encerrada
          <span className="block text-[#00E5FF]">0:30</span>
        </span>
      )}
    </div>
  )
}

type TrendingTrackRowProps = {
  track: ExploreTrack
  /** Omitido nos resultados de busca (lista sem ranking). */
  rank?: number
  state: TrackPreviewState
  onPlay: () => void
  onGate: (reason: GuestGateReason) => void
}

export function TrendingTrackRow({
  track,
  rank,
  state,
  onPlay,
  onGate,
}: TrendingTrackRowProps) {
  return (
    <li
      className={`group flex min-w-0 items-center gap-3 rounded-2xl border p-2 pr-3 transition-colors sm:gap-4 sm:p-2.5 sm:pr-3.5 ${
        state.isCurrent
          ? 'border-cyan-400/40 bg-cyan-400/[0.06]'
          : 'border-white/5 bg-white/[0.02] hover:border-white/10 hover:bg-white/[0.04]'
      }`}
    >
      {rank != null && (
        <span
          className={`w-5 shrink-0 text-center text-sm font-black tabular-nums sm:w-6 sm:text-base ${
            rank <= 3 ? 'text-[#00E5FF]' : 'text-[#94A3B8]'
          }`}
        >
          {rank}
        </span>
      )}

      <button
        type="button"
        onClick={onPlay}
        aria-label={playLabel(track, state)}
        className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl sm:h-14 sm:w-14"
      >
        <CoverImage src={track.coverUrl} alt="" className="h-full w-full" />
        {state.isCurrent && state.isEnded ? (
          <EndedOverlay compact />
        ) : (
          <span
            className={`absolute inset-0 flex items-center justify-center bg-black/50 text-white transition-opacity ${
              state.isCurrent ? 'opacity-100' : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100'
            }`}
          >
            <PlayGlyph state={state} className="h-5 w-5" />
          </span>
        )}
      </button>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {state.isCurrent && state.isPlaying && !state.isLoading && <NowPlayingBars />}
          <p
            className={`truncate text-sm font-semibold sm:text-[15px] ${
              state.isCurrent ? 'text-[#00E5FF]' : 'text-[#F8FAFC]'
            }`}
          >
            {track.title}
          </p>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-[#94A3B8]">
          <span className="truncate">@{track.artistNick}</span>
          {track.isStudio && (
            <span className="hidden shrink-0 sm:flex">
              <StudioBadge />
            </span>
          )}
          {track.plays > 0 && (
            <span className="hidden shrink-0 sm:inline">· {formatPlays(track.plays)} plays</span>
          )}
        </div>
        {state.isCurrent && state.isEnded && (
          <p className="mt-0.5 text-[11px] font-medium text-[#00E5FF]">
            Prévia encerrada (0:30)
          </p>
        )}
      </div>

      <div className="flex shrink-0 flex-col items-end gap-1 text-right">
        {track.durationSec > 0 && (
          <span className="text-[11px] tabular-nums text-[#94A3B8]" title="Duração original">
            {formatPreviewTime(track.durationSec)}
          </span>
        )}
        <PreviewTag />
      </div>

      <button
        type="button"
        onClick={() => onGate('follow')}
        title={`Seguir @${track.artistNick}`}
        aria-label={`Seguir @${track.artistNick}`}
        className="hidden shrink-0 items-center gap-1 rounded-full border border-white/10 px-2.5 py-1 text-[11px] font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-[#00E5FF] xl:inline-flex"
      >
        <UserPlus className="h-3 w-3" strokeWidth={2} />
        Seguir
      </button>
    </li>
  )
}

type GlobalTrackRowProps = {
  track: ExploreTrack
  state: TrackPreviewState
  onPlay: () => void
}

/** Faixa do catálogo global: duração original + prévia de 30s resolvida ao tocar. */
export function GlobalTrackRow({ track, state, onPlay }: GlobalTrackRowProps) {
  const failed = state.isCurrent && state.isError
  return (
    <li
      className={`group flex min-w-0 items-center gap-3 rounded-2xl border p-2 pr-3 transition-colors sm:gap-4 sm:p-2.5 sm:pr-3.5 ${
        state.isCurrent
          ? 'border-cyan-400/40 bg-cyan-400/[0.06]'
          : 'border-white/5 bg-white/[0.02] hover:border-white/10 hover:bg-white/[0.04]'
      }`}
    >
      <button
        type="button"
        onClick={onPlay}
        aria-label={playLabel(track, state)}
        aria-busy={state.isCurrent && state.isLoading}
        className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl sm:h-14 sm:w-14"
      >
        <CoverImage src={track.coverUrl} alt="" className="h-full w-full" />
        {state.isCurrent && state.isEnded ? (
          <EndedOverlay compact />
        ) : (
          <span
            className={`absolute inset-0 flex items-center justify-center bg-black/50 text-white transition-opacity ${
              state.isCurrent ? 'opacity-100' : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100'
            }`}
          >
            <PlayGlyph state={state} className="h-5 w-5" />
          </span>
        )}
      </button>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {state.isCurrent && state.isPlaying && !state.isLoading && <NowPlayingBars />}
          <p
            className={`truncate text-sm font-semibold sm:text-[15px] ${
              state.isCurrent ? 'text-[#00E5FF]' : 'text-[#F8FAFC]'
            }`}
          >
            {track.title}
          </p>
        </div>
        <p className="mt-0.5 truncate text-xs text-[#94A3B8]">{trackArtistLabel(track)}</p>
        {failed ? (
          <p className="mt-0.5 text-[11px] font-medium text-rose-300">Prévia indisponível</p>
        ) : state.isCurrent && state.isEnded ? (
          <p className="mt-0.5 text-[11px] font-medium text-[#00E5FF]">Prévia encerrada (0:30)</p>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-col items-end gap-1 text-right">
        {track.durationSec > 0 && (
          <span className="text-[11px] tabular-nums text-[#94A3B8]" title="Duração original">
            {formatPreviewTime(track.durationSec)}
          </span>
        )}
        <PreviewTag />
      </div>
    </li>
  )
}

type StudioReleaseCardProps = {
  release: ExploreRelease
  state: TrackPreviewState
  onPlay: () => void
  onFollow: () => void
}

export function StudioReleaseCard({
  release,
  state,
  onPlay,
  onFollow,
}: StudioReleaseCardProps) {
  const firstTrack = release.tracks[0]
  return (
    <article className="group flex min-w-0 flex-col rounded-2xl border border-white/5 bg-[#111827]/60 p-2.5 transition-colors hover:border-cyan-400/30 hover:bg-[#111827] sm:p-3">
      <div
        className={`relative aspect-square w-full overflow-hidden rounded-xl ring-2 transition-shadow ${
          state.isCurrent
            ? 'ring-[#00E5FF] shadow-[0_0_28px_rgba(0,229,255,0.45)]'
            : 'ring-cyan-400/45 shadow-[0_0_18px_rgba(0,229,255,0.15)] group-hover:ring-cyan-400/80'
        }`}
      >
        <CoverImage
          src={release.coverUrl}
          alt={release.title}
          className="h-full w-full transition-transform duration-500 group-hover:scale-105"
        />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/70 to-transparent" />
        <StudioBadge className="absolute left-2 top-2" />
        {state.isCurrent && state.isEnded && <EndedOverlay />}
        {firstTrack && (
          <button
            type="button"
            onClick={onPlay}
            aria-label={playLabel(firstTrack, state)}
            className={`absolute bottom-2 right-2 flex h-10 w-10 items-center justify-center rounded-full bg-[#00E5FF] text-[#0B0F19] shadow-[0_0_20px_rgba(0,229,255,0.55)] transition-all hover:scale-105 hover:bg-cyan-300 sm:h-11 sm:w-11 ${
              state.isCurrent
                ? 'translate-y-0 opacity-100'
                : 'opacity-100 sm:translate-y-2 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100 focus-visible:translate-y-0 focus-visible:opacity-100'
            }`}
          >
            <PlayGlyph state={state} className="h-4 w-4 sm:h-5 sm:w-5" />
          </button>
        )}
      </div>

      <div className="mt-3 min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {state.isCurrent && state.isPlaying && !state.isLoading && <NowPlayingBars />}
          <h3
            className={`truncate text-sm font-semibold ${
              state.isCurrent ? 'text-[#00E5FF]' : 'text-[#F8FAFC]'
            }`}
          >
            {release.title}
          </h3>
        </div>
        <p className="mt-0.5 truncate text-xs text-[#94A3B8]">
          {RELEASE_TYPE_LABEL[release.type]} · @{release.artistNick}
        </p>
        {state.isCurrent && state.isEnded ? (
          <p className="mt-1 text-[11px] font-medium text-[#00E5FF]">Prévia encerrada (0:30)</p>
        ) : (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <PreviewTag />
            {!release.isStudio && (
              <span className="text-[10px] uppercase tracking-wider text-[#94A3B8]/70">
                Vitrine
              </span>
            )}
          </div>
        )}
      </div>

      <div className="mt-2.5 flex items-center border-t border-white/5 pt-2">
        <button
          type="button"
          onClick={onFollow}
          title={`Seguir @${release.artistNick}`}
          className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-white/10 px-2.5 py-1 text-[11px] font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-[#00E5FF]"
        >
          <UserPlus className="h-3 w-3 shrink-0" strokeWidth={2} />
          <span className="truncate">Seguir @{release.artistNick}</span>
        </button>
      </div>
    </article>
  )
}
