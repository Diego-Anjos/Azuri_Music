import { useEffect, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  preinitYoutubeEmbedPlayer,
  registerYoutubeEmbedHost,
} from '../../services/youtubeEmbedPlayer'

/** Nunca display:none / 1×1px — o Chrome bloqueia áudio em iframes ocultos. */
const HOST_STYLE: CSSProperties = {
  position: 'fixed',
  bottom: 0,
  right: 0,
  width: '200px',
  height: '200px',
  opacity: 0.01,
  pointerEvents: 'none',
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
