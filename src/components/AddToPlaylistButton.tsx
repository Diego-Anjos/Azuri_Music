import { ListPlus, Plus } from 'lucide-react'
import { useState, type MouseEvent } from 'react'
import type { LibraryTrack } from '../services/libraryStorage'
import { AddToPlaylistModal } from './AddToPlaylistModal'

const ICON_STROKE = 1.5

type AddToPlaylistButtonProps = {
  track: LibraryTrack
  /** Aparência do gatilho. */
  variant?: 'icon' | 'ghost' | 'menu'
  className?: string
  /** Classes extras quando o botão fica visível só no hover do grupo pai. */
  hoverReveal?: boolean
  label?: string
  'aria-label'?: string
}

/**
 * Gatilho reutilizável: abre o AddToPlaylistModal para a faixa.
 */
export function AddToPlaylistButton({
  track,
  variant = 'icon',
  className = '',
  hoverReveal = false,
  label = 'Adicionar à playlist',
  'aria-label': ariaLabel,
}: AddToPlaylistButtonProps) {
  const [open, setOpen] = useState(false)

  function handleOpen(event: MouseEvent) {
    event.preventDefault()
    event.stopPropagation()
    setOpen(true)
  }

  const revealClass = hoverReveal
    ? 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100'
    : ''

  const baseIcon =
    'rounded-full p-1.5 text-[#94A3B8] transition-all hover:bg-white/5 hover:text-cyan-400 disabled:cursor-not-allowed disabled:opacity-40'

  return (
    <>
      {variant === 'menu' ? (
        <button
          type="button"
          onClick={handleOpen}
          className={`flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-300 transition-colors hover:bg-white/5 hover:text-cyan-400 ${className}`}
          aria-label={ariaLabel ?? label}
        >
          <ListPlus className="h-4 w-4 shrink-0" strokeWidth={ICON_STROKE} />
          {label}
        </button>
      ) : variant === 'ghost' ? (
        <button
          type="button"
          onClick={handleOpen}
          className={`inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-xs font-medium text-[#F8FAFC] transition-colors hover:border-cyan-400/40 hover:text-cyan-300 ${revealClass} ${className}`}
          aria-label={ariaLabel ?? label}
        >
          <Plus className="size-3.5" strokeWidth={ICON_STROKE} />
          Adicionar
        </button>
      ) : (
        <button
          type="button"
          onClick={handleOpen}
          className={`${baseIcon} ${revealClass} ${className}`}
          aria-label={ariaLabel ?? label}
          title={label}
        >
          <Plus className="size-4" strokeWidth={ICON_STROKE} />
        </button>
      )}

      <AddToPlaylistModal
        open={open}
        track={track}
        onClose={() => setOpen(false)}
      />
    </>
  )
}
