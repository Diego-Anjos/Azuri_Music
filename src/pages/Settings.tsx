import { Cloud, CloudOff, HardDrive, Loader2, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { showToast } from '../components/AzuriToast'
import { useAuth } from '../contexts/AuthContext'
import {
  ensureInitialized,
  unlockAudioContext,
} from '../services/audioEngine'
import { getPlaybackAudioElement } from '../services/playbackGuard'
import {
  EQ_BAND_META,
  EQ_PRESET_OPTIONS,
  QUALITY_OPTIONS,
  getAudioSettings,
  setAutoplaySimilar,
  setBassBoost,
  setCrossfadeSeconds,
  setEqBand,
  setEqPreset,
  setNormalizeVolume,
  setAudioQuality,
  subscribeAudioSettings,
  type AudioQuality,
  type AudioSettings,
  type EqBands,
  type EqPreset,
} from '../services/audioSettingsService'
import {
  DEFAULT_USER_SETTINGS,
  applyUserSettingsLocally,
  saveUserSettings,
  type SaveUserSettingsResult,
  type UserSettings,
} from '../services/userSettingsService'
import { dismissAllToasts } from '../store/useToastStore'
import { usePlayerStore } from '../store/usePlayerStore'

const ICON_STROKE = 1.5
const SETTINGS_TOAST_MS = 2500
const SLIDER_SAVE_DEBOUNCE_MS = 400

type SyncStatus = 'idle' | 'saving' | 'saved' | 'local' | 'error'

function statusFromResult(result: SaveUserSettingsResult): SyncStatus {
  if (!result.ok) return 'error'
  return result.localOnly ? 'local' : 'saved'
}

function SyncStatusBadge({
  status,
  isSignedIn,
}: {
  status: SyncStatus
  isSignedIn: boolean
}) {
  const view = (() => {
    switch (status) {
      case 'saving':
        return { Icon: Loader2, text: 'Salvando...', tone: 'text-[#94A3B8]', spin: true }
      case 'saved':
        return { Icon: Cloud, text: 'Salvo na nuvem', tone: 'text-cyan-300', spin: false }
      case 'local':
        return { Icon: HardDrive, text: 'Salvo neste dispositivo', tone: 'text-[#94A3B8]', spin: false }
      case 'error':
        return { Icon: CloudOff, text: 'Falha ao sincronizar — salvo localmente', tone: 'text-amber-300', spin: false }
      default:
        return isSignedIn
          ? { Icon: Cloud, text: 'Sincronizado com sua conta', tone: 'text-[#94A3B8]', spin: false }
          : { Icon: HardDrive, text: 'Entre para salvar na nuvem', tone: 'text-[#94A3B8]', spin: false }
    }
  })()

  return (
    <span
      role="status"
      aria-live="polite"
      className={`inline-flex min-w-0 items-center gap-1.5 text-xs ${view.tone}`}
    >
      <view.Icon
        className={`size-3.5 shrink-0 ${view.spin ? 'animate-spin' : ''}`}
        strokeWidth={ICON_STROKE}
      />
      {view.text}
    </span>
  )
}

function ToggleSwitch({
  checked,
  onChange,
  label,
  description,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  description?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full min-w-0 items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-3.5 sm:gap-4 sm:px-4 text-left transition-colors hover:border-cyan-400/30 hover:bg-white/[0.05]"
    >
      <span className="min-w-0">
        <span className="block text-sm font-medium text-[#F8FAFC]">{label}</span>
        {description ? (
          <span className="mt-0.5 block text-xs text-[#94A3B8]">
            {description}
          </span>
        ) : null}
      </span>
      <span
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
          checked ? 'bg-cyan-400' : 'bg-white/15'
        }`}
      >
        <span
          className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
            checked ? 'translate-x-5' : 'translate-x-0'
          }`}
        />
      </span>
    </button>
  )
}

function EqSlider({
  label,
  hint,
  value,
  onChange,
}: {
  label: string
  hint: string
  value: number
  onChange: (value: number) => void
}) {
  const percent = ((value + 12) / 24) * 100

  return (
    <div className="min-w-0 touch-manipulation rounded-xl border border-white/5 bg-white/[0.02] px-3 py-3">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-[#F8FAFC]">
            {label}{' '}
            <span className="text-[#94A3B8]">· {hint}</span>
          </p>
        </div>
        <span className="shrink-0 text-[11px] font-semibold tabular-nums text-cyan-300">
          {value > 0 ? `+${value}` : value} dB
        </span>
      </div>
      <input
        type="range"
        min={-12}
        max={12}
        step={1}
        value={value}
        aria-label={`${hint} (${label})`}
        onChange={(event) => onChange(Number(event.target.value))}
        style={{
          backgroundImage: `linear-gradient(to right, #22d3ee 0%, #22d3ee ${percent}%, rgba(255,255,255,0.12) ${percent}%, rgba(255,255,255,0.12) 100%)`,
        }}
        className="h-1.5 w-full cursor-pointer touch-manipulation appearance-none rounded-full outline-none max-lg:h-11 max-lg:bg-clip-content max-lg:py-[19px] focus-visible:ring-2 focus-visible:ring-cyan-400/40 [&::-moz-range-thumb]:size-5 sm:[&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:size-5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:shadow-[0_0_10px_rgba(34,211,238,0.65)] sm:[&::-webkit-slider-thumb]:size-4"
      />
    </div>
  )
}

export function Settings() {
  const isEqActive = usePlayerStore((s) => s.isEqActive)
  const youtubeEmbedActive = usePlayerStore(
    (s) => Boolean(s.youtubeVideoId) && !s.localAudioUrl,
  )
  const { user } = useAuth()
  const userId = user?.$id ?? ''
  const userIdRef = useRef(userId)
  const [settings, setSettings] = useState<AudioSettings>(() =>
    getAudioSettings(),
  )
  const settingsRef = useRef(settings)
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle')
  const [isRestoring, setIsRestoring] = useState(false)
  const saveSeqRef = useRef(0)
  const debounceRef = useRef<number | null>(null)

  /** 1º gesto nas Configurações: AudioContext + resume + grafo EQ. */
  function wakeEqEngine() {
    unlockAudioContext()
    void ensureInitialized(getPlaybackAudioElement())
  }

  useEffect(() => {
    userIdRef.current = userId
  }, [userId])

  useEffect(() => {
    settingsRef.current = settings
  }, [settings])

  useEffect(() => {
    return subscribeAudioSettings(() => {
      const next = getAudioSettings()
      settingsRef.current = next
      setSettings(next)
    })
  }, [])

  const commit = useCallback(
    async (next: AudioSettings | UserSettings) => {
      const seq = ++saveSeqRef.current
      setSyncStatus('saving')
      const result = await saveUserSettings(userIdRef.current, next)
      // Só a gravação mais recente decide o indicador
      if (seq === saveSeqRef.current) setSyncStatus(statusFromResult(result))
      return result
    },
    [],
  )

  const cancelPendingSave = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  // Saindo da página com slider pendente: grava o último valor
  useEffect(() => {
    return () => {
      if (debounceRef.current === null) return
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
      void saveUserSettings(userIdRef.current, settingsRef.current)
    }
  }, [])

  function applyLocal(next: AudioSettings) {
    settingsRef.current = next
    setSettings(next)
  }

  function saveNow(next: AudioSettings) {
    cancelPendingSave()
    void commit(next)
  }

  function saveDebounced() {
    cancelPendingSave()
    setSyncStatus('saving')
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null
      void commit(settingsRef.current)
    }, SLIDER_SAVE_DEBOUNCE_MS)
  }

  function handleQuality(quality: AudioQuality) {
    const next = setAudioQuality(quality)
    applyLocal(next)
    saveNow(next)
  }

  function handlePreset(preset: EqPreset) {
    wakeEqEngine()
    const next = setEqPreset(preset)
    applyLocal(next)
    saveNow(next)
  }

  function handleBand(band: keyof EqBands, value: number) {
    wakeEqEngine()
    applyLocal(setEqBand(band, value))
    saveDebounced()
  }

  function handleBassBoost(enabled: boolean) {
    wakeEqEngine()
    const next = setBassBoost(enabled)
    applyLocal(next)
    saveNow(next)
  }

  function handleNormalize(enabled: boolean) {
    wakeEqEngine()
    const next = setNormalizeVolume(enabled)
    applyLocal(next)
    saveNow(next)
  }

  function handleAutoplay(enabled: boolean) {
    const next = setAutoplaySimilar(enabled)
    applyLocal(next)
    saveNow(next)
  }

  function handleCrossfade(seconds: number) {
    applyLocal(setCrossfadeSeconds(seconds))
    saveDebounced()
  }

  async function handleReset() {
    if (isRestoring) return
    wakeEqEngine()
    cancelPendingSave()
    // localStorage + evento → audioEngine zera bandas e desliga Bass Boost na hora
    applyLocal(applyUserSettingsLocally(DEFAULT_USER_SETTINGS, userIdRef.current))

    setIsRestoring(true)
    try {
      const result = await commit(DEFAULT_USER_SETTINGS)
      dismissAllToasts()
      if (!result.ok) {
        showToast({
          title: 'Padrões restaurados neste dispositivo',
          subtitle: 'Não foi possível sincronizar com a nuvem agora.',
          variant: 'error',
          durationMs: SETTINGS_TOAST_MS,
        })
      } else {
        showToast({
          title: 'Configurações restauradas ao padrão',
          subtitle: result.localOnly
            ? 'Salvo neste dispositivo'
            : 'Salvo na sua conta Azuri',
          variant: 'success',
          durationMs: SETTINGS_TOAST_MS,
        })
      }
    } finally {
      setIsRestoring(false)
    }
  }

  return (
    <div className="min-h-0 min-w-0 flex-1 bg-gradient-to-b from-[#1E293B] via-[#0B0F19] to-[#0B0F19] pb-[calc(10rem+env(safe-area-inset-bottom))] md:pb-28">
      <div className="mx-auto min-w-0 max-w-3xl px-4 pt-2 md:px-8 md:pt-4">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-[#F8FAFC] sm:text-3xl">Configurações</h1>
            <p className="mt-2 text-sm text-[#94A3B8]">
              Qualidade, equalizador e experiência de reprodução.
            </p>
          </div>
          <SyncStatusBadge status={syncStatus} isSignedIn={Boolean(userId)} />
        </header>

        {/* Bloco 1 — Qualidade */}
        <section className="mb-5 min-w-0 rounded-2xl border border-white/10 bg-[#111827]/70 p-4 backdrop-blur-md sm:p-6">
          <h2 className="text-lg font-semibold text-[#F8FAFC]">
            Qualidade de Áudio
          </h2>
          <p className="mt-1 text-sm text-[#94A3B8]">
            Streaming e reprodução — escolhida ao solicitar streams no backend.
          </p>

          <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {QUALITY_OPTIONS.map((option) => {
              const active = settings.quality === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => handleQuality(option.id)}
                  className={`min-w-0 rounded-xl border p-4 text-left transition-all ${
                    active
                      ? 'border-cyan-400 bg-cyan-500/10 shadow-[0_0_24px_rgba(34,211,238,0.12)]'
                      : 'border-white/10 bg-white/[0.02] hover:border-white/20 hover:bg-white/[0.04]'
                  }`}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className="min-w-0 font-semibold text-[#F8FAFC]">
                      {option.title}
                    </span>
                    <span className="text-xs font-medium text-cyan-300">
                      {option.bitrate}
                    </span>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-[#94A3B8]">
                    {option.description}
                  </p>
                </button>
              )
            })}
          </div>
        </section>

        {/* Bloco 2 — Equalizador */}
        <section className="mb-5 min-w-0 rounded-2xl border border-white/10 bg-[#111827]/70 p-4 backdrop-blur-md sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-[#F8FAFC]">
                Equalizador & Reforço de Graves
              </h2>
              <p className="mt-1 text-sm text-[#94A3B8]">
                Aplicado em tempo real via Web Audio API quando o stream CORS
                estiver ativo.
              </p>
            </div>
            {isEqActive ? (
              <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-300">
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.9)]"
                  aria-hidden
                />
                ● EQ Ativo em Tempo Real
              </span>
            ) : (
              <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-amber-400/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200/90">
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                  aria-hidden
                />
                {youtubeEmbedActive
                  ? '● Modo Externo (Player do YouTube não permite EQ no navegador)'
                  : '● Modo Externo (toque uma faixa via stream direto para ativar o EQ)'}
              </span>
            )}
          </div>

          <div className="mt-5">
            <ToggleSwitch
              checked={settings.bassBoost}
              onChange={handleBassBoost}
              label="Reforço de Graves (Bass Boost)"
              description="Soma +4 dB no sub-grave (60Hz) e +2.5 dB no grave (230Hz)."
            />
          </div>

          <div className="no-scrollbar -mx-2 mt-5 flex snap-x gap-2 overflow-x-auto px-2 py-2 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0">
            {EQ_PRESET_OPTIONS.map((preset) => {
              const active = settings.eqPreset === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handlePreset(preset.id)}
                  className={`shrink-0 snap-start rounded-full border px-3.5 py-2 text-xs font-medium transition-all sm:py-1.5 ${
                    active
                      ? 'border-cyan-400 bg-cyan-500/15 text-cyan-300'
                      : 'border-white/10 bg-white/[0.03] text-[#94A3B8] hover:border-white/20 hover:text-[#F8FAFC]'
                  }`}
                >
                  {preset.label}
                </button>
              )
            })}
          </div>

          <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {EQ_BAND_META.map((band) => (
              <EqSlider
                key={band.key}
                label={band.label}
                hint={band.hint}
                value={settings.eqBands[band.key]}
                onChange={(value) => handleBand(band.key, value)}
              />
            ))}
          </div>
        </section>

        {/* Bloco 3 — Experiência */}
        <section className="mb-5 min-w-0 rounded-2xl border border-white/10 bg-[#111827]/70 p-4 backdrop-blur-md sm:p-6">
          <h2 className="text-lg font-semibold text-[#F8FAFC]">
            Experiência de Reprodução
          </h2>
          <p className="mt-1 text-sm text-[#94A3B8]">
            Controles de continuidade e nivelamento entre faixas.
          </p>

          <div className="mt-5 space-y-3">
            <ToggleSwitch
              checked={settings.normalizeVolume}
              onChange={handleNormalize}
              label="Normalizar volume entre músicas"
              description="Comprime picos e nivela faixas altas e baixas."
            />
            <ToggleSwitch
              checked={settings.autoplaySimilar}
              onChange={handleAutoplay}
              label="Reprodução automática"
              description="Toca faixas semelhantes automaticamente ao fim da fila."
            />
          </div>

          <div className="mt-5 touch-manipulation rounded-xl border border-white/10 bg-white/[0.03] px-3 py-4 sm:px-4">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-[#F8FAFC]">
                  Transição suave (Crossfade)
                </p>
                <p className="mt-0.5 text-xs text-[#94A3B8]">
                  Fade entre faixas de 0s a 12s.
                </p>
              </div>
              <span className="shrink-0 text-sm font-semibold tabular-nums text-cyan-300">
                {settings.crossfadeSeconds}s
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={12}
              step={1}
              value={settings.crossfadeSeconds}
              aria-label="Crossfade em segundos"
              onChange={(event) =>
                handleCrossfade(Number(event.target.value))
              }
              style={{
                backgroundImage: `linear-gradient(to right, #22d3ee 0%, #22d3ee ${(settings.crossfadeSeconds / 12) * 100}%, rgba(255,255,255,0.15) ${(settings.crossfadeSeconds / 12) * 100}%, rgba(255,255,255,0.15) 100%)`,
              }}
              className="h-1.5 w-full cursor-pointer touch-manipulation appearance-none rounded-full outline-none max-lg:h-11 max-lg:bg-clip-content max-lg:py-[19px] focus-visible:ring-2 focus-visible:ring-cyan-400/40 [&::-moz-range-thumb]:size-5 sm:[&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:size-5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-cyan-400 [&::-webkit-slider-thumb]:shadow-[0_0_8px_rgba(34,211,238,0.6)] sm:[&::-webkit-slider-thumb]:size-4"
            />
          </div>
        </section>

        <footer className="flex justify-end pb-8">
          <button
            type="button"
            onClick={() => void handleReset()}
            disabled={isRestoring}
            aria-busy={isRestoring}
            className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-4 py-2.5 text-sm text-[#F8FAFC] transition-colors hover:border-cyan-400/40 hover:bg-cyan-500/10 hover:text-cyan-300 disabled:cursor-wait disabled:opacity-60"
          >
            {isRestoring ? (
              <Loader2
                className="h-4 w-4 animate-spin"
                strokeWidth={ICON_STROKE}
              />
            ) : (
              <RotateCcw className="h-4 w-4" strokeWidth={ICON_STROKE} />
            )}
            {isRestoring ? 'Restaurando...' : 'Restaurar padrão'}
          </button>
        </footer>
      </div>
    </div>
  )
}
