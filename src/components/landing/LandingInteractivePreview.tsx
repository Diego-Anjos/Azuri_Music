import {
  BadgeCheck,
  Heart,
  Home,
  Library,
  ListMusic,
  Mic2,
  Music2,
  Pause,
  Play,
  Search,
  SkipBack,
  SkipForward,
  UserRound,
} from 'lucide-react'
import {
  formatDemoTime,
  useLandingDemo,
  type LandingDemoState,
  type LandingDemoTrack,
} from '../../hooks/useLandingDemo'

const ICON_STROKE = 1.5
/** Espaço reservado à direita para o smartphone flutuante não cobrir durações/espectro. */
const FLOATING_PHONE_GUTTER = 'sm:pr-[160px] md:pr-[150px] lg:pr-32 xl:pr-20'

type PreviewMode = 'desktop' | 'mobile'

export function LandingInteractivePreview({ mode }: { mode: PreviewMode }) {
  const demo = useLandingDemo()
  return mode === 'desktop' ? (
    <DesktopPreview demo={demo} />
  ) : (
    <MobilePreview demo={demo} />
  )
}

/* ------------------------------------------------------------------ */
/* Peças compartilhadas                                                */
/* ------------------------------------------------------------------ */

export function DemoBars({
  bars,
  playing,
  className = '',
  barClassName = 'w-[3px]',
}: {
  bars: number
  playing: boolean
  className?: string
  barClassName?: string
}) {
  return (
    <div className={`flex items-end gap-[3px] ${className}`} aria-hidden>
      {Array.from({ length: bars }, (_, i) => (
        <span
          key={i}
          className={`azuri-wave-bar rounded-full bg-cyan-400/85 shadow-[0_0_6px_rgba(34,211,238,0.45)] ${barClassName}`}
          style={{
            height: `${30 + ((i * 37) % 70)}%`,
            animationDelay: `${(i % 8) * 0.12}s`,
            animationPlayState: playing ? 'running' : 'paused',
            opacity: playing ? 1 : 0.55,
          }}
        />
      ))}
    </div>
  )
}

function DemoCover({
  track,
  className = '',
  iconClassName = 'h-5 w-5',
}: {
  track: LandingDemoTrack
  className?: string
  iconClassName?: string
}) {
  return (
    <div
      className={`relative flex shrink-0 items-center justify-center overflow-hidden bg-gradient-to-br ${track.cover} ${className}`}
    >
      <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_25%,rgba(255,255,255,0.35),transparent_55%)]" />
      <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/45 to-transparent" />
      <Music2
        className={`relative text-white/85 drop-shadow-[0_0_8px_rgba(255,255,255,0.5)] ${iconClassName}`}
        strokeWidth={ICON_STROKE}
      />
    </div>
  )
}

export function TrackBadge({ badge }: { badge: LandingDemoTrack['badge'] }) {
  return (
    <span
      className={`shrink-0 rounded px-1.5 py-0.5 text-[8px] font-bold tracking-wider ${
        badge === 'STUDIO'
          ? 'border border-cyan-400/40 bg-cyan-400/10 text-cyan-300'
          : 'border border-fuchsia-400/40 bg-fuchsia-400/10 text-fuchsia-300'
      }`}
    >
      {badge}
    </span>
  )
}

export function PlayPauseButton({
  playing,
  onClick,
  size = 'md',
}: {
  playing: boolean
  onClick: () => void
  size?: 'sm' | 'md'
}) {
  const dims = size === 'sm' ? 'h-7 w-7' : 'h-9 w-9'
  const icon = size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={playing ? 'Pausar prévia' : 'Tocar prévia'}
      className={`flex ${dims} shrink-0 items-center justify-center rounded-full bg-cyan-400 text-[#041019] shadow-[0_0_16px_rgba(34,211,238,0.5)] transition-all hover:bg-cyan-300 active:scale-95`}
    >
      {playing ? (
        <Pause className={icon} fill="currentColor" strokeWidth={0} />
      ) : (
        <Play className={`${icon} translate-x-[1px]`} fill="currentColor" strokeWidth={0} />
      )}
    </button>
  )
}

export function ProgressBar({ progress }: { progress: number }) {
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
      <div
        className="h-full rounded-full bg-gradient-to-r from-cyan-400 to-sky-500 shadow-[0_0_8px_rgba(34,211,238,0.7)] transition-[width] duration-1000 ease-linear"
        style={{ width: `${progress * 100}%` }}
      />
    </div>
  )
}

function TrackRow({
  track,
  active,
  onClick,
}: {
  track: LandingDemoTrack
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`flex w-full min-w-0 items-center gap-2.5 rounded-lg border px-2 py-1.5 text-left transition-colors sm:gap-3 ${
        active
          ? 'border-cyan-400/30 bg-cyan-500/10'
          : 'border-transparent hover:border-cyan-400/15 hover:bg-white/[0.03]'
      }`}
    >
      <DemoCover track={track} className="h-8 w-8 rounded-md" iconClassName="h-3.5 w-3.5" />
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
      <span className="shrink-0 text-[10px] tabular-nums text-[#94A3B8]">
        {formatDemoTime(track.durationSec)}
      </span>
    </button>
  )
}

/* ------------------------------------------------------------------ */
/* Desktop Experience                                                 */
/* ------------------------------------------------------------------ */

function DesktopPreview({ demo }: { demo: LandingDemoState }) {
  const {
    tracks,
    activeTrack,
    activeDemoIndex,
    isDemoPlaying,
    elapsedSec,
    progress,
    activeLyricIndex,
    selectTrack,
    togglePlay,
    next,
    prev,
  } = demo

  return (
    <div className="relative mx-auto w-full min-w-0">
      <div className="overflow-hidden rounded-2xl border border-cyan-400/70 bg-[#080d17]/95 text-left shadow-[0_0_40px_rgba(34,211,238,0.12)]">
        {/* Barra da janela */}
        <div className="flex min-w-0 items-center gap-2 border-b border-cyan-400/20 bg-[#0b1220] px-3 py-2.5 sm:px-4">
          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-cyan-400/60" />
          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-cyan-400/40" />
          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-cyan-400/30" />
          <div className="ml-2 flex h-7 min-w-0 flex-1 items-center gap-2 rounded-full border border-cyan-400/20 bg-cyan-400/5 px-3 sm:ml-4">
            <Search className="h-3.5 w-3.5 shrink-0 text-cyan-400/70" strokeWidth={ICON_STROKE} />
            <span className="truncate text-[10px] text-[#94A3B8] sm:text-[11px]">
              Pesquisar artistas, faixas ou @nicks...
            </span>
          </div>
          <span className="hidden shrink-0 items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2.5 py-1 text-[10px] font-medium text-cyan-300 sm:flex">
            <span className="h-4 w-4 rounded-full bg-gradient-to-br from-fuchsia-500 to-cyan-400" />
            @kairo.beats
          </span>
        </div>

        <div className="flex min-w-0">
          {/* Sidebar interna */}
          <aside className="hidden w-40 shrink-0 flex-col gap-2 border-r border-cyan-400/20 bg-[#0b1220]/60 p-3 md:flex">
            {(
              [
                { label: 'Home', icon: Home },
                { label: 'Search', icon: Search },
                { label: 'Library', icon: Library },
              ] as const
            ).map(({ label, icon: Icon }, i) => (
              <div
                key={label}
                className={`flex h-8 items-center gap-2 rounded-full border px-3 text-[11px] font-medium ${
                  i === 0
                    ? 'border-cyan-400/60 bg-cyan-400/15 text-cyan-300 shadow-[0_0_12px_rgba(34,211,238,0.25)]'
                    : 'border-cyan-400/15 bg-cyan-400/[0.03] text-[#94A3B8]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                {label}
              </div>
            ))}

            <p className="mt-4 px-1 text-[9px] font-bold uppercase tracking-[0.2em] text-[#94A3B8]/70">
              Playlists
            </p>
            <div className="flex items-center gap-2 rounded-lg px-1 py-1">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-violet-600 to-cyan-500">
                <ListMusic className="h-3.5 w-3.5 text-white" strokeWidth={ICON_STROKE} />
              </div>
              <div className="min-w-0">
                <p className="truncate text-[10px] font-semibold text-[#F8FAFC]">
                  Synthwave &amp; Lo-Fi
                </p>
                <p className="text-[9px] text-[#94A3B8]">24 faixas</p>
              </div>
            </div>
            <div className="flex items-center gap-2 rounded-lg px-1 py-1">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-cyan-500 to-blue-700">
                <Heart className="h-3.5 w-3.5 text-white" fill="currentColor" strokeWidth={0} />
              </div>
              <div className="min-w-0">
                <p className="truncate text-[10px] font-semibold text-[#F8FAFC]">
                  Músicas Curtidas
                </p>
                <p className="text-[9px] text-[#94A3B8]">128 faixas</p>
              </div>
            </div>
          </aside>

          {/* Área central */}
          <div className="flex min-w-0 flex-1 flex-col p-3 sm:p-5">
            <div className="flex min-w-0 gap-3 sm:gap-5">
              <DemoCover
                track={activeTrack}
                className="h-20 w-20 rounded-xl border border-cyan-400/30 shadow-[0_0_24px_rgba(34,211,238,0.2)] sm:h-32 sm:w-32"
                iconClassName="h-8 w-8 sm:h-12 sm:w-12"
              />
              <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 sm:gap-1.5">
                <span className="inline-flex w-fit items-center gap-1 rounded-full border border-cyan-400/40 bg-cyan-400/10 px-2 py-0.5 text-[8px] font-bold tracking-[0.2em] text-cyan-300 sm:text-[9px]">
                  <BadgeCheck className="h-3 w-3" strokeWidth={ICON_STROKE} />
                  AZURI STUDIO
                </span>
                <h3 className="truncate text-lg font-black tracking-tight text-white sm:text-3xl">
                  {activeTrack.title}
                </h3>
                <p className="truncate text-[11px] text-cyan-300/80 sm:text-xs">
                  {activeTrack.handle}
                </p>
                <div className="mt-1 flex min-w-0 items-center gap-3">
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="flex shrink-0 items-center gap-1.5 rounded-full bg-cyan-400 px-3 py-1.5 text-[10px] font-bold text-[#041019] shadow-[0_0_16px_rgba(34,211,238,0.45)] transition-all hover:bg-cyan-300 active:scale-95 sm:text-[11px]"
                  >
                    {isDemoPlaying ? (
                      <Pause className="h-3 w-3" fill="currentColor" strokeWidth={0} />
                    ) : (
                      <Play className="h-3 w-3" fill="currentColor" strokeWidth={0} />
                    )}
                    {isDemoPlaying ? 'Pausar prévia' : 'Ouvir prévia'}
                  </button>
                  <DemoBars
                    bars={18}
                    playing={isDemoPlaying}
                    className="hidden h-7 min-w-0 overflow-hidden sm:flex"
                  />
                </div>
              </div>
            </div>

            <div className={`mt-4 space-y-1 sm:mt-5 ${FLOATING_PHONE_GUTTER}`}>
              {tracks.map((track, i) => (
                <TrackRow
                  key={track.id}
                  track={track}
                  active={i === activeDemoIndex}
                  onClick={() => selectTrack(i)}
                />
              ))}
            </div>
          </div>
        </div>

        {/* Player inferior */}
        <div className={`flex min-w-0 items-center gap-2 border-t border-cyan-400/25 bg-[#0b1220] px-3 py-2.5 sm:gap-4 sm:px-4 ${FLOATING_PHONE_GUTTER}`}>
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:max-w-[200px]">
            <DemoCover track={activeTrack} className="h-9 w-9 rounded-md" iconClassName="h-4 w-4" />
            <div className="min-w-0">
              <p className="truncate text-[11px] font-semibold text-white">{activeTrack.title}</p>
              <p className="truncate text-[10px] text-[#94A3B8]">{activeTrack.handle}</p>
            </div>
          </div>

          <div className="flex shrink-0 flex-col items-center gap-1 sm:min-w-0 sm:flex-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={prev}
                aria-label="Faixa anterior"
                className="text-[#94A3B8] transition-colors hover:text-cyan-300"
              >
                <SkipBack className="h-4 w-4" fill="currentColor" strokeWidth={0} />
              </button>
              <PlayPauseButton playing={isDemoPlaying} onClick={togglePlay} size="sm" />
              <button
                type="button"
                onClick={next}
                aria-label="Próxima faixa"
                className="text-[#94A3B8] transition-colors hover:text-cyan-300"
              >
                <SkipForward className="h-4 w-4" fill="currentColor" strokeWidth={0} />
              </button>
            </div>
            <div className="hidden w-full max-w-[260px] items-center gap-2 sm:flex">
              <span className="text-[9px] tabular-nums text-[#94A3B8]">
                {formatDemoTime(elapsedSec)}
              </span>
              <ProgressBar progress={progress} />
              <span className="text-[9px] tabular-nums text-[#94A3B8]">
                {formatDemoTime(activeTrack.durationSec)}
              </span>
            </div>
          </div>

          <DemoBars
            bars={14}
            playing={isDemoPlaying}
            className="hidden h-6 shrink-0 sm:flex sm:w-[110px] sm:justify-end"
          />
        </div>
        <div className="sm:hidden">
          <ProgressBar progress={progress} />
        </div>
      </div>

      {/* Smartphone flutuante */}
      <div className="pointer-events-none absolute -bottom-8 right-2 hidden w-[150px] sm:block md:-right-6 md:w-[170px] lg:-right-12 xl:-right-24">
        <div className="rounded-[1.6rem] border-[1.5px] border-cyan-400/80 bg-[#080d17] p-2 shadow-[0_0_30px_rgba(34,211,238,0.25)]">
          <div className="overflow-hidden rounded-[1.2rem] border border-cyan-400/25 bg-[#0b1220] p-2.5 text-left">
            <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-cyan-400/40" />
            <DemoCover
              track={activeTrack}
              className="mb-2 h-20 w-full rounded-lg border border-cyan-400/30"
              iconClassName="h-7 w-7"
            />
            <p className="truncate text-[10px] font-bold text-white">{activeTrack.title}</p>
            <p className="mb-1.5 truncate text-[9px] text-[#94A3B8]">{activeTrack.handle}</p>
            <DemoBars bars={12} playing={isDemoPlaying} className="mb-2 h-5" />
            <p className="mb-1 flex items-center gap-1 text-[8px] font-bold uppercase tracking-[0.18em] text-cyan-400/80">
              <Mic2 className="h-2.5 w-2.5" strokeWidth={ICON_STROKE} />
              Letra ao Vivo
            </p>
            <p className="truncate text-[9px] font-semibold text-cyan-300 drop-shadow-[0_0_6px_rgba(34,211,238,0.6)]">
              {activeTrack.lyrics[activeLyricIndex].text}
            </p>
            <p className="truncate text-[9px] text-white/40">
              {activeTrack.lyrics[(activeLyricIndex + 1) % activeTrack.lyrics.length].text}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Mobile Experience                                                   */
/* ------------------------------------------------------------------ */

function MobilePreview({ demo }: { demo: LandingDemoState }) {
  const {
    tracks,
    activeTrack,
    activeDemoIndex,
    isDemoPlaying,
    progress,
    activeLyricIndex,
    selectTrack,
    togglePlay,
    next,
  } = demo

  const visibleLyrics = [-1, 0, 1, 2]
    .map((offset) => activeLyricIndex + offset)
    .filter((i) => i >= 0 && i < activeTrack.lyrics.length)

  return (
    <div className="mx-auto w-full max-w-[340px]">
      <div className="rounded-[2.4rem] border-[1.5px] border-cyan-400/80 bg-[#080d17] p-2.5 shadow-[0_0_45px_rgba(34,211,238,0.16)]">
        <div className="relative overflow-hidden rounded-[2rem] border border-cyan-400/25 bg-[#080d17] text-left">
          <div className="flex justify-center pt-2">
            <div className="h-1.5 w-16 rounded-full bg-cyan-400/40" />
          </div>

          {/* Topo */}
          <div className="flex items-center justify-between px-4 pb-2 pt-3">
            <div className="flex items-center gap-2">
              <img src="/logo.png" alt="" className="h-6 w-6 object-contain drop-shadow-[0_0_8px_rgba(34,211,238,0.6)]" />
              <span className="text-xs font-extrabold uppercase tracking-[0.2em] text-white">
                Azuri <span className="text-cyan-400">Music</span>
              </span>
            </div>
            <span className="h-6 w-6 rounded-full bg-gradient-to-br from-fuchsia-500 to-cyan-400 ring-1 ring-cyan-400/60" />
          </div>

          <div className="space-y-4 px-4 pb-32">
            {/* Novas Faixas */}
            <div>
              <p className="mb-2 text-[11px] font-bold text-[#F8FAFC]">Novas Faixas</p>
              <div className="flex gap-3 overflow-x-auto pb-1 [scrollbar-width:none]">
                {tracks.map((track, i) => {
                  const active = i === activeDemoIndex
                  return (
                    <button
                      key={track.id}
                      type="button"
                      onClick={() => selectTrack(i)}
                      aria-pressed={active}
                      className="flex w-[60px] shrink-0 flex-col items-center gap-1"
                    >
                      <span
                        className={`rounded-full p-[2px] transition-all ${
                          active
                            ? 'bg-gradient-to-br from-cyan-300 to-sky-500 shadow-[0_0_14px_rgba(34,211,238,0.6)]'
                            : 'bg-cyan-400/20'
                        }`}
                      >
                        <span className="block rounded-full bg-[#080d17] p-[2px]">
                          <DemoCover track={track} className="h-12 w-12 rounded-full" iconClassName="h-4 w-4" />
                        </span>
                      </span>
                      <span
                        className={`w-full truncate text-center text-[9px] ${
                          active ? 'font-semibold text-cyan-300' : 'text-[#94A3B8]'
                        }`}
                      >
                        {track.title}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Card em reprodução */}
            <div className="rounded-2xl border border-cyan-400/30 bg-[#0b1220] p-3 shadow-[0_0_20px_rgba(34,211,238,0.1)]">
              <div className="flex items-center gap-3">
                <DemoCover
                  track={activeTrack}
                  className="h-16 w-16 rounded-xl border border-cyan-400/30"
                  iconClassName="h-6 w-6"
                />
                <div className="min-w-0 flex-1">
                  <div className="mb-0.5 flex items-center gap-1.5">
                    <p className="whitespace-nowrap text-[8px] font-bold uppercase tracking-[0.14em] text-cyan-400/80">
                      Tocando agora
                    </p>
                    <TrackBadge badge={activeTrack.badge} />
                  </div>
                  <p className="truncate text-sm font-black text-white">{activeTrack.title}</p>
                  <p className="truncate text-[10px] text-[#94A3B8]">{activeTrack.handle}</p>
                </div>
                <PlayPauseButton playing={isDemoPlaying} onClick={togglePlay} />
              </div>
              <DemoBars bars={26} playing={isDemoPlaying} className="mt-3 h-6 justify-between" />
            </div>

            {/* Letras ao Vivo */}
            <div className="rounded-2xl border border-cyan-400/20 bg-gradient-to-b from-[#0b1220] to-[#080d17] p-3">
              <p className="mb-2 flex items-center gap-1.5 text-[9px] font-bold uppercase tracking-[0.18em] text-cyan-400/80">
                <Mic2 className="h-3 w-3" strokeWidth={ICON_STROKE} />
                Letras ao Vivo
              </p>
              <div className="space-y-1.5">
                {visibleLyrics.map((i) => (
                  <p
                    key={`${activeTrack.id}-${i}`}
                    className={`truncate text-[13px] font-bold transition-all duration-500 ${
                      i === activeLyricIndex
                        ? 'text-cyan-300 drop-shadow-[0_0_8px_rgba(34,211,238,0.7)]'
                        : i < activeLyricIndex
                          ? 'text-white/25'
                          : 'text-white/45'
                    }`}
                  >
                    {activeTrack.lyrics[i].text}
                  </p>
                ))}
              </div>
            </div>
          </div>

          {/* Player fixo + navegação */}
          <div className="absolute inset-x-0 bottom-0 border-t border-cyan-400/25 bg-[#0b1220]/95 backdrop-blur-md">
            <div className="flex items-center gap-2.5 px-3 pt-2.5">
              <DemoCover track={activeTrack} className="h-8 w-8 rounded-md" iconClassName="h-3.5 w-3.5" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[11px] font-semibold text-white">{activeTrack.title}</p>
                <p className="truncate text-[9px] text-[#94A3B8]">{activeTrack.handle}</p>
              </div>
              <PlayPauseButton playing={isDemoPlaying} onClick={togglePlay} size="sm" />
              <button
                type="button"
                onClick={next}
                aria-label="Próxima faixa"
                className="text-[#94A3B8] transition-colors hover:text-cyan-300"
              >
                <SkipForward className="h-4 w-4" fill="currentColor" strokeWidth={0} />
              </button>
            </div>
            <div className="px-3 pt-2">
              <ProgressBar progress={progress} />
            </div>
            <nav className="mt-1 grid grid-cols-4 px-2 pb-3 pt-1.5">
              {(
                [
                  { label: 'Início', icon: Home },
                  { label: 'Buscar', icon: Search },
                  { label: 'Biblioteca', icon: Library },
                  { label: 'Perfil', icon: UserRound },
                ] as const
              ).map(({ label, icon: Icon }, i) => (
                <div
                  key={label}
                  className={`flex flex-col items-center gap-0.5 text-[9px] ${
                    i === 0 ? 'text-cyan-300' : 'text-[#94A3B8]'
                  }`}
                >
                  <Icon
                    className={`h-4 w-4 ${i === 0 ? 'drop-shadow-[0_0_6px_rgba(34,211,238,0.7)]' : ''}`}
                    strokeWidth={ICON_STROKE}
                  />
                  {label}
                </div>
              ))}
            </nav>
          </div>
        </div>
      </div>
    </div>
  )
}
