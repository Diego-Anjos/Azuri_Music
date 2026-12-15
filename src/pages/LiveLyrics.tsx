import { FileText, ListMusic, Loader2, Mic2, Radio, Search as SearchIcon, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AuthModal, type AuthMode, type InfoModalKey } from '../components/AuthModal'
import { AzuriInfoModal } from '../components/AzuriInfoModal'
import { LandingFooter } from '../components/landing/LandingFooter'
import { LandingHeader, type LandingNavTarget } from '../components/landing/LandingHeader'
import { LyricsResultRow } from '../components/liveLyrics/LyricsResultRow'
import { LyricsStage } from '../components/liveLyrics/LyricsStage'
import { YoutubeEmbedHost } from '../components/layout/YoutubeEmbedHost'
import { useAuth } from '../contexts/AuthContext'
import { useGuestPreview } from '../hooks/useGuestPreview'
import {
  useLiveLyricsSearch,
  useTrackLyrics,
  type LiveLyricsSearchState,
} from '../hooks/useLiveLyrics'
import type { LiveLyricsTrack } from '../services/liveLyricsService'
const QUICK_PICKS = [
  { label: 'Blinding Lights', artist: 'The Weeknd' },
  { label: 'Shape of You', artist: 'Ed Sheeran' },
  { label: 'Bohemian Rhapsody', artist: 'Queen' },
  { label: 'Flowers', artist: 'Miley Cyrus' },
  { label: 'Evidências', artist: 'Chitãozinho & Xororó' },
] as const

const STAGE_ANCHOR = 'palco-letras'

export function LiveLyrics() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const {
    authModalOpen,
    authModalMode,
    openAuthModal,
    setAuthModalOpen,
    setAuthModalMode,
    isAuthenticated,
  } = useAuth()
  const [activeInfoModal, setActiveInfoModal] = useState<InfoModalKey | null>(null)
  const [selected, setSelected] = useState<LiveLyricsTrack | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const searchQuery = searchParams.get('q') ?? ''
  const search = useLiveLyricsSearch(searchQuery)
  const lyrics = useTrackLyrics(selected)
  const preview = useGuestPreview({ unlimited: isAuthenticated })
  const { pause: pausePreview } = preview

  useEffect(() => {
    if (authModalOpen) pausePreview()
  }, [authModalOpen, pausePreview])

  // Sem seleção, o primeiro resultado sobe direto para o palco.
  useEffect(() => {
    if (selected || search.isLoading) return
    const first = search.results[0]
    if (first) setSelected(first)
  }, [search.results, search.isLoading, selected])

  const setSearchQuery = useCallback(
    (value: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (value) next.set('q', value)
          else next.delete('q')
          return next
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )

  function selectTrack(track: LiveLyricsTrack) {
    if (preview.track && preview.track.id !== track.id) pausePreview()
    setSelected(track)
    if (window.matchMedia('(max-width: 1023px)').matches) {
      document.getElementById(STAGE_ANCHOR)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  function pickSuggestion(query: string) {
    pausePreview()
    setSelected(null)
    setSearchQuery(query)
  }

  function focusSearch() {
    window.scrollTo({ top: 0, behavior: 'smooth' })
    inputRef.current?.focus({ preventScroll: true })
    inputRef.current?.select()
  }

  function goToAuth(mode: AuthMode) {
    pausePreview()
    openAuthModal(mode)
  }

  function handleNavigate(target: LandingNavTarget) {
    if (target === 'letras') {
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    navigate('/explore')
  }

  return (
    <div className="min-h-dvh w-full max-w-full overflow-x-hidden bg-[#080B12] text-[#F8FAFC] supports-[overflow:clip]:overflow-x-clip">
      <YoutubeEmbedHost />
      <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(34,211,238,0.08),_transparent_55%)]" />

      <LandingHeader
        activeNav="letras"
        onNavigate={handleNavigate}
        onLogin={() => goToAuth('login')}
        onSignup={() => goToAuth('signup')}
        onUpload={() => goToAuth('signup')}
        isAuthenticated={isAuthenticated}
      />

      <main className="relative w-full min-w-0 max-w-full">
        {/* Busca dedicada */}
        <section className="mx-auto w-full max-w-7xl px-4 pt-8 sm:px-6 sm:pt-12 lg:px-8">
          <div className="mx-auto flex max-w-3xl flex-col items-center text-center">
            <p className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.25em] text-[#00E5FF]">
              <Mic2 className="h-3.5 w-3.5" strokeWidth={2} />
              Letras ao Vivo · Grátis, sem cadastro
            </p>
            <h1 className="mt-2 text-3xl font-black tracking-tight sm:text-5xl">
              Sinta cada verso{' '}
              <span className="text-cyan-400 drop-shadow-[0_0_14px_rgba(34,211,238,0.5)]">ao vivo</span>
            </h1>
            <p className="mt-3 max-w-xl text-sm text-[#94A3B8] sm:text-base">
              Letras sincronizadas e completas de qualquer música — pesquise e leia na hora.
            </p>
          </div>

          <div className="mx-auto mt-7 w-full max-w-3xl">
            <label className="group flex w-full min-w-0 items-center gap-3 rounded-2xl border border-cyan-400/30 bg-[#0b1220] px-4 py-3.5 shadow-[0_0_30px_rgba(34,211,238,0.08)] transition-all focus-within:border-cyan-400/80 focus-within:shadow-[0_0_36px_rgba(34,211,238,0.28)] sm:px-5 sm:py-4">
              {search.isLoading ? (
                <Loader2 className="h-5 w-5 shrink-0 animate-spin text-[#00E5FF]" strokeWidth={2} />
              ) : (
                <SearchIcon className="h-5 w-5 shrink-0 text-[#00E5FF]" strokeWidth={2} />
              )}
              <input
                ref={inputRef}
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Pesquise qualquer música ou artista para ver a letra..."
                aria-label="Pesquise qualquer música ou artista para ver a letra"
                className="w-full min-w-0 bg-transparent text-base text-[#F8FAFC] outline-none placeholder:text-[#94A3B8]/70 sm:text-lg"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    inputRef.current?.focus()
                  }}
                  aria-label="Limpar busca"
                  className="shrink-0 rounded-full p-1 text-[#94A3B8] transition-colors hover:bg-white/5 hover:text-white"
                >
                  <X className="h-4 w-4" strokeWidth={2} />
                </button>
              )}
            </label>

            <div className="mt-4 flex min-w-0 flex-col items-center gap-2.5 sm:flex-row sm:flex-wrap sm:justify-center">
              <span className="shrink-0 text-xs font-medium text-[#94A3B8]">Teste com 1 clique:</span>
              <div className="no-scrollbar flex w-full min-w-0 gap-2 overflow-x-auto whitespace-nowrap sm:w-auto sm:flex-wrap sm:overflow-visible sm:whitespace-normal sm:justify-center">
                {QUICK_PICKS.map((pick) => (
                  <button
                    key={pick.label}
                    type="button"
                    onClick={() => pickSuggestion(`${pick.label} ${pick.artist}`)}
                    className="shrink-0 truncate rounded-full border border-white/10 bg-white/[0.03] px-3.5 py-1.5 text-xs font-medium text-[#F8FAFC] transition-all hover:border-cyan-400/60 hover:text-cyan-300 hover:shadow-[0_0_14px_rgba(34,211,238,0.2)]"
                  >
                    {pick.label} <span className="text-[#94A3B8]">· {pick.artist}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Resultados + palco */}
        <section className="mx-auto grid w-full min-w-0 max-w-7xl grid-cols-1 items-start gap-6 px-4 pb-16 pt-10 sm:px-6 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)] lg:gap-8 lg:px-8">
          <ResultsPanel search={search} selectedId={selected?.id ?? null} onSelect={selectTrack} />

          <div id={STAGE_ANCHOR} className="w-full min-w-0 scroll-mt-24 lg:sticky lg:top-24">
            <LyricsStage
              key={selected?.id ?? 'idle'}
              track={selected}
              lyrics={lyrics}
              preview={preview}
              onSignup={() => goToAuth('signup')}
              onSearchAgain={focusSearch}
              fullAccess={isAuthenticated}
            />
          </div>
        </section>
      </main>

      <LandingFooter onOpenInfo={setActiveInfoModal} />

      <AuthModal
        mode={authModalMode}
        onModeChange={setAuthModalMode}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={() => {
          setAuthModalOpen(false)
          navigate('/home')
        }}
        onOpenInfo={(key) => setActiveInfoModal(key)}
        isOpen={authModalOpen}
      />

      {activeInfoModal && (
        <AzuriInfoModal
          initialTab={activeInfoModal}
          onClose={() => setActiveInfoModal(null)}
          onSignup={() => {
            setActiveInfoModal(null)
            goToAuth('signup')
          }}
        />
      )}
    </div>
  )
}

function ResultsPanel({
  search,
  selectedId,
  onSelect,
}: {
  search: LiveLyricsSearchState
  selectedId: string | null
  onSelect: (track: LiveLyricsTrack) => void
}) {
  if (!search.isActive) {
    return (
      <aside className="w-full min-w-0 rounded-3xl border border-white/5 bg-[#111827]/60 p-5">
        <p className="flex items-center gap-2 text-sm font-semibold text-[#F8FAFC]">
          <ListMusic className="h-4 w-4 text-[#00E5FF]" strokeWidth={1.75} />
          Resultados
        </p>
        <p className="mt-1.5 text-sm text-[#94A3B8]">
          Digite pelo menos 2 letras ou toque em uma sugestão. Cada faixa mostra o tipo de letra disponível:
        </p>
        <ul className="mt-4 space-y-3 text-sm">
          <li className="flex min-w-0 items-start gap-3">
            <Radio className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" strokeWidth={2} />
            <span className="min-w-0 text-[#94A3B8]">
              <span className="font-semibold text-cyan-300">Sync ao vivo</span> — versos com tempo marcado: toque para
              destacar ou ouça a prévia de 30s no ritmo.
            </span>
          </li>
          <li className="flex min-w-0 items-start gap-3">
            <FileText className="mt-0.5 h-4 w-4 shrink-0 text-[#F8FAFC]" strokeWidth={2} />
            <span className="min-w-0 text-[#94A3B8]">
              <span className="font-semibold text-[#F8FAFC]">Letra completa</span> — a letra inteira, limpa e fácil
              de ler.
            </span>
          </li>
        </ul>
      </aside>
    )
  }

  const hasResults = search.results.length > 0

  return (
    <aside className="w-full min-w-0" aria-live="polite">
      <div className="mb-3 flex min-w-0 items-center justify-between gap-3 text-sm text-[#94A3B8]">
        <span className="truncate">
          {search.isLoading && !hasResults ? (
            <>Buscando “{search.query}”…</>
          ) : (
            <>
              Resultados para <span className="text-[#F8FAFC]">“{search.query}”</span>
            </>
          )}
        </span>
        {hasResults && <span className="shrink-0 text-xs">{search.results.length} faixas</span>}
      </div>

      {hasResults ? (
        <ol className="flex w-full min-w-0 flex-col gap-2 lg:max-h-[calc(100dvh-8rem)] lg:overflow-y-auto lg:pr-1">
          {search.results.map((track) => (
            <LyricsResultRow
              key={track.id}
              track={track}
              availability={search.availability[track.id] ?? 'unknown'}
              isSelected={track.id === selectedId}
              onSelect={() => onSelect(track)}
            />
          ))}
        </ol>
      ) : search.isLoading ? (
        <div className="flex animate-pulse flex-col gap-2" aria-busy>
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="h-[76px] rounded-2xl bg-white/[0.04]" />
          ))}
        </div>
      ) : (
        <div className="rounded-3xl border border-white/5 bg-[#111827]/60 px-5 py-10 text-center">
          <p className="font-semibold text-[#F8FAFC]">Nada encontrado para “{search.query}”.</p>
          <p className="mt-1 text-sm text-[#94A3B8]">
            {search.globalFailed
              ? 'A busca está indisponível agora. Tente novamente em instantes.'
              : 'Confira a grafia ou tente o nome do artista.'}
          </p>
        </div>
      )}
    </aside>
  )
}
