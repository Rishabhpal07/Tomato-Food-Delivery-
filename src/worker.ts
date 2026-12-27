import { Worker } from 'bullmq'
import { prisma } from './config/db.js'
import { closeRedisClient } from './config/redis.js'
import { logger } from './lib/logger.js'
import {
  bullRedisConnection,
  closeDispatchQueue,
  dispatchQueueName,
} from './dispatch/dispatch.queue.js'
import { processDispatchJob } from './dispatch/dispatch.processor.js'
import { runOutboxPublisher } from './dispatch/outbox.publisher.js'

const worker = new Worker(dispatchQueueName, processDispatchJob, {
  connection: bullRedisConnection,
  concurrency: 10,
})
const stopOutboxPublisher = new AbortController()
const outboxPublisher = runOutboxPublisher(stopOutboxPublisher.signal)

worker.on('ready', () => logger.info('Dispatch worker ready'))
worker.on('failed', (job, error) => {
  logger.error('Dispatch job failed', {
    jobId: job?.id,
    jobName: job?.name,
    errorType: error.name,
  })
})
worker.on('error', (error) => {
  logger.error('Dispatch worker error', { errorType: error.name })
})

async function closeResource(name: string, close: () => Promise<void>): Promise<void> {
  try {
    await close()
  } catch (error) {
    logger.error('Failed to close worker resource', {
      resource: name,
      errorType: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  }
}

let shutdownTask: Promise<void> | undefined

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  logger.info('Dispatch worker shutdown started', { signal })
  stopOutboxPublisher.abort()
  await closeResource('BullMQ worker', () => worker.close())
  await closeResource('outbox publisher', () => outboxPublisher)
  await closeResource('dispatch queue', closeDispatchQueue)
  await closeResource('Redis client', closeRedisClient)
  await closeResource('database', () => prisma.$disconnect())
  logger.info('Dispatch worker shutdown complete')
}

function handleShutdown(signal: NodeJS.Signals): void {
  shutdownTask ??= shutdown(signal).catch((error: unknown) => {
    logger.error('Dispatch worker shutdown failed', {
      errorType: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  })
}

process.once('SIGINT', () => handleShutdown('SIGINT'))
process.once('SIGTERM', () => handleShutdown('SIGTERM'))
