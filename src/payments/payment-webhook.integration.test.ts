import { createHmac } from 'node:crypto'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PaymentStatus, Prisma } from '../generated/prisma/client.js'
import { createApp } from '../app.js'

const webhookSecret = 'whsec_aiopen_r2_test'

type MockWebhookEvent = {
  id: number
  payload: unknown
  processedAt: Date | null
  paymentId: number | null
  simulationRunId: string | null
}

type MockPayment = {
  id: number
  orderId: number
  status: PaymentStatus
  amount: Prisma.Decimal
  currency: string
}

const prismaMock = vi.hoisted(() => {
  process.env.JWT_SECRET = 'payment-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test'
  process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS = '300'

  return {
    events: new Map<string, MockWebhookEvent>(),
    payments: new Map<string, MockPayment>(),
    nextEventId: 1,
    nextPaymentId: 1,
    orderSimulationRunId: null as string | null,
    transaction: vi.fn(),
    findWebhookEvent: vi.fn(),
    tx: {
      order: { findUnique: vi.fn() },
      webhookEvent: { create: vi.fn(), update: vi.fn() },
      payment: { findUnique: vi.fn(), upsert: vi.fn() },
    },
  }
})

vi.mock('../config/db.js', () => ({
  prisma: {
    $transaction: prismaMock.transaction,
    webhookEvent: { findUnique: prismaMock.findWebhookEvent },
  },
}))

const app = createApp()

function payload(amount = 100) {
  return {
    id: 'event-payment-700',
    type: 'payment.succeeded',
    data: { order_id: '700', amount },
  }
}

function signedWebhook(
  body: ReturnType<typeof payload>,
  timestamp = Math.floor(Date.now() / 1000),
  signatureOverride?: string,
) {
  return signedRawWebhook(JSON.stringify(body), timestamp, signatureOverride)
}

function signedRawWebhook(
  rawBody: string,
  timestamp = Math.floor(Date.now() / 1000),
  signatureOverride?: string,
) {
  const signature = signatureOverride
    ?? createHmac('sha256', webhookSecret).update(`${timestamp}.${rawBody}`).digest('hex')

  return request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', `t=${timestamp},v1=${signature}`)
    .send(rawBody)
}

function restoreMap<Key, Value>(target: Map<Key, Value>, snapshot: Map<Key, Value>): void {
  target.clear()
  snapshot.forEach((value, key) => target.set(key, value))
}

beforeEach(() => {
  prismaMock.events.clear()
  prismaMock.payments.clear()
  prismaMock.nextEventId = 1
  prismaMock.nextPaymentId = 1
  prismaMock.orderSimulationRunId = null

  const mocks = [
    prismaMock.transaction,
    prismaMock.findWebhookEvent,
    prismaMock.tx.order.findUnique,
    prismaMock.tx.webhookEvent.create,
    prismaMock.tx.webhookEvent.update,
    prismaMock.tx.payment.findUnique,
    prismaMock.tx.payment.upsert,
  ]
  mocks.forEach((mock) => mock.mockReset())

  let transactionQueue = Promise.resolve()
  prismaMock.transaction.mockImplementation(async (callback: (tx: typeof prismaMock.tx) => unknown) => {
    let release: () => void = () => {}
    const previousTransaction = transactionQueue
    transactionQueue = new Promise((resolve) => {
      release = resolve
    })
    await previousTransaction

    const eventsSnapshot = new Map(
      [...prismaMock.events].map(([key, event]) => [key, { ...event }]),
    )
    const paymentsSnapshot = new Map(
      [...prismaMock.payments].map(([key, payment]) => [key, { ...payment }]),
    )
    const eventIdSnapshot = prismaMock.nextEventId
    const paymentIdSnapshot = prismaMock.nextPaymentId

    try {
      return await callback(prismaMock.tx)
    } catch (error) {
      restoreMap(prismaMock.events, eventsSnapshot)
      restoreMap(prismaMock.payments, paymentsSnapshot)
      prismaMock.nextEventId = eventIdSnapshot
      prismaMock.nextPaymentId = paymentIdSnapshot
      throw error
    } finally {
      release()
    }
  })

  prismaMock.findWebhookEvent.mockImplementation(async ({
    where,
  }: {
    where: { provider_providerEventId: { provider: string; providerEventId: string } }
  }) => {
    const key = `${where.provider_providerEventId.provider}:${where.provider_providerEventId.providerEventId}`
    return prismaMock.events.get(key) ?? null
  })

  prismaMock.tx.order.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) => (
    where.id === 700
      ? {
          id: 700,
          total: new Prisma.Decimal('100.00'),
          currency: 'INR',
          simulationRunId: prismaMock.orderSimulationRunId,
        }
      : null
  ))

  prismaMock.tx.webhookEvent.create.mockImplementation(async ({
    data,
  }: {
    data: {
      provider: string
      providerEventId: string
      payload: unknown
      simulationRunId: string | null
    }
  }) => {
    const key = `${data.provider}:${data.providerEventId}`
    if (prismaMock.events.has(key)) {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      })
    }

    const event: MockWebhookEvent = {
      id: prismaMock.nextEventId++,
      payload: data.payload,
      processedAt: null,
      paymentId: null,
      simulationRunId: data.simulationRunId,
    }
    prismaMock.events.set(key, event)
    return { id: event.id }
  })

  prismaMock.tx.webhookEvent.update.mockImplementation(async ({
    where,
    data,
  }: {
    where: { id: number }
    data: { paymentId: number; processedAt: Date }
  }) => {
    const event = [...prismaMock.events.values()].find((entry) => entry.id === where.id)
    if (!event) throw new Error('Webhook event not found')
    event.paymentId = data.paymentId
    event.processedAt = data.processedAt
    return event
  })

  prismaMock.tx.payment.findUnique.mockImplementation(async ({
    where,
  }: {
    where: { provider_providerPaymentId: { provider: string; providerPaymentId: string } }
  }) => {
    const key = `${where.provider_providerPaymentId.provider}:${where.provider_providerPaymentId.providerPaymentId}`
    return prismaMock.payments.get(key) ?? null
  })

  prismaMock.tx.payment.upsert.mockImplementation(async ({
    where,
    create,
    update,
  }: {
    where: { provider_providerPaymentId: { provider: string; providerPaymentId: string } }
    create: {
      orderId: number
      status: PaymentStatus
      amount: Prisma.Decimal
      currency: string
    }
    update: {
      status: PaymentStatus
      amount: Prisma.Decimal
      currency: string
    }
  }) => {
    const key = `${where.provider_providerPaymentId.provider}:${where.provider_providerPaymentId.providerPaymentId}`
    const existing = prismaMock.payments.get(key)
    if (existing) {
      existing.status = update.status
      existing.amount = update.amount
      existing.currency = update.currency
      return { id: existing.id }
    }

    const payment: MockPayment = {
      ...create,
      id: prismaMock.nextPaymentId++,
    }
    prismaMock.payments.set(key, payment)
    return { id: payment.id }
  })
})

describe('payment webhook', () => {
  it('verifies the exact raw body and marks the matching order payment successful', async () => {
    const rawBody = '{"id": "event-payment-700", "type":"payment.succeeded", "data":{"order_id":"700","amount":100}}'
    const response = await signedRawWebhook(rawBody)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ received: true, duplicate: false })
    expect(prismaMock.payments.size).toBe(1)
    expect([...prismaMock.payments.values()][0]).toMatchObject({
      orderId: 700,
      status: PaymentStatus.SUCCEEDED,
      currency: 'INR',
    })
    expect([...prismaMock.events.values()][0].processedAt).toBeInstanceOf(Date)
    expect([...prismaMock.events.values()][0].simulationRunId).toBeNull()
  })

  it('tags webhook events from simulation-owned orders', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    prismaMock.orderSimulationRunId = runId

    const response = await signedWebhook(payload())

    expect(response.status).toBe(200)
    expect([...prismaMock.events.values()][0].simulationRunId).toBe(runId)
  })

  it('rejects an invalid signature without opening a transaction', async () => {
    const response = await signedWebhook(payload(), undefined, '0'.repeat(64))

    expect(response.status).toBe(401)
    expect(response.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE')
    expect(prismaMock.transaction).not.toHaveBeenCalled()
  })

  it('rejects a correctly signed event with an expired timestamp', async () => {
    const timestamp = Math.floor(Date.now() / 1000) - 301
    const response = await signedWebhook(payload(), timestamp)

    expect(response.status).toBe(401)
    expect(response.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED')
    expect(prismaMock.transaction).not.toHaveBeenCalled()
  })

  it('rejects replayed event IDs without creating a second payment', async () => {
    const timestamp = Math.floor(Date.now() / 1000)
    const first = await signedWebhook(payload(), timestamp)
    const replay = await signedWebhook(payload(), timestamp)

    expect(first.body.duplicate).toBe(false)
    expect(replay.status).toBe(409)
    expect(replay.body.error.code).toBe('WEBHOOK_EVENT_REPLAYED')
    expect(prismaMock.events.size).toBe(1)
    expect(prismaMock.payments.size).toBe(1)
  })

  it('handles concurrent deliveries of the same event only once', async () => {
    const timestamp = Math.floor(Date.now() / 1000)
    const [first, replay] = await Promise.all([
      signedWebhook(payload(), timestamp),
      signedWebhook(payload(), timestamp),
    ])

    expect([first.status, replay.status].sort()).toEqual([200, 409])
    const rejected = first.status === 409 ? first : replay
    expect(rejected.body.error.code).toBe('WEBHOOK_EVENT_REPLAYED')
    expect(prismaMock.events.size).toBe(1)
    expect(prismaMock.payments.size).toBe(1)
  })

  it('rolls back an event whose amount does not match the order total', async () => {
    const response = await signedWebhook(payload(99.99))

    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH')
    expect(prismaMock.events.size).toBe(0)
    expect(prismaMock.payments.size).toBe(0)
  })
})
