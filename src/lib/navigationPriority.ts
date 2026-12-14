/**
 * Prioridade de rede na navegação: ao abrir Artista/Álbum, libera conexões
 * HTTP do browser abortando buscas secundárias (videoclipe, prefetch de fila).
 */

type SecondaryKind = 'video' | 'prefetch' | 'other'

type TrackedController = {
  controller: AbortController
  kind: SecondaryKind
}

const secondaryControllers = new Set<TrackedController>()

/** Registra um AbortController de trabalho secundário (não-crítico para a tela). */
export function registerSecondaryRequest(
  controller: AbortController,
  kind: SecondaryKind = 'other',
): () => void {
  const entry: TrackedController = { controller, kind }
  secondaryControllers.add(entry)
  return () => {
    secondaryControllers.delete(entry)
  }
}

/** Aborta todos os pedidos secundários registados (video, prefetch, etc.). */
export function abortSecondaryNetworkRequests(
  kinds?: SecondaryKind[],
): void {
  const filter = kinds && kinds.length > 0 ? new Set(kinds) : null
  const victims: TrackedController[] = []

  for (const entry of secondaryControllers) {
    if (filter && !filter.has(entry.kind)) continue
    victims.push(entry)
  }

  for (const entry of victims) {
    secondaryControllers.delete(entry)
    try {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort()
      }
    } catch {
      // ignore
    }
  }
}

/**
 * Chamar no mount de páginas de Artista/Álbum para priorizar o fetch da tela.
 * Não aborta o stream de áudio atual (playbackGuard) — só video lookup e prefetch.
 */
export function prioritizePageNavigation(): void {
  abortSecondaryNetworkRequests(['video', 'prefetch', 'other'])
  // Permite novo prefetch da fila após a navegação estabilizar
  void import('../store/usePlayerStore')
    .then((mod) => {
      mod.resetUpcomingPrefetchSlot()
    })
    .catch(() => undefined)
}
