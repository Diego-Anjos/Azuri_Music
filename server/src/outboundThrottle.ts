/**
 * Throttle de saída para APIs externas (ex.: máx. 2 req/s).
 * Serializa o ritmo sem descartar chamadas — apenas atrasa.
 */

export function createOutboundThrottle(maxPerSecond: number): () => Promise<void> {
  const max = Math.max(1, Math.floor(maxPerSecond))
  const windowMs = 1000
  const timestamps: number[] = []
  let chain: Promise<void> = Promise.resolve()

  return function throttleOutbound(): Promise<void> {
    chain = chain.then(async () => {
      const now = Date.now()
      while (timestamps.length > 0 && now - timestamps[0]! >= windowMs) {
        timestamps.shift()
      }
      if (timestamps.length >= max) {
        const waitMs = Math.max(0, windowMs - (now - timestamps[0]!))
        if (waitMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
        }
        const after = Date.now()
        while (timestamps.length > 0 && after - timestamps[0]! >= windowMs) {
          timestamps.shift()
        }
      }
      timestamps.push(Date.now())
    })
    return chain
  }
}

/** lrclib.net — evita rajadas que geram 429. */
export const throttleLrclib = createOutboundThrottle(2)

/** accounts.spotify.com (token) — evita 429 em pico. */
export const throttleSpotifyAccounts = createOutboundThrottle(2)
