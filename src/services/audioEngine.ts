/**
 * Web Audio graph (EQ) — singleton lazy sob gesto do usuário.
 * Compartilhado entre PlayerContext e usePlayerStore (sem ciclo de imports).
 *
 * Regras:
 * - Uma única instância de AudioContext (nunca new AudioContext fora daqui)
 * - Nunca criar/resume no mount/useEffect sem gesto
 * - unlockAudioEngineAsync(): cria no gesto, await resume() e só então conecta os nós
 * - createMediaElementSource protegido por WeakSet (1× por <audio>)
 */

import {
  getAudioSettings,
  getEffectiveEqGains,
  type AudioSettings,
  type EqBands,
} from './audioSettingsService'
import { getPlaybackAudioElement } from './playbackGuard'

type FilterBank = {
  subBass: BiquadFilterNode
  bass: BiquadFilterNode
  mid: BiquadFilterNode
  presence: BiquadFilterNode
  treble: BiquadFilterNode
}

export type AudioGraph = {
  context: AudioContext
  source: MediaElementAudioSourceNode
  filters: FilterBank
  compressor: DynamicsCompressorNode
  /** Master gain — sempre conectado a destination com valor finito em [0, 1+]. */
  gain: GainNode
  /** Tap de análise (LED / ritmo) — opcional, conectado a partir do gain. */
  analyser?: AnalyserNode
}

/** Singleton — única instância de AudioContext no app. */
let sharedAudioContext: AudioContext | null = null

/** Ref espelho do singleton (compat / leituras externas). */
export const audioContextRef: { current: AudioContext | null } = {
  current: null,
}

/** Um MediaElementSource por elemento — sobrevive a remounts do StrictMode. */
const graphByElement = new WeakMap<HTMLAudioElement, AudioGraph>()

/**
 * Elementos já passados por createMediaElementSource.
 * Reconectar o mesmo <audio> lança InvalidStateError / silencia o áudio.
 */
const mediaElementSourceAttached = new WeakSet<HTMLAudioElement>()

/** Elementos onde createMediaElementSource falhou (CORS) — fallback <audio> direto. */
const corsBlockedElements = new WeakSet<HTMLAudioElement>()

/**
 * Chrome bloqueia AudioContext sem gesto do usuário (autoplay warning).
 * Só cria/resume após play() ou pointerdown/keydown (once + capture).
 */
let audioUnlockedByGesture = false
let audioGestureListenersBound = false

export function hasAudioUserGesture(): boolean {
  return audioUnlockedByGesture
}

export function markAudioUserGesture(): void {
  audioUnlockedByGesture = true
}

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext ||
    null
  )
}

/** Obtém o singleton existente (nunca cria). */
export function getSharedAudioContext(): AudioContext | null {
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    return sharedAudioContext
  }
  return null
}

/**
 * Cria o AudioContext singleton sob demanda (após gesto).
 * Nunca chama resume() — use unlockAudioEngine().
 */
function ensureSharedAudioContext(): AudioContext | null {
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    audioContextRef.current = sharedAudioContext
    return sharedAudioContext
  }

  const AudioCtx = getAudioContextConstructor()
  if (!AudioCtx) return null

  try {
    sharedAudioContext = new AudioCtx()
    audioContextRef.current = sharedAudioContext
    return sharedAudioContext
  } catch (error) {
    console.warn('[Azuri EQ] AudioContext indisponível:', error)
    sharedAudioContext = null
    audioContextRef.current = null
    return null
  }
}

/**
 * Desbloqueio lazy no gesto do usuário (playTrack / Play / pointerdown / keydown).
 * O AudioContext é criado de forma síncrona (antes do 1º await, ainda dentro
 * da ativação do gesto); depois aguarda resume() e só então conecta os nós.
 * Enquanto suspenso, o <audio> usa a saída nativa (sem grafo mudo).
 */
export async function unlockAudioEngineAsync(
  audio?: HTMLAudioElement | null,
): Promise<AudioGraph | null> {
  markAudioUserGesture()
  ensureAudioGestureListeners()

  const el = audio ?? getPlaybackAudioElement()
  ensureAudioCrossOrigin(el)
  const existing = getExistingGraph(el)
  const audioCtx = existing?.context ?? ensureSharedAudioContext()
  if (!audioCtx) return null

  try {
    if (audioCtx.state === 'suspended') await audioCtx.resume()
  } catch (error) {
    console.warn('[Azuri EQ] resume() do AudioContext falhou:', error)
  }

  if (existing) {
    applySettingsToGraph(existing, getAudioSettings())
    return existing
  }
  if (audioCtx.state !== 'running' || !el) return null
  return getOrCreateGraph(el)
}

/**
 * Variante síncrona para handlers que não podem aguardar (play() em paralelo).
 * Retorna o grafo já existente; o desbloqueio completo segue em background.
 */
export function unlockAudioEngine(
  audio?: HTMLAudioElement | null,
): AudioGraph | null {
  const el = audio ?? getPlaybackAudioElement()
  void unlockAudioEngineAsync(el)
  return getExistingGraph(el)
}

/**
 * Alias histórico — mesmo comportamento de unlockAudioEngine.
 */
export function unlockAudioContext(
  audio?: HTMLAudioElement | null,
): AudioGraph | null {
  return unlockAudioEngine(audio)
}

/**
 * Listener único em captura (pointerdown/keydown once) —
 * desbloqueia o engine antes de qualquer handler de play.
 */
export function ensureAudioGestureListeners(): void {
  if (typeof window === 'undefined' || audioGestureListenersBound) return
  audioGestureListenersBound = true

  const onFirstGesture = () => {
    void unlockAudioEngineAsync(getPlaybackAudioElement())
  }

  window.addEventListener('pointerdown', onFirstGesture, {
    capture: true,
    once: true,
  })
  window.addEventListener('keydown', onFirstGesture, {
    capture: true,
    once: true,
  })
}

/** Ramp suave (~30ms) — sliders/toggles sem clique audível nem pause/play. */
const EQ_GAIN_TIME_CONSTANT = 0.03
const EQ_GAIN_MIN_DB = -12
const EQ_GAIN_MAX_DB = 12

function clampEqDb(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(EQ_GAIN_MAX_DB, Math.max(EQ_GAIN_MIN_DB, value))
}

/** Aplica ganho em dB com setTargetAtTime (fallback .value). */
function setFilterGainDb(
  param: AudioParam,
  db: number,
  ctx: AudioContext,
) {
  const finalGainDb = clampEqDb(db)
  try {
    param.setTargetAtTime(finalGainDb, ctx.currentTime, EQ_GAIN_TIME_CONSTANT)
  } catch {
    param.value = finalGainDb
  }
}

function setAudioParamTarget(
  param: AudioParam,
  value: number,
  ctx: AudioContext,
  timeConstant = EQ_GAIN_TIME_CONSTANT,
) {
  try {
    param.setTargetAtTime(value, ctx.currentTime, timeConstant)
  } catch {
    param.value = value
  }
}

function applyEqGains(
  filters: FilterBank,
  gains: EqBands,
  ctx: AudioContext,
) {
  setFilterGainDb(filters.subBass.gain, gains.subBass, ctx)
  setFilterGainDb(filters.bass.gain, gains.bass, ctx)
  setFilterGainDb(filters.mid.gain, gains.mid, ctx)
  setFilterGainDb(filters.presence.gain, gains.presence, ctx)
  setFilterGainDb(filters.treble.gain, gains.treble, ctx)
}

/**
 * Compressor/limiter de saída: normalização suave ou brickwall leve.
 * Com Bass Boost + sub alto, aperta o threshold para evitar clipping.
 */
function applyCompressorSettings(
  compressor: DynamicsCompressorNode,
  settings: AudioSettings,
  ctx: AudioContext,
) {
  const gains = getEffectiveEqGains(settings)
  const heavyLowEnd =
    settings.bassBoost || gains.subBass >= 6 || gains.bass >= 6

  if (settings.normalizeVolume) {
    setAudioParamTarget(compressor.threshold, heavyLowEnd ? -22 : -18, ctx)
    setAudioParamTarget(compressor.knee, 12, ctx)
    setAudioParamTarget(compressor.ratio, heavyLowEnd ? 10 : 8, ctx)
    setAudioParamTarget(compressor.attack, 0.003, ctx, 0.01)
    setAudioParamTarget(compressor.release, 0.22, ctx, 0.01)
  } else {
    // Limiter suave permanente (não “bypass”) — protege Bass Boost
    setAudioParamTarget(compressor.threshold, heavyLowEnd ? -10 : -6, ctx)
    setAudioParamTarget(compressor.knee, heavyLowEnd ? 8 : 6, ctx)
    setAudioParamTarget(compressor.ratio, heavyLowEnd ? 12 : 6, ctx)
    setAudioParamTarget(compressor.attack, 0.002, ctx, 0.01)
    setAudioParamTarget(compressor.release, 0.15, ctx, 0.01)
  }
}

export function applySettingsToGraph(graph: AudioGraph, settings: AudioSettings) {
  applyEqGains(graph.filters, getEffectiveEqGains(settings), graph.context)
  applyCompressorSettings(graph.compressor, settings, graph.context)
}

/**
 * crossOrigin=anonymous ANTES de qualquer src (proxy /api/stream* ou Appwrite).
 * Sem isso createMediaElementSource / EQ falham silenciosamente.
 */
export function ensureAudioCrossOrigin(audio: HTMLAudioElement | null | undefined) {
  if (!audio) return
  if (audio.crossOrigin !== 'anonymous') {
    audio.crossOrigin = 'anonymous'
  }
}

/** Atribui src só depois de garantir CORS no elemento. */
export function assignAudioElementSrc(
  audio: HTMLAudioElement,
  url: string,
) {
  ensureAudioCrossOrigin(audio)
  const current = audio.getAttribute('src') || ''
  if (current !== url && audio.currentSrc !== url) {
    audio.src = url
  }
}

/**
 * Garante AudioContext + grafo no <audio> (1º play ou slider/toggle nas Configurações).
 * resume() se suspended — sem isso os BiquadFilterNode não processam.
 */
export async function ensureInitialized(
  audio?: HTMLAudioElement | null,
): Promise<AudioGraph | null> {
  const el = audio ?? getPlaybackAudioElement()
  ensureAudioCrossOrigin(el)
  const graph = await unlockAudioEngineAsync(el)
  if (graph?.context.state === 'suspended') {
    try {
      await graph.context.resume()
    } catch (error) {
      console.warn('[Azuri EQ] resume() após ensureInitialized falhou:', error)
    }
  }
  if (graph) {
    applySettingsToGraph(graph, getAudioSettings())
  }
  return graph
}

function createEqFilter(
  context: AudioContext,
  type: BiquadFilterType,
  frequency: number,
  Q = 1,
): BiquadFilterNode {
  const filter = context.createBiquadFilter()
  filter.type = type
  filter.frequency.value = frequency
  filter.Q.value = Q
  filter.gain.value = 0
  return filter
}

function preserveStereoChannels(node: AudioNode) {
  // Mantém estéreo L/R intacto — sem ChannelMerger, downmix mono ou alteração de fase
  try {
    node.channelCount = 2
    node.channelCountMode = 'explicit'
    node.channelInterpretation = 'speakers'
  } catch {
    // alguns nós podem rejeitar channelCount
  }
}

function buildGraph(
  context: AudioContext,
  audio: HTMLAudioElement,
): AudioGraph {
  // WeakSet: nunca chamar createMediaElementSource duas vezes no mesmo elemento
  if (mediaElementSourceAttached.has(audio)) {
    throw new Error('MediaElementSource já conectado a este <audio>')
  }

  const source = context.createMediaElementSource(audio)
  mediaElementSourceAttached.add(audio)
  preserveStereoChannels(source)

  const filters: FilterBank = {
    subBass: createEqFilter(context, 'lowshelf', 60),
    bass: createEqFilter(context, 'peaking', 230, 1.1),
    mid: createEqFilter(context, 'peaking', 910, 1.1),
    presence: createEqFilter(context, 'peaking', 3600, 1.1),
    treble: createEqFilter(context, 'highshelf', 14000),
  }

  const compressor = context.createDynamicsCompressor()
  const gain = context.createGain()
  gain.gain.value = 1
  preserveStereoChannels(gain)

  source.connect(filters.subBass)
  filters.subBass.connect(filters.bass)
  filters.bass.connect(filters.mid)
  filters.mid.connect(filters.presence)
  filters.presence.connect(filters.treble)
  filters.treble.connect(compressor)
  compressor.connect(gain)
  // Saída estéreo pura: gain → destination; analyser entra em paralelo (tap)
  gain.connect(context.destination)

  const graph: AudioGraph = { context, source, filters, compressor, gain }
  applySettingsToGraph(graph, getAudioSettings())
  return graph
}

/**
 * Roteamento estéreo paralelo:
 *   gain ──► destination   (áudio ouvido, canais intactos)
 *     └──► analyser        (tap de análise — não altera fase/canais)
 */
function connectGainToOutput(graph: AudioGraph, gain: GainNode) {
  try {
    gain.disconnect()
  } catch {
    // já desconectado
  }
  preserveStereoChannels(gain)
  gain.connect(graph.context.destination)
  if (graph.analyser) {
    try {
      graph.analyser.disconnect()
    } catch {
      // já desconectado
    }
    preserveStereoChannels(graph.analyser)
    gain.connect(graph.analyser)
  }
}

export function ensureMasterGain(graph: AudioGraph): void {
  if (graph.gain && Number.isFinite(graph.gain.gain.value)) {
    if (graph.gain.gain.value < 0) graph.gain.gain.value = 0
    try {
      connectGainToOutput(graph, graph.gain)
    } catch {
      // ignore
    }
    return
  }

  try {
    const gain = graph.context.createGain()
    gain.gain.value = 1
    try {
      graph.compressor.disconnect()
    } catch {
      // já desconectado
    }
    graph.compressor.connect(gain)
    connectGainToOutput(graph, gain)
    graph.gain = gain
  } catch (error) {
    console.warn('[Azuri EQ] falha ao anexar GainNode:', error)
  }
}

/**
 * Obtém grafo existente ou cria sob gesto do usuário.
 * Sem gesto: nunca instancia AudioContext (evita aviso de autoplay no boot).
 * Se createMediaElementSource falhar (CORS), retorna null — <audio> toca direto.
 */
export function getOrCreateGraph(audio: HTMLAudioElement): AudioGraph | null {
  if (corsBlockedElements.has(audio)) return null

  const existing = graphByElement.get(audio)
  if (existing && existing.context.state !== 'closed') {
    ensureMasterGain(existing)
    audioContextRef.current = existing.context
    sharedAudioContext = existing.context
    return existing
  }

  // Sem interação do usuário — não criar (Chrome autoplay policy)
  if (!audioUnlockedByGesture) {
    return null
  }

  const context = ensureSharedAudioContext()
  if (!context) return null

  // Nunca hijackear o <audio> enquanto o ctx estiver suspenso (silêncio)
  if (context.state !== 'running') return null

  // Já conectado noutro remount — reutiliza se o WeakMap ainda tiver o grafo
  if (mediaElementSourceAttached.has(audio) && !existing) {
    // Elemento ligado a um grafo perdido (StrictMode) — fallback <audio> direto
    corsBlockedElements.add(audio)
    console.warn(
      '[Azuri EQ] <audio> já tinha MediaElementSource — fallback direto',
    )
    return null
  }

  try {
    const graph = buildGraph(context, audio)
    graphByElement.set(audio, graph)
    audioContextRef.current = context
    return graph
  } catch (error) {
    corsBlockedElements.add(audio)
    console.warn(
      '[Azuri EQ] Web Audio indisponível (CORS / elemento já conectado) — fallback <audio>:',
      error,
    )
    return null
  }
}

export function getExistingGraph(
  audio: HTMLAudioElement | null | undefined,
): AudioGraph | null {
  if (!audio) return null
  const graph = graphByElement.get(audio)
  if (!graph || graph.context.state === 'closed') return null
  return graph
}

/**
 * AnalyserNode compartilhado (fftSize 128) em paralelo com a saída.
 * Preserva estéreo / voz centralizada. Retorna null se Web Audio indisponível.
 */
export function getOrCreateAnalyser(
  audio: HTMLAudioElement | null | undefined,
): AnalyserNode | null {
  const graph = getExistingGraph(audio)
  if (!graph) return null

  ensureMasterGain(graph)

  if (graph.analyser && graph.analyser.context === graph.context) {
    graph.analyser.fftSize = 128
    graph.analyser.smoothingTimeConstant = 0.65
    preserveStereoChannels(graph.analyser)
    connectGainToOutput(graph, graph.gain)
    return graph.analyser
  }

  try {
    const analyser = graph.context.createAnalyser()
    analyser.fftSize = 128
    analyser.smoothingTimeConstant = 0.65
    preserveStereoChannels(analyser)
    graph.analyser = analyser
    connectGainToOutput(graph, graph.gain)
    return analyser
  } catch (error) {
    console.warn('[Azuri] AnalyserNode indisponível:', error)
    graph.analyser = undefined
    try {
      connectGainToOutput(graph, graph.gain)
    } catch {
      // ignore
    }
    return null
  }
}

/**
 * Só retoma um AudioContext já existente — nunca cria no boot/useEffect.
 * Seguro para visibilitychange após gesto prévio.
 */
export function tryResumeExistingAudioContext(): void {
  const ctx = getSharedAudioContext() ?? audioContextRef.current
  if (!ctx || ctx.state === 'closed') return
  if (ctx.state === 'suspended' && audioUnlockedByGesture) {
    void ctx.resume().catch(() => undefined)
  }
}

/**
 * Primeira linha de playTrack / togglePlay — dispara o unlock sem bloquear.
 */
export function resumeAudioContextSync(): void {
  void unlockAudioEngineAsync(getPlaybackAudioElement())
}
