import jwt from 'jsonwebtoken'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OrderStatus, PaymentStatus, Prisma, Role } from '../generated/prisma/client.js'
import { createApp } from '../app.js'

const testState = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'support-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'support-test-webhook-secret'

  return {
    userId: 101,
    order: {} as Record<string, unknown>,
    findOrder: vi.fn(),
    findTimeline: vi.fn(),
    currentLocation: vi.fn(),
    generateTone: vi.fn(),
    estimateEta: vi.fn(),
  }
})

vi.mock('../config/db.js', () => ({
  prisma: {
    order: { findUnique: testState.findOrder },
    orderStatusHistory: { findMany: testState.findTimeline },
  },
}))

vi.mock('../riders/rider-location.service.js', () => ({
  getRiderCurrentLocation: testState.currentLocation,
  findNearbyRiders: vi.fn(),
  updateRiderLocation: vi.fn(),
}))

vi.mock('../tracking/order-tracking.service.js', () => ({
  estimateEtaMinutes: testState.estimateEta,
  getOrderTrackingSnapshot: vi.fn(),
  subscribeToOrderTracking: vi.fn(),
  broadcastOrderStatusChanged: vi.fn(),
  broadcastRiderAssignment: vi.fn(),
  broadcastRiderLocationUpdate: vi.fn(),
}))

vi.mock('./support.response-generator.js', () => ({
  generateSupportTone: testState.generateTone,
}))

const app = createApp()
const jwtSecret = 'support-test-secret-with-at-least-32-characters'

function accessToken(userId = testState.userId, role = Role.CUSTOMER): string {
  return jwt.sign({ role }, jwtSecret, {
    algorithm: 'HS256',
    subject: String(userId),
    issuer: 'tomato-api',
    audience: 'tomato-api-client',
    expiresIn: '15m',
  })
}

function ask(orderId: number, question: string, userId = testState.userId) {
  return request(app)
    .post('/api/support/ask')
    .set('Authorization', `Bearer ${accessToken(userId)}`)
    .send({ orderId, question })
}

function makeOrder(
  options: {
    customerUserId?: number
    status?: OrderStatus
    riderId?: number | null
    paymentStatus?: PaymentStatus | null
  } = {},
): Record<string, unknown> {
  const { paymentStatus = PaymentStatus.SUCCEEDED } = options
  return {
    id: 501,
    status: options.status ?? OrderStatus.READY,
    createdAt: new Date('2026-12-27T11:00:00.000Z'),
    updatedAt: new Date('2026-12-27T11:30:00.000Z'),
    riderId: options.riderId === undefined ? 23 : options.riderId,
    deliveryLatitude: new Prisma.Decimal('19.076000'),
    deliveryLongitude: new Prisma.Decimal('72.887700'),
    payments: paymentStatus === null ? [] : [{ status: paymentStatus }],
    customer: { userId: options.customerUserId ?? testState.userId },
  }
}

beforeEach(() => {
  testState.order = makeOrder()
  testState.findOrder.mockReset()
  testState.findOrder.mockImplementation(async () => testState.order)
  testState.findTimeline.mockReset()
  testState.findTimeline.mockResolvedValue([
    {
      fromStatus: OrderStatus.ACCEPTED,
      toStatus: OrderStatus.READY,
      changedAt: new Date('2026-12-27T11:30:00.000Z'),
    },
  ])
  testState.currentLocation.mockReset()
  testState.currentLocation.mockResolvedValue({
    latitude: 19.076,
    longitude: 72.8777,
    lastSeenAt: '2026-12-27T11:59:55.000Z',
  })
  testState.generateTone.mockReset()
  testState.generateTone.mockResolvedValue('neutral')
  testState.estimateEta.mockReset()
  testState.estimateEta.mockReturnValue({ distanceKm: 0.81, etaMinutes: 2 })
})

describe('customer AI support', () => {
  it('answers from database-backed order, rider, and timeline tools', async () => {
    const response = await ask(501, 'Where is my order?')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      answer: expect.stringContaining('currently ready'),
      order: {
        orderId: 501,
        status: OrderStatus.READY,
        riderId: 23,
        paymentStatus: PaymentStatus.SUCCEEDED,
      },
      rider: {
        riderId: 23,
        location: { latitude: 19.076, longitude: 72.8777 },
        etaMinutes: 2,
      },
      timeline: [{
        fromStatus: OrderStatus.ACCEPTED,
        toStatus: OrderStatus.READY,
      }],
      delayClassification: {
        category: 'RIDER_PICKUP',
        evidence: expect.stringContaining('rider 23'),
      },
    })
    expect(response.body.answer).toContain('19.07600, 72.87770')
    expect(response.body.answer).toContain('about 2 minutes')
    expect(testState.findOrder).toHaveBeenCalledTimes(3)
    expect(testState.findTimeline).toHaveBeenCalledWith(expect.objectContaining({
      where: { orderId: 501 },
      orderBy: { changedAt: 'asc' },
    }))
    expect(testState.generateTone).toHaveBeenCalledWith('order_location')
  })

  it('classifies a ready order without a rider as waiting for assignment', async () => {
    testState.order = makeOrder({ riderId: null })
    const response = await ask(501, 'Why is my order late?')

    expect(response.status).toBe(200)
    expect(response.body.order.status).toBe(OrderStatus.READY)
    expect(response.body.rider).toBeNull()
    expect(response.body.delayClassification).toMatchObject({
      category: 'WAITING_FOR_RIDER',
      evidence: 'The order is READY and no rider assignment is recorded.',
    })
    expect(response.body.answer).toContain('WAITING_FOR_RIDER')
    expect(testState.generateTone).toHaveBeenCalledWith('delay_explanation')
  })

  it('rejects access to another customer’s order before generating a response', async () => {
    testState.order = makeOrder({ customerUserId: 999 })
    const response = await ask(501, 'Where is my order?')

    expect(response.status).toBe(404)
    expect(response.body.error.code).toBe('ORDER_NOT_FOUND')
    expect(testState.generateTone).not.toHaveBeenCalled()
    expect(testState.findTimeline).not.toHaveBeenCalled()
  })

  it('rejects unsupported questions with request validation errors', async () => {
    const response = await ask(501, 'Can you recommend a restaurant?')
    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('UNSUPPORTED_SUPPORT_QUESTION')
  })
})
