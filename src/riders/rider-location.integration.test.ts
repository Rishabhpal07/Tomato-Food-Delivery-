import jwt from 'jsonwebtoken'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Role } from '../generated/prisma/client.js'
import { createApp } from '../app.js'
import { findNearbyRiders } from './rider-location.service.js'

const riderUserId = 101
const otherRiderUserId = 102
const riderId = 23
const jwtSecret = 'rider-location-test-secret-with-at-least-32-characters'

const prismaMock = vi.hoisted(() => {
  process.env.JWT_SECRET = 'rider-location-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'test-payment-webhook-secret'

  return {
    riderAvailable: false,
    findRider: vi.fn(),
    activateRider: vi.fn(),
  }
})

const redisMock = vi.hoisted(() => ({
  multi: {
    geoAdd: vi.fn(),
    set: vi.fn(),
    exec: vi.fn(),
  },
  client: {
    multi: vi.fn(),
    geoSearchWith: vi.fn(),
    mGet: vi.fn(),
  },
}))

vi.mock('../config/db.js', () => ({
  prisma: {
    rider: {
      findUnique: prismaMock.findRider,
      updateMany: prismaMock.activateRider,
    },
  },
}))

vi.mock('../config/redis.js', () => ({
  getRedisClient: vi.fn(async () => redisMock.client),
}))

vi.mock('../tracking/order-tracking.service.js', () => ({
  broadcastOrderStatusChanged: vi.fn().mockResolvedValue(undefined),
  broadcastRiderLocationUpdate: vi.fn().mockResolvedValue(undefined),
}))

const app = createApp()

function accessToken(userId: number, role: Role): string {
  return jwt.sign({ role }, jwtSecret, {
    algorithm: 'HS256',
    subject: String(userId),
    issuer: 'tomato-api',
    audience: 'tomato-api-client',
    expiresIn: '15m',
  })
}

function locationBody(latitude = 19.076, longitude = 72.8777, timestamp = new Date().toISOString()) {
  return { latitude, longitude, timestamp }
}

function updateLocation(
  userId: number,
  role: Role,
  body: ReturnType<typeof locationBody> = locationBody(),
  targetRiderId = riderId,
) {
  return request(app)
    .post(`/api/riders/${targetRiderId}/location`)
    .set('Authorization', `Bearer ${accessToken(userId, role)}`)
    .send(body)
}

beforeEach(() => {
  prismaMock.riderAvailable = false
  prismaMock.findRider.mockReset()
  prismaMock.findRider.mockImplementation(async ({ where }: { where: { id: number } }) => ({
    id: where.id,
    userId: riderUserId,
    isAvailable: prismaMock.riderAvailable,
  }))
  prismaMock.activateRider.mockReset()
  prismaMock.activateRider.mockImplementation(async () => {
    const count = prismaMock.riderAvailable ? 0 : 1
    prismaMock.riderAvailable = true
    return { count }
  })

  redisMock.client.multi.mockReset()
  redisMock.client.geoSearchWith.mockReset()
  redisMock.client.mGet.mockReset()
  redisMock.multi.geoAdd.mockReset()
  redisMock.multi.set.mockReset()
  redisMock.multi.exec.mockReset()

  redisMock.client.multi.mockReturnValue(redisMock.multi)
  redisMock.multi.geoAdd.mockImplementation(() => redisMock.multi)
  redisMock.multi.set.mockImplementation(() => redisMock.multi)
  redisMock.multi.exec.mockResolvedValue([])
  redisMock.client.geoSearchWith.mockResolvedValue([])
  redisMock.client.mGet.mockResolvedValue([])
})

describe('rider location API', () => {
  it('rejects coordinates outside latitude and longitude ranges', async () => {
    const response = await updateLocation(
      riderUserId,
      Role.RIDER,
      locationBody(91, 181),
    )

    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('VALIDATION_ERROR')
    expect(prismaMock.findRider).not.toHaveBeenCalled()
    expect(redisMock.client.multi).not.toHaveBeenCalled()
  })

  it('rejects non-rider roles', async () => {
    const response = await updateLocation(301, Role.CUSTOMER)

    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('FORBIDDEN')
    expect(prismaMock.findRider).not.toHaveBeenCalled()
  })

  it('prevents a rider from updating another rider location', async () => {
    const response = await updateLocation(otherRiderUserId, Role.RIDER)

    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('FORBIDDEN')
    expect(redisMock.client.multi).not.toHaveBeenCalled()
  })

  it('stores a fresh location and heartbeat atomically in Redis', async () => {
    const capturedAtMs = Date.now() - 20_000
    const response = await updateLocation(
      riderUserId,
      Role.RIDER,
      locationBody(19.076, 72.8777, new Date(capturedAtMs).toISOString()),
    )

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      riderId,
      latitude: 19.076,
      longitude: 72.8777,
    })
    expect(redisMock.multi.geoAdd).toHaveBeenCalledWith('tomato:riders:locations', {
      longitude: 72.8777,
      latitude: 19.076,
      member: String(riderId),
    })
    expect(redisMock.multi.set).toHaveBeenCalledWith(
      `tomato:riders:last-seen:${riderId}`,
      String(capturedAtMs),
      { EX: expect.any(Number) },
    )
    const [, lastSeenTimestamp, expiry] = redisMock.multi.set.mock.calls[0]
    expect(Number(lastSeenTimestamp)).toBe(capturedAtMs)
    expect(expiry.EX).toBeGreaterThan(0)
    expect(expiry.EX).toBeLessThanOrEqual(40)
    expect(redisMock.multi.exec).toHaveBeenCalledOnce()
    expect(prismaMock.findRider).toHaveBeenCalledOnce()
    expect(prismaMock.activateRider).toHaveBeenCalledWith({
      where: { id: riderId, isAvailable: false },
      data: { isAvailable: true },
    })
    const secondPing = await updateLocation(riderUserId, Role.RIDER)
    expect(secondPing.status).toBe(200)
    expect(prismaMock.activateRider).toHaveBeenCalledOnce()
  })

  it('allows an admin to update a rider location', async () => {
    const response = await updateLocation(900, Role.ADMIN)

    expect(response.status).toBe(200)
    expect(redisMock.multi.exec).toHaveBeenCalledOnce()
  })

  it('excludes riders whose heartbeat is older than 60 seconds', async () => {
    const now = Date.now()
    redisMock.client.geoSearchWith.mockResolvedValue([
      {
        member: '23',
        distance: 0.25,
        coordinates: { latitude: 19.076, longitude: 72.8777 },
      },
      {
        member: '24',
        distance: 0.5,
        coordinates: { latitude: 19.08, longitude: 72.88 },
      },
      {
        member: '25',
        distance: 0.75,
        coordinates: { latitude: 19.09, longitude: 72.89 },
      },
    ])
    redisMock.client.mGet.mockResolvedValue([
      String(now - 5_000),
      String(now - 61_000),
      null,
    ])

    const nearby = await findNearbyRiders({
      latitude: 19.076,
      longitude: 72.8777,
      radiusKm: 5,
    })

    expect(redisMock.client.geoSearchWith).toHaveBeenCalledWith(
      'tomato:riders:locations',
      { longitude: 72.8777, latitude: 19.076 },
      { radius: 5, unit: 'km' },
      ['WITHDIST', 'WITHCOORD'],
      { SORT: 'ASC' },
    )
    expect(nearby.map(({ riderId: foundRiderId }) => foundRiderId)).toEqual([23])
  })

  it('returns a service-unavailable response when Redis fails', async () => {
    redisMock.multi.exec.mockRejectedValue(new Error('Redis is unavailable'))

    const response = await updateLocation(riderUserId, Role.RIDER)

    expect(response.status).toBe(503)
    expect(response.body.error.code).toBe('LOCATION_STORE_UNAVAILABLE')
  })

  it('rejects a location timestamp older than the heartbeat window', async () => {
    const staleTimestamp = new Date(Date.now() - 61_000).toISOString()
    const response = await updateLocation(
      riderUserId,
      Role.RIDER,
      locationBody(19.076, 72.8777, staleTimestamp),
    )

    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('STALE_LOCATION_TIMESTAMP')
    expect(redisMock.client.multi).not.toHaveBeenCalled()
  })
})
