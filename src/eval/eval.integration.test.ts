import jwt from 'jsonwebtoken'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Role } from '../generated/prisma/client.js'
import { createApp } from '../app.js'

const state = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'eval-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'eval-test-webhook-secret'
  process.env.ENABLE_EVAL_ENDPOINT = 'true'

  return {
    nextUserId: 1,
    nextProfileId: 1,
    initializedLocations: vi.fn(),
    removedLocations: vi.fn(),
    transaction: vi.fn(),
    createUsers: vi.fn(),
    createRiders: vi.fn(),
    riderUpdateMany: vi.fn(),
  }
})

vi.mock('../riders/rider-location.service.js', () => ({
  initializeRiderLocations: state.initializedLocations,
  removeRiderLocations: state.removedLocations,
  updateRiderLocation: vi.fn(),
  findNearbyRiders: vi.fn(),
  getRiderCurrentLocation: vi.fn(),
}))

vi.mock('../config/db.js', () => ({
  prisma: {
    $transaction: state.transaction,
    rider: { updateMany: state.riderUpdateMany },
  },
}))

const app = createApp()

beforeEach(() => {
  process.env.ENABLE_EVAL_ENDPOINT = 'true'
  delete process.env.SIMULATION_RUN_ID
  process.env.REDIS_URL = 'redis://localhost:6379'
  state.nextUserId = 1
  state.nextProfileId = 1
  state.initializedLocations.mockReset().mockResolvedValue(undefined)
  state.removedLocations.mockReset().mockResolvedValue(undefined)
  state.createUsers.mockReset().mockImplementation(async ({
    data,
  }: {
    data: Array<{
      email: string
      name: string
      role: Role
      simulationRunId: string | null
    }>
  }) => data.map((user) => ({ id: state.nextUserId++, ...user })))
  state.createRiders.mockReset().mockImplementation(async ({ data }: { data: Array<{ userId: number }> }) =>
    data.map(({ userId }) => ({ id: state.nextProfileId++, userId })))
  state.riderUpdateMany.mockReset().mockImplementation(async ({ where, data }) => ({
    count: where.id.in.length,
    updated: { ...data },
  }))
  state.transaction.mockReset().mockImplementation(async (
    callback: (tx: {
      user: { createManyAndReturn: (input: { data: Array<{ email: string; name: string; role: Role; simulationRunId: string | null }> }) => Promise<Array<{ id: number; email: string; name: string; role: Role; simulationRunId: string | null }>> }
      customer: { createManyAndReturn: (input: { data: Array<{ userId: number }> }) => Promise<Array<{ id: number; userId: number }>> }
      restaurant: { createManyAndReturn: (input: { data: Array<{ userId: number }> }) => Promise<Array<{ id: number; userId: number }>> }
      rider: { createManyAndReturn: (input: { data: Array<{ userId: number }> }) => Promise<Array<{ id: number; userId: number }>> }
    }) => unknown,
  ) => {
    const tx = {
      user: {
        createManyAndReturn: state.createUsers,
      },
      customer: {
        createManyAndReturn: async ({ data }: { data: Array<{ userId: number }> }) =>
          data.map(({ userId }) => ({ id: state.nextProfileId++, userId })),
      },
      restaurant: {
        createManyAndReturn: async ({ data }: { data: Array<{ userId: number }> }) =>
          data.map(({ userId }) => ({ id: state.nextProfileId++, userId })),
      },
      rider: {
        createManyAndReturn: state.createRiders,
      },
    }
    return callback(tx)
  })
})

describe('evaluation actors endpoint', () => {
  it('creates role-linked actors, valid JWTs, rider locations, and requested capacity', async () => {
    const response = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 19.076, lng: 72.8777 },
      rider_capacity: 4,
    })

    expect(response.status).toBe(201)
    expect(response.body).toEqual({
      riders: [{ id: 3, token: expect.any(String), capacity: 4 }],
      restaurants: [{ id: 2, token: expect.any(String) }],
      customers: [{ id: 1, token: expect.any(String) }],
    })
    expect(jwt.verify(response.body.riders[0].token, process.env.JWT_SECRET!, {
      algorithms: ['HS256'],
      issuer: 'tomato-api',
      audience: 'tomato-api-client',
    })).toMatchObject({ sub: '1', role: Role.RIDER })
    expect(jwt.verify(response.body.restaurants[0].token, process.env.JWT_SECRET!, {
      algorithms: ['HS256'],
      issuer: 'tomato-api',
      audience: 'tomato-api-client',
    })).toMatchObject({ sub: '2', role: Role.RESTAURANT })
    expect(jwt.verify(response.body.customers[0].token, process.env.JWT_SECRET!, {
      algorithms: ['HS256'],
      issuer: 'tomato-api',
      audience: 'tomato-api-client',
    })).toMatchObject({ sub: '3', role: Role.CUSTOMER })
    expect(state.initializedLocations).toHaveBeenCalledWith([
      { riderId: 3, latitude: 19.076, longitude: 72.8777 },
    ])
    expect(state.createRiders).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ capacity: 4 })],
    }))
    expect(state.riderUpdateMany).toHaveBeenCalledOnce()
  })

  it('tags simulation actors without changing the evaluation response contract', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    process.env.SIMULATION_RUN_ID = runId
    process.env.REDIS_URL = 'redis://localhost:6379/1'
    const response = await request(app)
      .post('/api/eval/actors')
      .set('X-Simulation-Run-ID', runId)
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 19.076, lng: 72.8777 },
        rider_capacity: 2,
      })

    expect(response.status).toBe(201)
    expect(Object.keys(response.body).sort()).toEqual(['customers', 'restaurants', 'riders'])
    expect(state.createUsers).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([
        expect.objectContaining({ simulationRunId: runId }),
      ]),
    }))
  })

  it('rejects an evaluation request using a different run ID before creating actors', async () => {
    process.env.SIMULATION_RUN_ID = '4ec44c88-0556-455d-b710-8f04b937228b'
    process.env.REDIS_URL = 'redis://localhost:6379/1'
    const response = await request(app)
      .post('/api/eval/actors')
      .set('X-Simulation-Run-ID', 'ec6a5500-44a2-44e5-a679-d70a60677e22')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 19.076, lng: 72.8777 },
        rider_capacity: 1,
      })

    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('SIMULATION_RUN_MISMATCH')
    expect(state.transaction).not.toHaveBeenCalled()
  })

  it('validates actor counts and coordinates', async () => {
    const response = await request(app).post('/api/eval/actors').send({
      riders: -1,
      restaurants: 0,
      customers: 0,
      near: { lat: 100, lng: 0 },
      rider_capacity: 1,
    })

    expect(response.status).toBe(400)
  })

  it('returns not found when the feature flag is disabled', async () => {
    process.env.ENABLE_EVAL_ENDPOINT = 'false'
    const disabledApp = createApp()

    const response = await request(disabledApp).post('/api/eval/actors').send({})

    expect(response.status).toBe(404)
    process.env.ENABLE_EVAL_ENDPOINT = 'true'
  })
})
