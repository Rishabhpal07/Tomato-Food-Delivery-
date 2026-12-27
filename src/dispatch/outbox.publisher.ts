import { z } from 'zod'
import { prisma } from '../config/db.js'
import { getConfig } from '../config/env.js'
import { logger } from '../lib/logger.js'
import {
  DISPATCH_ORDER_JOB,
  EXPIRE_OFFER_JOB,
  dispatchQueue,
} from './dispatch.queue.js'

const outboxEventTypes = ['ORDER_READY', 'DISPATCH_RETRY', 'DISPATCH_OFFER_CREATED'] as const

const orderDispatchPayloadSchema = z.object({
  orderId: z.number().int().positive(),
})

const offerCreatedPayloadSchema = z.object({
  offerId: z.number().int().positive(),
  expiresAt: z.string().datetime({ offset: true }),
})

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError'
}

async function publishEvent(event: {
  id: number
  eventType: string
  payload: unknown
  simulationRunId: string | null
}): Promise<void> {
  if (event.eventType === 'ORDER_READY' || event.eventType === 'DISPATCH_RETRY') {
    const payload = orderDispatchPayloadSchema.parse(event.payload)
    await dispatchQueue.add(
      DISPATCH_ORDER_JOB,
      {
        orderId: payload.orderId,
        sourceKey: String(event.id),
        retryAttempt: 0,
        simulationRunId: event.simulationRunId,
      },
      { jobId: `outbox-${event.id}` },
    )
    return
  }

  const payload = offerCreatedPayloadSchema.parse(event.payload)
  await dispatchQueue.add(
    EXPIRE_OFFER_JOB,
    {
      offerId: payload.offerId,
      retryAttempt: 0,
      simulationRunId: event.simulationRunId,
    },
    {
      jobId: `offer-expiry-${payload.offerId}-0`,
      delay: Math.max(0, new Date(payload.expiresAt).getTime() - Date.now()),
    },
  )
}

export async function publishOutboxBatch(): Promise<number> {
  const simulationRunId = getConfig().simulationRunId
  const events = await prisma.outboxEvent.findMany({
    where: {
      publishedAt: null,
      eventType: { in: [...outboxEventTypes] },
      simulationRunId,
    },
    orderBy: { id: 'asc' },
    take: 100,
    select: { id: true, eventType: true, payload: true, simulationRunId: true },
  })

  let publishedCount = 0
  for (const event of events) {
    try {
      await publishEvent(event)
    } catch (error) {
      logger.error('Failed to publish dispatch outbox event', {
        outboxEventId: event.id,
        errorType: errorType(error),
      })
      await prisma.outboxEvent.updateMany({
        where: { id: event.id, publishedAt: null },
        data: { attempts: { increment: 1 }, lastError: errorType(error) },
      })
      continue
    }

    const marked = await prisma.outboxEvent.updateMany({
      where: { id: event.id, publishedAt: null },
      data: { publishedAt: new Date(), attempts: { increment: 1 }, lastError: null },
    })
    publishedCount += marked.count
  }

  return publishedCount
}

function waitForNextPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }

    const finish = () => {
      signal.removeEventListener('abort', abort)
      resolve()
    }
    const abort = () => {
      clearTimeout(timer)
      finish()
    }
    const timer = setTimeout(finish, 500)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) {
      abort()
    }
  })
}

export async function runOutboxPublisher(signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      await publishOutboxBatch()
    } catch (error) {
      logger.error('Dispatch outbox polling failed', { errorType: errorType(error) })
    }
    await waitForNextPoll(signal)
  }
}
