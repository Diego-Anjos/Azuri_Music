/**
 * Exclusão completa de conta Azuri: backend admin (preferido) + fallback cliente.
 */
import {
  account,
  APPWRITE_AVATARS_BUCKET_ID,
  APPWRITE_DATABASE_ID,
  APPWRITE_PROFILES_TABLE_ID,
  FOLLOWED_ARTISTS_TABLE_ID,
  LIKED_TRACKS_TABLE_ID,
  LISTENING_HISTORY_TABLE_ID,
  PLAYLISTS_TABLE_ID,
  PLAYLIST_TRACKS_TABLE_ID,
  PULSE_READINGS_TABLE_ID,
  Query,
  storage,
  tablesDB,
  TRACK_REACTIONS_TABLE_ID,
  USER_LAST_PLAYED_TABLE_ID,
  USER_SETTINGS_TABLE_ID,
} from '../lib/appwrite'
import { STREAM_API_URL } from '../lib/apiConfig'

const API_BASE = STREAM_API_URL

const CONFIRM_PHRASE = 'CONFIRMO APAGAR MINHA CONTA'
const CONFIRM_PHRASE_QUOTED = `"${CONFIRM_PHRASE}"`

/** Tabelas azuri_db + atributo de dono (fallback cliente). */
const USER_DATA_TABLES: ReadonlyArray<{ tableId: string; userAttr: string }> = [
  { tableId: APPWRITE_PROFILES_TABLE_ID, userAttr: 'user_id' },
  { tableId: LIKED_TRACKS_TABLE_ID, userAttr: 'user_id' },
  { tableId: FOLLOWED_ARTISTS_TABLE_ID, userAttr: 'user_id' },
  { tableId: LISTENING_HISTORY_TABLE_ID, userAttr: 'user_id' },
  { tableId: PLAYLISTS_TABLE_ID, userAttr: 'user_id' },
  { tableId: PLAYLIST_TRACKS_TABLE_ID, userAttr: 'user_id' },
  { tableId: USER_LAST_PLAYED_TABLE_ID, userAttr: 'userId' },
  { tableId: USER_SETTINGS_TABLE_ID, userAttr: 'userId' },
  { tableId: TRACK_REACTIONS_TABLE_ID, userAttr: 'userId' },
  { tableId: PULSE_READINGS_TABLE_ID, userAttr: 'userId' },
]

export function isAccountDeleteConfirmation(text: string): boolean {
  const trimmed = text.trim()
  return trimmed === CONFIRM_PHRASE || trimmed === CONFIRM_PHRASE_QUOTED
}

export function getAccountDeleteConfirmPhrase(): string {
  return CONFIRM_PHRASE
}

async function deleteRowsForUser(
  tableId: string,
  userAttr: string,
  userId: string,
): Promise<void> {
  for (let guard = 0; guard < 50; guard += 1) {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId,
      queries: [Query.equal(userAttr, userId), Query.limit(100)],
    })

    const rows = result.rows ?? []
    if (rows.length === 0) return

    await Promise.all(
      rows.map((row) =>
        tablesDB
          .deleteRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId,
            rowId: row.$id,
          })
          .catch((error) => {
            console.warn(
              `[Azuri] Falha ao apagar row ${row.$id} em ${tableId}:`,
              error,
            )
          }),
      ),
    )

    if (rows.length < 100) return
  }
}

async function deleteAllUserDatabaseRows(userId: string): Promise<void> {
  for (const { tableId, userAttr } of USER_DATA_TABLES) {
    if (!tableId) continue
    try {
      await deleteRowsForUser(tableId, userAttr, userId)
    } catch (error) {
      const alt = userAttr === 'userId' ? 'user_id' : 'userId'
      try {
        await deleteRowsForUser(tableId, alt, userId)
      } catch (altError) {
        console.warn(
          `[Azuri] Não foi possível limpar tabela ${tableId}:`,
          error,
          altError,
        )
      }
    }
  }
}

function extractFileIdFromUrl(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return null
  const match = trimmed.match(/\/files\/([^/?#]+)/i)
  return match?.[1] ?? null
}

async function deleteFileQuietly(fileId: string): Promise<void> {
  try {
    await storage.deleteFile({
      bucketId: APPWRITE_AVATARS_BUCKET_ID,
      fileId,
    })
  } catch {
    // Arquivo já inexistente / sem permissão — ok.
  }
}

async function deleteUserStorageFiles(userId: string): Promise<void> {
  const ids = new Set<string>()

  try {
    const listed = await storage.listFiles({
      bucketId: APPWRITE_AVATARS_BUCKET_ID,
      queries: [Query.limit(100)],
    })
    for (const file of listed.files ?? []) {
      const name = String(file.name ?? '')
      if (name.includes(userId) || file.$id.includes(userId)) {
        ids.add(file.$id)
      }
    }
  } catch (error) {
    console.warn('[Azuri] listFiles de avatars indisponível:', error)
  }

  try {
    const raw = localStorage.getItem('azuri_user_profile')
    if (raw) {
      const parsed = JSON.parse(raw) as {
        avatarUrl?: string
        bannerUrl?: string
      }
      for (const url of [parsed.avatarUrl, parsed.bannerUrl]) {
        if (!url) continue
        const id = extractFileIdFromUrl(url)
        if (id) ids.add(id)
      }
    }
  } catch {
    // ignore
  }

  await Promise.all([...ids].map((id) => deleteFileQuietly(id)))
}

type ServerDeleteResult =
  | { ok: true; deletedRows?: number }
  | { ok: false; fallback: true; reason?: string }
  | { ok: false; fallback: false; error?: string }

/**
 * Gera JWT da sessão e pede ao backend a exclusão administrativa completa.
 * Retorna fallback=true quando o server está offline / sem API key.
 */
async function tryServerDeleteUser(userId: string): Promise<ServerDeleteResult> {
  let jwt = ''
  try {
    const token = await account.createJWT()
    jwt = String(token?.jwt ?? '').trim()
  } catch (error) {
    console.warn('[Azuri] account.createJWT falhou:', error)
    return { ok: false, fallback: true, reason: 'jwt_failed' }
  }

  if (!jwt) {
    return { ok: false, fallback: true, reason: 'jwt_empty' }
  }

  try {
    const response = await fetch(`${API_BASE}/api/account/delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ userId }),
    })

    const data = (await response.json().catch(() => null)) as {
      ok?: boolean
      deleted?: boolean
      deletedRows?: number
      fallback?: boolean
      reason?: string
      error?: string
    } | null

    if (response.ok && (data?.ok || data?.deleted)) {
      return { ok: true, deletedRows: data?.deletedRows }
    }

    if (response.status === 503 || data?.fallback) {
      return {
        ok: false,
        fallback: true,
        reason: data?.reason || 'server_fallback',
      }
    }

    console.warn(
      '[Azuri] POST /api/account/delete falhou:',
      response.status,
      data?.error,
    )
    return {
      ok: false,
      fallback: Boolean(data?.fallback),
      error: data?.error,
    }
  } catch (error) {
    console.warn('[Azuri] Backend indisponível para exclusão de conta:', error)
    return { ok: false, fallback: true, reason: 'network' }
  }
}

async function deactivateAccountClientFallback(): Promise<void> {
  try {
    await account.updateStatus()
  } catch (error) {
    console.warn('[Azuri] account.updateStatus falhou:', error)
  }
  try {
    await account.deleteSessions()
  } catch (error) {
    console.warn('[Azuri] account.deleteSessions falhou:', error)
  }
}

/** Remove todas as chaves azuri_* de localStorage e sessionStorage. */
export function clearAzuriClientStorage(): void {
  for (const store of [localStorage, sessionStorage]) {
    const keys: string[] = []
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i)
      if (key?.startsWith('azuri_')) keys.push(key)
    }
    for (const key of keys) {
      store.removeItem(key)
    }
  }
}

/**
 * Pipeline: JWT → POST /api/account/delete (limpeza admin completa).
 * Fallback local só se backend offline / sem APPWRITE_API_KEY.
 */
export async function deleteAccountCompletely(userId: string): Promise<void> {
  const id = userId.trim()
  if (!id) {
    throw new Error('Sessão inválida para excluir a conta.')
  }

  const serverResult = await tryServerDeleteUser(id)

  if (serverResult.ok) {
    clearAzuriClientStorage()
    return
  }

  if (!serverResult.fallback) {
    throw new Error(
      ('error' in serverResult && serverResult.error) ||
        'Não foi possível excluir a conta. Tente novamente.',
    )
  }

  // Fallback: limpa dados com a sessão do cliente + desativa Auth.
  await deleteAllUserDatabaseRows(id)
  await deleteUserStorageFiles(id)
  await deactivateAccountClientFallback()
  clearAzuriClientStorage()
}

/** Alias pedido no fluxo de exclusão. */
export const deleteUserAccount = deleteAccountCompletely

/**
 * Limpeza silenciosa de conta Auth recém-criada quando o perfil falha
 * (evita usuários órfãos no Appwrite Auth sem documento em profiles).
 */
export async function cleanupOrphanAuthUser(userId: string): Promise<void> {
  const id = userId.trim()
  if (!id) return

  try {
    const serverResult = await tryServerDeleteUser(id)
    if (serverResult.ok) return
  } catch (error) {
    console.warn('[Azuri] Limpeza admin de conta órfã falhou:', error)
  }

  try {
    await deactivateAccountClientFallback()
  } catch (error) {
    console.warn('[Azuri] Fallback de desativação de conta órfã falhou:', error)
  }
}
