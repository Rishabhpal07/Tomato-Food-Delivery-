import { beforeEach, describe, expect, it, vi } from 'vitest'
import { publishOutboxBatch } from './outbox.publisher.js'

const outboxMock = vi.hoisted(() => ({
  events: [] as Array<{
    id: number
    eventType: string
    payload: unknown
    simulationRunId: string | null
  }>,
  findMany: vi.fn(),
  updateMany: vi.fn(),
  addJob: vi.fn(),
}))

vi.mock('../config/db.js', () => ({
  prisma: {
    outboxEvent: {
      findMany: outboxMock.findMany,
      updateMany: outboxMock.updateMany,
    },
  },
}))

vi.mock('./dispatch.queue.js', () => ({
  DISPATCH_ORDER_JOB: 'dispatch-order',
  EXPIRE_OFFER_JOB: 'expire-offer',
  dispatchQueue: { add: outboxMock.addJob },
}))

beforeEach(() => {
  outboxMock.events.length = 0
  outboxMock.findMany.mockReset()
  outboxMock.updateMany.mockReset()
  outboxMock.addJob.mockReset()
  delete process.env.SIMULATION_RUN_ID
  process.env.REDIS_URL = 'redis://localhost:6379'
  outboxMock.findMany.mockImplementation(async ({
    where,
  }: {
    where: { simulationRunId: string | null }
  }) => outboxMock.events.filter((event) => event.simulationRunId === where.simulationRunId))
  outboxMock.updateMany.mockResolvedValue({ count: 1 })
  outboxMock.addJob.mockResolvedValue({})
})

describe('dispatch outbox publisher', () => {
  it('publishes an ORDER_READY event as a stable BullMQ dispatch job', async () => {
    outboxMock.events.push({
      id: 12,
      eventType: 'ORDER_READY',
      payload: { orderId: 99, status: 'READY' },
      simulationRunId: null,
    })

    const published = await publishOutboxBatch()

    expect(published).toBe(1)
    expect(outboxMock.addJob).toHaveBeenCalledWith(
      'dispatch-order',
      { orderId: 99, sourceKey: '12', retryAttempt: 0, simulationRunId: null },
      { jobId: 'outbox-12' },
    )
    expect(outboxMock.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 12, publishedAt: null },
      data: expect.objectContaining({ publishedAt: expect.any(Date) }),
    }))
  })

  it('publishes an offer-created event as a delayed expiry job', async () => {
    outboxMock.events.push({
      id: 13,
      eventType: 'DISPATCH_OFFER_CREATED',
      simulationRunId: null,
      payload: {
        orderId: 99,
        offerId: 501,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      },
    })

    await publishOutboxBatch()

    expect(outboxMock.addJob).toHaveBeenCalledWith(
      'expire-offer',
      { offerId: 501, retryAttempt: 0, simulationRunId: null },
      expect.objectContaining({
        jobId: 'offer-expiry-501-0',
        delay: expect.any(Number),
      }),
    )
  })

  it('leaves an outbox event unpublished if queue publishing fails', async () => {
    outboxMock.events.push({
      id: 14,
      eventType: 'DISPATCH_RETRY',
      payload: { orderId: 99 },
      simulationRunId: null,
    })
    outboxMock.addJob.mockRejectedValue(new Error('Queue unavailable'))

    const published = await publishOutboxBatch()

    expect(published).toBe(0)
    expect(outboxMock.updateMany).toHaveBeenCalledWith({
      where: { id: 14, publishedAt: null },
      data: { attempts: { increment: 1 }, lastError: 'Error' },
    })
  })

  it('publishes only events tagged for its simulation run', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    process.env.SIMULATION_RUN_ID = runId
    process.env.REDIS_URL = 'redis://localhost:6379/1'
    outboxMock.events.push(
      {
        id: 15,
        eventType: 'ORDER_READY',
        payload: { orderId: 101 },
        simulationRunId: runId,
      },
      {
        id: 16,
        eventType: 'ORDER_READY',
        payload: { orderId: 102 },
        simulationRunId: null,
      },
      {
        id: 17,
        eventType: 'ORDER_READY',
        payload: { orderId: 103 },
        simulationRunId: 'ec6a5500-44a2-44e5-a679-d70a60677e22',
      },
    )

    const published = await publishOutboxBatch()

    expect(published).toBe(1)
    expect(outboxMock.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ simulationRunId: runId }),
    }))
    expect(outboxMock.addJob).toHaveBeenCalledTimes(1)
    expect(outboxMock.addJob).toHaveBeenCalledWith(
      'dispatch-order',
      { orderId: 101, sourceKey: '15', retryAttempt: 0, simulationRunId: runId },
      { jobId: 'outbox-15' },
    )
  })

  it('keeps tagged simulation events out of the normal dispatch queue', async () => {
    outboxMock.events.push({
      id: 18,
      eventType: 'ORDER_READY',
      payload: { orderId: 104 },
      simulationRunId: '4ec44c88-0556-455d-b710-8f04b937228b',
    })

    expect(await publishOutboxBatch()).toBe(0)
    expect(outboxMock.addJob).not.toHaveBeenCalled()
  })
})
