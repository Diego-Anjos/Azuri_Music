import { Music2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { isHttpUrl } from '../utils/mediaUrl'

type CoverImageProps = {
  src: string | null | undefined
  alt?: string
  /** Classes de tamanho/forma aplicadas tanto à imagem quanto ao fallback. */
  className?: string
  iconClassName?: string
}

export function CoverImage({
  src,
  alt = '',
  className = '',
  iconClassName = 'h-1/3 w-1/3',
}: CoverImageProps) {
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [src])

  if (!isHttpUrl(src) || failed) {
    return (
      <div
        role="img"
        aria-label={alt || 'Sem capa'}
        className={`flex items-center justify-center bg-gradient-to-br from-[#131C2E] to-[#0B0F19] text-[#94A3B8] ${className}`}
      >
        <Music2 className={iconClassName} strokeWidth={1.5} />
      </div>
    )
  }

  return (
    <img
      src={src.trim()}
      alt={alt}
      className={`object-cover ${className}`}
      onError={() => setFailed(true)}
    />
  )
}
