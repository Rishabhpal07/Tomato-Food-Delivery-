import type { Job } from 'bullmq'
import { z } from 'zod'
import { HttpError } from '../lib/http-error.js'
import { getConfig } from '../config/env.js'
import {
  DISPATCH_ORDER_JOB,
  EXPIRE_OFFER_JOB,
  dispatchQueue,
  type DispatchQueueJobData,
} from './dispatch.queue.js'
import { dispatchOrder, expireDispatchOffer } from './dispatch.service.js'

const dispatchJobSchema = z.object({
  orderId: z.number().int().positive(),
  sourceKey: z.string().min(1),
  retryAttempt: z.number().int().nonnegative(),
  simulationRunId: z.string().uuid().nullable().optional(),
})

const expiryJobSchema = z.object({
  offerId: z.number().int().positive(),
  retryAttempt: z.number().int().nonnegative(),
  simulationRunId: z.string().uuid().nullable().optional(),
})

function retryDelay(attempt: number): number {
  return Math.min(5_000 * (2 ** Math.min(attempt, 4)), 60_000)
}

async function scheduleDispatchRetry(
  data: z.infer<typeof dispatchJobSchema>,
  simulationRunId: string | null,
): Promise<void> {
  const retryAttempt = data.retryAttempt + 1
  await dispatchQueue.add(
    DISPATCH_ORDER_JOB,
    { ...data, retryAttempt, simulationRunId },
    {
      jobId: `dispatch-retry-${data.sourceKey}-${retryAttempt}`,
      delay: retryDelay(data.retryAttempt),
    },
  )
}

async function scheduleExpiryRetry(
  offerId: number,
  retryAttempt: number,
  delay: number,
  simulationRunId: string | null,
): Promise<void> {
  const nextAttempt = retryAttempt + 1
  await dispatchQueue.add(
    EXPIRE_OFFER_JOB,
    { offerId, retryAttempt: nextAttempt, simulationRunId },
    {
      jobId: `offer-expiry-${offerId}-${nextAttempt}`,
      delay: Math.max(100, delay),
    },
  )
}

export async function processDispatchJob(
  job: Pick<Job<DispatchQueueJobData>, 'name' | 'data'>,
): Promise<void> {
  if (job.name === DISPATCH_ORDER_JOB) {
    const parsed = dispatchJobSchema.parse(job.data)
    const simulationRunId = parsed.simulationRunId ?? null
    if (simulationRunId !== getConfig().simulationRunId) {
      throw new Error('Dispatch job simulation run does not match this worker')
    }
    let result
    try {
      result = await dispatchOrder(parsed.orderId, simulationRunId)
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'LOCATION_STORE_UNAVAILABLE') {
        throw error
      }
      await scheduleDispatchRetry(parsed, simulationRunId)
      return
    }

    if (result === 'no-eligible-rider') {
      await scheduleDispatchRetry(parsed, simulationRunId)
    }
    return
  }

  if (job.name === EXPIRE_OFFER_JOB) {
    const parsed = expiryJobSchema.parse(job.data)
    const simulationRunId = parsed.simulationRunId ?? null
    if (simulationRunId !== getConfig().simulationRunId) {
      throw new Error('Offer expiry job simulation run does not match this worker')
    }
    const result = await expireDispatchOffer(parsed.offerId, simulationRunId)
    if (result.state === 'not-due') {
      await scheduleExpiryRetry(parsed.offerId, parsed.retryAttempt, result.delayMs, simulationRunId)
    }
    return
  }

  throw new Error(`Unsupported dispatch job: ${job.name}`)
}
