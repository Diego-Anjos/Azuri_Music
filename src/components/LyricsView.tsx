import {
  CheckCircle2,
  ChevronDown,
  Clapperboard,
  ExternalLink,
  Mic2,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { getPlayerAudioElement } from '../contexts/PlayerContext'
import {
  buildExternalLyricsSearchUrl,
  buildLyricsTrackKey,
  clearLyricsCache,
  clearLyricsSession,
  fetchLyrics,
  fetchLyricsFromCandidate,
  getPlainLyricLines,
  isAiSyncCoverageStale,
  normalizeTrackQuery,
  peekLyricsSession,
  recalculateSmartSyncWithAudio,
  saveCustomLrc,
  saveCustomLyrics,
  searchLyricsCandidates,
  shouldUpgradeWithGemini,
  syncLyricsWithGemini,
  type LyricLine,
  type LyricsResult,
  type LyricsSearchCandidate,
} from '../services/lyricsService'
import { usePlayerStore } from '../store/usePlayerStore'

type AiSyncUiStatus = 'idle' | 'listening' | 'done' | 'error' | 'mismatch'

const ICON_STROKE = 1.5

/** Intervalo do relógio da letra (YouTube / <audio>) — destaque cravado na voz. */
const LYRICS_CLOCK_MS = 120

/** Busca binária — O(log n) para destacar o verso ativo. */
function findActiveLineIndex(lines: LyricLine[], currentTime: number): number {
  if (lines.length === 0) return -1
  let lo = 0
  let hi = lines.length - 1
  let active = 0

  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].time <= currentTime) {
      active = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  return active
}

/** <audio> nativo realmente em reprodução (não o stub parado do fallback YouTube). */
function isActiveNativeAudio(
  audio: HTMLAudioElement | null,
): audio is HTMLAudioElement {
  return Boolean(
    audio &&
      !audio.paused &&
      !audio.muted &&
      audio.readyState >= 2 &&
      Number.isFinite(audio.currentTime),
  )
}

type StoreClockSample = {
  baseTime: number
  basePerf: number
  duration: number
  isPlaying: boolean
  /** No Clipe + Letra o tempo vem do vídeo (store), não do <audio> silenciado. */
  preferStoreClock: boolean
}

/**
 * Relógio híbrido: prioriza <audio> nativo; no Clipe/YouTube interpola o
 * currentTime do player (progress × duration) com performance.now().
 * PreferStoreClock (Clipe / Clipe + Letra) sempre segue o vídeo ativo.
 */
function readHybridClock(store: StoreClockSample): {
  currentTime: number
  duration: number
} {
  const audio = getPlayerAudioElement()

  const audioDuration =
    audio && Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : 0
  const duration =
    store.duration > 0
      ? store.duration
      : audioDuration > 0
        ? audioDuration
        : 0

  // Modo padrão: <audio> real quando está tocando
  if (!store.preferStoreClock && isActiveNativeAudio(audio)) {
    return {
      currentTime: audio.currentTime,
      duration: audioDuration || duration,
    }
  }

  // Clipe / Clipe + Letra / áudio parado: clock do player store + interpolação
  let currentTime = store.baseTime
  if (store.isPlaying) {
    currentTime += (performance.now() - store.basePerf) / 1000
  }

  if (duration > 0) {
    currentTime = Math.min(Math.max(0, currentTime), duration)
  } else {
    currentTime = Math.max(0, currentTime)
  }

  return { currentTime, duration }
}

/** Compat: leituras pontuais a partir do estado Zustand (progress 0–1). */
function readAudioClock(
  storeProgress: number,
  storeDuration: number,
  playing = false,
  preferStoreClock = false,
): { currentTime: number; duration: number } {
  const baseTime =
    storeDuration > 0 && Number.isFinite(storeProgress)
      ? storeProgress * storeDuration
      : 0
  return readHybridClock({
    baseTime,
    basePerf: performance.now(),
    duration: storeDuration,
    isPlaying: playing,
    preferStoreClock,
  })
}

type LyricsViewProps = {
  /** Painel embutido no Modo Vídeo (Clipe + Letra) — sem overlay fullscreen. */
  embedded?: boolean
}

export function LyricsView({ embedded = false }: LyricsViewProps) {
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const progress = usePlayerStore((s) => s.progress)
  const duration = usePlayerStore((s) => s.duration)
  const isPlaying = usePlayerStore((s) => s.isPlaying)
  const seekTo = usePlayerStore((s) => s.seekTo)
  const closeLyrics = usePlayerStore((s) => s.closeLyrics)
  const setVideoMode = usePlayerStore((s) => s.setVideoMode)
  const setVideoDisplayMode = usePlayerStore((s) => s.setVideoDisplayMode)
  const isVideoMode = usePlayerStore((s) => s.isVideoMode)

  const [lyrics, setLyrics] = useState<LyricsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showPaste, setShowPaste] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [tapSyncActive, setTapSyncActive] = useState(false)
  const [tapIndex, setTapIndex] = useState(0)
  const [manualTitle, setManualTitle] = useState('')
  const [manualArtist, setManualArtist] = useState('')
  const [manualSearching, setManualSearching] = useState(false)
  const [manualLoadingId, setManualLoadingId] = useState<string | null>(null)
  const [manualCandidates, setManualCandidates] = useState<
    LyricsSearchCandidate[]
  >([])
  const [manualError, setManualError] = useState<string | null>(null)
  const [activeLineIndex, setActiveLineIndex] = useState(-1)
  const [clockTime, setClockTime] = useState(0)
  const [aiSyncStatus, setAiSyncStatus] = useState<AiSyncUiStatus>('idle')
  const [isAiSyncing, setIsAiSyncing] = useState(false)
  const [backendOffline, setBackendOffline] = useState(false)

  const lineRefs = useRef<(HTMLButtonElement | null)[]>([])
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const lastActiveRef = useRef(-1)
  const tapIndexRef = useRef(0)
  const tapSyncActiveRef = useRef(false)
  const tappedLinesRef = useRef<LyricLine[]>([])
  const lyricsRef = useRef<LyricsResult | null>(null)
  const currentTimeRef = useRef(0)
  const trackIdRef = useRef<string | null>(null)
  /** Faixa ativa para a qual a UI pode aplicar resultados de letra/AI-sync. */
  const activeTrackIdRef = useRef<string | null>(null)
  /** Garante uma busca automática por trackKey (não por currentTime/abas). */
  const lastFetchedKeyRef = useRef<string | null>(null)
  const lastSmartDurationRef = useRef(0)
  const autoAiKeyRef = useRef<string | null>(null)
  const aiSyncInFlightRef = useRef(false)
  const storeClockRef = useRef<StoreClockSample>({
    baseTime: 0,
    basePerf: performance.now(),
    duration: 0,
    isPlaying: false,
    preferStoreClock: false,
  })
  const [retryNonce, setRetryNonce] = useState(0)
  const forceRefreshRef = useRef(false)

  const coverUrl = currentTrack?.album?.images?.[0]?.url
  const title = currentTrack?.name ?? 'Nenhuma música'
  const artistName =
    currentTrack?.artists?.map((a) => a.name).join(', ') ?? ''
  const localAudioUrl = usePlayerStore((s) => s.localAudioUrl)
  // Chave de disparo: APENAS id + title + artist (nunca duration — evita 233↔234)
  const trackId = currentTrack?.id ?? null
  const trackName = currentTrack?.name ?? ''
  const trackArtistKey = useMemo(
    () => currentTrack?.artists?.map((a) => a.name).join(', ') ?? '',
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentTrack?.id, currentTrack?.name, artistName],
  )
  const trackKey = useMemo(
    () =>
      trackId
        ? buildLyricsTrackKey(trackId, trackName, trackArtistKey)
        : null,
    [trackId, trackName, trackArtistKey],
  )
  /** Duração estável da metadata da faixa (não o clock YouTube que oscila 1s). */
  const stableDurationMs = currentTrack?.duration_ms ?? 0
  const lyricsRequestIdRef = useRef(0)

  function applyManualQueryDefaults(
    trackName: string,
    trackArtist: string,
  ) {
    const query = normalizeTrackQuery(trackName, trackArtist)
    // Título limpo (query.title): CORE//UNBREAKABLE → CORE UNBREAKABLE, sem truncar
    setManualTitle(query.title || query.titleExact || trackName)
    setManualArtist(query.artistExact || query.artist || trackArtist)
  }
  const hasLiveSync = Boolean(lyrics?.synced && lyrics.lines.length > 0)
  const isAiSynced = Boolean(lyrics?.isAiSynced)
  const isExactSync =
    Boolean(lyrics) &&
    !lyrics!.isEstimated &&
    !isAiSynced &&
    (lyrics!.source === 'custom-lrc' ||
      lyrics!.source === 'custom' ||
      Boolean(lyrics!.source?.includes('lrclib-synced')))

  lyricsRef.current = lyrics
  tapIndexRef.current = tapIndex
  tapSyncActiveRef.current = tapSyncActive
  currentTimeRef.current = clockTime
  trackIdRef.current = currentTrack?.id ?? null

  // Só rebases quando o player store muda — NÃO a cada frame do RAF
  useEffect(() => {
    storeClockRef.current = {
      baseTime:
        duration > 0 && Number.isFinite(progress) ? progress * duration : 0,
      basePerf: performance.now(),
      duration: duration > 0 ? duration : 0,
      isPlaying,
      // Clipe + Letra (embedded) ou modo vídeo: tempo do clipe via store
      preferStoreClock: embedded || isVideoMode,
    }
  }, [progress, duration, isPlaying, currentTrack?.id, embedded, isVideoMode])

  useEffect(() => {
    // Troca de faixa: libera flag local. NÃO aborta fetch/AI-Sync em voo —
    // inFlightRequests / inFlightAiSync completam e o requestId descarta setState.
    aiSyncInFlightRef.current = false

    if (!currentTrack || !trackKey) {
      lyricsRequestIdRef.current += 1
      activeTrackIdRef.current = null
      lastFetchedKeyRef.current = null
      setLyrics(null)
      setError(null)
      setLoading(false)
      setShowPaste(false)
      setTapSyncActive(false)
      setTapIndex(0)
      setActiveLineIndex(-1)
      setClockTime(0)
      setManualTitle('')
      setManualArtist('')
      setManualCandidates([])
      setManualError(null)
      setManualSearching(false)
      setManualLoadingId(null)
      setAiSyncStatus('idle')
      setIsAiSyncing(false)
      setBackendOffline(false)
      tappedLinesRef.current = []
      lastSmartDurationRef.current = 0
      return
    }

    const targetTrackId = currentTrack.id
    const targetTrackKey = trackKey
    const targetTrackName = currentTrack.name
    const targetArtistName =
      currentTrack.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
      currentTrack.artists?.[0]?.name ||
      ''
    const targetAlbumName = currentTrack.album?.name
    // Metadata estável — NÃO usar usePlayerStore.duration (oscila 233↔234)
    const targetDurationMs =
      stableDurationMs > 0 ? stableDurationMs : currentTrack.duration_ms
    activeTrackIdRef.current = targetTrackId

    setShowPaste(false)
    setPasteText('')
    setTapSyncActive(false)
    setTapIndex(0)
    tappedLinesRef.current = []
    lastActiveRef.current = -1
    lastSmartDurationRef.current = 0
    setAiSyncStatus('idle')
    setIsAiSyncing(false)
    setActiveLineIndex(-1)
    applyManualQueryDefaults(targetTrackName, targetArtistName)
    setManualCandidates([])
    setManualError(null)
    autoAiKeyRef.current = null

    const forceRefresh = forceRefreshRef.current
    if (forceRefresh) {
      forceRefreshRef.current = false
      clearLyricsSession(targetTrackKey)
      lastFetchedKeyRef.current = null
    }

    // Hit de sessão → UI imediata (troca Clipe ↔ Letras sem nova rede)
    if (!forceRefresh) {
      const sessionHit = peekLyricsSession(targetTrackKey)
      if (sessionHit === 'not_found') {
        lastFetchedKeyRef.current = targetTrackKey
        setLyrics(null)
        setError('Letra indisponível para esta faixa')
        setLoading(false)
        return
      }
      if (sessionHit && sessionHit.lines.length > 0) {
        lastFetchedKeyRef.current = targetTrackKey
        setLyrics(sessionHit)
        setError(null)
        setLoading(false)
        if (sessionHit.isAiSynced) setAiSyncStatus('done')
        return
      }

      // Já concluímos busca desta faixa (id+title+artist) — ignore duration flicker
      if (lastFetchedKeyRef.current === targetTrackKey) {
        setLoading(false)
        return
      }
    }

    const requestId = ++lyricsRequestIdRef.current
    setLyrics(null)
    setError(null)
    setLoading(true)

    async function load() {
      try {
        // Cascata sem AbortSignal do effect — search + /api/lyrics têm de correr
        // mesmo se o React remountar ou a duration do player oscilar.
        let result = await fetchLyrics({
          trackId: targetTrackId,
          trackName: targetTrackName,
          artistName: targetArtistName,
          albumName: targetAlbumName,
          durationMs: targetDurationMs,
          trackKey: targetTrackKey,
          forceRefresh,
        })

        if (
          requestId !== lyricsRequestIdRef.current ||
          activeTrackIdRef.current !== targetTrackId
        ) {
          return
        }

        const liveDuration = usePlayerStore.getState().duration
        const audioDuration =
          liveDuration > 0
            ? liveDuration
            : targetDurationMs > 0
              ? targetDurationMs / 1000
              : 0

        if (result?.isEstimated && audioDuration > 0) {
          result = await recalculateSmartSyncWithAudio(result, audioDuration, {
            audioUrl: usePlayerStore.getState().localAudioUrl,
            audioElement: getPlayerAudioElement(),
          })
          if (
            requestId !== lyricsRequestIdRef.current ||
            activeTrackIdRef.current !== targetTrackId
          ) {
            return
          }
          lastSmartDurationRef.current = audioDuration
        }

        if (
          requestId !== lyricsRequestIdRef.current ||
          activeTrackIdRef.current !== targetTrackId
        ) {
          return
        }

        const hasVerses = Boolean(result && result.lines.length > 0)
        setLyrics(hasVerses ? result : null)
        if (!hasVerses) {
          setError('Letra indisponível para esta faixa')
        } else if (result?.isAiSynced) {
          setAiSyncStatus('done')
        }
        lastFetchedKeyRef.current = targetTrackKey
      } catch (error) {
        console.warn('[Azuri Lyrics]', 'LyricsView.load', error)
        if (
          requestId !== lyricsRequestIdRef.current ||
          activeTrackIdRef.current !== targetTrackId
        ) {
          return
        }
        setLyrics(null)
        setError('Letra indisponível para esta faixa')
        lastFetchedKeyRef.current = targetTrackKey
      } finally {
        if (requestId === lyricsRequestIdRef.current) {
          setLoading(false)
        }
      }
    }

    void load()

    return () => {
      // Não abortar a cascata — só invalidar setState via requestId na troca de faixa
    }
    // deps: apenas trackKey (id+title+artist) + retry — NUNCA duration
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey, retryNonce])

  // Clock 120ms: <audio> nativo OU vídeo YouTube (Clipe / Clipe + Letra)
  useEffect(() => {
    let timer = 0
    let running = true

    const tick = () => {
      if (!running) return
      const { currentTime: now } = readHybridClock(storeClockRef.current)
      setClockTime(now)

      const current = lyricsRef.current
      if (tapSyncActiveRef.current) {
        setActiveLineIndex(
          Math.min(
            tapIndexRef.current,
            Math.max((current?.lines.length ?? 1) - 1, 0),
          ),
        )
      } else if (current?.synced && current.lines.length > 0) {
        setActiveLineIndex(findActiveLineIndex(current.lines, now))
      } else {
        setActiveLineIndex(-1)
      }
    }

    tick()
    if (isPlaying || tapSyncActive) {
      timer = window.setInterval(tick, LYRICS_CLOCK_MS)
    }

    return () => {
      running = false
      if (timer) window.clearInterval(timer)
    }
  }, [isPlaying, tapSyncActive, lyrics?.lines, embedded, isVideoMode])

  // Quando o player revela a duração real, recalcula smart sync (sem depender de progress)
  useEffect(() => {
    const targetTrackId = currentTrack?.id ?? null
    const { duration: audioDuration } = readAudioClock(
      usePlayerStore.getState().progress,
      duration,
    )
    if (audioDuration <= 0) return
    if (Math.abs(audioDuration - lastSmartDurationRef.current) < 0.5) return

    let cancelled = false
    lastSmartDurationRef.current = audioDuration

    void (async () => {
      const prev = lyricsRef.current
      if (!prev?.isEstimated || prev.isAiSynced || !prev.plainText) return
      const next = await recalculateSmartSyncWithAudio(prev, audioDuration, {
        audioUrl: localAudioUrl,
        audioElement: getPlayerAudioElement(),
      })
      // Não sobrescrever se o Gemini já alinhou ou a faixa mudou
      if (
        cancelled ||
        activeTrackIdRef.current !== targetTrackId ||
        lyricsRef.current?.isAiSynced
      ) {
        return
      }
      setLyrics(next)
    })()

    return () => {
      cancelled = true
    }
  }, [duration, currentTrack?.id, localAudioUrl])

  // Scroll suave para o verso ativo — apenas no container rolável das letras
  useEffect(() => {
    if (!isPlaying && !tapSyncActive) return
    if (activeLineIndex < 0 || activeLineIndex === lastActiveRef.current) return
    lastActiveRef.current = activeLineIndex

    const lineEl = lineRefs.current[activeLineIndex]
    const container = scrollContainerRef.current
    if (!lineEl || !container) return

    const containerRect = container.getBoundingClientRect()
    const lineRect = lineEl.getBoundingClientRect()
    const nextTop =
      container.scrollTop +
      (lineRect.top - containerRect.top) -
      containerRect.height / 2 +
      lineRect.height / 2

    container.scrollTo({ top: nextTop, behavior: 'smooth' })
  }, [activeLineIndex, isPlaying, tapSyncActive])

  function resolveTrackDurationSec(): number {
    const { duration: audioDuration } = readAudioClock(
      progress,
      duration,
      isPlaying,
      embedded || isVideoMode,
    )
    if (audioDuration > 0) return audioDuration
    if (duration > 0) return duration
    if ((currentTrack?.duration_ms ?? 0) > 0) {
      return currentTrack!.duration_ms! / 1000
    }
    return 0
  }

  function resolveCurrentAudioSrc(): string | null {
    const audio = getPlayerAudioElement()
    const fromElement = (audio?.currentSrc || audio?.src || '').trim()
    if (fromElement && !/^blob:/i.test(fromElement)) return fromElement

    const fromStore = localAudioUrl?.trim()
    if (fromStore && !/^blob:/i.test(fromStore)) return fromStore

    const trackAny = currentTrack as
      | (typeof currentTrack & {
          streamUrl?: string
          previewUrl?: string
          audioUrl?: string
        })
      | null
    const fromTrack = (
      trackAny?.streamUrl ||
      trackAny?.previewUrl ||
      trackAny?.audioUrl ||
      ''
    ).trim()
    if (fromTrack && !/^blob:/i.test(fromTrack)) return fromTrack

    // Vazio → backend resolve stream por title+artist
    return ''
  }

  async function runAiSync(options?: { force?: boolean }) {
    if (!currentTrack || !lyrics) return
    if (aiSyncInFlightRef.current) return

    const trackDurationSec = resolveTrackDurationSec()
    const staleAi = isAiSyncCoverageStale(
      lyrics,
      trackDurationSec > 0 ? trackDurationSec : undefined,
    )
    if (!options?.force && lyrics.isAiSynced && !staleAi) return

    const targetTrackId = currentTrack.id
    const plainLines = getPlainLyricLines(lyrics)
    if (plainLines.length === 0) {
      setAiSyncStatus('error')
      return
    }

    const audioSrc = resolveCurrentAudioSrc()
    aiSyncInFlightRef.current = true
    setIsAiSyncing(true)
    setAiSyncStatus('listening')
    setBackendOffline(false)

    try {
      // Sem AbortSignal do React — timeout 40s interno em lyricsService
      const outcome = await syncLyricsWithGemini(
        currentTrack,
        plainLines,
        audioSrc,
        {
          force: options?.force === true || staleAi,
          durationSec: trackDurationSec > 0 ? trackDurationSec : undefined,
        },
      )

      // Faixa mudou: sync pode continuar em background (cache), só não atualiza UI
      if (activeTrackIdRef.current !== targetTrackId) return

      if (outcome.status === 'mismatch') {
        setAiSyncStatus('mismatch')
        setError(
          outcome.reason ||
            'A letra encontrada não corresponde ao áudio desta faixa. Troque ou busque outra versão.',
        )
        return
      }

      if (outcome.status !== 'ok') {
        setAiSyncStatus('error')
        return
      }

      // Atualiza só timestamps — sem resetar scroll / sem piscar a lista
      setLyrics((prev) => {
        const next = outcome.lyrics
        if (
          prev &&
          prev.lines.length === next.lines.length &&
          prev.lines.every((line, i) => line.text === next.lines[i]?.text)
        ) {
          return {
            ...next,
            lines: next.lines.map((line, i) => ({
              text: prev.lines[i]?.text ?? line.text,
              time: line.time,
            })),
          }
        }
        return next
      })
      setAiSyncStatus('done')
      setError(null)
    } catch (error) {
      if (activeTrackIdRef.current !== targetTrackId) return
      const message =
        error instanceof Error ? error.message : String(error ?? '')
      const offline =
        /failed to fetch|networkerror|load failed|err_connection/i.test(
          message,
        ) || error instanceof TypeError

      if (offline) {
        setBackendOffline(true)
      }
      setAiSyncStatus('error')
    } finally {
      aiSyncInFlightRef.current = false
      if (activeTrackIdRef.current === targetTrackId) {
        setIsAiSyncing(false)
      }
    }
  }

  // Upgrade automático: letra sem timestamps nativos (ex.: Genius) → Gemini 2.5 Flash
  // Também re-sincroniza cache AI truncado / comprimido demais vs duração real
  useEffect(() => {
    if (!currentTrack || loading) return
    const trackDurationSec = resolveTrackDurationSec()
    if (!shouldUpgradeWithGemini(lyrics, trackDurationSec || undefined)) return
    if (isExactSync && !isAiSyncCoverageStale(lyrics, trackDurationSec || undefined)) {
      return
    }

    const stale = isAiSyncCoverageStale(lyrics, trackDurationSec || undefined)
    const key = `${currentTrack.id}::${lyrics?.source ?? ''}::${lyrics?.lines.length ?? 0}::${stale ? 'stale' : 'fresh'}::${Math.round(trackDurationSec || 0)}`
    if (autoAiKeyRef.current === key) return
    autoAiKeyRef.current = key

    console.debug('[Azuri Lyrics]', 'gemini.sync', 'start', {
      source: lyrics?.source,
      lines: lyrics?.lines.length,
      durationSec: trackDurationSec,
      force: stale,
    })

    let cancelled = false
    void (async () => {
      await runAiSync({ force: stale })
      if (cancelled) return
      console.debug('[Azuri Lyrics]', 'gemini.sync', 'done')
    })()

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentTrack?.id,
    // Metadata estável — não o clock YouTube (233↔234)
    stableDurationMs,
    loading,
    lyrics?.isEstimated,
    lyrics?.isAiSynced,
    lyrics?.source,
    lyrics?.lines?.length,
    localAudioUrl,
  ])

  function markTapAtCurrentTime() {
    const current = lyricsRef.current
    if (!current || !tapSyncActiveRef.current) return

    const index = tapIndexRef.current
    if (index >= current.lines.length) return

    const nextLine: LyricLine = {
      time: Number(currentTimeRef.current.toFixed(3)),
      text: current.lines[index].text,
    }

    const updated = [...tappedLinesRef.current]
    updated[index] = nextLine
    tappedLinesRef.current = updated

    const nextIndex = index + 1
    tapIndexRef.current = nextIndex
    setTapIndex(nextIndex)

    if (nextIndex >= current.lines.length) {
      const trackId = trackIdRef.current
      const finalLines = current.lines.map((line, i) => updated[i] ?? line)
      if (trackId) {
        // Converte para LRC e persiste em azuri_custom_lrc_${trackId}
        const saved = saveCustomLrc(trackId, finalLines)
        if (saved) setLyrics(saved)
      }
      tapSyncActiveRef.current = false
      setTapSyncActive(false)
      setTapIndex(0)
      tappedLinesRef.current = []
      lastActiveRef.current = -1
    }
  }

  useEffect(() => {
    if (!tapSyncActive) return

    function onKeyDown(event: KeyboardEvent) {
      if (event.code !== 'Space' && event.key !== ' ') return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable)
      ) {
        return
      }
      event.preventDefault()
      markTapAtCurrentTime()
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [tapSyncActive])

  useEffect(() => {
    function onEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable)
      ) {
        return
      }
      closeLyrics()
    }

    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [closeLyrics])

  function handleLineClick(line: LyricLine) {
    if (tapSyncActive || !hasLiveSync) return
    const audioDuration = resolveTrackDurationSec()
    if (audioDuration <= 0) return
    const targetTime = Math.max(0, line.time)
    seekTo(Math.min(1, Math.max(0, targetTime / audioDuration)))
  }

  function cancelTapSync() {
    tapSyncActiveRef.current = false
    setTapSyncActive(false)
    setTapIndex(0)
    tappedLinesRef.current = []
  }

  function handleSaveCustom() {
    if (!currentTrack) return
    const { duration: audioDuration } = readAudioClock(progress, duration)
    const saved = saveCustomLyrics(
      currentTrack.id,
      pasteText,
      audioDuration > 0 ? audioDuration : undefined,
    )
    const hasVerses = Boolean(saved && saved.lines.length > 0)
    setLyrics(hasVerses ? saved : null)
    setShowPaste(false)
    setError(hasVerses ? null : 'Letra não encontrada')
    lastActiveRef.current = -1
  }

  async function handleManualSearch() {
    const q = `${manualArtist.trim()} ${manualTitle.trim()}`.trim()
    if (!q) {
      setManualError('Indica título e artista para pesquisar.')
      return
    }
    if (!currentTrack) return

    // Limpa not_found em memória + caches; força nova cascata de rede
    if (trackKey) clearLyricsSession(trackKey)
    clearLyricsCache(currentTrack.id, trackKey ?? undefined)
    lastFetchedKeyRef.current = null

    setManualSearching(true)
    setManualError(null)
    setManualCandidates([])
    setError(null)
    setLoading(true)

    const playerDuration = usePlayerStore.getState().duration
    const durationMs =
      playerDuration > 0
        ? Math.round(playerDuration * 1000)
        : currentTrack.duration_ms

    const direct = await fetchLyrics({
      trackId: currentTrack.id,
      trackName: manualTitle.trim() || currentTrack.name,
      artistName:
        manualArtist.trim() ||
        currentTrack.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
        '',
      albumName: currentTrack.album?.name,
      durationMs,
      trackKey: trackKey ?? undefined,
      forceRefresh: true,
    })

    if (direct && direct.lines.length > 0) {
      setLyrics(direct)
      setError(null)
      setLoading(false)
      lastFetchedKeyRef.current = trackKey
      if (direct.isAiSynced) setAiSyncStatus('done')
    } else {
      setLyrics(null)
      setLoading(false)
    }

    const candidates = await searchLyricsCandidates(q)
    setManualCandidates(candidates)
    setManualSearching(false)

    if ((!direct || direct.lines.length === 0) && candidates.length === 0) {
      setManualError(
        'Nenhum resultado. Ajusta o nome ou tenta colar a letra manualmente.',
      )
      setError('Letra indisponível para esta faixa')
    }
  }

  async function handleSelectCandidate(candidate: LyricsSearchCandidate) {
    if (!currentTrack) return

    setManualLoadingId(candidate.id)
    setManualError(null)

    const playerDuration = usePlayerStore.getState().duration
    const durationMs =
      playerDuration > 0
        ? Math.round(playerDuration * 1000)
        : currentTrack.duration_ms

    const result = await fetchLyricsFromCandidate({
      trackId: currentTrack.id,
      candidate,
      durationMs,
    })

    setManualLoadingId(null)

    if (!result || result.lines.length === 0) {
      setManualError('Não foi possível carregar esta versão da letra.')
      return
    }

    setLyrics(result)
    setError(null)
    setShowPaste(false)
    lastActiveRef.current = -1
    setAiSyncStatus('idle')
    autoAiKeyRef.current = null
    if (playerDuration > 0) lastSmartDurationRef.current = playerDuration
  }

  function handleRetryLyricsSearch() {
    if (!currentTrack || !trackKey) return
    clearLyricsCache(currentTrack.id, trackKey)
    clearLyricsSession(trackKey)
    lastFetchedKeyRef.current = null
    forceRefreshRef.current = true
    setError(null)
    setLyrics(null)
    setRetryNonce((value) => value + 1)
  }

  function handleSwapLyrics() {
    if (!currentTrack) return

    clearLyricsCache(currentTrack.id, trackKey ?? undefined)
    lastFetchedKeyRef.current = null
    setLyrics(null)
    setError('Escolhe outra versão da letra ou cola o texto correto.')
    setShowPaste(false)
    setPasteText('')
    setTapSyncActive(false)
    setTapIndex(0)
    tappedLinesRef.current = []
    lastActiveRef.current = -1
    setManualCandidates([])
    setManualError(null)
    setAiSyncStatus('idle')
    autoAiKeyRef.current = null
    applyManualQueryDefaults(
      currentTrack.name,
      currentTrack.artists?.map((a) => a.name).join(', ') ?? '',
    )
  }

  const searchUrl = buildExternalLyricsSearchUrl(title, artistName)
  const syncedLines = lyrics?.lines ?? []
  const hasSyncedVerses = syncedLines.length > 0
  // Toolbar só com versos reais; lista vazia = painel de busca (nunca tela preta)
  const showSyncToolbar = Boolean(hasSyncedVerses && !tapSyncActive)
  const showManualFallback =
    Boolean(currentTrack) && !loading && !hasSyncedVerses
  const trackDurationSec = resolveTrackDurationSec()
  const lastSyncedTime = syncedLines[syncedLines.length - 1]?.time ?? 0
  const showInstrumentalOutro =
    !tapSyncActive &&
    hasLiveSync &&
    hasSyncedVerses &&
    activeLineIndex === syncedLines.length - 1 &&
    clockTime >= lastSyncedTime &&
    trackDurationSec > 0 &&
    trackDurationSec - lastSyncedTime > 2.5 &&
    clockTime < trackDurationSec - 0.25

  async function handleOpenVideoClip() {
    closeLyrics()
    if (!isVideoMode) {
      await setVideoMode(true)
    }
    setVideoDisplayMode('split-lyrics')
  }

  return (
    <div
      className={
        embedded
          ? 'relative flex h-full min-h-0 flex-col overflow-hidden bg-[#080B12]/60'
          : 'fixed top-0 right-0 bottom-30 left-0 z-40 flex flex-col overflow-hidden bg-[#080B12]/98 backdrop-blur-2xl md:left-60 md:bottom-20 lg:left-64'
      }
    >
      {coverUrl && !embedded && (
        <div
          className="pointer-events-none absolute inset-0 scale-110 bg-cover bg-center opacity-25 blur-3xl"
          style={{ backgroundImage: `url(${coverUrl})` }}
          aria-hidden
        />
      )}
      {!embedded && (
        <div className="pointer-events-none absolute inset-0 bg-[#080B12]/80" />
      )}

      {/* Cabeçalho fixo — nunca rola com as letras */}
      <header
        className={`relative z-20 shrink-0 border-b border-white/10 bg-[#080B12]/95 ${
          embedded ? 'px-3 pt-3 pb-2' : 'px-4 pt-4 pb-3 sm:px-8 sm:pt-5'
        }`}
      >
        <div className="flex items-center gap-3">
          {coverUrl ? (
            <img
              src={coverUrl}
              alt=""
              className="h-11 w-11 shrink-0 rounded-lg object-cover shadow-lg sm:h-12 sm:w-12"
            />
          ) : (
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-white/10 sm:h-12 sm:w-12">
              <Mic2 className="size-5 text-[#94A3B8]" strokeWidth={ICON_STROKE} />
            </div>
          )}

          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-bold text-white sm:text-base">
              {title}
            </h2>
            <p className="truncate text-xs text-gray-400 sm:text-sm">
              {artistName || '—'}
            </p>
          </div>

          {!embedded && (
            <button
              type="button"
              onClick={() => void handleOpenVideoClip()}
              title="Ver clipe com letra"
              aria-label="Ver clipe"
              disabled={!currentTrack}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-2 text-cyan-300 transition-all hover:border-cyan-400/60 hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Clapperboard className="size-4" strokeWidth={ICON_STROKE} />
              <span className="hidden text-xs font-semibold sm:inline">
                Ver Clipe
              </span>
            </button>
          )}

          {!embedded && (
            <button
              type="button"
              onClick={closeLyrics}
              title="Fechar letras (Esc)"
              aria-label="Fechar letras"
              className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-white/10 bg-white/10 px-3.5 py-2 text-white transition-all hover:border-cyan-400/50 hover:bg-cyan-500/20 hover:text-cyan-300"
            >
              <ChevronDown className="size-4" strokeWidth={ICON_STROKE} />
              <span className="text-xs font-semibold">Fechar</span>
            </button>
          )}
        </div>

        {backendOffline && (
          <p
            role="status"
            className="mt-2 text-[11px] text-amber-200/80"
          >
            Backend offline (porta 3001) — inicie o servidor para usar a IA.
          </p>
        )}

        {showSyncToolbar && (
          <div className="mt-3 flex min-w-0 items-center justify-between gap-3 border-t border-white/5 pt-3">
            <div className="min-w-0 flex-1 overflow-hidden">
              {isAiSyncing || aiSyncStatus === 'listening' ? (
                <span className="inline-flex max-w-full animate-pulse items-center gap-1.5 truncate rounded-full border border-violet-400/50 bg-gradient-to-r from-cyan-400/20 to-violet-500/25 px-3 py-1 text-[11px] font-semibold text-cyan-100">
                  <Sparkles
                    className="size-3.5 shrink-0 text-cyan-300"
                    strokeWidth={ICON_STROKE}
                  />
                  <span className="truncate">Ouvindo faixa...</span>
                </span>
              ) : aiSyncStatus === 'mismatch' ? (
                <span className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-amber-400/50 bg-amber-400/10 px-3 py-1 text-[11px] font-semibold text-amber-200">
                  <span className="truncate">Letra ≠ áudio</span>
                </span>
              ) : isAiSynced || aiSyncStatus === 'done' ? (
                <span className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-cyan-400/40 bg-cyan-400/15 px-3 py-1 text-[11px] font-semibold tracking-wide text-cyan-300 shadow-[0_0_14px_rgba(34,211,238,0.25)]">
                  <Sparkles
                    className="size-3.5 shrink-0 text-cyan-300"
                    strokeWidth={ICON_STROKE}
                  />
                  <span className="truncate">Sincronizado com Gemini</span>
                </span>
              ) : aiSyncStatus === 'error' ? (
                <span className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-cyan-400/25 bg-cyan-400/10 px-3 py-1 text-[11px] font-medium tracking-wide text-cyan-300">
                  <span className="truncate">Letra sincronizada</span>
                </span>
              ) : isExactSync ? (
                <span className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-cyan-400/25 bg-cyan-400/10 px-3 py-1 text-[11px] font-medium tracking-wide text-cyan-300">
                  <CheckCircle2
                    className="size-3.5 shrink-0 text-cyan-400"
                    strokeWidth={ICON_STROKE}
                  />
                  <span className="truncate">Letra sincronizada</span>
                </span>
              ) : shouldUpgradeWithGemini(lyrics, trackDurationSec || undefined) ? (
                <span className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-violet-400/40 bg-gradient-to-r from-cyan-400/10 to-violet-500/15 px-3 py-1 text-[11px] font-semibold text-cyan-200">
                  <Sparkles
                    className="size-3.5 shrink-0 text-violet-300"
                    strokeWidth={ICON_STROKE}
                  />
                  <span className="truncate">Sincronizando com IA...</span>
                </span>
              ) : (
                <span className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-cyan-400/25 bg-cyan-400/10 px-3 py-1 text-[11px] font-medium tracking-wide text-cyan-300">
                  <CheckCircle2
                    className="size-3.5 shrink-0 text-cyan-400"
                    strokeWidth={ICON_STROKE}
                  />
                  <span className="truncate">Letra sincronizada</span>
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={handleSwapLyrics}
              title="Remover esta letra e buscar outra versão"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 px-3 py-1 text-[11px] font-medium whitespace-nowrap text-[#94A3B8] transition-colors hover:border-cyan-400/40 hover:text-cyan-300"
            >
              <RefreshCw className="size-3" strokeWidth={ICON_STROKE} />
              Trocar letra
            </button>
          </div>
        )}

        {tapSyncActive && lyrics && (
          <div className="no-scrollbar mt-3 flex items-center gap-3 overflow-x-auto border-t border-cyan-400/20 pt-3">
            <p className="shrink-0 text-sm whitespace-nowrap text-[#F8FAFC]">
              Marca o verso{' '}
              <span className="font-bold text-cyan-400">
                {Math.min(tapIndex + 1, lyrics.lines.length)}/
                {lyrics.lines.length}
              </span>
              <span className="text-[#94A3B8]"> · Espaço</span>
            </p>
            <button
              type="button"
              onClick={markTapAtCurrentTime}
              className="shrink-0 rounded-full bg-cyan-400 px-4 py-1.5 text-sm font-bold whitespace-nowrap text-gray-900 transition-transform hover:scale-105"
            >
              Marcar verso atual
            </button>
            <button
              type="button"
              onClick={cancelTapSync}
              className="shrink-0 rounded-full border border-white/15 px-3 py-1.5 text-sm whitespace-nowrap text-[#94A3B8] hover:text-white"
            >
              Cancelar
            </button>
          </div>
        )}
      </header>

      {/* Só esta área rola — pb-28 centraliza o último verso longe da borda */}
      <div
        ref={scrollContainerRef}
        className="relative z-10 min-h-0 flex-1 overflow-y-auto scroll-smooth px-5 py-20 pb-28 sm:px-12 sm:py-28 sm:pb-28 md:px-20"
        style={{
          maskImage:
            'linear-gradient(to bottom, transparent, black 10%, black 88%, transparent)',
          WebkitMaskImage:
            'linear-gradient(to bottom, transparent, black 10%, black 88%, transparent)',
        }}
      >
        {!currentTrack && (
          <p className="text-center text-lg text-[#94A3B8]">
            Reproduza uma faixa para ver a letra.
          </p>
        )}

        {currentTrack && loading && (
          <p className="text-center text-lg text-cyan-400">A procurar letra…</p>
        )}

        {currentTrack && !loading && hasSyncedVerses && (
          <div className="mx-auto max-w-3xl space-y-5 pb-4 sm:space-y-6">
            {syncedLines.map((line, index) => {
              const isLastLine = index === syncedLines.length - 1
              const isActive = index === activeLineIndex && !tapSyncActive
              const isPendingTap = tapSyncActive && index === tapIndex
              const isTapped = tapSyncActive && index < tapIndex
              const softLast =
                Boolean(showInstrumentalOutro && isLastLine && isActive)

              const className =
                isActive || isPendingTap
                  ? softLast
                    ? 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-cyan-400/80 opacity-90 transition-colors duration-300 sm:text-2xl md:text-3xl'
                    : 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-cyan-400 opacity-100 drop-shadow-[0_0_12px_rgba(34,211,238,0.4)] transition-colors duration-100 sm:text-2xl md:text-3xl'
                  : isTapped
                    ? 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-white/50 transition-colors duration-100 sm:text-2xl md:text-3xl'
                    : 'min-w-0 flex-1 cursor-pointer text-left text-xl font-bold leading-relaxed text-white/30 transition-colors duration-100 hover:text-white/70 sm:text-2xl md:text-3xl'

              return (
                <div
                  key={`${line.text}-${index}`}
                  className="relative flex flex-col items-stretch"
                >
                  <button
                    type="button"
                    ref={(el) => {
                      lineRefs.current[index] = el
                    }}
                    onClick={() =>
                      tapSyncActive
                        ? markTapAtCurrentTime()
                        : handleLineClick(line)
                    }
                    className={className}
                  >
                    {line.text}
                  </button>
                  {showInstrumentalOutro && isLastLine && (
                    <div
                      role="status"
                      aria-label="Trecho instrumental"
                      className="mt-5 inline-flex w-fit items-center gap-2 self-start rounded-full border border-white/10 bg-white/5 px-3.5 py-1.5 text-[11px] font-medium tracking-wide text-[#94A3B8] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl"
                    >
                      <span aria-hidden className="text-cyan-400/80">
                        ♪
                      </span>
                      Instrumental
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {showManualFallback && (
          <div className="mx-auto flex w-full max-w-lg flex-col items-center gap-5 px-2 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full border border-white/10 bg-white/5 backdrop-blur-xl">
              <Mic2
                className="size-7 text-[#94A3B8]"
                strokeWidth={ICON_STROKE}
              />
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 px-5 py-4 shadow-[0_0_40px_rgba(34,211,238,0.08)] backdrop-blur-xl">
              <h3 className="mb-2 text-xl font-bold text-[#F8FAFC]">
                Letra indisponível para esta faixa
              </h3>
              <p className="text-sm text-[#94A3B8]">
                {error && error !== 'Letra indisponível para esta faixa'
                  ? error
                  : 'Não encontrámos a letra automaticamente. Podes tentar de novo ou ajustar o título/artista.'}
              </p>
              <button
                type="button"
                onClick={handleRetryLyricsSearch}
                className="mt-4 inline-flex items-center justify-center gap-2 rounded-full border border-cyan-400/40 bg-cyan-400/10 px-4 py-2 text-sm font-semibold text-cyan-300 transition-colors hover:border-cyan-400/70 hover:bg-cyan-400/20"
              >
                <RefreshCw className="size-4" strokeWidth={ICON_STROKE} />
                Tentar novamente
              </button>
            </div>

            <div className="w-full rounded-2xl border border-white/10 bg-white/5 p-4 text-left shadow-[0_0_40px_rgba(34,211,238,0.08)] backdrop-blur-xl sm:p-5">
              <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-cyan-300/80">
                Buscador Azuri
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-left">
                  <span className="mb-1.5 block text-[11px] font-medium uppercase tracking-wider text-[#94A3B8]">
                    Título
                  </span>
                  <input
                    type="text"
                    value={manualTitle}
                    onChange={(e) => setManualTitle(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-2.5 text-sm text-white outline-none placeholder:text-gray-600 focus:border-cyan-400/50"
                    placeholder="Nome da faixa"
                  />
                </label>
                <label className="block text-left">
                  <span className="mb-1.5 block text-[11px] font-medium uppercase tracking-wider text-[#94A3B8]">
                    Artista
                  </span>
                  <input
                    type="text"
                    value={manualArtist}
                    onChange={(e) => setManualArtist(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-2.5 text-sm text-white outline-none placeholder:text-gray-600 focus:border-cyan-400/50"
                    placeholder="Artista principal"
                  />
                </label>
              </div>
              <button
                type="button"
                onClick={() => void handleManualSearch()}
                disabled={manualSearching}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-full bg-cyan-400 px-5 py-2.5 text-sm font-bold text-[#080B12] transition-all hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Search className="size-4" strokeWidth={ICON_STROKE} />
                {manualSearching ? 'A buscar…' : 'Buscar no Azuri'}
              </button>

              {manualError && (
                <p className="mt-3 text-sm text-amber-300/90">{manualError}</p>
              )}

              {manualCandidates.length > 0 && (
                <ul className="mt-4 max-h-64 space-y-2 overflow-y-auto pr-1">
                  {manualCandidates.map((candidate) => {
                    const loadingThis = manualLoadingId === candidate.id
                    return (
                      <li key={`${candidate.source}-${candidate.id}`}>
                        <button
                          type="button"
                          onClick={() => void handleSelectCandidate(candidate)}
                          disabled={manualLoadingId != null}
                          className="flex w-full items-start justify-between gap-3 rounded-xl border border-white/10 bg-black/30 px-3 py-3 text-left transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/5 disabled:opacity-60"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-white">
                              {candidate.title}
                            </p>
                            <p className="truncate text-xs text-[#94A3B8]">
                              {candidate.artist}
                            </p>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              <span className="rounded-full border border-white/10 px-2 py-0.5 text-[10px] uppercase tracking-wide text-gray-400">
                                {candidate.source === 'genius'
                                  ? 'Genius'
                                  : 'LRCLIB'}
                              </span>
                              {candidate.hasSynced && (
                                <span className="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-cyan-300">
                                  Sincronizada
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="shrink-0 text-xs font-medium text-cyan-300">
                            {loadingThis ? '…' : 'Usar'}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            {!showPaste ? (
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setShowPaste(true)}
                  className="rounded-full border border-white/15 px-5 py-2.5 text-sm font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-cyan-400"
                >
                  Colar letra manualmente
                </button>
                <a
                  href={searchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-full border border-white/15 px-5 py-2.5 text-sm font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/50 hover:text-cyan-400"
                >
                  Pesquisar no Google
                  <ExternalLink
                    className="size-3.5"
                    strokeWidth={ICON_STROKE}
                  />
                </a>
              </div>
            ) : (
              <div className="w-full space-y-3 text-left">
                <label className="block text-xs font-medium uppercase tracking-wider text-[#94A3B8]">
                  Cola a letra (texto simples ou formato LRC)
                </label>
                <textarea
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  rows={10}
                  placeholder={
                    '[00:12.00] Primeira linha\n[00:16.50] Segunda linha'
                  }
                  className="w-full resize-y rounded-xl border border-white/10 bg-black/40 px-4 py-3 text-sm text-[#F8FAFC] outline-none placeholder:text-[#94A3B8]/60 focus:border-cyan-400/50"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleSaveCustom}
                    disabled={!pasteText.trim()}
                    className="rounded-full bg-cyan-400 px-5 py-2.5 text-sm font-bold text-gray-900 transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
                  >
                    Guardar letra
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPaste(false)}
                    className="rounded-full border border-white/15 px-5 py-2.5 text-sm font-medium text-[#94A3B8] hover:text-white"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
