import { useEffect, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  preinitYoutubeEmbedPlayer,
  registerYoutubeEmbedHost,
} from '../../services/youtubeEmbedPlayer'

/**
 * Sempre montado no DOM (nunca display:none nem desmontado condicionalmente).
 * 1×1 + opacity-0: o YT.Player precisa de um nó conectado; pointer-events-none
 * evita interceptar cliques.
 */
const HOST_STYLE: CSSProperties = {
  position: 'fixed',
  bottom: 0,
  right: 0,
  width: 1,
  height: 1,
  opacity: 0,
  pointerEvents: 'none',
  overflow: 'hidden',
  zIndex: -1,
}

const GESTURE_EVENTS = ['pointerdown', 'click', 'keydown', 'touchend'] as const

/** Container do YT.Player (fallback youtube-embed), pré-inicializado no 1º gesto. */
export function YoutubeEmbedHost() {
  useEffect(() => {
    const onFirstGesture = () => {
      for (const type of GESTURE_EVENTS) {
        document.removeEventListener(type, onFirstGesture, true)
      }
      preinitYoutubeEmbedPlayer()
    }
    for (const type of GESTURE_EVENTS) {
      document.addEventListener(type, onFirstGesture, true)
    }
    return () => {
      for (const type of GESTURE_EVENTS) {
        document.removeEventListener(type, onFirstGesture, true)
      }
    }
  }, [])

  return createPortal(
    <div aria-hidden style={HOST_STYLE} ref={registerYoutubeEmbedHost} />,
    document.body,
  )
}
