import { once } from 'node:events'
import type { Server } from 'node:http'
import jwt from 'jsonwebtoken'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrderStatus, Prisma, Role } from '../generated/prisma/client.js'
import { createApp } from '../app.js'
import {
  broadcastRiderAssignment,
  broadcastOrderStatusChanged,
  broadcastRiderLocationUpdate,
} from './order-tracking.service.js'

const testState = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'tracking-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'tracking-webhook-secret'
  process.env.ETA_ESTIMATED_SPEED_KMH = '30'

  return {
    orders: new Map<number, Record<string, unknown>>(),
    channels: new Map<string, (message: string) => void>(),
    findOrder: vi.fn(),
    findOrdersForRider: vi.fn(),
    publish: vi.fn(),
    geoPos: vi.fn(),
    get: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    connect: vi.fn(),
    subscriber: {
      isReady: false,
      isOpen: false,
      on: vi.fn(),
    },
  }
})

vi.mock('../config/db.js', () => ({
  prisma: {
    order: {
      findUnique: testState.findOrder,
      findMany: testState.findOrdersForRider,
    },
  },
}))

vi.mock('../config/redis.js', () => ({
  getRedisClient: vi.fn(async () => ({
    publish: testState.publish,
    geoPos: testState.geoPos,
    get: testState.get,
  })),
  createRedisSubscriber: vi.fn(() => ({
    get isReady() {
      return testState.subscriber.isReady
    },
    get isOpen() {
      return testState.subscriber.isOpen
    },
    on: testState.subscriber.on,
    connect: testState.connect,
    subscribe: testState.subscribe,
    unsubscribe: testState.unsubscribe,
  })),
}))

const app = createApp()
const customerUserId = 101
const restaurantUserId = 201
const jwtSecret = 'tracking-test-secret-with-at-least-32-characters'
let server: Server
let baseUrl: string

function accessToken(userId: number, role: Role): string {
  return jwt.sign({ role }, jwtSecret, {
    algorithm: 'HS256',
    subject: String(userId),
    issuer: 'tomato-api',
    audience: 'tomato-api-client',
    expiresIn: '15m',
  })
}

function setOrder(
  id: number,
  options: {
    customerUserId?: number
    restaurantUserId?: number
    riderId?: number | null
    status?: OrderStatus
  } = {},
): void {
  testState.orders.set(id, {
    id,
    status: options.status ?? OrderStatus.READY,
    updatedAt: new Date('2026-12-27T12:00:00.000Z'),
    riderId: options.riderId ?? null,
    deliveryLatitude: new Prisma.Decimal('19.076000'),
    deliveryLongitude: new Prisma.Decimal('72.887700'),
    customer: { userId: options.customerUserId ?? customerUserId },
    restaurant: { userId: options.restaurantUserId ?? restaurantUserId },
  })
}

type Stream = {
  reader: ReadableStreamDefaultReader<Uint8Array>
  controller: AbortController
  buffer: string
}

async function openStream(
  orderId: number,
  userId = customerUserId,
  role: Role = Role.CUSTOMER,
  lastEventId?: string,
): Promise<{ response: Response; stream?: Stream }> {
  const controller = new AbortController()
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken(userId, role)}`,
  }
  if (lastEventId) {
    headers['Last-Event-ID'] = lastEventId
  }
  const response = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
    headers,
    signal: controller.signal,
  })
  if (!response.ok || !response.body) {
    return { response }
  }
  return {
    response,
    stream: { reader: response.body.getReader(), controller, buffer: '' },
  }
}

async function readEvent(stream: Stream): Promise<{ id: string; type: string; data: Record<string, unknown> }> {
  const decoder = new TextDecoder()
  for (;;) {
    const frameEnd = stream.buffer.indexOf('\n\n')
    if (frameEnd >= 0) {
      const frame = stream.buffer.slice(0, frameEnd)
      stream.buffer = stream.buffer.slice(frameEnd + 2)
      const fields = Object.fromEntries(frame.split('\n').map((line) => {
        const separator = line.indexOf(':')
        return [line.slice(0, separator), line.slice(separator + 1).trimStart()]
      }))
      if (fields.event) {
        return {
          id: fields.id,
          type: fields.event,
          data: JSON.parse(fields.data) as Record<string, unknown>,
        }
      }
      continue
    }

    const { value, done } = await stream.reader.read()
    if (done) {
      throw new Error('SSE stream closed before the expected event arrived')
    }
    stream.buffer += decoder.decode(value, { stream: true })
  }
}

async function closeStream(stream: Stream): Promise<void> {
  await stream.reader.cancel().catch(() => {})
  stream.controller.abort()
}

beforeAll(async () => {
  server = app.listen(0)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Could not determine tracking test server address')
  }
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })
})

beforeEach(() => {
  testState.orders.clear()
  testState.channels.clear()
  testState.findOrder.mockReset()
  testState.findOrdersForRider.mockReset()
  testState.publish.mockReset()
  testState.geoPos.mockReset()
  testState.get.mockReset()
  testState.subscribe.mockReset()
  testState.unsubscribe.mockReset()
  testState.connect.mockReset()
  testState.subscriber.isReady = false
  testState.subscriber.isOpen = false
  testState.findOrder.mockImplementation(async ({ where }: { where: { id: number } }) =>
    testState.orders.get(where.id) ?? null)
  testState.findOrdersForRider.mockResolvedValue([])
  testState.publish.mockImplementation(async (channel: string, message: string) => {
    testState.channels.get(channel)?.(message)
    return testState.channels.has(channel) ? 1 : 0
  })
  testState.geoPos.mockResolvedValue([null])
  testState.get.mockResolvedValue(null)
  testState.connect.mockImplementation(async () => {
    testState.subscriber.isOpen = true
    testState.subscriber.isReady = true
  })
  testState.subscribe.mockImplementation(async (
    channel: string,
    listener: (message: string) => void,
  ) => {
    testState.channels.set(channel, listener)
  })
  testState.unsubscribe.mockImplementation(async (channel: string) => {
    testState.channels.delete(channel)
  })
})

describe('order tracking SSE', () => {
  it('sends an initial snapshot and broadcasts status events to multiple subscribers', async () => {
    setOrder(55)
    const first = await openStream(55)
    const second = await openStream(55, restaurantUserId, Role.RESTAURANT)
    const admin = await openStream(55, 999, Role.ADMIN)
    expect(first.response.status).toBe(200)
    expect(second.response.status).toBe(200)
    expect(admin.response.status).toBe(200)
    if (!first.stream || !second.stream || !admin.stream) throw new Error('Expected open SSE streams')

    const firstSnapshot = await readEvent(first.stream)
    const secondSnapshot = await readEvent(second.stream)
    const adminSnapshot = await readEvent(admin.stream)
    expect(firstSnapshot.type).toBe('snapshot')
    expect(firstSnapshot.data).toMatchObject({ orderId: 55, status: OrderStatus.READY, rider: null })
    expect(secondSnapshot.type).toBe('snapshot')
    expect(adminSnapshot.type).toBe('snapshot')

    await broadcastOrderStatusChanged({
      orderId: 55,
      status: OrderStatus.PICKED_UP,
      changedAt: new Date('2026-12-27T12:01:00.000Z'),
    })

    await expect(readEvent(first.stream)).resolves.toMatchObject({
      type: 'order.status',
      data: { orderId: 55, status: OrderStatus.PICKED_UP },
    })
    await expect(readEvent(second.stream)).resolves.toMatchObject({
      type: 'order.status',
      data: { orderId: 55, status: OrderStatus.PICKED_UP },
    })
    await expect(readEvent(admin.stream)).resolves.toMatchObject({
      type: 'order.status',
      data: { orderId: 55, status: OrderStatus.PICKED_UP },
    })

    await closeStream(first.stream)
    await closeStream(second.stream)
    await closeStream(admin.stream)
  })

  it('reconnects with a fresh snapshot rather than replaying missed events', async () => {
    setOrder(56)
    const initial = await openStream(56)
    expect(initial.stream).toBeDefined()
    const snapshot = await readEvent(initial.stream!)
    await closeStream(initial.stream!)

    setOrder(56, { status: OrderStatus.DELIVERED })
    const reconnected = await openStream(56, customerUserId, Role.CUSTOMER, snapshot.id)
    expect(reconnected.response.status).toBe(200)
    expect(reconnected.stream).toBeDefined()
    await expect(readEvent(reconnected.stream!)).resolves.toMatchObject({
      type: 'snapshot',
      data: { orderId: 56, status: OrderStatus.DELIVERED },
    })
    await closeStream(reconnected.stream!)
  })

  it('recalculates ETA when broadcasting a new rider location', async () => {
    setOrder(57, { riderId: 23 })
    const initialCoordinates = { latitude: '19.076', longitude: '72.8777' }
    testState.geoPos.mockResolvedValue([initialCoordinates])
    testState.get.mockResolvedValue(String(Date.now()))

    const connected = await openStream(57)
    expect(connected.stream).toBeDefined()
    const initialSnapshot = await readEvent(connected.stream!)
    expect(initialSnapshot.data.rider).toMatchObject({ id: 23, etaMinutes: expect.any(Number) })

    testState.findOrdersForRider.mockResolvedValue([{
      id: 57,
      deliveryLatitude: new Prisma.Decimal('19.076000'),
      deliveryLongitude: new Prisma.Decimal('72.887700'),
    }])
    await broadcastRiderLocationUpdate(23, {
      latitude: 19.076,
      longitude: 72.8877,
      lastSeenAt: new Date().toISOString(),
    })

    await expect(readEvent(connected.stream!)).resolves.toMatchObject({
      type: 'rider.location',
      data: {
        orderId: 57,
        riderId: 23,
        latitude: 19.076,
        longitude: 72.8877,
        distanceKm: 0,
        etaMinutes: 0,
      },
    })
    await closeStream(connected.stream!)
  })

  it('notifies tracking clients when a rider accepts an order', async () => {
    setOrder(59, { riderId: 23 })
    testState.geoPos.mockResolvedValue([{ latitude: '19.076', longitude: '72.8777' }])
    testState.get.mockResolvedValue(String(Date.now()))
    const connected = await openStream(59)
    expect(connected.stream).toBeDefined()
    await readEvent(connected.stream!)

    await broadcastRiderAssignment(59, 23)

    await expect(readEvent(connected.stream!)).resolves.toMatchObject({
      type: 'rider.assigned',
      data: { orderId: 59, riderId: 23, location: expect.any(Object), etaMinutes: expect.any(Number) },
    })
    await closeStream(connected.stream!)
  })

  it('rejects an unauthorized customer before opening an event stream', async () => {
    setOrder(58)
    const response = await openStream(58, 999, Role.CUSTOMER)
    expect(response.response.status).toBe(404)
    expect(response.stream).toBeUndefined()
  })
})
