import { Queue } from 'bullmq'
import IORedis from 'ioredis'
import { getConfig } from '../config/env.js'
import { logger } from '../lib/logger.js'
import { DISPATCH_QUEUE_NAME, getDispatchQueueName } from './dispatch.queue-name.js'

export const DISPATCH_ORDER_JOB = 'dispatch-order'
export const EXPIRE_OFFER_JOB = 'expire-offer'
const config = getConfig()

export { DISPATCH_QUEUE_NAME }
export const dispatchQueueName = getDispatchQueueName(config.simulationRunId)

export type DispatchOrderJobData = {
  orderId: number
  sourceKey: string
  retryAttempt: number
  simulationRunId: string | null
}

export type ExpireOfferJobData = {
  offerId: number
  retryAttempt: number
  simulationRunId: string | null
}

export type DispatchQueueJobData = DispatchOrderJobData | ExpireOfferJobData

export const bullRedisConnection = new IORedis(getConfig().redisUrl, {
  maxRetriesPerRequest: null,
})

bullRedisConnection.on('error', (error) => {
  logger.error('BullMQ Redis connection error', { errorType: error.name })
})

export const dispatchQueue = new Queue<DispatchQueueJobData>(dispatchQueueName, {
  connection: bullRedisConnection,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { age: 7 * 24 * 60 * 60, count: 10000 },
    removeOnFail: { age: 30 * 24 * 60 * 60, count: 10000 },
  },
})

export async function closeDispatchQueue(): Promise<void> {
  await dispatchQueue.close()
  await bullRedisConnection.quit()
}
