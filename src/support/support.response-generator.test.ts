import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateSupportTone } from './support.response-generator.js'

const state = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'support-tone-test-secret-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'support-tone-test-webhook-secret'
  process.env.SUPPORT_LLM_BASE_URL = ''

  return { fetch: vi.fn() }
})

beforeEach(() => {
  process.env.SUPPORT_LLM_BASE_URL = ''
  state.fetch.mockReset()
  vi.stubGlobal('fetch', state.fetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('support response tone fallback', () => {
  it('uses a deterministic neutral tone when no provider is configured', async () => {
    await expect(generateSupportTone('order_location')).resolves.toBe('neutral')
    expect(state.fetch).not.toHaveBeenCalled()
  })

  it('uses the deterministic fallback when the configured provider is unavailable', async () => {
    process.env.SUPPORT_LLM_BASE_URL = 'https://llm.example.test/v1'
    state.fetch.mockRejectedValue(new Error('Connection refused'))

    await expect(generateSupportTone('delay_explanation')).resolves.toBe('neutral')
    expect(state.fetch).toHaveBeenCalledOnce()
  })
})
