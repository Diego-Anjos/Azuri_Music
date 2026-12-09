import {
  BadgeCheck,
  Flame,
  Library,
  ListMusic,
  Mic2,
  Music2,
  Play,
  Radio,
  Search,
  Users,
  type LucideIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { formatDemoTime } from '../../hooks/useLandingDemo'
import {
  useCatalogShowcase,
  useLyricsShowcase,
} from '../../hooks/useLandingShowcases'
import {
  DemoBars,
  PlayPauseButton,
  ProgressBar,
  TrackBadge,
} from './LandingInteractivePreview'

const ICON_STROKE = 1.5

export type ShowcaseMode = 'desktop' | 'mobile'

/* ------------------------------------------------------------------ */
/* Moldura Web / Mobile                                                */
/* ------------------------------------------------------------------ */

function ShowcaseFrame({
  mode,
  address,
  children,
}: {
  mode: ShowcaseMode
  address: string
  children: ReactNode
}) {
  if (mode === 'mobile') {
    return (
      <div className="mx-auto w-full min-w-0 max-w-[300px]">
        <div className="rounded-[2.2rem] border-[1.5px] border-cyan-400/80 bg-[#080d17] p-2.5 shadow-[0_0_40px_rgba(34,211,238,0.16)]">
          <div className="overflow-hidden rounded-[1.8rem] border border-cyan-400/25 bg-[#0b1220] text-left">
            <div className="flex justify-center pt-2">
              <div className="h-1.5 w-16 rounded-full bg-cyan-400/40" />
            </div>
            <div className="p-3.5 pt-3">{children}</div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-[520px] min-w-0">
      <div className="overflow-hidden rounded-2xl border border-cyan-400/25 bg-[#0f172a] text-left shadow-[0_0_40px_rgba(34,211,238,0.12)]">
        <div className="flex min-w-0 items-center gap-2 border-b border-cyan-400/20 bg-[#0b1220] px-3 py-2.5">
          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-cyan-400/60" />
          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-cyan-400/40" />
          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-cyan-400/30" />
          <div className="ml-2 flex h-6 min-w-0 flex-1 items-center gap-2 rounded-full border border-cyan-400/20 bg-cyan-400/5 px-3">
            <Search className="h-3 w-3 shrink-0 text-cyan-400/70" strokeWidth={ICON_STROKE} />
            <span className="truncate text-[10px] text-[#94A3B8]">{address}</span>
          </div>
        </div>
        <div className="p-4 sm:p-5">{children}</div>
      </div>
    </div>
  )
}

function GradientCover({
  gradient,
  className = '',
  iconClassName = 'h-4 w-4',
  icon: Icon = Music2,
}: {
  gradient: string
  className?: string
  iconClassName?: string
  icon?: LucideIcon
}) {
  return (
    <div
      className={`relative flex shrink-0 items-center justify-center overflow-hidden bg-gradient-to-br ${gradient} ${className}`}
    >
      <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_25%,rgba(255,255,255,0.35),transparent_55%)]" />
      <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/45 to-transparent" />
      <Icon
        className={`relative text-white/85 drop-shadow-[0_0_8px_rgba(255,255,255,0.5)] ${iconClassName}`}
        strokeWidth={ICON_STROKE}
      />
    </div>
  )
}

function SectionLabel({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-400/90">
      <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={ICON_STROKE} />
      <span className="truncate">{children}</span>
    </p>
  )
}

/* ------------------------------------------------------------------ */
/* 1. Catálogo · Em Alta                                               */
/* ------------------------------------------------------------------ */

export function CatalogShowcase({ mode }: { mode: ShowcaseMode }) {
  const {
    tracks,
    activeTrack,
    activeIndex,
    isPlaying,
    elapsedSec,
    progress,
    selectTrack,
    togglePlay,
  } = useCatalogShowcase()

  return (
    <ShowcaseFrame mode={mode} address="azuri.music/explorar/em-alta">
      <div className="flex min-w-0 items-center justify-between gap-3">
        <SectionLabel icon={Flame}>Em Alta · Radar Underground</SectionLabel>
        <DemoBars bars={8} playing={isPlaying} className="h-5 shrink-0" />
      </div>

      <DemoBars
        bars={mode === 'mobile' ? 22 : 32}
        playing={isPlaying}
        className="mt-3 h-8 justify-between"
      />

      <div className="mt-3 space-y-1">
        {tracks.map((track, i) => {
          const active = i === activeIndex
          return (
            <button
              key={track.id}
              type="button"
              onClick={() => selectTrack(i)}
              aria-pressed={active}
              className={`flex w-full min-w-0 items-center gap-2.5 rounded-lg border px-2 py-1.5 text-left transition-all ${
                active
                  ? 'border-cyan-400/40 bg-cyan-500/10 shadow-[0_0_14px_rgba(34,211,238,0.15)]'
                  : 'border-transparent hover:border-cyan-400/15 hover:bg-white/[0.03]'
              }`}
            >
              <span className="w-3 shrink-0 text-center text-[10px] tabular-nums text-[#94A3B8]">
                {i + 1}
              </span>
              <GradientCover
                gradient={track.cover}
                className="h-9 w-9 rounded-md"
                iconClassName="h-3.5 w-3.5"
              />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <p
                    className={`truncate text-xs font-semibold ${
                      active ? 'text-cyan-300' : 'text-[#F8FAFC]'
                    }`}
                  >
                    {track.title}
                  </p>
                  <TrackBadge badge={track.badge} />
                </div>
                <p className="truncate text-[10px] text-[#94A3B8]">{track.handle}</p>
              </div>
              <span
                className={`shrink-0 text-[10px] tabular-nums ${
                  active ? 'text-cyan-300' : 'text-[#94A3B8]'
                }`}
              >
                {formatDemoTime(track.durationSec)}
              </span>
            </button>
          )
        })}
      </div>

      <div className="mt-4 rounded-xl border border-cyan-400/25 bg-[#0b1220] p-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <GradientCover
            gradient={activeTrack.cover}
            className="h-9 w-9 rounded-md border border-cyan-400/30"
            iconClassName="h-4 w-4"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[11px] font-semibold text-white">{activeTrack.title}</p>
            <p className="truncate text-[10px] text-[#94A3B8]">{activeTrack.handle}</p>
          </div>
          <PlayPauseButton playing={isPlaying} onClick={togglePlay} size="sm" />
        </div>
        <div className="mt-2 flex items-center gap-2">
          <span className="text-[9px] tabular-nums text-[#94A3B8]">
            {formatDemoTime(elapsedSec)}
          </span>
          <ProgressBar progress={progress} />
          <span className="text-[9px] tabular-nums text-[#94A3B8]">
            {formatDemoTime(activeTrack.durationSec)}
          </span>
        </div>
      </div>
    </ShowcaseFrame>
  )
}

/* ------------------------------------------------------------------ */
/* 2. Letras ao Vivo                                                   */
/* ------------------------------------------------------------------ */

export function LyricsShowcase({ mode }: { mode: ShowcaseMode }) {
  const {
    track,
    elapsedSec,
    isPlaying,
    activeVerseIndex,
    progress,
    selectVerse,
    togglePlay,
  } = useLyricsShowcase()

  return (
    <ShowcaseFrame mode={mode} address="azuri.music/letras-ao-vivo">
      <div className="flex min-w-0 items-center gap-3">
        <GradientCover
          gradient={track.cover}
          className="h-12 w-12 rounded-lg border border-cyan-400/30 shadow-[0_0_18px_rgba(34,211,238,0.2)]"
          iconClassName="h-5 w-5"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-black text-white">{track.title}</p>
          <p className="truncate text-[11px] text-cyan-300/80">{track.handle}</p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-cyan-400/40 bg-cyan-400/10 px-2 py-0.5 text-[8px] font-bold tracking-[0.16em] text-cyan-300">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]" />
          SYNC AO VIVO
        </span>
      </div>

      <div className="mt-3 flex items-center gap-2">
        <PlayPauseButton playing={isPlaying} onClick={togglePlay} size="sm" />
        <span className="text-[9px] tabular-nums text-[#94A3B8]">
          {formatDemoTime(elapsedSec)}
        </span>
        <ProgressBar progress={progress} />
        <span className="text-[9px] tabular-nums text-[#94A3B8]">
          {formatDemoTime(track.durationSec)}
        </span>
      </div>

      <div className="mt-4 rounded-xl border border-cyan-400/20 bg-gradient-to-b from-[#0b1220] to-[#080d17] px-3 py-4">
        <SectionLabel icon={Mic2}>Letras ao Vivo</SectionLabel>
        <div className="mt-3 space-y-1">
          {track.verses.map((verse, i) => {
            const active = i === activeVerseIndex
            return (
              <button
                key={verse.time}
                type="button"
                onClick={() => selectVerse(i)}
                aria-current={active ? 'true' : undefined}
                className={`block w-full origin-left rounded-md px-1 py-1 text-left transition-all duration-500 ease-out ${
                  active
                    ? 'scale-[1.02] text-base font-bold text-cyan-300 drop-shadow-[0_0_12px_rgba(34,211,238,0.45)]'
                    : i < activeVerseIndex
                      ? 'text-sm font-semibold text-white/25 hover:text-white/60'
                      : 'text-sm font-semibold text-white/45 hover:text-white/75'
                }`}
              >
                {verse.text}
              </button>
            )
          })}
        </div>
      </div>
    </ShowcaseFrame>
  )
}

/* ------------------------------------------------------------------ */
/* 3. Biblioteca & Comunidade                                          */
/* ------------------------------------------------------------------ */

const SHOWCASE_PLAYLISTS = [
  { title: 'Night Drive', tracks: 18, gradient: 'from-indigo-600 via-violet-700 to-slate-900', icon: Radio },
  { title: 'Synthwave', tracks: 24, gradient: 'from-fuchsia-500 via-violet-600 to-cyan-400', icon: ListMusic },
  { title: 'Underground', tracks: 32, gradient: 'from-rose-500 via-purple-700 to-indigo-950', icon: Music2 },
  { title: 'Azuri Mix', tracks: 40, gradient: 'from-cyan-400 via-sky-600 to-blue-900', icon: Library },
] as const

const SHOWCASE_CREATORS = [
  { handle: '@kairo.beats', badge: 'STUDIO', gradient: 'from-fuchsia-500 to-cyan-400' },
  { handle: '@luna.wave', badge: 'NOVO', gradient: 'from-sky-400 to-indigo-700' },
  { handle: '@nova.pulse', badge: 'STUDIO', gradient: 'from-amber-400 to-rose-600' },
  { handle: '@mira.synth', badge: 'NOVO', gradient: 'from-emerald-400 to-cyan-600' },
] as const

export function LibraryShowcase({ mode }: { mode: ShowcaseMode }) {
  return (
    <ShowcaseFrame mode={mode} address="azuri.music/biblioteca">
      <SectionLabel icon={Library}>Sua Biblioteca</SectionLabel>

      <div className="mt-3 grid grid-cols-2 gap-2.5">
        {SHOWCASE_PLAYLISTS.map(({ title, tracks, gradient, icon }) => (
          <div
            key={title}
            className="group min-w-0 rounded-xl border border-cyan-400/15 bg-[#0b1220] p-2 transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/[0.04]"
          >
            <div className="relative">
              <GradientCover
                gradient={gradient}
                icon={icon}
                className="aspect-square w-full rounded-lg"
                iconClassName={mode === 'mobile' ? 'h-6 w-6' : 'h-8 w-8'}
              />
              <span className="absolute bottom-1.5 right-1.5 flex h-7 w-7 translate-y-1 items-center justify-center rounded-full bg-cyan-400 text-[#041019] opacity-0 shadow-[0_0_16px_rgba(34,211,238,0.6)] transition-all duration-200 group-hover:translate-y-0 group-hover:opacity-100">
                <Play className="h-3.5 w-3.5 translate-x-[1px]" fill="currentColor" strokeWidth={0} />
              </span>
            </div>
            <p className="mt-1.5 truncate text-[11px] font-semibold text-[#F8FAFC]">{title}</p>
            <p className="truncate text-[9px] text-[#94A3B8]">{tracks} faixas</p>
          </div>
        ))}
      </div>

      <div className="mt-4 border-t border-cyan-400/15 pt-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <SectionLabel icon={Users}>Novas Faixas · Criadores</SectionLabel>
          <BadgeCheck className="h-3.5 w-3.5 shrink-0 text-cyan-400/70" strokeWidth={ICON_STROKE} />
        </div>
        <div className="mt-3 grid grid-cols-4 gap-1.5">
          {SHOWCASE_CREATORS.map(({ handle, badge, gradient }) => (
            <div key={handle} className="flex min-w-0 flex-col items-center gap-1.5">
              <div className="relative pb-1.5">
                <span
                  className={`block rounded-full border-2 border-cyan-400 bg-gradient-to-br p-[2px] shadow-[0_0_12px_rgba(34,211,238,0.35)] ${gradient} ${
                    mode === 'mobile' ? 'h-11 w-11' : 'h-12 w-12'
                  }`}
                >
                  <span className="flex h-full w-full items-center justify-center rounded-full bg-black/15">
                    <Music2 className="h-4 w-4 text-white/85" strokeWidth={ICON_STROKE} />
                  </span>
                </span>
                <span className="absolute bottom-0 left-1/2 flex -translate-x-1/2 rounded bg-[#0b1220]">
                  <TrackBadge badge={badge} />
                </span>
              </div>
              <span className="w-full truncate text-center text-[9px] text-[#94A3B8]">
                {handle}
              </span>
            </div>
          ))}
        </div>
      </div>
    </ShowcaseFrame>
  )
}
