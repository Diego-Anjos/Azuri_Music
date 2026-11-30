import { Client, TablesDB, Users } from 'node-appwrite'

/** Deve permanecer alinhado a MIN_USER_AGE em src/lib/appwrite.ts */
const MIN_USER_AGE = 13
const MIN_BIRTH_YEAR = 1920

const DATABASE_ID = process.env.APPWRITE_DATABASE_ID || 'azuri_db'
const PROFILES_TABLE_ID =
  process.env.APPWRITE_PROFILES_TABLE_ID || '6b09ab200019e24a121e'

function pad2(n) {
  return String(n).padStart(2, '0')
}

function parseLocalISODate(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
  const [ys, ms, ds] = iso.split('-')
  const y = Number(ys)
  const m = Number(ms) - 1
  const d = Number(ds)
  const date = new Date(y, m, d)
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== m ||
    date.getDate() !== d
  ) {
    return null
  }
  date.setHours(0, 0, 0, 0)
  return date
}

function getMaxAllowedBirthDateISO(minAge = MIN_USER_AGE) {
  const max = new Date()
  max.setHours(0, 0, 0, 0)
  max.setFullYear(max.getFullYear() - minAge)
  return `${max.getFullYear()}-${pad2(max.getMonth() + 1)}-${pad2(max.getDate())}`
}

function getExactAge(birthDateISO) {
  const birth = parseLocalISODate(birthDateISO)
  if (!birth) return NaN
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  let age = today.getFullYear() - birth.getFullYear()
  const monthDiff = today.getMonth() - birth.getMonth()
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birth.getDate())) {
    age -= 1
  }
  return age
}

function validateMinimumAge(birthDateISO, minAge = MIN_USER_AGE) {
  const maxAllowedDateISO = getMaxAllowedBirthDateISO(minAge)
  const birth = parseLocalISODate(
    typeof birthDateISO === 'string' ? birthDateISO.trim() : '',
  )
  if (!birth) {
    return { valid: false, age: NaN, maxAllowedDateISO }
  }
  const age = getExactAge(birthDateISO.trim())
  if (Number.isNaN(age) || birth.getFullYear() < MIN_BIRTH_YEAR) {
    return { valid: false, age, maxAllowedDateISO }
  }
  const valid = birthDateISO.trim() <= maxAllowedDateISO && age >= minAge
  return { valid, age, maxAllowedDateISO }
}

function extractBirthDate(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const candidates = [
    payload.birth_date,
    payload.birthDate,
    payload.data?.birth_date,
    payload.data?.birthDate,
    payload.payload?.birth_date,
    payload.payload?.birthDate,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 10)
  }
  return ''
}

function extractIds(payload) {
  const rowId =
    payload?.$id ||
    payload?.id ||
    payload?.rowId ||
    payload?.data?.$id ||
    payload?.payload?.$id ||
    ''
  const userId =
    payload?.user_id ||
    payload?.userId ||
    payload?.data?.user_id ||
    payload?.payload?.user_id ||
    rowId
  return { rowId: String(rowId || ''), userId: String(userId || '') }
}

/**
 * Evento esperado:
 * databases.azuri_db.tables.6b09ab200019e24a121e.rows.*.create
 *
 * Variáveis de ambiente (Appwrite Console → Function → Settings):
 * - APPWRITE_FUNCTION_API_ENDPOINT (injetado automaticamente)
 * - APPWRITE_FUNCTION_PROJECT_ID (injetado automaticamente)
 * - APPWRITE_API_KEY (API key com Databases + Users)
 * - APPWRITE_DATABASE_ID (opcional, default azuri_db)
 * - APPWRITE_PROFILES_TABLE_ID (opcional, default 6b09ab200019e24a121e)
 */
export default async ({ req, res, log, error }) => {
  let payload = {}
  try {
    const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})
    payload = body ? JSON.parse(body) : {}
  } catch {
    payload = typeof req.body === 'object' && req.body ? req.body : {}
  }

  // Alguns runtimes enviam o documento em req.bodyJson / eventData
  if (!extractBirthDate(payload) && req.bodyJson) {
    payload = req.bodyJson
  }

  const birthDate = extractBirthDate(payload)
  const { rowId, userId } = extractIds(payload)
  const ageCheck = validateMinimumAge(birthDate)

  if (ageCheck.valid) {
    log(
      `OK profile ${rowId || '(sem id)'} age=${ageCheck.age} max=${ageCheck.maxAllowedDateISO}`,
    )
    return res.json({ ok: true, age: ageCheck.age }, 200)
  }

  error(
    `Idade insuficiente (age=${ageCheck.age}, birth=${birthDate || 'vazio'}). Removendo profile/usuário.`,
  )

  const client = new Client()
    .setEndpoint(process.env.APPWRITE_FUNCTION_API_ENDPOINT || process.env.APPWRITE_ENDPOINT || '')
    .setProject(process.env.APPWRITE_FUNCTION_PROJECT_ID || process.env.APPWRITE_PROJECT_ID || '')
    .setKey(process.env.APPWRITE_API_KEY || '')

  const tablesDB = new TablesDB(client)
  const users = new Users(client)

  const cleanup = { deletedRow: false, deletedUser: false }

  if (rowId) {
    try {
      await tablesDB.deleteRow({
        databaseId: DATABASE_ID,
        tableId: PROFILES_TABLE_ID,
        rowId,
      })
      cleanup.deletedRow = true
      log(`Profile row removida: ${rowId}`)
    } catch (err) {
      error(`Falha ao remover profile ${rowId}: ${err?.message || err}`)
    }
  }

  if (userId) {
    try {
      await users.delete(userId)
      cleanup.deletedUser = true
      log(`Usuário removido: ${userId}`)
    } catch (err) {
      error(`Falha ao remover usuário ${userId}: ${err?.message || err}`)
    }
  }

  return res.json(
    {
      ok: false,
      reason: 'minimum_age',
      minAge: MIN_USER_AGE,
      age: ageCheck.age,
      maxAllowedDateISO: ageCheck.maxAllowedDateISO,
      cleanup,
    },
    200,
  )
}
