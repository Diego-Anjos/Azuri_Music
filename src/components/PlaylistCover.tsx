import {
  DEFAULT_PLAYLIST_COVER_URL,
  getPlaylistThemeByCoverUrl,
} from '../utils/playlistCovers'

type PlaylistCoverProps = {
  coverUrl?: string | null
  alt?: string
  className?: string
  /** Extra classes for the <img> (defaults inherit size from parent). */
  imgClassName?: string
}

/**
 * Renderiza a capa de playlist de forma idêntica em modal, sidebar e cards.
 * Aceita Data URI SVG dos temas Azuri ou URL/data de foto personalizada.
 */
export function PlaylistCover({
  coverUrl,
  alt = '',
  className = '',
  imgClassName = 'h-full w-full object-cover',
}: PlaylistCoverProps) {
  const src = coverUrl?.trim() || DEFAULT_PLAYLIST_COVER_URL
  const theme = getPlaylistThemeByCoverUrl(src)
  const resolvedAlt = alt || theme?.label || 'Capa da playlist'

  return (
    <div className={`overflow-hidden bg-[#0B0F19] ${className}`.trim()}>
      <img
        key={src}
        src={src}
        alt={resolvedAlt}
        className={imgClassName}
        draggable={false}
        onError={(event) => {
          const img = event.currentTarget
          if (img.dataset.fallback) return
          img.dataset.fallback = '1'
          img.src = DEFAULT_PLAYLIST_COVER_URL
        }}
      />
    </div>
  )
}
