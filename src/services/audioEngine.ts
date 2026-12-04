/**
 * Web Audio graph (EQ) — criação lazy sob gesto do usuário.
 * Compartilhado entre PlayerContext e usePlayerStore (sem ciclo de imports).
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

/** Um MediaElementSource por elemento — sobrevive a remounts do StrictMode. */
const graphByElement = new WeakMap<HTMLAudioElement, AudioGraph>()

/** Ref compartilhada — playTrack/togglePlay fazem resume() síncrono no gesto. */
export const audioContextRef: { current: AudioContext | null } = {
  current: null,
}

/** Elementos onde createMediaElementSource falhou (CORS) — fallback <audio> direto. */
const corsBlockedElements = new WeakSet<HTMLAudioElement>()

/**
 * Chrome bloqueia AudioContext sem gesto do usuário (autoplay warning).
 * Só cria/resume após play() ou pointerdown/keydown (once).
 */
let audioUnlockedByGesture = false
let audioGestureListenersBound = false

export function hasAudioUserGesture(): boolean {
  return audioUnlockedByGesture
}

export function markAudioUserGesture(): void {
  audioUnlockedByGesture = true
}

/**
 * Listener único em pointerdown/keydown — inicializa/resume o AudioContext
 * sem disparar o aviso de autoplay no boot da página.
 */
export function ensureAudioGestureListeners(): void {
  if (typeof window === 'undefined' || audioGestureListenersBound) return
  audioGestureListenersBound = true

  const onFirstGesture = () => {
    audioUnlockedByGesture = true
    const el = getPlaybackAudioElement()
    if (el) {
      unlockAudioContext(el)
      return
    }
    if (audioContextRef.current?.state === 'suspended') {
      void audioContextRef.current.resume().catch(() => undefined)
    }
  }

  window.addEventListener('pointerdown', onFirstGesture, { once: true })
  window.addEventListener('keydown', onFirstGesture, { once: true })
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
  const source = context.createMediaElementSource(audio)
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
 * Sem ChannelMerger / downmix mono.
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
    // Um único caminho até os alto-falantes (gain → analyser? → destination)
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
    return existing
  }

  // Sem interação do usuário — não criar (Chrome autoplay policy)
  if (!audioUnlockedByGesture) {
    return null
  }

  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext
    if (!AudioCtx) return null

    const context = new AudioCtx()
    try {
      const graph = buildGraph(context, audio)
      graphByElement.set(audio, graph)
      audioContextRef.current = context
      return graph
    } catch (error) {
      // CORS / elemento já conectado — fecha o ctx órfão e deixa <audio> direto
      corsBlockedElements.add(audio)
      audioContextRef.current = null
      void context.close().catch(() => undefined)
      console.warn(
        '[Azuri EQ] Web Audio indisponível (CORS / elemento já conectado) — fallback <audio>:',
        error,
      )
      return null
    }
  } catch (error) {
    console.warn('[Azuri EQ] AudioContext indisponível:', error)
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
 * AnalyserNode compartilhado (fftSize 128) em paralelo com a saída:
 * … → gain ──► destination
 *          └──► analyser (tap; não entra na cadeia de áudio)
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
    // Reafirma tap paralelo (StrictMode / remounts)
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
 * Resume síncrono no gesto do usuário — NÃO await antes de stream/DB.
 * Marca o gesto e cria o grafo sob demanda.
 * Chamar só a partir de play() / pointerdown / keydown.
 */
export function unlockAudioContext(
  audio?: HTMLAudioElement | null,
): AudioGraph | null {
  markAudioUserGesture()
  ensureAudioGestureListeners()

  const el = audio ?? getPlaybackAudioElement()
  if (!el) {
    // Sem elemento: ainda tenta retomar ctx pré-existente
    if (audioContextRef.current?.state === 'suspended') {
      void audioContextRef.current.resume().catch(() => undefined)
    }
    return null
  }

  const graph = getOrCreateGraph(el)
  if (!graph) return null

  ensureMasterGain(graph)
  if (!graph.gain || !Number.isFinite(graph.gain.gain.value)) {
    if (graph.gain) graph.gain.gain.value = 1
  }

  if (graph.context.state === 'suspended') {
    void graph.context.resume().catch(() => undefined)
  }

  return graph
}

/**
 * Só retoma um AudioContext já existente — nunca cria no boot/useEffect.
 */
export function tryResumeExistingAudioContext(): void {
  const ctx = audioContextRef.current
  if (!ctx || ctx.state === 'closed') return
  if (ctx.state === 'suspended' && audioUnlockedByGesture) {
    void ctx.resume().catch(() => undefined)
  }
}

/**
 * Primeira linha de playTrack / togglePlay — marca gesto + resume/cria.
 * Preferir unlockAudioContext quando o <audio> já está montado.
 */
export function resumeAudioContextSync(): void {
  markAudioUserGesture()
  if (audioContextRef.current?.state === 'suspended') {
    void audioContextRef.current.resume().catch(() => undefined)
  }
}
