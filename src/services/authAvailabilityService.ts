/**
 * Verificação de disponibilidade de e-mail / @username / CPF.
 * 1) Backend admin (/api/auth/check-availability)
 * 2) Fallback direto na tabela profiles (Appwrite client)
 * 3) Soft-pass: permite avançar; Etapa 4 / account.create valida de novo
 */

import {
  APPWRITE_DATABASE_ID,
  APPWRITE_PROFILES_TABLE_ID,
  Query,
  tablesDB,
} from '../lib/appwrite'

const API_BASE = (
  import.meta.env.VITE_API_URL || 'http://localhost:3001'
).replace(/\/$/, '')

export type AvailabilityField = 'email' | 'username' | 'cpf'

export type AvailabilityCheckInput = {
  email?: string
  username?: string
  cpf?: string
  excludeUserId?: string
}

export type AvailabilityCheckResult = {
  available: { email: boolean; username: boolean; cpf: boolean }
  messages: Partial<Record<AvailabilityField, string>>
  /** true quando a checagem foi best-effort (rede/offline) e não bloqueia avanço. */
  soft?: boolean
}

const DEFAULT_AVAILABLE: AvailabilityCheckResult = {
  available: { email: true, username: true, cpf: true },
  messages: {},
  soft: true,
}

/** Nomes reservados (espelha o backend). */
export const RESERVED_USERNAMES = new Set([
  'admin',
  'administrator',
  'azuri',
  'azurimusic',
  'suporte',
  'support',
  'oficial',
  'official',
  'staff',
  'moderador',
  'sistema',
  'system',
  'root',
])

/** @handle: [a-z0-9._], 3–30, sem .. e sem ponto no início/fim. */
export function isValidUsernameFormat(raw: string): boolean {
  const clean = raw.replace(/^@+/, '').trim().toLowerCase()
  if (clean.length < 3 || clean.length > 30) return false
  if (!/^[a-z0-9._]+$/.test(clean)) return false
  if (clean.startsWith('.') || clean.endsWith('.')) return false
  if (clean.includes('..')) return false
  return true
}

export function getUsernameFormatError(raw: string): string | null {
  const clean = raw.replace(/^@+/, '').trim().toLowerCase()
  if (!clean) return 'Informe seu nome de usuário'
  if (clean.length < 3) return 'O @username precisa ter pelo menos 3 caracteres'
  if (clean.length > 30) return 'O @username pode ter no máximo 30 caracteres'
  if (!/^[a-z0-9._]+$/.test(clean)) {
    return 'Use apenas letras minúsculas, números, ponto e underscore'
  }
  if (clean.startsWith('.') || clean.endsWith('.')) {
    return 'O @username não pode começar ou terminar com ponto'
  }
  if (clean.includes('..')) {
    return 'O @username não pode ter pontos consecutivos'
  }
  if (RESERVED_USERNAMES.has(clean)) {
    return 'Este nome de usuário não está disponível'
  }
  return null
}

function isExcludedProfile(
  row: { $id?: string; user_id?: string },
  excludeUserId?: string,
): boolean {
  if (!excludeUserId) return false
  return row.$id === excludeUserId || row.user_id === excludeUserId
}

/** Plano B: consulta direta da tabela profiles no Appwrite (client SDK). */
async function checkAvailabilityViaProfiles(
  input: AvailabilityCheckInput,
): Promise<AvailabilityCheckResult> {
  const available = { email: true, username: true, cpf: true }
  const messages: Partial<Record<AvailabilityField, string>> = {}
  const excludeUserId = input.excludeUserId?.trim()

  const email = input.email?.trim().toLowerCase()
  const username = input.username?.replace(/^@+/, '').trim().toLowerCase()
  const cpf = input.cpf?.replace(/\D/g, '').slice(0, 11)

  if (username && RESERVED_USERNAMES.has(username)) {
    available.username = false
    messages.username = 'Este nome de usuário não está disponível'
  }

  async function exists(attr: string, value: string): Promise<boolean> {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: APPWRITE_PROFILES_TABLE_ID,
      queries: [Query.equal(attr, value), Query.limit(5)],
    })
    const rows = (result.rows ?? []) as Array<{
      $id?: string
      user_id?: string
    }>
    return rows.some((row) => !isExcludedProfile(row, excludeUserId))
  }

  if (username && available.username) {
    if (await exists('username', username)) {
      available.username = false
      messages.username = 'Este nome de usuário já está em uso'
    }
  }

  if (email) {
    if (await exists('email', email)) {
      available.email = false
      messages.email = 'E-mail já cadastrado'
    }
  }

  if (cpf && cpf.length === 11) {
    if (await exists('cpf', cpf)) {
      available.cpf = false
      messages.cpf = 'Este CPF já está vinculado a uma conta'
    }
  }

  return { available, messages }
}

export async function checkAvailability(
  input: AvailabilityCheckInput,
): Promise<AvailabilityCheckResult> {
  const body: Record<string, string> = {}
  if (input.email?.trim()) body.email = input.email.trim().toLowerCase()
  if (input.username?.trim()) {
    body.username = input.username.replace(/^@+/, '').trim().toLowerCase()
  }
  if (input.cpf?.trim()) body.cpf = input.cpf.replace(/\D/g, '')
  if (input.excludeUserId?.trim()) {
    body.excludeUserId = input.excludeUserId.trim()
  }

  if (!body.email && !body.username && !body.cpf) {
    return { ...DEFAULT_AVAILABLE, soft: false }
  }

  // 1) Backend
  try {
    const response = await fetch(`${API_BASE}/api/auth/check-availability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    const data = (await response.json().catch(() => null)) as
      | (AvailabilityCheckResult & { soft?: boolean; error?: string })
      | null

    if (response.ok && data?.available) {
      return {
        available: {
          email: data.available.email !== false,
          username: data.available.username !== false,
          cpf: data.available.cpf !== false,
        },
        messages: data.messages ?? {},
        soft: Boolean(data.soft),
      }
    }

    // 503 / resposta inválida → tenta profiles
    console.warn(
      '[Azuri] check-availability backend indisponível:',
      response.status,
    )
  } catch (error) {
    // ERR_CONNECTION_REFUSED / servidor offline
    console.warn(
      '[Azuri] check-availability rede falhou — fallback profiles:',
      error,
    )
  }

  // 2) Fallback direto na tabela profiles
  try {
    return await checkAvailabilityViaProfiles(input)
  } catch (error) {
    console.warn(
      '[Azuri] fallback profiles falhou — soft-pass para Etapa 4:',
      error,
    )
  }

  // 3) Soft-pass: deixa account.create / createRow validarem na Etapa 4
  return DEFAULT_AVAILABLE
}
