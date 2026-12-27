import jwt from 'jsonwebtoken'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OrderStatus, Prisma, Role } from '../generated/prisma/client.js'
import { createApp } from '../app.js'

type MockMenuItem = {
  id: number
  restaurantId: number
  name: string
  price: Prisma.Decimal
  isAvailable: boolean
  simulationRunId: string | null
}

type MockOrder = {
  id: number
  customerId: number
  restaurantId: number
  riderId: number | null
  simulationRunId: string | null
  status: OrderStatus
  total: Prisma.Decimal
  currency: string
  deliveryAddress: string
  deliveryLatitude: Prisma.Decimal
  deliveryLongitude: Prisma.Decimal
  cancellationReason: string | null
  cancelledAt: Date | null
  createdAt: Date
  updatedAt: Date
  customer: { userId: number }
  restaurant: { userId: number }
  rider: { userId: number } | null
  items: Array<{
    id: number
    menuItemId: number | null
    name: string
    quantity: number
    unitPrice: Prisma.Decimal
  }>
}

type MockIdempotencyRecord = {
  id: number
  userId: number
  scope: string
  key: string
  requestHash: string
  response: unknown
  statusCode: number | null
  expiresAt: Date
}

const prismaMock = vi.hoisted(() => {
  process.env.JWT_SECRET = 'order-test-secret-with-at-least-32-characters'

  return {
    customers: new Map<number, { id: number; simulationRunId: string | null }>(),
    restaurantOwners: new Map<number, number>(),
    runIds: { customer: null as string | null, restaurant: null as string | null },
    menuItems: new Map<number, MockMenuItem>(),
    orders: new Map<number, MockOrder>(),
    idempotencyRecords: new Map<string, MockIdempotencyRecord>(),
    statusHistory: [] as Array<Record<string, unknown>>,
    outboxEvents: [] as Array<Record<string, unknown>>,
    nextOrderId: 1,
    nextItemId: 1,
    nextIdempotencyId: 1,
    transaction: vi.fn(),
    findIdempotencyRecord: vi.fn(),
    findOrder: vi.fn(),
    tx: {
      customer: { findUnique: vi.fn() },
      menuItem: { findMany: vi.fn() },
      idempotencyRecord: {
        deleteMany: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
      order: {
        create: vi.fn(),
        findUnique: vi.fn(),
        updateMany: vi.fn(),
      },
      payment: { findFirst: vi.fn() },
      orderStatusHistory: { create: vi.fn() },
      outboxEvent: { create: vi.fn() },
      $queryRaw: vi.fn(),
    },
  }
})

vi.mock('../config/db.js', () => ({
  prisma: {
    $transaction: prismaMock.transaction,
    idempotencyRecord: { findUnique: prismaMock.findIdempotencyRecord },
    order: { findUnique: prismaMock.findOrder },
  },
}))

vi.mock('../tracking/order-tracking.service.js', () => ({
  broadcastOrderStatusChanged: vi.fn().mockResolvedValue(undefined),
}))

const app = createApp()
const customerUserId = 101
const otherCustomerUserId = 102
const restaurantUserId = 201
const riderUserId = 202
const restaurantId = 301
const customerProfileId = 401

function accessToken(userId: number, role: Role): string {
  return jwt.sign({ role }, 'order-test-secret-with-at-least-32-characters', {
    algorithm: 'HS256',
    subject: String(userId),
    issuer: 'tomato-api',
    audience: 'tomato-api-client',
    expiresIn: '15m',
  })
}

function orderRequestBody() {
  return {
    restaurantId,
    items: [{ menuItemId: 501, quantity: 2 }],
    deliveryAddress: '123 Tomato Street',
    deliveryLatitude: 19.076,
    deliveryLongitude: 72.8777,
  }
}

async function createCustomerOrder(key = 'order-test-key') {
  return request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${accessToken(customerUserId, Role.CUSTOMER)}`)
    .set('Idempotency-Key', key)
    .send(orderRequestBody())
}

beforeEach(() => {
  delete process.env.SIMULATION_RUN_ID
  process.env.REDIS_URL = 'redis://localhost:6379'
  prismaMock.customers.clear()
  prismaMock.customers.set(customerUserId, { id: customerProfileId, simulationRunId: null })
  prismaMock.customers.set(otherCustomerUserId, { id: 402, simulationRunId: null })
  prismaMock.restaurantOwners.clear()
  prismaMock.restaurantOwners.set(restaurantId, restaurantUserId)
  prismaMock.runIds.customer = null
  prismaMock.runIds.restaurant = null
  prismaMock.menuItems.clear()
  prismaMock.menuItems.set(501, {
    id: 501,
    restaurantId,
    name: 'Tomato Pasta',
    price: new Prisma.Decimal('12.50'),
    isAvailable: true,
    simulationRunId: null,
  })
  prismaMock.orders.clear()
  prismaMock.idempotencyRecords.clear()
  prismaMock.statusHistory.length = 0
  prismaMock.outboxEvents.length = 0
  prismaMock.nextOrderId = 1
  prismaMock.nextItemId = 1
  prismaMock.nextIdempotencyId = 1

  const resetMocks = [
    prismaMock.transaction,
    prismaMock.findIdempotencyRecord,
    prismaMock.findOrder,
    prismaMock.tx.customer.findUnique,
    prismaMock.tx.menuItem.findMany,
    prismaMock.tx.idempotencyRecord.deleteMany,
    prismaMock.tx.idempotencyRecord.create,
    prismaMock.tx.idempotencyRecord.update,
    prismaMock.tx.order.create,
    prismaMock.tx.order.findUnique,
    prismaMock.tx.order.updateMany,
    prismaMock.tx.payment.findFirst,
    prismaMock.tx.orderStatusHistory.create,
    prismaMock.tx.outboxEvent.create,
    prismaMock.tx.$queryRaw,
  ]
  resetMocks.forEach((mock) => mock.mockReset())

  prismaMock.transaction.mockImplementation(async (callback: (tx: typeof prismaMock.tx) => unknown) =>
    callback(prismaMock.tx))

  prismaMock.findIdempotencyRecord.mockImplementation(async ({
    where,
  }: {
    where: { userId_scope_key: { userId: number; scope: string; key: string } }
  }) => {
    const { userId, scope, key } = where.userId_scope_key
    return prismaMock.idempotencyRecords.get(`${userId}:${scope}:${key}`) ?? null
  })
  prismaMock.findOrder.mockImplementation(async ({
    where,
  }: {
    where: { id: number }
  }) => prismaMock.orders.get(where.id) ?? null)

  prismaMock.tx.customer.findUnique.mockImplementation(async ({
    where,
  }: {
    where: { userId: number }
  }) => {
    const customer = prismaMock.customers.get(where.userId)
    return customer
      ? { id: customer.id, user: { simulationRunId: customer.simulationRunId } }
      : null
  })

  prismaMock.tx.menuItem.findMany.mockImplementation(async ({
    where,
  }: {
    where: { id: { in: number[] }; restaurantId: number; isAvailable: boolean }
  }) => [...prismaMock.menuItems.values()]
    .filter((item) =>
      where.id.in.includes(item.id)
      && item.restaurantId === where.restaurantId
      && item.isAvailable === where.isAvailable)
    .map((item) => ({
      ...item,
      restaurant: { user: { simulationRunId: prismaMock.runIds.restaurant } },
    })))

  prismaMock.tx.idempotencyRecord.deleteMany.mockImplementation(async ({
    where,
  }: {
    where: { userId: number; scope: string; key: string; expiresAt: { lte: Date } }
  }) => {
    const key = `${where.userId}:${where.scope}:${where.key}`
    const existing = prismaMock.idempotencyRecords.get(key)
    if (existing && existing.expiresAt <= where.expiresAt.lte) {
      prismaMock.idempotencyRecords.delete(key)
      return { count: 1 }
    }
    return { count: 0 }
  })

  prismaMock.tx.idempotencyRecord.create.mockImplementation(async ({
    data,
  }: {
    data: Omit<MockIdempotencyRecord, 'id' | 'response' | 'statusCode'> & {
      requestHash: string
    }
  }) => {
    const key = `${data.userId}:${data.scope}:${data.key}`
    if (prismaMock.idempotencyRecords.has(key)) {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      })
    }

    const record: MockIdempotencyRecord = {
      ...data,
      id: prismaMock.nextIdempotencyId++,
      response: null,
      statusCode: null,
    }
    prismaMock.idempotencyRecords.set(key, record)
    return { id: record.id }
  })

  prismaMock.tx.idempotencyRecord.update.mockImplementation(async ({
    where,
    data,
  }: {
    where: { id: number }
    data: { response: unknown; statusCode: number }
  }) => {
    const record = [...prismaMock.idempotencyRecords.values()].find((entry) => entry.id === where.id)
    if (!record) throw new Error('Idempotency record not found')
    record.response = data.response
    record.statusCode = data.statusCode
    return record
  })

  prismaMock.tx.order.create.mockImplementation(async ({
    data,
  }: {
    data: {
      customerId: number
      restaurantId: number
      simulationRunId: string | null
      total: Prisma.Decimal
      deliveryAddress: string
      deliveryLatitude: Prisma.Decimal
      deliveryLongitude: Prisma.Decimal
      items: { create: Array<Omit<MockOrder['items'][number], 'id'>> }
    }
  }) => {
    const createdAt = new Date()
    const customerUser = [...prismaMock.customers.entries()]
      .find(([, profile]) => profile.id === data.customerId)?.[0]
    const order: MockOrder = {
      id: prismaMock.nextOrderId++,
      customerId: data.customerId,
      restaurantId: data.restaurantId,
      riderId: null,
      simulationRunId: data.simulationRunId,
      status: OrderStatus.PLACED,
      total: data.total,
      currency: 'INR',
      deliveryAddress: data.deliveryAddress,
      deliveryLatitude: data.deliveryLatitude,
      deliveryLongitude: data.deliveryLongitude,
      cancellationReason: null,
      cancelledAt: null,
      createdAt,
      updatedAt: createdAt,
      customer: { userId: customerUser ?? customerUserId },
      restaurant: { userId: prismaMock.restaurantOwners.get(data.restaurantId) ?? restaurantUserId },
      rider: null,
      items: data.items.create.map((item) => ({
        ...item,
        id: prismaMock.nextItemId++,
      })),
    }
    prismaMock.orders.set(order.id, order)
    return order
  })

  prismaMock.tx.order.findUnique.mockImplementation(async ({
    where,
  }: {
    where: { id: number }
  }) => prismaMock.orders.get(where.id) ?? null)

  prismaMock.tx.order.updateMany.mockImplementation(async ({
    where,
    data,
  }: {
    where: { id: number; status: OrderStatus; riderId: number | null }
    data: {
      status: OrderStatus
      cancellationReason: string | null
      cancelledAt: Date | null
    }
  }) => {
    const order = prismaMock.orders.get(where.id)
    if (!order || order.status !== where.status || order.riderId !== where.riderId) {
      return { count: 0 }
    }
    order.status = data.status
    order.cancellationReason = data.cancellationReason
    order.cancelledAt = data.cancelledAt
    order.updatedAt = new Date()
    return { count: 1 }
  })

  prismaMock.tx.payment.findFirst.mockResolvedValue(null)
  prismaMock.tx.orderStatusHistory.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    prismaMock.statusHistory.push(data)
    return data
  })
  prismaMock.tx.outboxEvent.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    prismaMock.outboxEvents.push(data)
    return data
  })
})

describe('order management API', () => {
  it('tags simulation orders from matching actor and menu ownership without changing the response', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    process.env.SIMULATION_RUN_ID = runId
    process.env.REDIS_URL = 'redis://localhost:6379/1'
    prismaMock.runIds.customer = runId
    prismaMock.runIds.restaurant = runId
    prismaMock.customers.set(customerUserId, { id: customerProfileId, simulationRunId: runId })
    prismaMock.menuItems.set(501, {
      id: 501,
      restaurantId,
      name: 'Tomato Pasta',
      price: new Prisma.Decimal('12.50'),
      isAvailable: true,
      simulationRunId: runId,
    })

    const created = await createCustomerOrder('simulation-order')

    expect(created.status).toBe(201)
    expect(created.body).not.toHaveProperty('simulationRunId')
    expect(prismaMock.orders.get(created.body.id)?.simulationRunId).toBe(runId)

    prismaMock.tx.payment.findFirst.mockResolvedValue({ id: 701 })
    await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', `Bearer ${accessToken(restaurantUserId, Role.RESTAURANT)}`)
      .send({ status: OrderStatus.ACCEPTED })
    await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', `Bearer ${accessToken(restaurantUserId, Role.RESTAURANT)}`)
      .send({ status: OrderStatus.READY })

    expect(prismaMock.outboxEvents).toContainEqual(expect.objectContaining({
      eventType: 'ORDER_READY',
      simulationRunId: runId,
    }))
  })

  it('prevents a simulation API from creating orders with ordinary actors', async () => {
    process.env.SIMULATION_RUN_ID = '4ec44c88-0556-455d-b710-8f04b937228b'
    process.env.REDIS_URL = 'redis://localhost:6379/1'

    const response = await createCustomerOrder('ordinary-actor-in-simulation')

    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('SIMULATION_RUN_MISMATCH')
    expect(prismaMock.orders.size).toBe(0)
  })

  it('rejects an order that mixes simulation and ordinary records', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    prismaMock.customers.set(customerUserId, { id: customerProfileId, simulationRunId: runId })

    const response = await createCustomerOrder('mixed-run-order')

    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('SIMULATION_RUN_MISMATCH')
    expect(prismaMock.orders.size).toBe(0)
  })

  it('does not create duplicate orders for the same customer and idempotency key', async () => {
    const first = await createCustomerOrder()
    const replay = await createCustomerOrder()

    expect(first.status).toBe(201)
    expect(replay.status).toBe(201)
    expect(replay.body.id).toBe(first.body.id)
    expect(first.body.total).toBe('25.00')
    expect(prismaMock.orders.size).toBe(1)
  })

  it('rejects an illegal order status transition', async () => {
    const created = await createCustomerOrder()
    const response = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', `Bearer ${accessToken(restaurantUserId, Role.RESTAURANT)}`)
      .send({ status: OrderStatus.READY })

    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('ILLEGAL_ORDER_TRANSITION')
    expect(prismaMock.orders.get(created.body.id)?.status).toBe(OrderStatus.PLACED)
  })

  it('requires successful payment before acceptance and records READY in the outbox', async () => {
    const created = await createCustomerOrder()
    const restaurantAuth = `Bearer ${accessToken(restaurantUserId, Role.RESTAURANT)}`

    const unpaidAcceptance = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', restaurantAuth)
      .send({ status: OrderStatus.ACCEPTED })
    expect(unpaidAcceptance.status).toBe(409)
    expect(unpaidAcceptance.body.error.code).toBe('PAYMENT_REQUIRED')

    prismaMock.tx.payment.findFirst.mockResolvedValue({ id: 700 })
    const accepted = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', restaurantAuth)
      .send({ status: OrderStatus.ACCEPTED })
    expect(accepted.status).toBe(200)

    const ready = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', restaurantAuth)
      .send({ status: OrderStatus.READY })
    expect(ready.status).toBe(200)
    expect(ready.body.status).toBe(OrderStatus.READY)
    expect(prismaMock.outboxEvents).toContainEqual(expect.objectContaining({
      aggregateType: 'Order',
      aggregateId: String(created.body.id),
      eventType: 'ORDER_READY',
    }))
  })

  it('does not expose an order to a different customer', async () => {
    const created = await createCustomerOrder()
    const response = await request(app)
      .get(`/api/orders/${created.body.id}`)
      .set('Authorization', `Bearer ${accessToken(otherCustomerUserId, Role.CUSTOMER)}`)

    expect(response.status).toBe(404)
    expect(response.body.error.code).toBe('ORDER_NOT_FOUND')
  })

  it('allows the owning customer to cancel a placed order and records the transition', async () => {
    const created = await createCustomerOrder()
    const response = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', `Bearer ${accessToken(customerUserId, Role.CUSTOMER)}`)
      .send({ status: OrderStatus.CANCELLED, cancellationReason: 'Changed my mind' })

    expect(response.status).toBe(200)
    expect(response.body.status).toBe(OrderStatus.CANCELLED)
    expect(prismaMock.statusHistory).toContainEqual(expect.objectContaining({
      fromStatus: OrderStatus.PLACED,
      toStatus: OrderStatus.CANCELLED,
      changedBy: customerUserId,
    }))
  })

  it('rejects cancellation after restaurant acceptance', async () => {
    const created = await createCustomerOrder()
    const order = prismaMock.orders.get(created.body.id)
    if (!order) throw new Error('Expected test order to exist')
    order.status = OrderStatus.ACCEPTED

    const response = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set('Authorization', `Bearer ${accessToken(customerUserId, Role.CUSTOMER)}`)
      .send({ status: OrderStatus.CANCELLED })

    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('CANCELLATION_NOT_ALLOWED')
  })

  it('delivers an assigned order without maintaining a redundant rider counter', async () => {
    const created = await createCustomerOrder()
    const order = prismaMock.orders.get(created.body.id)
    if (!order) throw new Error('Expected test order to exist')
    order.status = OrderStatus.PICKED_UP
    order.riderId = 901
    order.rider = { userId: riderUserId }
    const delivered = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${accessToken(riderUserId, Role.RIDER)}`)
      .send({ status: OrderStatus.DELIVERED })

    expect(delivered.status).toBe(200)
    expect(delivered.body.status).toBe(OrderStatus.DELIVERED)
    expect(prismaMock.tx.$queryRaw).not.toHaveBeenCalled()

    const duplicate = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${accessToken(riderUserId, Role.RIDER)}`)
      .send({ status: OrderStatus.DELIVERED })

    expect(duplicate.status).toBe(409)
    expect(prismaMock.tx.$queryRaw).not.toHaveBeenCalled()
  })
})
