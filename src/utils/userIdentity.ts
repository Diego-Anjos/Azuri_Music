/**
 * Identidade pública do usuário no Azuri Music.
 *
 * O nick/handle (ex.: `@think._.mind`) é a identidade pública; o nome pessoal
 * (name / fullName / firstName + lastName) é privado e só serve de fallback
 * técnico quando ainda não existe nick cadastrado.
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

function getPersonalNameFallback(source: IdentitySource): string {
  const composed = [source.firstName, source.lastName]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(' ')
  const emailUser = source.email?.includes('@')
    ? source.email.split('@')[0]?.trim() ?? ''
    : ''
  return (
    source.name?.trim() ||
    source.fullName?.trim() ||
    composed ||
    emailUser
  )
}

/**
 * Nome público de exibição/artista, sem `@` (ex.: `think._.mind`).
 * O nome pessoal só aparece se não houver nick cadastrado.
 */
export function getPublicNick(
  source: IdentitySource | string | null | undefined,
  fallback = FALLBACK_NICK,
): string {
  const nick = getRegisteredNick(source)
  if (nick) return nick
  if (source && typeof source === 'object') {
    return getPersonalNameFallback(source) || fallback
  }
  return fallback
}

/**
 * Arroba pública (ex.: `@think._.mind`). Sem nick cadastrado, devolve o
 * fallback de `getPublicNick` (sem `@`, pois nomes pessoais não são handles).
 */
export function formatHandle(
  source: IdentitySource | string | null | undefined,
  fallback = FALLBACK_NICK,
): string {
  const nick = getRegisteredNick(source)
  if (nick) return `@${nick}`
  return getPublicNick(source, fallback)
}
