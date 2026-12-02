import { GoogleGenAI, Type } from '@google/genai'
import type { Request, Response } from 'express'

const GEMINI_KEY_PLACEHOLDER = /COLE_SUA_CHAVE|sua_chave_aqui|your[_-]?key/i

function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim() ?? ''
  return key.length > 0 && !GEMINI_KEY_PLACEHOLDER.test(key)
}

type PulseInsightPayload = {
  userName?: string
  favoriteGenres?: string[]
  followedArtists?: string[]
  periodLabel?: string
  totalMinutes?: number
  percentChange?: number
  uniqueTracks?: number
  streakDays?: number
  peakSlotLabel?: string
  peakActivityLabel?: string
  topGenres?: Array<{ genre?: string; percent?: number; minutes?: number }>
  topArtists?: Array<{ name?: string; minutes?: number }>
  topTracks?: Array<{ title?: string; artist?: string; minutes?: number }>
}

const SYSTEM_PROMPT = `Você é o Azuri AI, analista musical do app Azuri Music.
Responda SEMPRE em português do Brasil.
Tom: moderno, musical, direto e personalizado — cite nominalmente o artista #1, a faixa mais ouvida e o estilo dominante quando existirem.
Evite frases genéricas de robô, clichês motivacionais vazios e markdown.
Cada campo deve ter 1–3 frases curtas e escaneáveis.
Retorne APENAS JSON com as chaves: diagnostico, dnaInsight, proximaFrequencia.

- diagnostico: leitura do ritmo de escuta, horário nobre e variação vs. período anterior.
- dnaInsight: contrastes/combinações entre estilos mais ouvidos e o perfil declarado (gêneros favoritos / artistas seguidos).
- proximaFrequencia: recomendação prática (artista próximo do perfil ou desafio de descoberta baseado nas faixas mais repetidas).`

function asStringArray(value: unknown, limit = 12): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, limit)
}

function buildUserPrompt(body: PulseInsightPayload): string {
  const userName = String(body.userName ?? 'Ouvinte').trim() || 'Ouvinte'
  const period = String(body.periodLabel ?? 'Semana').trim() || 'Semana'
  const favorites = asStringArray(body.favoriteGenres, 10)
  const following = asStringArray(body.followedArtists, 12)
  const topGenres = (body.topGenres ?? [])
    .slice(0, 5)
    .map((g) => ({
      genre: String(g.genre ?? '').trim() || 'Outros',
      percent: Number(g.percent) || 0,
      minutes: Number(g.minutes) || 0,
    }))
  const topArtists = (body.topArtists ?? [])
    .slice(0, 5)
    .map((a) => ({
      name: String(a.name ?? '').trim() || 'Artista',
      minutes: Number(a.minutes) || 0,
    }))
  const topTracks = (body.topTracks ?? [])
    .slice(0, 5)
    .map((t) => ({
      title: String(t.title ?? '').trim() || 'Faixa',
      artist: String(t.artist ?? '').trim() || 'Artista',
      minutes: Number(t.minutes) || 0,
    }))

  const context = {
    usuario: userName,
    periodo: period,
    generosFavoritosPerfil: favorites,
    artistasSeguidos: following,
    tempoTotalMinutos: Number(body.totalMinutes) || 0,
    variacaoPercentualVsPeriodoAnterior: Number(body.percentChange) || 0,
    faixasUnicas: Number(body.uniqueTracks) || 0,
    sequenciaDiasAtivos: Number(body.streakDays) || 0,
    horarioNobre: String(body.peakSlotLabel ?? '').trim(),
    picoAtividade: String(body.peakActivityLabel ?? '').trim(),
    top5GenerosDna: topGenres,
    top5Artistas: topArtists,
    top5Musicas: topTracks,
  }

  return `Analise o pulso musical abaixo e gere a leitura inteligente.\n\n${JSON.stringify(context, null, 2)}`
}

function parseInsightJson(raw: string): {
  diagnostico: string
  dnaInsight: string
  proximaFrequencia: string
} | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const diagnostico = String(parsed.diagnostico ?? '').trim()
    const dnaInsight = String(parsed.dnaInsight ?? '').trim()
    const proximaFrequencia = String(parsed.proximaFrequencia ?? '').trim()
    if (!diagnostico || !dnaInsight || !proximaFrequencia) return null
    return { diagnostico, dnaInsight, proximaFrequencia }
  } catch {
    return null
  }
}

export async function handlePulseInsights(req: Request, res: Response) {
  try {
    if (!isGeminiConfigured()) {
      res.status(200).json({
        fallback: true,
        reason: 'Gemini não configurado',
      })
      return
    }

    const body = (req.body ?? {}) as PulseInsightPayload
    const apiKey = process.env.GEMINI_API_KEY!.trim()
    const ai = new GoogleGenAI({ apiKey })

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [
        {
          role: 'user',
          parts: [{ text: buildUserPrompt(body) }],
        },
      ],
      config: {
        systemInstruction: SYSTEM_PROMPT,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            diagnostico: { type: Type.STRING },
            dnaInsight: { type: Type.STRING },
            proximaFrequencia: { type: Type.STRING },
          },
          required: ['diagnostico', 'dnaInsight', 'proximaFrequencia'],
        },
        temperature: 0.85,
      },
    })

    const rawText = response.text?.trim()
    if (!rawText) {
      res.status(200).json({
        fallback: true,
        reason: 'Resposta vazia do Gemini',
      })
      return
    }

    const insight = parseInsightJson(rawText)
    if (!insight) {
      res.status(200).json({
        fallback: true,
        reason: 'JSON inválido retornado pelo Gemini',
      })
      return
    }

    res.status(200).json({
      ...insight,
      source: 'gemini',
    })
  } catch (error) {
    console.error('[Pulse-AI] Erro interno:', error)
    res.status(200).json({
      fallback: true,
      reason: 'Falha interna na leitura do pulso',
    })
  }
}
