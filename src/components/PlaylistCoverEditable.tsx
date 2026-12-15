import { Camera, Loader2 } from 'lucide-react'
import { useRef, type ChangeEvent, type MouseEvent } from 'react'
import {
  PLAYLIST_COVER_ACCEPT,
  validatePlaylistCoverFile,
} from '../services/playlistsService'
import { PlaylistCover } from './PlaylistCover'

const ICON_STROKE = 1.5

type PlaylistCoverEditableProps = {
  coverUrl: string
  alt?: string
  className?: string
  /** Classes extras no wrapper relativo (tamanho da capa). */
  wrapperClassName?: string
  uploading?: boolean
  disabled?: boolean
  /** Overlay sempre visível (útil no mobile / modal). */
  alwaysShowHint?: boolean
  onFileSelected: (file: File) => void
  onValidationError?: (message: string) => void
}

/**
 * Capa com overlay "Alterar capa" + input file oculto (PNG/JPEG/WebP ≤ 5MB).
 */
export function PlaylistCoverEditable({
  coverUrl,
  alt = 'Capa da playlist',
  className = '',
  wrapperClassName = '',
  uploading = false,
  disabled = false,
  alwaysShowHint = false,
  onFileSelected,
  onValidationError,
}: PlaylistCoverEditableProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const busy = uploading || disabled

  function openPicker(event?: MouseEvent) {
    event?.stopPropagation()
    event?.preventDefault()
    if (busy) return
    inputRef.current?.click()
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    const error = validatePlaylistCoverFile(file)
    if (error) {
      onValidationError?.(error)
      return
    }

    onFileSelected(file)
  }

  return (
    <div
      className={`group relative overflow-hidden ${wrapperClassName}`.trim()}
    >
      <PlaylistCover
        coverUrl={coverUrl}
        alt={alt}
        className={`h-full w-full ${className}`.trim()}
      />

      <button
        type="button"
        onClick={openPicker}
        disabled={busy}
        aria-label="Alterar capa"
        title="Alterar capa"
        className={`absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/65 text-cyan-200 transition-opacity ${
          alwaysShowHint || uploading
            ? 'opacity-100'
            : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100'
        } ${busy && !uploading ? 'cursor-wait' : 'cursor-pointer'} disabled:cursor-wait`}
      >
        {uploading ? (
          <>
            <Loader2
              className="size-6 animate-spin text-cyan-300 sm:size-7"
              strokeWidth={ICON_STROKE}
            />
            <span className="text-[11px] font-medium text-cyan-100 sm:text-xs">
              Enviando…
            </span>
          </>
        ) : (
          <>
            <Camera
              className="size-6 text-cyan-300 sm:size-7"
              strokeWidth={ICON_STROKE}
            />
            <span className="text-[11px] font-medium text-cyan-100 sm:text-xs">
              Alterar capa
            </span>
          </>
        )}
      </button>

      <input
        ref={inputRef}
        type="file"
        accept={PLAYLIST_COVER_ACCEPT}
        className="hidden"
        disabled={busy}
        onChange={handleChange}
      />
    </div>
  )
}
