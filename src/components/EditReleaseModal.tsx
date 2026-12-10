import { ImagePlus, Loader2, Pencil, X } from 'lucide-react'
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { showToast } from './AzuriToast'
import { CoverImage } from './CoverImage'
import {
  fileToDataUrl,
  type ReleaseVisibility,
  type UserRelease,
} from '../services/creatorService'
import { saveCustomLyrics } from '../services/lyricsService'
import { updateRelease } from '../services/releasesService'

const ICON_STROKE = 1.5

const INPUT_CLASS =
  'w-full rounded-xl border border-white/10 bg-[#0B0F19] px-3 py-2.5 text-sm text-white placeholder:text-slate-500 outline-none transition-colors focus:border-cyan-400/50'

type TrackDraft = {
  id: string
  trackNumber: number
  title: string
  featuring: string
  youtubeUrl: string
  lyrics: string
  durationMs: number
}

function toTrackDrafts(release: UserRelease): TrackDraft[] {
  return [...release.tracks]
    .sort((a, b) => a.trackNumber - b.trackNumber)
    .map((track) => ({
      id: track.id,
      trackNumber: track.trackNumber,
      title: track.title,
      featuring: track.featArtists,
      youtubeUrl: track.videoUrl ?? '',
      lyrics: track.lyrics,
      durationMs: track.durationMs,
    }))
}

export function EditReleaseModal({
  open,
  release,
  artistHandle,
  onClose,
  onSaved,
}: {
  open: boolean
  release: UserRelease | null
  artistHandle?: string
  onClose: () => void
  onSaved: (release: UserRelease) => void
}) {
  const titleId = useId()
  const coverInputRef = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState('')
  const [genre, setGenre] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [description, setDescription] = useState('')
  const [visibility, setVisibility] = useState<ReleaseVisibility>('public')
  const [coverFile, setCoverFile] = useState<File | null>(null)
  const [coverPreview, setCoverPreview] = useState('')
  const [tracks, setTracks] = useState<TrackDraft[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [dragOver, setDragOver] = useState(false)

  useEffect(() => {
    if (!open || !release) return
    setTitle(release.title)
    setGenre(release.genre)
    setTagsInput(release.tags.join(', '))
    setDescription(release.description)
    setVisibility(release.visibility)
    setCoverFile(null)
    setCoverPreview('')
    setTracks(toTrackDrafts(release))
    setSaving(false)
    setError('')
    setDragOver(false)
  }, [open, release])

  useEffect(() => {
    if (!open) return
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !saving) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, saving, onClose])

  if (!open || !release) return null

  async function handleCoverFile(file: File | null) {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setError('A capa precisa ser uma imagem.')
      return
    }
    setCoverFile(file)
    setCoverPreview(await fileToDataUrl(file))
    setError('')
  }

  function onCoverDrop(event: DragEvent) {
    event.preventDefault()
    setDragOver(false)
    const files = Array.from(event.dataTransfer.files ?? [])
    const file = files.find((item) => item.type.startsWith('image/')) ?? files[0]
    void handleCoverFile(file ?? null)
  }

  function updateTrack(id: string, patch: Partial<TrackDraft>) {
    setTracks((prev) =>
      prev.map((track) => (track.id === id ? { ...track, ...patch } : track)),
    )
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (saving || !release) return

    if (!title.trim()) {
      setError('Informe o título do lançamento.')
      return
    }
    const invalidVideo = tracks.find(
      (track) =>
        track.youtubeUrl.trim() && !/^https?:\/\//i.test(track.youtubeUrl.trim()),
    )
    if (invalidVideo) {
      setError(
        `O link do videoclipe da faixa ${invalidVideo.trackNumber} precisa começar com http:// ou https://.`,
      )
      return
    }

    setSaving(true)
    setError('')
    try {
      const updated = await updateRelease(
        release.id,
        {
          title: title.trim(),
          genre: genre.trim(),
          tags: tagsInput
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
          description: description.trim(),
          visibility,
          newCoverFile: coverFile,
          artistHandle,
        },
        tracks.map((track) => ({
          id: track.id,
          title: track.title.trim(),
          featuring: track.featuring.trim(),
          youtubeUrl: track.youtubeUrl.trim(),
          lyrics: track.lyrics.trim(),
        })),
      )

      for (const track of tracks) {
        if (track.lyrics.trim()) {
          saveCustomLyrics(
            track.id,
            track.lyrics.trim(),
            track.durationMs > 0 ? track.durationMs / 1000 : undefined,
          )
        }
      }

      showToast({
        title: 'Lançamento atualizado!',
        subtitle: updated.title,
        variant: 'success',
      })
      onSaved(updated)
      onClose()
    } catch (err) {
      const friendly =
        err instanceof Error
          ? err.message
          : 'Não foi possível salvar as alterações do lançamento.'
      setError(friendly)
      showToast({
        title: 'Falha ao salvar',
        subtitle: friendly,
        variant: 'error',
      })
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-md"
      onClick={() => {
        if (!saving) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
        className="relative flex max-h-[90dvh] w-[calc(100vw-2rem)] max-lg:max-h-[88dvh] max-w-lg flex-col overflow-hidden rounded-3xl border border-cyan-400/20 bg-[#0a111a]/95 shadow-[0_24px_70px_rgba(0,0,0,0.75),0_0_40px_rgba(34,211,238,0.08)] backdrop-blur-2xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 px-4 pt-5 pb-3 sm:px-6">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-cyan-400">
              <Pencil className="h-5 w-5" strokeWidth={ICON_STROKE} />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-lg font-bold tracking-tight text-slate-50">
                Editar lançamento
              </h2>
              <p className="mt-0.5 truncate text-xs text-slate-400">
                {release.title} · {release.tracks.length}{' '}
                {release.tracks.length === 1 ? 'faixa' : 'faixas'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Fechar"
            className="shrink-0 cursor-pointer rounded-full p-2 text-slate-400 transition-colors hover:bg-white/5 hover:text-white disabled:opacity-50"
          >
            <X className="h-5 w-5" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-6">
            <div
              onDragOver={(event) => {
                event.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onCoverDrop}
              className={`flex flex-col items-center gap-4 rounded-2xl border border-dashed p-4 transition-colors sm:flex-row ${
                dragOver
                  ? 'border-cyan-400 bg-cyan-400/10'
                  : 'border-white/15 bg-white/5'
              }`}
            >
              {coverPreview ? (
                <img
                  src={coverPreview}
                  alt="Prévia da nova capa"
                  className="h-28 w-28 shrink-0 rounded-xl object-cover shadow-lg"
                />
              ) : (
                <CoverImage
                  src={release.coverUrl}
                  alt={release.title}
                  className="h-28 w-28 shrink-0 rounded-xl shadow-lg"
                  iconClassName="h-10 w-10"
                />
              )}
              <div className="min-w-0 flex-1 text-center sm:text-left">
                <p className="text-sm text-white">
                  {coverFile ? 'Nova capa selecionada' : 'Capa atual'}
                </p>
                <p className="mt-0.5 truncate text-xs text-[#94A3B8]">
                  {coverFile ? coverFile.name : 'Arraste uma imagem ou escolha um arquivo (opcional)'}
                </p>
                <div className="mt-3 flex flex-wrap justify-center gap-2 sm:justify-start">
                  <button
                    type="button"
                    onClick={() => coverInputRef.current?.click()}
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/15 px-4 py-1.5 text-xs font-semibold text-gray-200 hover:border-cyan-400/50 hover:text-cyan-300 disabled:opacity-60"
                  >
                    <ImagePlus className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    Trocar capa
                  </button>
                  {coverFile && (
                    <button
                      type="button"
                      onClick={() => {
                        setCoverFile(null)
                        setCoverPreview('')
                      }}
                      disabled={saving}
                      className="rounded-full px-3 py-1.5 text-xs text-slate-400 hover:text-white"
                    >
                      Manter capa atual
                    </button>
                  )}
                </div>
              </div>
              <input
                ref={coverInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
                className="hidden"
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  const file = event.target.files?.[0] ?? null
                  event.target.value = ''
                  void handleCoverFile(file)
                }}
              />
            </div>

            <div className="grid gap-3">
              <TextField label="Título do lançamento" value={title} onChange={setTitle} required />
              <div className="grid gap-3 sm:grid-cols-2">
                <TextField label="Gênero" value={genre} onChange={setGenre} placeholder="Synthwave" />
                <TextField
                  label="Tags (vírgula)"
                  value={tagsInput}
                  onChange={setTagsInput}
                  placeholder="night drive, retro, azuri"
                />
              </div>
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-[#94A3B8]">
                  Descrição
                </span>
                <textarea
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  rows={3}
                  className={`${INPUT_CLASS} resize-none`}
                  placeholder="Conte a história deste lançamento..."
                />
              </label>
              <div>
                <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-[#94A3B8]">
                  Visibilidade
                </span>
                <div className="flex flex-wrap gap-2">
                  {(['public', 'private'] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setVisibility(value)}
                      className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                        visibility === value
                          ? 'bg-cyan-400 text-[#0B0F19]'
                          : 'border border-white/10 bg-white/5 text-gray-300'
                      }`}
                    >
                      {value === 'public' ? 'Público' : 'Privado'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {tracks.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-sm font-semibold text-white">Faixas</h3>
                {tracks.map((track, index) => (
                  <div
                    key={track.id}
                    className="min-w-0 space-y-3 rounded-2xl border border-white/10 bg-[#0B0F19]/70 p-3 sm:p-4"
                  >
                    <p className="text-xs font-bold uppercase tracking-wide text-cyan-300">
                      Faixa {index + 1}
                    </p>
                    <TextField
                      label="Título da faixa"
                      value={track.title}
                      onChange={(value) => updateTrack(track.id, { title: value })}
                      placeholder="Nome da música"
                    />
                    <TextField
                      label="Participações (feat.)"
                      value={track.featuring}
                      onChange={(value) => updateTrack(track.id, { featuring: value })}
                      placeholder="Artista 1, Artista 2"
                    />
                    <TextField
                      label="Link do videoclipe (YouTube)"
                      value={track.youtubeUrl}
                      onChange={(value) => updateTrack(track.id, { youtubeUrl: value })}
                      placeholder="https://www.youtube.com/watch?v=..."
                    />
                    <label className="block">
                      <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-[#94A3B8]">
                        Letra
                      </span>
                      <textarea
                        value={track.lyrics}
                        onChange={(event) => updateTrack(track.id, { lyrics: event.target.value })}
                        rows={4}
                        placeholder="Cole a letra aqui (texto simples ou LRC com timestamps)"
                        className={`${INPUT_CLASS} resize-y`}
                      />
                    </label>
                  </div>
                ))}
              </div>
            )}

            {error && (
              <p
                role="alert"
                className="rounded-xl border border-red-400/30 bg-red-500/10 px-3 py-2 text-sm text-red-300"
              >
                {error}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-white/10 px-4 py-3 sm:px-6 sm:py-4">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-full px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-white/5 hover:text-white disabled:opacity-50"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex shrink-0 items-center gap-2 rounded-full bg-cyan-400 px-5 py-2 text-sm font-bold text-[#0B0F19] shadow-[0_0_20px_rgba(34,211,238,0.35)] transition-transform hover:scale-[1.02] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={ICON_STROKE} />}
              {saving ? 'Salvando…' : 'Salvar alterações'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}

function TextField({
  label,
  value,
  onChange,
  placeholder,
  required,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  required?: boolean
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-[#94A3B8]">
        {label}
      </span>
      <input
        type="text"
        value={value}
        required={required}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className={INPUT_CLASS}
      />
    </label>
  )
}
