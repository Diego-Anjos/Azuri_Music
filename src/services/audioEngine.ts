/**
 * Web Audio graph (EQ) — singleton lazy sob gesto do usuário.
 * Compartilhado entre PlayerContext e usePlayerStore (sem ciclo de imports).
 *
 * Regras:
 * - Uma única instância de AudioContext (nunca new AudioContext fora daqui)
 * - Nunca criar/resume no mount/useEffect sem gesto
 * - unlockAudioEngine() é síncrono: cria + dispara resume() sem await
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
 * Agenda createMediaElementSource só quando o ctx estiver 'running'.
 * Enquanto suspenso, o <audio> usa a saída nativa do browser (sem silêncio).
 */
function scheduleGraphWhenRunning(
  context: AudioContext,
  audio: HTMLAudioElement | null | undefined,
) {
  if (!audio) return
  if (context.state === 'running') return
  if (graphByElement.has(audio) || mediaElementSourceAttached.has(audio)) return

  const onState = () => {
    if (context.state !== 'running') return
    context.removeEventListener('statechange', onState)
    if (!audioUnlockedByGesture) return
    getOrCreateGraph(audio)
  }
  context.addEventListener('statechange', onState)
}

/**
 * Desbloqueio síncrono no gesto do usuário.
 * Cria o AudioContext e dispara resume() SEM await.
 * NÃO conecta MediaElementSource enquanto state !== 'running'
 * (evita áudio preso num grafo Web Audio mudo).
 */
export function unlockAudioEngine(
  audio?: HTMLAudioElement | null,
): AudioGraph | null {
  markAudioUserGesture()
  ensureAudioGestureListeners()

  const el = audio ?? getPlaybackAudioElement()
  const existing = getExistingGraph(el)
  if (existing) {
    if (existing.context.state === 'suspended') {
      void existing.context.resume().catch(() => undefined)
    }
    return existing
  }

  const context = ensureSharedAudioContext()
  if (!context) return null

  // Resume em paralelo — play() do <audio> não espera
  if (context.state === 'suspended') {
    void context.resume().catch(() => undefined)
  }

  // Só cria MediaElementSource com ctx running; senão saída nativa
  if (context.state === 'running') {
    return el ? getOrCreateGraph(el) : null
  }

  scheduleGraphWhenRunning(context, el)
  return null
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
    unlockAudioEngine(getPlaybackAudioElement())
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

function applyEqGains(filters: FilterBank, gains: EqBands) {
  filters.subBass.gain.value = gains.subBass
  filters.bass.gain.value = gains.bass
  filters.mid.gain.value = gains.mid
  filters.presence.gain.value = gains.presence
  filters.treble.gain.value = gains.treble
}

export function applySettingsToGraph(graph: AudioGraph, settings: AudioSettings) {
  applyEqGains(graph.filters, getEffectiveEqGains(settings))

  const { compressor } = graph
  if (settings.normalizeVolume) {
    compressor.threshold.value = -18
    compressor.knee.value = 12
    compressor.ratio.value = 8
    compressor.attack.value = 0.003
    compressor.release.value = 0.2
  } else {
    compressor.threshold.value = -3
    compressor.knee.value = 0
    compressor.ratio.value = 20
    compressor.attack.value = 0.001
    compressor.release.value = 0.1
  }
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
  if (context.state !== 'running') {
    scheduleGraphWhenRunning(context, audio)
    return null
  }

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
 * Primeira linha de playTrack / togglePlay — alias síncrono de unlockAudioEngine.
 */
export function resumeAudioContextSync(): void {
  unlockAudioEngine(getPlaybackAudioElement())
}
