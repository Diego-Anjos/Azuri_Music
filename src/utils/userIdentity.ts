/**
 * Identidade pública do usuário no Azuri Music.
 *
 * O nick/handle (ex.: `@think._.mind`) é a única identidade pública; o nome
 * pessoal (name / fullName / firstName + lastName) e o e-mail são privados e
 * nunca aparecem em telas públicas — sem nick, exibe-se o fallback genérico.
 */
export type IdentitySource = {
  handle?: string | null
  username?: string | null
  nick?: string | null
  artistHandle?: string | null
  name?: string | null
  fullName?: string | null
  firstName?: string | null
  lastName?: string | null
  email?: string | null
}

const FALLBACK_NICK = 'Ouvinte'

/** Remove `@` repetidos e espaços: `@@think._.mind ` → `think._.mind`. */
export function stripHandle(value: string | null | undefined): string {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/^@+/, '')
    .trim()
  if (!cleaned || /\s/.test(cleaned)) return ''
  return cleaned
}

/** Nick cadastrado (sem `@`), ou "" quando o usuário ainda não definiu um. */
export function getRegisteredNick(
  source: IdentitySource | string | null | undefined,
): string {
  if (!source) return ''
  if (typeof source === 'string') return stripHandle(source)
  return (
    stripHandle(source.handle) ||
    stripHandle(source.username) ||
    stripHandle(source.nick) ||
    stripHandle(source.artistHandle)
  )
}

/** Nome pessoal (privado) — uso restrito a telas do próprio dono. */
export function getPrivateDisplayName(source: IdentitySource): string {
  const composed = [source.firstName, source.lastName]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(' ')
  return source.name?.trim() || source.fullName?.trim() || composed
}

/**
 * Nome público de exibição/artista, sem `@` (ex.: `think._.mind`).
 * Nunca cai para nome civil ou e-mail.
 */
export function getPublicNick(
  source: IdentitySource | string | null | undefined,
  fallback = FALLBACK_NICK,
): string {
  return getRegisteredNick(source) || fallback
}

/** Arroba pública (ex.: `@think._.mind`); sem nick cadastrado, o fallback. */
export function formatHandle(
  source: IdentitySource | string | null | undefined,
  fallback = FALLBACK_NICK,
): string {
  const nick = getRegisteredNick(source)
  if (nick) return `@${nick}`
  return getPublicNick(source, fallback)
}
