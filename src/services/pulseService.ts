/**
 * Persistência das leituras da Azuri AI (Meu Pulso) em pulse_readings (Appwrite).
 */
import {
  APPWRITE_DATABASE_ID,
  ID,
  Permission,
  PULSE_READINGS_TABLE_ID,
  Query,
  Role,
  tablesDB,
  type PulseReadingRow,
} from '../lib/appwrite'
import type { ListeningPeriod } from './listeningStats'
import type { PulseAiInsight } from './pulseInsightsService'

export type PulseReadingData = {
  diagnosis: string
  dnaConnection: string
  nextFrequency: string
  totalMinutes: number
  tracksCount: number
  topArtist: string
  generatedAt: string
}

export type PulseReading = PulseReadingData & {
  $id: string
  userId: string
  period: ListeningPeriod | string
}

function clampText(value: string, max: number): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed.length <= max) return trimmed
  return trimmed.slice(0, max)
}

function normalizeGeneratedAt(value: string | number | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString()
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date().toISOString()
}

function rowToReading(row: PulseReadingRow): PulseReading | null {
  const userId = row.userId?.trim()
  const period = String(row.period ?? '').trim()
  const diagnosis = String(row.diagnosis ?? '').trim()
  const dnaConnection = String(row.dnaConnection ?? '').trim()
  const nextFrequency = String(row.nextFrequency ?? '').trim()
  if (!row.$id || !userId || !period) return null
  if (!diagnosis || !dnaConnection || !nextFrequency) return null

  return {
    $id: row.$id,
    userId,
    period,
    diagnosis,
    dnaConnection,
    nextFrequency,
    totalMinutes: Math.max(0, Math.round(Number(row.totalMinutes) || 0)),
    tracksCount: Math.max(0, Math.round(Number(row.tracksCount) || 0)),
    topArtist: String(row.topArtist ?? '').trim(),
    generatedAt: normalizeGeneratedAt(row.generatedAt),
  }
}

/** Converte leitura persistida no formato usado pelos cards da UI. */
export function pulseReadingToInsight(reading: PulseReading): PulseAiInsight {
  return {
    diagnostico: reading.diagnosis,
    dnaInsight: reading.dnaConnection,
    proximaFrequencia: reading.nextFrequency,
    source: 'cache',
  }
}

/**
 * Busca a leitura já salva para (userId, period).
 * Null = ainda não há registro no banco.
 */
export async function getPulseReading(
  userId: string,
  period: ListeningPeriod | string,
): Promise<PulseReading | null> {
  const id = userId.trim()
  const periodKey = String(period).trim()
  if (!id || !periodKey || !PULSE_READINGS_TABLE_ID) return null

  try {
    const result = await tablesDB.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: PULSE_READINGS_TABLE_ID,
      queries: [
        Query.equal('userId', id),
        Query.equal('period', periodKey),
        Query.limit(1),
      ],
    })
    const row = result.rows[0] as unknown as PulseReadingRow | undefined
    if (!row) return null
    return rowToReading(row)
  } catch (error) {
    console.warn('[Azuri] getPulseReading falhou:', error)
    return null
  }
}

/**
 * Upsert da leitura do pulso em pulse_readings (userId + period).
 */
export async function savePulseReading(
  userId: string,
  period: ListeningPeriod | string,
  data: {
    diagnosis: string
    dnaConnection: string
    nextFrequency: string
    totalMinutes?: number
    tracksCount?: number
    topArtist?: string
    generatedAt?: string
  },
): Promise<PulseReading | null> {
  const id = userId.trim()
  const periodKey = String(period).trim()
  if (!id || !periodKey || !PULSE_READINGS_TABLE_ID) return null

  const payload = {
    userId: id,
    period: periodKey,
    diagnosis: clampText(data.diagnosis, 4000),
    dnaConnection: clampText(data.dnaConnection, 4000),
    nextFrequency: clampText(data.nextFrequency, 4000),
    totalMinutes: Math.max(0, Math.round(Number(data.totalMinutes) || 0)),
    tracksCount: Math.max(0, Math.round(Number(data.tracksCount) || 0)),
    topArtist: clampText(data.topArtist ?? '', 200),
    generatedAt: data.generatedAt?.trim() || new Date().toISOString(),
  }

  const permissions = [
    Permission.read(Role.user(id)),
    Permission.update(Role.user(id)),
    Permission.delete(Role.user(id)),
  ]

  try {
    const existing = await getPulseReading(id, periodKey)

    if (existing?.$id) {
      const updated = await tablesDB.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: PULSE_READINGS_TABLE_ID,
        rowId: existing.$id,
        data: payload,
      })
      return rowToReading(updated as unknown as PulseReadingRow)
    }

    const created = await tablesDB.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: PULSE_READINGS_TABLE_ID,
      rowId: ID.unique(),
      data: payload,
      permissions,
    })
    return rowToReading(created as unknown as PulseReadingRow)
  } catch (error) {
    console.warn('[Azuri] savePulseReading falhou:', error)
    return null
  }
}
