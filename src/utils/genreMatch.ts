/** Remove acentos para comparação estável de gêneros. */
export function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '')
}

/**
 * Normaliza um token de gênero: minúsculas, sem acentos,
 * `&` → `and`, pontuação → espaço.
 */
export function normalizeGenreToken(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Quebra rótulos compostos (Hip-Hop / Rap, R&B / Soul, House / Techno)
 * em tokens individuais + frase completa.
 */
export function tokenizeGenre(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []

  const tokens = new Set<string>()
  const full = normalizeGenreToken(trimmed)
  if (full) {
    tokens.add(full)
    tokens.add(full.replace(/\s+/g, ''))
  }

  for (const part of trimmed.split(/[/|&,]+/)) {
    const normalized = normalizeGenreToken(part)
    if (!normalized) continue
    tokens.add(normalized)
    tokens.add(normalized.replace(/\s+/g, ''))
  }

  return [...tokens]
}

/**
 * Compara o gênero de uma faixa/álbum/playlist com os favoritos do usuário,
 * ignorando maiúsculas, acentos e divisões por `/` ou `&`.
 *
 * Ex.: user `Hip-Hop / Rap` casa com `Hip-Hop`, `Rap` ou `Hip-Hop / Rap`.
 */
export function matchesUserGenres(
  trackGenre: string,
  userGenres: string[],
): boolean {
  if (!trackGenre?.trim() || !userGenres?.length) return false

  const trackTokens = tokenizeGenre(trackGenre)
  if (trackTokens.length === 0) return false

  for (const userGenre of userGenres) {
    const userTokens = tokenizeGenre(userGenre)
    for (const userToken of userTokens) {
      if (!userToken) continue
      for (const trackToken of trackTokens) {
        if (
          trackToken === userToken ||
          trackToken.includes(userToken) ||
          userToken.includes(trackToken)
        ) {
          return true
        }
      }
    }
  }

  return false
}

/**
 * Verifica se um texto livre (nome, artista, tags) contém algum dos
 * gêneros favoritos do usuário.
 */
export function textMatchesUserGenres(
  text: string,
  userGenres: string[],
): boolean {
  if (!text?.trim() || !userGenres?.length) return false
  const normalizedText = normalizeGenreToken(text)
  const compactText = normalizedText.replace(/\s+/g, '')
  if (!normalizedText) return false

  for (const userGenre of userGenres) {
    for (const token of tokenizeGenre(userGenre)) {
      if (!token) continue
      const compactToken = token.replace(/\s+/g, '')
      if (
        normalizedText.includes(token) ||
        (compactToken.length >= 3 && compactText.includes(compactToken))
      ) {
        return true
      }
    }
  }

  return false
}

/** Título amigável para prateleiras da Home. */
export function shelfTitleForGenre(genre: string): string {
  const trimmed = genre.trim()
  if (!trimmed) return 'Para você'
  // Gêneros curtos / unitários → "Vibrações Trap"; compostos → "Mais de Hip-Hop / Rap"
  if (!/[/&]/.test(trimmed) && trimmed.split(/\s+/).length <= 2) {
    return `Vibrações ${trimmed}`
  }
  return `Mais de ${trimmed}`
}
