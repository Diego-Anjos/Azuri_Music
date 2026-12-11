import type Hls from 'hls.js'

/**
 * Reprodução .m3u8 no <audio>: nativo quando o browser suporta HLS (Safari/iOS);
 * senão hls.js (carregado sob demanda — fora do bundle inicial).
 */

const HLS_MIME = 'application/vnd.apple.mpegurl'

const hlsByElement = new WeakMap<HTMLMediaElement, { hls: Hls; url: string }>()

export function isHlsUrl(url: string | null | undefined): boolean {
  if (!url) return false
  return /\.m3u8(?:[?#]|$)/i.test(url.trim())
}

/** true quando a URL é HLS e o elemento não toca HLS nativamente. */
export function needsHlsJs(
  audio: HTMLMediaElement | null | undefined,
  url: string | null | undefined,
): boolean {
  if (!isHlsUrl(url)) return false
  if (!audio) return true
  return audio.canPlayType(HLS_MIME) === ''
}

/** Destrói a instância hls.js ligada ao elemento (troca de faixa / reset). */
export function destroyHls(audio: HTMLMediaElement | null | undefined): void {
  if (!audio) return
  const entry = hlsByElement.get(audio)
  if (!entry) return
  hlsByElement.delete(audio)
  try {
    entry.hls.destroy()
  } catch {
    // ignore
  }
}

/**
 * Anexa a playlist ao elemento via hls.js. `onFatal` é chamado em erro fatal
 * irrecuperável (equivalente ao `error` do <audio> nativo).
 * Mesma URL já anexada → reaproveita (re-render não reinicia o stream).
 * Retorna false se hls.js não for suportado neste browser.
 */
export async function attachHlsSource(
  audio: HTMLMediaElement,
  url: string,
  onFatal: (detail: string) => void,
): Promise<boolean> {
  if (hlsByElement.get(audio)?.url === url) return true
  destroyHls(audio)

  const { default: HlsCtor } = await import('hls.js')
  if (!HlsCtor.isSupported()) return false
  // Outra chamada anexou enquanto o chunk do hls.js carregava
  if (hlsByElement.get(audio)?.url === url) return true
  destroyHls(audio)

  const hls = new HlsCtor({ enableWorker: true, lowLatencyMode: false })
  hlsByElement.set(audio, { hls, url })

  let mediaRecoveryTried = false
  hls.on(HlsCtor.Events.ERROR, (_event, data) => {
    if (!data.fatal) return
    if (
      data.type === HlsCtor.ErrorTypes.MEDIA_ERROR &&
      !mediaRecoveryTried
    ) {
      mediaRecoveryTried = true
      hls.recoverMediaError()
      return
    }
    destroyHls(audio)
    onFatal(`${data.type}:${data.details}`)
  })

  hls.attachMedia(audio)
  hls.loadSource(url)
  return true
}
