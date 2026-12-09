/**
 * Marca qualquer <img> que falhar com `data-broken` (escondido via CSS) e
 * desmarca quando um novo src carregar. Eventos de mídia não borbulham,
 * por isso a escuta é em captura no document.
 */
export function installBrokenImageGuard(): () => void {
  const onError = (event: Event) => {
    const target = event.target
    if (target instanceof HTMLImageElement) {
      target.setAttribute('data-broken', '')
    }
  }

  const onLoad = (event: Event) => {
    const target = event.target
    if (target instanceof HTMLImageElement && target.hasAttribute('data-broken')) {
      target.removeAttribute('data-broken')
    }
  }

  document.addEventListener('error', onError, true)
  document.addEventListener('load', onLoad, true)
  return () => {
    document.removeEventListener('error', onError, true)
    document.removeEventListener('load', onLoad, true)
  }
}
