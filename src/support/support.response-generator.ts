import { z } from 'zod'
import { getConfig } from '../config/env.js'
import { logger } from '../lib/logger.js'

export type SupportIntent = 'order_location' | 'delay_explanation'
export type SupportTone = 'neutral' | 'empathetic'

const toneResponseSchema = z.object({
  choices: z.array(z.object({
    message: z.object({
      content: z.string(),
    }),
  })).min(1),
})

const toneSchema = z.object({
  tone: z.enum(['neutral', 'empathetic']),
})

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError'
}

function deterministicFallback(reason: string, error?: unknown): SupportTone {
  logger.warn('Using deterministic support response fallback', {
    reason,
    ...(error === undefined ? {} : { errorType: errorType(error) }),
  })
  return 'neutral'
}

export async function generateSupportTone(intent: SupportIntent): Promise<SupportTone> {
  const config = getConfig()
  if (!config.supportLlmBaseUrl) {
    return deterministicFallback('provider_not_configured')
  }

  const endpoint = new URL('chat/completions', `${config.supportLlmBaseUrl.replace(/\/+$/, '')}/`)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.supportLlmApiKey) {
    headers.Authorization = `Bearer ${config.supportLlmApiKey}`
  }

  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        model: config.supportLlmModel,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'Choose a response tone only. Return JSON with exactly one field: tone, whose value is neutral or empathetic. Do not provide order facts or any other text.',
          },
          { role: 'user', content: JSON.stringify({ intent }) },
        ],
      }),
    })
  } catch (error) {
    return deterministicFallback('provider_request_failed', error)
  }

  if (!response.ok) {
    logger.warn('Support LLM returned an unsuccessful response', { statusCode: response.status })
    return deterministicFallback('provider_response_unsuccessful')
  }

  let decoded: unknown
  try {
    decoded = await response.json()
  } catch (error) {
    return deterministicFallback('provider_response_invalid_json', error)
  }

  const providerResult = toneResponseSchema.safeParse(decoded)
  const content = providerResult.success ? providerResult.data.choices[0].message.content : null
  if (content === null) {
    return deterministicFallback('provider_response_invalid_shape')
  }

  let tone: unknown
  try {
    tone = JSON.parse(content)
  } catch {
    return deterministicFallback('provider_tone_invalid_json')
  }

  const parsedTone = toneSchema.safeParse(tone)
  if (!parsedTone.success) {
    return deterministicFallback('provider_tone_invalid')
  }

  return parsedTone.data.tone
}
