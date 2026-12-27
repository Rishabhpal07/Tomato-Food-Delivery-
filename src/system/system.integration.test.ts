import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.js'

const state = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'system-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'system-test-webhook-secret'

  return {
    databaseCheck: vi.fn(),
    redisPing: vi.fn(),
  }
})

vi.mock('../config/db.js', () => ({
  prisma: { $queryRaw: state.databaseCheck },
}))

vi.mock('../config/redis.js', () => ({
  getRedisClient: vi.fn(async () => ({ ping: state.redisPing })),
  createRedisSubscriber: vi.fn(),
}))

const app = createApp()

beforeEach(() => {
  state.databaseCheck.mockReset().mockResolvedValue([{ '?column?': 1 }])
  state.redisPing.mockReset().mockResolvedValue('PONG')
})

describe('system endpoints', () => {
  it('serves OpenAPI JSON and Swagger UI', async () => {
    const document = await request(app).get('/openapi.json')
    const docs = await request(app).get('/docs').redirects(1)

    expect(document.status).toBe(200)
    expect(document.body.openapi).toBe('3.0.3')
    expect(document.body.paths['/api/orders']).toBeDefined()
    expect(document.body.paths['/api/eval/actors']).toBeDefined()
    expect(docs.status).toBe(200)
    expect(docs.text).toContain('Swagger UI')
  })

  it('keeps liveness independent and reports dependency readiness', async () => {
    const live = await request(app).get('/healthz')
    const ready = await request(app).get('/readyz')

    expect(live.status).toBe(200)
    expect(ready.status).toBe(200)
    expect(ready.body).toEqual({
      status: 'ready',
      dependencies: { database: 'ok', redis: 'ok' },
    })
  })

  it('returns 503 when either required dependency is unavailable', async () => {
    state.redisPing.mockRejectedValue(new Error('Redis is unavailable'))

    const response = await request(app).get('/readyz')

    expect(response.status).toBe(503)
    expect(response.body).toEqual({
      status: 'not_ready',
      dependencies: { database: 'ok', redis: 'unavailable' },
    })
  })
})
