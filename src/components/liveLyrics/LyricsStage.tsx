import {
  Check,
  Copy,
  Loader2,
  Lock,
  Mic2,
  Pause,
  Play,
  RotateCcw,
  SearchX,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { formatPreviewTime, type GuestPreview } from '../../hooks/useGuestPreview'
import type { TrackLyricsState } from '../../hooks/useLiveLyrics'
import { trackArtistLabel } from '../../services/exploreCatalog'
import {
  findActiveLyricIndex,
  type LiveLyricsData,
  type LiveLyricsTrack,
} from '../../services/liveLyricsService'
import { showToast } from '../../store/useToastStore'
import { CoverImage } from '../CoverImage'
import { SpinningDisc } from '../SpinningDisc'
import { LyricsAvailabilityBadge } from './LyricsResultRow'

const FONT_STEPS = [
  'text-base sm:text-lg',
  'text-lg sm:text-xl',
  'text-xl sm:text-2xl',
  'text-2xl sm:text-3xl',
] as const
const DEFAULT_FONT_STEP = 1
/** Mesmo lead perceptivo do LyricsView: o verso acende um instante antes da voz. */
const PERCEPTUAL_LEAD_SEC = 0.12

const ACTIVE_LINE =
  'text-cyan-300 font-bold drop-shadow-[0_0_12px_rgba(34,211,238,0.45)]'

type LyricsStageProps = {
  track: LiveLyricsTrack | null
  lyrics: TrackLyricsState
  preview: GuestPreview
  onSignup: () => void
  onSearchAgain: () => void
  /** Usuário logado: sem trava de 30s nem convite de cadastro. */
  fullAccess?: boolean
}

export function LyricsStage({
  track,
  lyrics,
  preview,
  onSignup,
  onSearchAgain,
  fullAccess = false,
}: LyricsStageProps) {
  return (
    <section
      aria-label="Palco de letras"
      className="relative w-full min-w-0 max-w-3xl overflow-hidden rounded-3xl border border-cyan-400/25 bg-[#0b1220] shadow-[0_0_60px_rgba(34,211,238,0.08)]"
    >
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/60 to-transparent" />

      {!track ? (
        <StageIdle />
      ) : lyrics.status === 'ready' ? (
        <StageLyrics
          track={track}
          data={lyrics.data}
          preview={preview}
          onSignup={onSignup}
          fullAccess={fullAccess}
        />
      ) : (
        <>
          <StageHeader track={track} />
          {lyrics.status === 'empty' ? (
            <StageEmpty track={track} onSearchAgain={onSearchAgain} />
          ) : (
            <StageSkeleton />
          )}
        </>
      )}

      {!fullAccess && <StageConversionCard onSignup={onSignup} />}
    </section>
  )
}

function StageHeader({ track, children }: { track: LiveLyricsTrack; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-4 border-b border-white/5 p-4 sm:flex-row sm:items-center sm:p-6">
      <div className="flex min-w-0 flex-1 items-center gap-3 sm:gap-4">
        <CoverImage
          src={track.coverUrl}
          alt=""
          className="h-16 w-16 shrink-0 rounded-2xl shadow-[0_0_24px_rgba(34,211,238,0.15)] sm:h-20 sm:w-20"
        />
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#00E5FF]">
            Tocando no palco
          </p>
          <h2 className="mt-0.5 break-words text-lg font-black leading-tight text-[#F8FAFC] sm:text-2xl">
            {track.title}
          </h2>
          <p className="mt-0.5 truncate text-sm text-[#94A3B8]">{trackArtistLabel(track)}</p>
        </div>
      </div>
      {children}
    </div>
  )
}

function StageLyrics({
  track,
  data,
  preview,
  onSignup,
  fullAccess,
}: {
  track: LiveLyricsTrack
  data: LiveLyricsData
  preview: GuestPreview
  onSignup: () => void
  fullAccess: boolean
}) {
  const [fontStep, setFontStep] = useState(DEFAULT_FONT_STEP)
  const [selectedIndex, setSelectedIndex] = useState(-1)
  const [copied, setCopied] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const lineRefs = useRef<(HTMLElement | null)[]>([])

  const isPreviewTrack = preview.track?.id === track.id
  const followClock = data.isSynced && isPreviewTrack && preview.isPlaying
  const clockIndex = followClock
    ? findActiveLyricIndex(
        data.syncedLines,
        preview.currentTime + data.offset + PERCEPTUAL_LEAD_SEC,
      )
    : -1
  const activeIndex = followClock ? clockIndex : selectedIndex

  useEffect(() => {
    if (followClock && clockIndex >= 0) setSelectedIndex(clockIndex)
  }, [followClock, clockIndex])

  useEffect(() => {
    if (!followClock || clockIndex < 0) return
    const container = scrollRef.current
    const line = lineRefs.current[clockIndex]
    if (!container || !line) return
    container.scrollTo({
      top: line.offsetTop - container.clientHeight / 2 + line.clientHeight / 2,
      behavior: 'smooth',
    })
  }, [followClock, clockIndex])

  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(id)
  }, [copied])

  async function copyLyrics() {
    const text = data.textLines.join('\n')
    try {
      await navigator.clipboard.writeText(`${track.title} — ${trackArtistLabel(track)}\n\n${text}`)
      setCopied(true)
      showToast({ title: 'Letra copiada', message: track.title, variant: 'success', durationMs: 2500 })
    } catch {
      showToast({ message: 'Não foi possível copiar a letra.', variant: 'error' })
    }
  }

  function selectLine(index: number) {
    setSelectedIndex(index)
    if (!isPreviewTrack || !preview.isPlaying) return
    const target = Math.max(0, data.syncedLines[index].time - data.offset)
    // Verso além da janela de 30s: pausa e mantém o destaque manual.
    if (!preview.seek(target)) preview.pause()
  }

  const previewStatus = isPreviewTrack ? preview.status : 'idle'
  const progress = isPreviewTrack && preview.previewWindow > 0
    ? Math.min(100, (preview.currentTime / preview.previewWindow) * 100)
    : 0

  return (
    <>
      <StageHeader track={track}>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void copyLyrics()}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3.5 py-2 text-xs font-semibold text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-cyan-300"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-cyan-300" strokeWidth={2.25} />
            ) : (
              <Copy className="h-3.5 w-3.5" strokeWidth={2} />
            )}
            {copied ? 'Copiada!' : 'Copiar letra'}
          </button>
          <div
            role="group"
            aria-label="Tamanho da fonte"
            className="inline-flex items-center overflow-hidden rounded-full border border-white/10 bg-white/[0.04]"
          >
            <button
              type="button"
              onClick={() => setFontStep((s) => Math.max(0, s - 1))}
              disabled={fontStep === 0}
              aria-label="Diminuir fonte (A-)"
              className="px-3 py-1.5 text-xs font-bold text-[#F8FAFC] transition-colors hover:text-cyan-300 disabled:opacity-35 disabled:hover:text-[#F8FAFC]"
            >
              A-
            </button>
            <span className="h-4 w-px bg-white/10" aria-hidden />
            <button
              type="button"
              onClick={() => setFontStep((s) => Math.min(FONT_STEPS.length - 1, s + 1))}
              disabled={fontStep === FONT_STEPS.length - 1}
              aria-label="Aumentar fonte (A+)"
              className="px-3 py-1.5 text-sm font-bold text-[#F8FAFC] transition-colors hover:text-cyan-300 disabled:opacity-35 disabled:hover:text-[#F8FAFC]"
            >
              A+
            </button>
          </div>
        </div>
      </StageHeader>

      <div className="flex min-w-0 flex-col gap-3 border-b border-white/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-[#94A3B8]">
          <LyricsAvailabilityBadge availability={data.isSynced ? 'synced' : 'plain'} />
          <span className="min-w-0">
            {data.isSynced
              ? 'Toque em um verso para destacá-lo.'
              : 'Letra completa, sem marcação de tempo.'}
          </span>
        </div>
        {data.isSynced && (
          <PreviewButton
            status={previewStatus}
            fullAccess={fullAccess}
            onClick={() => preview.playTrack(track)}
          />
        )}
      </div>

      {data.isSynced && isPreviewTrack && previewStatus !== 'idle' && (
        <div className="flex items-center gap-3 px-4 pt-3 text-[11px] tabular-nums text-[#94A3B8] sm:px-6">
          <span>{formatPreviewTime(preview.currentTime)}</span>
          <div className="relative h-1 flex-1 overflow-hidden rounded-full bg-white/10">
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-cyan-400 to-sky-400 shadow-[0_0_10px_rgba(34,211,238,0.6)]"
              style={{ width: `${progress}%` }}
            />
          </div>
          <span>{formatPreviewTime(preview.previewWindow)}</span>
        </div>
      )}

      {isPreviewTrack && previewStatus === 'limit' && (
        <div className="mx-4 mt-3 flex min-w-0 flex-col gap-2 rounded-2xl border border-cyan-400/25 bg-cyan-400/[0.06] px-4 py-3 sm:mx-6 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex min-w-0 items-start gap-2 text-xs text-[#F8FAFC] sm:items-center sm:text-sm">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#00E5FF] sm:mt-0" strokeWidth={2} />
            <span className="min-w-0">Prévia de 30s encerrada. Continue a música com a letra no ritmo.</span>
          </p>
          <button
            type="button"
            onClick={onSignup}
            className="shrink-0 self-start whitespace-nowrap rounded-full bg-[#00E5FF] px-4 py-1.5 text-xs font-bold text-[#0B0F19] transition-colors hover:bg-cyan-300 sm:self-auto"
          >
            Ouvir completa
          </button>
        </div>
      )}

      {isPreviewTrack && previewStatus === 'error' && (
        <p className="mx-4 mt-3 text-xs text-[#94A3B8] sm:mx-6">
          Não encontramos uma fonte de áudio para esta prévia agora. A letra continua disponível abaixo.
        </p>
      )}

      <div
        ref={scrollRef}
        className="no-scrollbar relative max-h-[60dvh] min-w-0 overflow-y-auto overscroll-contain px-4 py-6 sm:max-h-[560px] sm:px-8 sm:py-8"
      >
        <div className={`flex min-w-0 flex-col ${data.isSynced ? 'gap-1' : 'gap-1.5'} ${FONT_STEPS[fontStep]}`}>
          {data.isSynced
            ? data.syncedLines.map((line, index) => (
                <button
                  key={`${line.time}-${index}`}
                  ref={(el) => {
                    lineRefs.current[index] = el
                  }}
                  type="button"
                  onClick={() => selectLine(index)}
                  aria-current={index === activeIndex ? 'true' : undefined}
                  className={`min-w-0 break-words rounded-xl px-2 py-1.5 text-left leading-snug transition-all duration-300 ${
                    index === activeIndex
                      ? ACTIVE_LINE
                      : 'font-semibold text-[#F8FAFC]/75 hover:bg-white/[0.03] hover:text-[#F8FAFC]'
                  }`}
                >
                  {line.text}
                </button>
              ))
            : data.textLines.map((line, index) =>
                line ? (
                  <p
                    key={index}
                    className="min-w-0 break-words px-2 font-medium leading-relaxed text-[#F8FAFC]/90"
                  >
                    {line}
                  </p>
                ) : (
                  <span key={index} className="h-4 sm:h-5" aria-hidden />
                ),
              )}
        </div>
      </div>
    </>
  )
}

function PreviewButton({
  status,
  fullAccess,
  onClick,
}: {
  status: GuestPreview['status']
  fullAccess: boolean
  onClick: () => void
}) {
  const playing = status === 'playing'
  const loading = status === 'loading'
  const restart = status === 'limit' || status === 'finished'
  const noun = fullAccess ? 'música' : 'prévia'
  const label = loading
    ? `Carregando ${noun}…`
    : playing
      ? `Pausar ${noun}`
      : status === 'paused'
        ? `Continuar ${noun}`
        : restart
          ? 'Ouvir de novo'
          : status === 'error'
            ? 'Tentar de novo'
            : fullAccess
              ? 'Ouvir com sync'
              : 'Ouvir prévia 30s com sync'

  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex shrink-0 items-center justify-center gap-2 self-start whitespace-nowrap rounded-full px-4 py-2 text-xs font-bold transition-all sm:self-auto ${
        playing || loading
          ? 'border border-cyan-400/50 bg-cyan-400/10 text-cyan-300'
          : 'bg-[#00E5FF] text-[#0B0F19] shadow-[0_0_18px_rgba(0,229,255,0.35)] hover:bg-cyan-300'
      }`}
    >
      {loading ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.25} />
      ) : playing ? (
        <Pause className="h-3.5 w-3.5" fill="currentColor" strokeWidth={0} />
      ) : restart ? (
        <RotateCcw className="h-3.5 w-3.5" strokeWidth={2.25} />
      ) : (
        <Play className="h-3.5 w-3.5" fill="currentColor" strokeWidth={0} />
      )}
      {label}
    </button>
  )
}

function StageIdle() {
  return (
    <div className="flex min-h-[320px] flex-col items-center justify-center gap-4 px-6 py-14 text-center sm:min-h-[420px]">
      <span className="relative flex h-16 w-16 items-center justify-center rounded-2xl border border-cyan-400/30 bg-cyan-400/10 text-[#00E5FF]">
        <span className="absolute inset-0 rounded-2xl bg-cyan-400/20 blur-xl" aria-hidden />
        <Mic2 className="relative h-7 w-7" strokeWidth={1.5} />
      </span>
      <div className="max-w-sm">
        <h2 className="text-lg font-bold text-[#F8FAFC] sm:text-xl">Seu palco de letras está pronto</h2>
        <p className="mt-1.5 text-sm text-[#94A3B8]">
          Pesquise uma música ou toque em uma sugestão para ver a letra completa — e, quando houver sync,
          acompanhe cada verso acendendo no ritmo.
        </p>
      </div>
    </div>
  )
}

function StageSkeleton() {
  return (
    <div className="flex animate-pulse flex-col gap-3 px-4 py-8 sm:px-8" aria-busy aria-label="Carregando letra">
      {['w-3/4', 'w-1/2', 'w-2/3', 'w-5/6', 'w-2/5', 'w-3/5', 'w-1/2'].map((width, i) => (
        <div key={i} className={`h-5 rounded-lg bg-white/[0.05] ${width}`} />
      ))}
    </div>
  )
}

function StageEmpty({ track, onSearchAgain }: { track: LiveLyricsTrack; onSearchAgain: () => void }) {
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-12 text-center sm:py-16">
      <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.04] text-[#94A3B8]">
        <SearchX className="h-6 w-6" strokeWidth={1.5} />
      </span>
      <div className="max-w-sm min-w-0">
        <h3 className="break-words text-base font-bold text-[#F8FAFC] sm:text-lg">
          A letra de “{track.title}” ainda não está na nossa base
        </h3>
        <p className="mt-1.5 text-sm text-[#94A3B8]">
          Tente outra versão da faixa, inclua o nome do artista na busca ou escolha uma das sugestões populares.
        </p>
      </div>
      <button
        type="button"
        onClick={onSearchAgain}
        className="rounded-full border border-cyan-400/40 px-5 py-2 text-sm font-medium text-[#00E5FF] transition-colors hover:bg-cyan-400/10"
      >
        Fazer outra busca
      </button>
    </div>
  )
}

function StageConversionCard({ onSignup }: { onSignup: () => void }) {
  return (
    <div className="border-t border-white/5 p-4 sm:p-5">
      <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-white/5 bg-white/[0.02] p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-400/10 text-[#00E5FF]">
            <SpinningDisc className="h-4 w-4 shrink-0" />
          </span>
          <p className="min-w-0 text-xs leading-relaxed text-[#94A3B8] sm:text-sm">
            <span className="font-semibold text-[#F8FAFC]">Crie sua conta gratuita</span> para ouvir músicas
            completas sem o limite de 30s, fazer ajuste fino de tempo (offset) e montar suas playlists.
          </p>
        </div>
        <button
          type="button"
          onClick={onSignup}
          className="shrink-0 self-start whitespace-nowrap rounded-full bg-white/[0.06] px-4 py-2 text-xs font-bold text-[#F8FAFC] transition-colors hover:bg-[#00E5FF] hover:text-[#0B0F19] sm:self-auto"
        >
          Criar conta grátis
        </button>
      </div>
    </div>
  )
}
