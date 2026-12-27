import jwt from 'jsonwebtoken'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OfferStatus, OrderStatus, Prisma, Role } from '../generated/prisma/client.js'
import { createApp } from '../app.js'
import { dispatchOrder, expireDispatchOffer } from './dispatch.service.js'

type MockRider = {
  id: number
  userId: number
  isAvailable: boolean
  capacity: number
  simulationRunId: string | null
}

type MockOrder = {
  id: number
  status: OrderStatus
  riderId: number | null
  simulationRunId: string | null
  restaurant: { latitude: number; longitude: number }
}

type MockOffer = {
  id: number
  orderId: number
  riderId: number
  status: OfferStatus
  offeredAt: Date
  expiresAt: Date
  respondedAt: Date | null
}

const testState = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'dispatch-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'test-payment-webhook-secret'
  process.env.DISPATCH_SEARCH_RADIUS_KM = '5'

  return {
    riders: new Map<number, MockRider>(),
    orders: new Map<number, MockOrder>(),
    offers: new Map<number, MockOffer>(),
    outboxEvents: [] as Array<Record<string, unknown>>,
    candidates: [] as Array<{ riderId: number; latitude: number; longitude: number; distanceKm: number; lastSeenAt: string }>,
    nextOfferId: 1,
    transaction: vi.fn(),
    findRider: vi.fn(),
    findOrder: vi.fn(),
    findOffer: vi.fn(),
    findActiveOffer: vi.fn(),
    listOffers: vi.fn(),
    nearbyRiders: vi.fn(),
    rawQuery: vi.fn(),
    tx: {
      dispatchOffer: {
        findUnique: vi.fn(),
        create: vi.fn(),
        count: vi.fn(),
        updateMany: vi.fn(),
      },
      outboxEvent: { create: vi.fn() },
      order: { updateMany: vi.fn() },
    },
  }
})

vi.mock('../config/db.js', () => ({
  prisma: {
    $transaction: testState.transaction,
    rider: { findUnique: testState.findRider },
    order: { findUnique: testState.findOrder },
    dispatchOffer: {
      findUnique: testState.findOffer,
      findFirst: testState.findActiveOffer,
      findMany: testState.listOffers,
    },
  },
}))

vi.mock('../riders/rider-location.service.js', () => ({
  findNearbyRiders: testState.nearbyRiders,
}))

vi.mock('../tracking/order-tracking.service.js', () => ({
  broadcastRiderAssignment: vi.fn().mockResolvedValue(undefined),
  broadcastOrderStatusChanged: vi.fn().mockResolvedValue(undefined),
  broadcastRiderLocationUpdate: vi.fn().mockResolvedValue(undefined),
}))

const app = createApp()
const jwtSecret = 'dispatch-test-secret-with-at-least-32-characters'

function accessToken(userId: number): string {
  return jwt.sign({ role: Role.RIDER }, jwtSecret, {
    algorithm: 'HS256',
    subject: String(userId),
    issuer: 'tomato-api',
    audience: 'tomato-api-client',
    expiresIn: '15m',
  })
}

function addRider(
  id: number,
  userId: number,
  capacity = 1,
  simulationRunId: string | null = null,
): void {
  testState.riders.set(id, {
    id,
    userId,
    isAvailable: true,
    capacity,
    simulationRunId,
  })
}

function addOrder(id: number, simulationRunId: string | null = null): void {
  testState.orders.set(id, {
    id,
    status: OrderStatus.READY,
    riderId: null,
    simulationRunId,
    restaurant: { latitude: 19.076, longitude: 72.8777 },
  })
}

function addOffer(id: number, orderId: number, riderId: number, expiresAt = new Date(Date.now() + 30_000)): void {
  testState.offers.set(id, {
    id,
    orderId,
    riderId,
    status: OfferStatus.PENDING,
    offeredAt: new Date(),
    expiresAt,
    respondedAt: null,
  })
}

function restoreMap<Key, Value>(target: Map<Key, Value>, snapshot: Map<Key, Value>): void {
  target.clear()
  snapshot.forEach((value, key) => target.set(key, value))
}

function rawSql(query: { sql: string; values: unknown[] }): unknown[] {
  const sql = query.sql
  const values = query.values

  if (sql.includes('SELECT clock_timestamp()')) {
    return [{ now: new Date() }]
  }
  if (sql.includes('SELECT COUNT(*)')) {
    const riderId = Number(values[0])
    if (sql.includes('FROM "Order"')) {
      const count = [...testState.orders.values()].filter((order) =>
        order.riderId === riderId
        && order.status !== OrderStatus.DELIVERED
        && order.status !== OrderStatus.CANCELLED).length
      return [{ count }]
    }
    const count = [...testState.offers.values()].filter((offer) =>
      offer.riderId === riderId
      && offer.status === OfferStatus.PENDING
      && offer.expiresAt.getTime() > Date.now()).length
    return [{ count }]
  }
  if (sql.includes('FROM "Order"') && sql.includes('FOR UPDATE')) {
    const order = testState.orders.get(Number(values[0]))
    return order ? [order] : []
  }
  if (sql.includes('FROM "Rider"') && sql.includes('FOR UPDATE')) {
    const rider = testState.riders.get(Number(values[0]))
    return rider ? [rider] : []
  }
  if (sql.includes('UPDATE "DispatchOffer"') && sql.includes("SET \"status\" = 'ACCEPTED'")) {
    const offer = testState.offers.get(Number(values[0]))
    if (
      !offer
      || offer.riderId !== Number(values[1])
      || offer.status !== OfferStatus.PENDING
      || offer.expiresAt.getTime() <= Date.now()
    ) {
      return []
    }
    offer.status = OfferStatus.ACCEPTED
    offer.respondedAt = new Date()
    return [{ id: offer.id }]
  }
  if (sql.includes('UPDATE "DispatchOffer"') && sql.includes("SET \"status\" = 'REJECTED'")) {
    const offer = testState.offers.get(Number(values[0]))
    if (
      !offer
      || offer.riderId !== Number(values[1])
      || offer.status !== OfferStatus.PENDING
      || offer.expiresAt.getTime() <= Date.now()
    ) {
      return []
    }
    offer.status = OfferStatus.REJECTED
    offer.respondedAt = new Date()
    return [{ id: offer.id }]
  }
  if (sql.includes('UPDATE "DispatchOffer"') && sql.includes("SET \"status\" = 'EXPIRED'")) {
    const byOrder = sql.includes('"orderId" =')
    const idOrOrderId = Number(values[0])
    const riderId = byOrder ? undefined : Number(values[1])
    const expired: Array<{ id: number }> = []
    for (const offer of testState.offers.values()) {
      const matching = byOrder
        ? offer.orderId === idOrOrderId
        : offer.id === idOrOrderId && offer.riderId === riderId
      if (
        matching
        && offer.status === OfferStatus.PENDING
        && offer.expiresAt.getTime() <= Date.now()
      ) {
        offer.status = OfferStatus.EXPIRED
        offer.respondedAt = new Date()
        expired.push({ id: offer.id })
      }
    }
    return expired
  }
  if (sql.includes('FROM "DispatchOffer"') && sql.includes('LIMIT 1')) {
    const orderId = Number(values[0])
    const offer = [...testState.offers.values()].find((candidate) =>
      candidate.orderId === orderId
      && candidate.status === OfferStatus.PENDING
      && candidate.expiresAt.getTime() > Date.now())
    return offer ? [{ id: offer.id }] : []
  }

  throw new Error(`Unhandled raw query: ${sql}`)
}

beforeEach(() => {
  testState.riders.clear()
  testState.orders.clear()
  testState.offers.clear()
  testState.outboxEvents.length = 0
  testState.candidates.length = 0
  testState.nextOfferId = 1

  const mocks = [
    testState.transaction,
    testState.findRider,
    testState.findOrder,
    testState.findOffer,
    testState.findActiveOffer,
    testState.listOffers,
    testState.nearbyRiders,
    testState.rawQuery,
    testState.tx.dispatchOffer.findUnique,
    testState.tx.dispatchOffer.create,
    testState.tx.dispatchOffer.count,
    testState.tx.dispatchOffer.updateMany,
    testState.tx.outboxEvent.create,
    testState.tx.order.updateMany,
  ]
  mocks.forEach((mock) => mock.mockReset())

  const tx = {
    $queryRaw: testState.rawQuery,
    dispatchOffer: testState.tx.dispatchOffer,
    outboxEvent: testState.tx.outboxEvent,
    order: testState.tx.order,
  }
  let transactionQueue = Promise.resolve()
  testState.transaction.mockImplementation(async (callback: (txClient: typeof tx) => Promise<unknown>) => {
    let release: () => void = () => {}
    const previous = transactionQueue
    transactionQueue = new Promise((resolve) => {
      release = resolve
    })
    await previous

    const ridersSnapshot = new Map([...testState.riders].map(([id, rider]) => [id, { ...rider }]))
    const ordersSnapshot = new Map([...testState.orders].map(([id, order]) => [id, { ...order }]))
    const offersSnapshot = new Map([...testState.offers].map(([id, offer]) => [id, { ...offer }]))
    const outboxLength = testState.outboxEvents.length

    try {
      return await callback(tx)
    } catch (error) {
      restoreMap(testState.riders, ridersSnapshot)
      restoreMap(testState.orders, ordersSnapshot)
      restoreMap(testState.offers, offersSnapshot)
      testState.outboxEvents.length = outboxLength
      throw error
    } finally {
      release()
    }
  })

  testState.findRider.mockImplementation(async ({ where }: { where: { id: number } }) => {
    const rider = testState.riders.get(where.id)
    return rider
      ? { userId: rider.userId, user: { simulationRunId: rider.simulationRunId } }
      : null
  })
  testState.findOrder.mockImplementation(async ({ where }: { where: { id: number } }) => (
    testState.orders.get(where.id) ?? null
  ))

  const findOffer = async ({ where }: { where: Record<string, unknown> }) => {
    if (typeof where.id === 'number') {
      return testState.offers.get(where.id) ?? null
    }
    const key = where.orderId_riderId as { orderId: number; riderId: number } | undefined
    if (key) {
      return [...testState.offers.values()].find((offer) =>
        offer.orderId === key.orderId && offer.riderId === key.riderId) ?? null
    }
    return null
  }
  testState.findOffer.mockImplementation(findOffer)
  testState.tx.dispatchOffer.findUnique.mockImplementation(findOffer)
  testState.findActiveOffer.mockImplementation(async ({
    where,
  }: {
    where: { orderId: number; status: OfferStatus; expiresAt: { gt: Date } }
  }) => [...testState.offers.values()].find((offer) =>
    offer.orderId === where.orderId
      && offer.status === where.status
      && offer.expiresAt > where.expiresAt.gt) ?? null)
  testState.listOffers.mockImplementation(async ({
    where,
  }: {
    where: {
      riderId: number
      status: OfferStatus
      expiresAt: { gt: Date }
      order: { is: { simulationRunId: string | null } }
    }
  }) => [...testState.offers.values()]
    .filter((offer) =>
      offer.riderId === where.riderId
      && offer.status === where.status
      && offer.expiresAt > where.expiresAt.gt
      && testState.orders.get(offer.orderId)?.simulationRunId === where.order.is.simulationRunId)
    .map((offer) => ({
      ...offer,
      order: {
        total: new Prisma.Decimal('45.00'),
        currency: 'INR',
        deliveryAddress: '9 Dispatch Street',
        restaurant: { name: 'Tomato Kitchen', address: '1 Market Road' },
      },
    })))
  testState.nearbyRiders.mockImplementation(async () => [...testState.candidates])
  testState.rawQuery.mockImplementation(async (query: { sql: string; values: unknown[] }) => rawSql(query))

  testState.tx.dispatchOffer.create.mockImplementation(async ({
    data,
  }: {
    data: { orderId: number; riderId: number; offeredAt: Date; expiresAt: Date }
  }) => {
    const offer: MockOffer = {
      id: testState.nextOfferId++,
      ...data,
      status: OfferStatus.PENDING,
      respondedAt: null,
    }
    testState.offers.set(offer.id, offer)
    return { id: offer.id }
  })
  testState.tx.dispatchOffer.count.mockImplementation(async ({
    where,
  }: {
    where: { riderId: number; status: OfferStatus; expiresAt: { gt: Date } }
  }) => [...testState.offers.values()].filter((offer) =>
    offer.riderId === where.riderId
      && offer.status === where.status
      && offer.expiresAt > where.expiresAt.gt).length)
  testState.tx.dispatchOffer.updateMany.mockImplementation(async ({
    where,
    data,
  }: {
    where: { id: number; status: OfferStatus }
    data: { status: OfferStatus; respondedAt: Date }
  }) => {
    const offer = testState.offers.get(where.id)
    if (!offer || offer.status !== where.status) return { count: 0 }
    offer.status = data.status
    offer.respondedAt = data.respondedAt
    return { count: 1 }
  })
  testState.tx.outboxEvent.create.mockImplementation(async ({
    data,
  }: {
    data: Record<string, unknown>
  }) => {
    testState.outboxEvents.push(data)
    return data
  })
  testState.tx.order.updateMany.mockImplementation(async ({
    where,
    data,
  }: {
    where: { id: number; status: OrderStatus; riderId: number | null }
    data: { riderId: number }
  }) => {
    const order = testState.orders.get(where.id)
    if (!order || order.status !== where.status || order.riderId !== where.riderId) return { count: 0 }
    order.riderId = data.riderId
    return { count: 1 }
  })
})

describe('dispatch engine concurrency', () => {
  it('assigns one rider when two riders concurrently accept offers for the same order', async () => {
    addRider(7, 107)
    addRider(8, 108)
    addOrder(55)
    addOffer(501, 55, 7)
    addOffer(502, 55, 8)

    const [first, second] = await Promise.all([
      request(app)
        .post('/api/riders/7/offers/501/accept')
        .set('Authorization', `Bearer ${accessToken(107)}`),
      request(app)
        .post('/api/riders/8/offers/502/accept')
        .set('Authorization', `Bearer ${accessToken(108)}`),
    ])

    expect([first.status, second.status].sort()).toEqual([200, 409])
    expect([7, 8]).toContain(testState.orders.get(55)?.riderId)
    expect([...testState.orders.values()].filter((order) => order.riderId !== null)).toHaveLength(1)
    expect([...testState.offers.values()].filter((offer) => offer.status === OfferStatus.ACCEPTED)).toHaveLength(1)
    expect([...testState.offers.values()].filter((offer) => offer.status === OfferStatus.CANCELLED)).toHaveLength(1)
    expect(testState.rawQuery.mock.calls.filter(([query]) =>
      query.sql.includes('FROM "Order"') && query.sql.includes('FOR UPDATE'))).toHaveLength(2)
    expect(testState.rawQuery.mock.calls.filter(([query]) =>
      query.sql.includes('FROM "Rider"') && query.sql.includes('FOR UPDATE'))).toHaveLength(2)
  })

  it('rejects acceptance when pending offers already exceed a rider’s capacity', async () => {
    addRider(7, 107, 1)
    addOrder(55)
    addOrder(56)
    addOffer(501, 55, 7)
    addOffer(502, 56, 7)

    const [first, second] = await Promise.all([
      request(app)
        .post('/api/riders/7/offers/501/accept')
        .set('Authorization', `Bearer ${accessToken(107)}`),
      request(app)
        .post('/api/riders/7/offers/502/accept')
        .set('Authorization', `Bearer ${accessToken(107)}`),
    ])

    expect([first.status, second.status]).toEqual([409, 409])
    expect([testState.orders.get(55)?.riderId, testState.orders.get(56)?.riderId].filter(Boolean))
      .toHaveLength(0)
    expect([...testState.offers.values()].filter((offer) => offer.status === OfferStatus.PENDING))
      .toHaveLength(2)
  })

  it('does not accept an expired offer or assign its order', async () => {
    addRider(7, 107)
    addOrder(55)
    addOffer(501, 55, 7, new Date(Date.now() - 1))

    const response = await request(app)
      .post('/api/riders/7/offers/501/accept')
      .set('Authorization', `Bearer ${accessToken(107)}`)

    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('OFFER_EXPIRED')
    expect(testState.orders.get(55)?.riderId).toBeNull()
    expect(testState.offers.get(501)?.status).toBe(OfferStatus.EXPIRED)
    expect(testState.outboxEvents).toHaveLength(1)
  })

  it('lists only the authenticated rider’s live offers', async () => {
    addRider(7, 107)
    addRider(8, 108)
    addOrder(55)
    addOffer(501, 55, 7)
    addOffer(502, 55, 8)
    addOffer(503, 55, 7, new Date(Date.now() - 1))

    const response = await request(app)
      .get('/api/riders/7/offers')
      .set('Authorization', `Bearer ${accessToken(107)}`)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ offers: [{ offer_id: 501, order_id: 55 }] })
  })

  it('turns a rider rejection into an outbox retry for the next rider', async () => {
    addRider(7, 107)
    addRider(8, 108)
    addOrder(55)
    addOffer(501, 55, 7)

    const rejected = await request(app)
      .post('/api/riders/7/offers/501/reject')
      .set('Authorization', `Bearer ${accessToken(107)}`)

    expect(rejected.status).toBe(200)
    expect(rejected.body.status).toBe(OfferStatus.REJECTED)
    expect(testState.outboxEvents).toContainEqual(expect.objectContaining({
      eventType: 'DISPATCH_RETRY',
      payload: { orderId: 55 },
    }))

    testState.candidates.push({
      riderId: 8,
      latitude: 19.08,
      longitude: 72.88,
      distanceKm: 0.5,
      lastSeenAt: new Date().toISOString(),
    })
    expect(await dispatchOrder(55)).toBe('offered')
    expect([...testState.offers.values()].some((offer) =>
      offer.riderId === 8 && offer.status === OfferStatus.PENDING)).toBe(true)
  })

  it('expires an offer transactionally and dispatches the next eligible rider', async () => {
    addRider(7, 107)
    addRider(8, 108)
    addOrder(55)
    addOffer(501, 55, 7, new Date(Date.now() - 1))

    expect(await expireDispatchOffer(501)).toEqual({ state: 'expired' })
    expect(testState.offers.get(501)?.status).toBe(OfferStatus.EXPIRED)
    expect(testState.outboxEvents).toContainEqual(expect.objectContaining({
      eventType: 'DISPATCH_RETRY',
      payload: { orderId: 55 },
    }))

    testState.candidates.push({
      riderId: 8,
      latitude: 19.08,
      longitude: 72.88,
      distanceKm: 0.5,
      lastSeenAt: new Date().toISOString(),
    })
    expect(await dispatchOrder(55)).toBe('offered')
    expect([...testState.offers.values()].some((offer) =>
      offer.riderId === 8 && offer.status === OfferStatus.PENDING)).toBe(true)
  })

  it('serializes duplicate dispatch workers so an order receives one active offer', async () => {
    addRider(7, 107)
    addRider(8, 108)
    addOrder(55)
    testState.candidates.push(
      { riderId: 7, latitude: 19.076, longitude: 72.8777, distanceKm: 0.2, lastSeenAt: new Date().toISOString() },
      { riderId: 8, latitude: 19.08, longitude: 72.88, distanceKm: 0.5, lastSeenAt: new Date().toISOString() },
    )

    const results = await Promise.all([dispatchOrder(55), dispatchOrder(55)])

    expect(results).toContain('offered')
    expect(results).toContain('active-offer')
    expect([...testState.offers.values()].filter((offer) => offer.status === OfferStatus.PENDING)).toHaveLength(1)
    expect(testState.outboxEvents).toHaveLength(1)
    expect(testState.rawQuery.mock.calls.filter(([query]) =>
      query.sql.includes('FROM "Order"') && query.sql.includes('FOR UPDATE'))).toHaveLength(2)
  })

  it('reserves the configured capacity and accepts two orders without exceeding it', async () => {
    addRider(7, 107, 2)
    addOrder(55)
    addOrder(56)
    addOrder(57)
    testState.candidates.push(
      { riderId: 7, latitude: 19.076, longitude: 72.8777, distanceKm: 0.2, lastSeenAt: new Date().toISOString() },
    )

    const results = await Promise.all([
      dispatchOrder(55),
      dispatchOrder(56),
      dispatchOrder(57),
    ])

    expect(results.filter((result) => result === 'offered')).toHaveLength(2)
    expect(results.filter((result) => result === 'no-eligible-rider')).toHaveLength(1)
    expect([...testState.offers.values()].filter((offer) => offer.status === OfferStatus.PENDING)).toHaveLength(2)
    expect([...testState.offers.values()].filter((offer) =>
      offer.riderId === 7 && offer.status === OfferStatus.PENDING)).toHaveLength(2)
    expect(testState.riders.get(7)?.capacity).toBe(2)
    expect([...testState.offers.values()].filter((offer) => offer.riderId === 7)).toHaveLength(2)

    const offers = [...testState.offers.values()]
    const [first, second] = await Promise.all(offers.map((offer) =>
      request(app)
        .post(`/api/riders/7/offers/${offer.id}/accept`)
        .set('Authorization', `Bearer ${accessToken(107)}`)))

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect([...testState.orders.values()].filter((order) => order.riderId === 7)).toHaveLength(2)
    expect(testState.orders.get(57)?.riderId).toBeNull()
    expect(testState.rawQuery.mock.calls.filter(([query]) =>
      query.sql.includes('FROM "Rider"') && query.sql.includes('FOR UPDATE'))).toHaveLength(5)
  })

  it('does not dispatch a simulation event to an unrelated order', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    addRider(7, 107, 1, runId)
    addOrder(58)
    testState.candidates.push({
      riderId: 7,
      latitude: 19.076,
      longitude: 72.8777,
      distanceKm: 0.2,
      lastSeenAt: new Date().toISOString(),
    })

    expect(await dispatchOrder(58, runId)).toBe('closed')
    expect(testState.nearbyRiders).not.toHaveBeenCalled()
    expect(testState.offers.size).toBe(0)
    expect(testState.orders.get(58)?.riderId).toBeNull()
  })

  it('dispatches only to a rider tagged for the same simulation run', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    addRider(7, 107, 1, runId)
    addOrder(59, runId)
    testState.candidates.push({
      riderId: 7,
      latitude: 19.076,
      longitude: 72.8777,
      distanceKm: 0.2,
      lastSeenAt: new Date().toISOString(),
    })

    expect(await dispatchOrder(59, runId)).toBe('offered')
    expect([...testState.offers.values()]).toHaveLength(1)
    expect(testState.outboxEvents).toContainEqual(expect.objectContaining({
      eventType: 'DISPATCH_OFFER_CREATED',
      simulationRunId: runId,
    }))
  })

  it('keeps simulation riders unavailable to normal dispatch', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    addRider(7, 107, 1, runId)
    addOrder(60)
    testState.candidates.push({
      riderId: 7,
      latitude: 19.076,
      longitude: 72.8777,
      distanceKm: 0.2,
      lastSeenAt: new Date().toISOString(),
    })

    expect(await dispatchOrder(60, null)).toBe('no-eligible-rider')
    expect(testState.offers.size).toBe(0)
  })
})
