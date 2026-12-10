import { ImagePlus, Plus, X } from 'lucide-react'
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  PLAYLIST_COVER_THEMES,
  createPlaylist,
  type UserPlaylist,
} from '../services/libraryStorage'
import { PlaylistCover } from './PlaylistCover'

const ICON_STROKE = 1.5
const CUSTOM_COVER_ID = 'custom-upload'
const MAX_CUSTOM_COVER_BYTES = 2.5 * 1024 * 1024

type CreatePlaylistModalProps = {
  open: boolean
  onClose: () => void
  onCreated?: (playlist: UserPlaylist) => void
}

export function CreatePlaylistModal({
  open,
  onClose,
  onCreated,
}: CreatePlaylistModalProps) {
  const [name, setName] = useState('')
  const [selectedThemeId, setSelectedThemeId] = useState<string>(
    PLAYLIST_COVER_THEMES[0].id,
  )
  const [customCoverUrl, setCustomCoverUrl] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setName('')
    setSelectedThemeId(PLAYLIST_COVER_THEMES[0].id)
    setCustomCoverUrl(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [open])

  useEffect(() => {
    if (!open) return

    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }

    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', handleEscape)

    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', handleEscape)
    }
  }, [open, onClose])

  if (!open || typeof document === 'undefined') return null

  const selectedTheme =
    PLAYLIST_COVER_THEMES.find((theme) => theme.id === selectedThemeId) ??
    PLAYLIST_COVER_THEMES[0]

  const isCustomSelected = selectedThemeId === CUSTOM_COVER_ID && !!customCoverUrl
  const previewCoverUrl = isCustomSelected
    ? customCoverUrl!
    : selectedTheme.coverUrl
  const selectedLabel = isCustomSelected
    ? 'Foto personalizada'
    : selectedTheme.label

  function selectTheme(themeId: string) {
    setSelectedThemeId(themeId)
  }

  function handleCustomCoverChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file || !file.type.startsWith('image/')) return
    if (file.size > MAX_CUSTOM_COVER_BYTES) return

    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : null
      if (!result) return
      setCustomCoverUrl(result)
      setSelectedThemeId(CUSTOM_COVER_ID)
    }
    reader.readAsDataURL(file)
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return

    const playlist = createPlaylist(trimmed, {
      coverUrl: previewCoverUrl,
    })
    onCreated?.(playlist)
    onClose()
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="azuri-create-playlist-title"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90dvh] w-[calc(100vw-2rem)] max-lg:max-h-[88dvh] max-w-lg flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#111827] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-5 pb-4">
          <h2
            id="azuri-create-playlist-title"
            className="text-base font-bold text-white"
          >
            Nova playlist
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-full p-1.5 text-gray-400 transition-colors max-lg:p-2.5 hover:bg-white/10 hover:text-white"
            aria-label="Fechar"
          >
            <X className="h-4 w-4" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 pb-4">
            <div className="flex min-w-0 items-center gap-4">
              <div className="relative size-20 shrink-0">
                <PlaylistCover
                  coverUrl={previewCoverUrl}
                  alt={selectedLabel}
                  className="size-20 rounded-xl ring-1 ring-white/10"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 rounded-b-xl bg-black/65 py-1 text-[10px] font-medium text-cyan-300 backdrop-blur-sm transition-colors hover:bg-black/80 hover:text-cyan-200"
                  aria-label="Enviar foto de capa"
                >
                  <ImagePlus className="h-3 w-3" strokeWidth={ICON_STROKE} />
                  Foto
                </button>
              </div>
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="azuri-playlist-name"
                  className="mb-1.5 block text-xs font-medium text-gray-400"
                >
                  Nome
                </label>
                <input
                  id="azuri-playlist-name"
                  autoFocus
                  type="text"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Ex: Treino, Sexta à noite..."
                  className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2.5 text-sm text-white outline-none placeholder:text-gray-500 focus:border-cyan-400"
                />
              </div>
            </div>

            <div>
              <p className="mb-2 text-xs font-medium text-gray-400">
                Capa / tema
              </p>
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
                {PLAYLIST_COVER_THEMES.map((theme) => {
                  const isSelected =
                    !isCustomSelected && theme.id === selectedThemeId
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      onClick={() => selectTheme(theme.id)}
                      aria-pressed={isSelected}
                      aria-label={theme.label}
                      title={theme.label}
                      className={`overflow-hidden rounded-xl border transition-all ${
                        isSelected
                          ? 'border-cyan-400 ring-2 ring-cyan-400/30'
                          : 'border-transparent hover:border-white/20'
                      }`}
                    >
                      <PlaylistCover
                        coverUrl={theme.coverUrl}
                        alt={theme.label}
                        className="aspect-square w-full"
                      />
                    </button>
                  )
                })}

                <button
                  type="button"
                  onClick={() => {
                    if (customCoverUrl) {
                      setSelectedThemeId(CUSTOM_COVER_ID)
                      return
                    }
                    fileInputRef.current?.click()
                  }}
                  aria-pressed={isCustomSelected}
                  aria-label="Enviar foto personalizada"
                  title="Foto personalizada"
                  className={`flex aspect-square flex-col items-center justify-center gap-1 overflow-hidden rounded-xl border transition-all ${
                    isCustomSelected
                      ? 'border-cyan-400 ring-2 ring-cyan-400/30'
                      : 'border-dashed border-white/20 hover:border-cyan-400/50 hover:bg-white/5'
                  }`}
                >
                  {customCoverUrl ? (
                    <PlaylistCover
                      coverUrl={customCoverUrl}
                      alt="Foto personalizada"
                      className={`aspect-square w-full ${isCustomSelected ? '' : 'opacity-70'}`}
                    />
                  ) : (
                    <>
                      <ImagePlus
                        className="h-4 w-4 text-cyan-400"
                        strokeWidth={ICON_STROKE}
                      />
                      <span className="text-[10px] font-medium text-gray-400">
                        + Foto
                      </span>
                    </>
                  )}
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handleCustomCoverChange}
              />
              <p className="mt-2 truncate text-xs text-gray-500">
                {selectedLabel}
              </p>
            </div>
          </div>

          <div className="shrink-0 border-t border-white/10 px-5 py-4">
            <button
              type="submit"
              disabled={!name.trim()}
              className="flex w-full items-center justify-center gap-2 rounded-full bg-cyan-400 px-4 py-2.5 text-sm font-bold text-[#080B12] transition-colors hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-4 w-4" strokeWidth={ICON_STROKE} />
              Criar playlist
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}
