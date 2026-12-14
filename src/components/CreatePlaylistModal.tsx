import { ImagePlus, Plus, X } from 'lucide-react'
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { useAuth } from '../contexts/AuthContext'
import {
  DEFAULT_PLAYLIST_COVER_URL,
  PLAYLIST_COVER_THEMES,
  createPlaylist,
  getPlaylistById,
  type UserPlaylist,
} from '../services/libraryStorage'
import { resolveListeningUserId } from '../services/listeningHistory'
import {
  PLAYLIST_COVER_ACCEPT,
  persistPlaylistCoverUrl,
  uploadPlaylistCover,
  uploadPlaylistCoverToBucket,
  validatePlaylistCoverFile,
} from '../services/playlistsService'
import { showToast } from './AzuriToast'
import { PlaylistCover } from './PlaylistCover'
import { PlaylistCoverEditable } from './PlaylistCoverEditable'

const ICON_STROKE = 1.5
const CUSTOM_COVER_ID = 'custom-upload'

type CreatePlaylistModalProps = {
  open: boolean
  onClose: () => void
  onCreated?: (playlist: UserPlaylist) => void
  /** Modo edição: altera capa (e mantém nome) de uma playlist existente. */
  playlist?: UserPlaylist | null
}

export function CreatePlaylistModal({
  open,
  onClose,
  onCreated,
  playlist = null,
}: CreatePlaylistModalProps) {
  const { isAuthenticated } = useAuth()
  const isEdit = Boolean(playlist?.id)

  const [name, setName] = useState('')
  const [selectedThemeId, setSelectedThemeId] = useState<string>(
    PLAYLIST_COVER_THEMES[0].id,
  )
  const [customCoverUrl, setCustomCoverUrl] = useState<string | null>(null)
  const [customCoverFile, setCustomCoverFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return

    setUploading(false)
    setSubmitting(false)
    setCustomCoverFile(null)

    if (playlist) {
      setName(playlist.name)
      setCustomCoverUrl(playlist.coverUrl)
      setSelectedThemeId(CUSTOM_COVER_ID)
    } else {
      setName('')
      setSelectedThemeId(PLAYLIST_COVER_THEMES[0].id)
      setCustomCoverUrl(null)
    }

    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [open, playlist])

  useEffect(() => {
    if (!open) return

    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !uploading && !submitting) onClose()
    }

    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', handleEscape)

    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', handleEscape)
    }
  }, [open, onClose, uploading, submitting])

  if (!open || typeof document === 'undefined') return null

  const selectedTheme =
    PLAYLIST_COVER_THEMES.find((theme) => theme.id === selectedThemeId) ??
    PLAYLIST_COVER_THEMES[0]

  const isCustomSelected =
    selectedThemeId === CUSTOM_COVER_ID && !!customCoverUrl
  const previewCoverUrl = isCustomSelected
    ? customCoverUrl!
    : selectedTheme.coverUrl
  const selectedLabel = isCustomSelected
    ? 'Foto personalizada'
    : selectedTheme.label

  const busy = uploading || submitting

  function selectTheme(themeId: string) {
    if (busy) return
    setSelectedThemeId(themeId)
    if (themeId !== CUSTOM_COVER_ID) {
      setCustomCoverFile(null)
    }
  }

  function applyCustomFile(file: File) {
    const error = validatePlaylistCoverFile(file)
    if (error) {
      showToast({ title: error, variant: 'error' })
      return
    }

    setCustomCoverFile(file)
    setSelectedThemeId(CUSTOM_COVER_ID)

    // Data URL persiste no localStorage se o upload remoto falhar / visitante.
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : null
      if (result) setCustomCoverUrl(result)
    }
    reader.readAsDataURL(file)
  }

  async function handleCoverFileSelected(file: File) {
    if (isEdit && playlist?.id) {
      if (!isAuthenticated) {
        showToast({
          title: 'Faça login para alterar a capa',
          variant: 'error',
        })
        return
      }

      applyCustomFile(file)
      setUploading(true)
      try {
        await uploadPlaylistCover(playlist.id, file)
        showToast({
          title: 'Capa atualizada',
          subtitle: playlist.name,
          variant: 'success',
        })
        const updated = getPlaylistById(playlist.id)
        if (updated) onCreated?.(updated)
      } catch (error) {
        console.error('[Azuri] Falha ao atualizar capa da playlist:', error)
        showToast({
          title:
            error instanceof Error
              ? error.message
              : 'Não foi possível salvar a capa',
          variant: 'error',
        })
      } finally {
        setUploading(false)
      }
      return
    }

    applyCustomFile(file)
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (busy) return

    if (isEdit && playlist?.id) {
      onClose()
      return
    }

    const trimmed = name.trim()
    if (!trimmed) return

    setSubmitting(true)
    try {
      // Temas SVG são Data URIs — ok no localStorage, nunca na coluna remota
      // (sanitizePlaylistCoverUrlForRemote envia ""). Imagem local autenticada:
      // upload ao bucket primeiro, depois grava a URL HTTP.
      let coverForCreate = previewCoverUrl

      if (customCoverFile && isAuthenticated) {
        const userId = resolveListeningUserId()
        if (!userId) {
          showToast({
            title: 'Faça login para enviar uma capa personalizada',
            variant: 'error',
          })
          return
        }

        setUploading(true)
        try {
          const uploaded = await uploadPlaylistCoverToBucket(
            customCoverFile,
            userId,
          )
          coverForCreate = uploaded.url
        } catch (error) {
          showToast({
            title:
              error instanceof Error
                ? error.message
                : 'Não foi possível enviar a capa',
            variant: 'error',
          })
          return
        } finally {
          setUploading(false)
        }
      } else if (customCoverFile) {
        // Visitante: preview local apenas (Data URI não vai para o Appwrite).
        coverForCreate =
          customCoverUrl && customCoverUrl.startsWith('data:')
            ? customCoverUrl
            : previewCoverUrl || DEFAULT_PLAYLIST_COVER_URL
      }

      const created = createPlaylist(trimmed, {
        coverUrl: coverForCreate,
      })

      // Capa HTTP: garante cover_url no documento remoto ($id real).
      if (
        isAuthenticated &&
        coverForCreate &&
        /^https?:\/\//i.test(coverForCreate)
      ) {
        try {
          await persistPlaylistCoverUrl(created.id, coverForCreate)
        } catch (error) {
          console.error(
            '[Azuri] Playlist criada, mas cover_url não foi gravado:',
            error,
          )
          showToast({
            title:
              error instanceof Error
                ? error.message
                : 'Capa enviada, mas não foi salva na playlist',
            variant: 'error',
          })
        }
      }

      const finalPlaylist = getPlaylistById(created.id) ?? created
      onCreated?.(finalPlaylist)
      onClose()
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="azuri-create-playlist-title"
      onClick={() => {
        if (!busy) onClose()
      }}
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
            {isEdit ? 'Editar playlist' : 'Nova playlist'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="shrink-0 rounded-full p-1.5 text-gray-400 transition-colors max-lg:p-2.5 hover:bg-white/10 hover:text-white disabled:opacity-40"
            aria-label="Fechar"
          >
            <X className="h-4 w-4" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 pb-4">
            <div className="flex min-w-0 items-center gap-4">
              <PlaylistCoverEditable
                coverUrl={previewCoverUrl}
                alt={selectedLabel}
                wrapperClassName="size-20 shrink-0 rounded-xl ring-1 ring-white/10"
                className="rounded-xl"
                uploading={uploading}
                disabled={submitting}
                alwaysShowHint
                onFileSelected={(file) => {
                  void handleCoverFileSelected(file)
                }}
                onValidationError={(message) => {
                  showToast({ title: message, variant: 'error' })
                }}
              />
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="azuri-playlist-name"
                  className="mb-1.5 block text-xs font-medium text-gray-400"
                >
                  Nome
                </label>
                <input
                  id="azuri-playlist-name"
                  autoFocus={!isEdit}
                  type="text"
                  value={name}
                  disabled={isEdit || busy}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Ex: Treino, Sexta à noite..."
                  className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2.5 text-sm text-white outline-none placeholder:text-gray-500 focus:border-cyan-400 disabled:opacity-60"
                />
              </div>
            </div>

            {!isEdit ? (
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
                        disabled={busy}
                        onClick={() => selectTheme(theme.id)}
                        aria-pressed={isSelected}
                        aria-label={theme.label}
                        title={theme.label}
                        className={`overflow-hidden rounded-xl border transition-all disabled:opacity-50 ${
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
                    disabled={busy}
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
                    className={`flex aspect-square flex-col items-center justify-center gap-1 overflow-hidden rounded-xl border transition-all disabled:opacity-50 ${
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
                  accept={PLAYLIST_COVER_ACCEPT}
                  className="hidden"
                  disabled={busy}
                  onChange={(event) => {
                    const file = event.target.files?.[0]
                    event.target.value = ''
                    if (file) void handleCoverFileSelected(file)
                  }}
                />
                <p className="mt-2 truncate text-xs text-gray-500">
                  {selectedLabel} · PNG, JPEG ou WebP até 5 MB
                </p>
              </div>
            ) : (
              <p className="text-xs text-gray-500">
                Toque na capa para enviar uma imagem PNG, JPEG ou WebP (máx. 5
                MB).
              </p>
            )}
          </div>

          <div className="shrink-0 border-t border-white/10 px-5 py-4">
            <button
              type="submit"
              disabled={busy || (!isEdit && !name.trim())}
              className="flex w-full items-center justify-center gap-2 rounded-full bg-cyan-400 px-4 py-2.5 text-sm font-bold text-[#080B12] transition-colors hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-4 w-4" strokeWidth={ICON_STROKE} />
              {isEdit
                ? uploading
                  ? 'Enviando capa…'
                  : 'Concluir'
                : uploading
                  ? 'Enviando capa…'
                  : 'Criar playlist'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}
