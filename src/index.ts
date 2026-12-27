import { createApp } from './app.js'
import { prisma } from './config/db.js'
import { getConfig } from './config/env.js'
import { closeRedisClient } from './config/redis.js'
import { logger } from './lib/logger.js'
import { closeOrderTrackingSubscriber } from './tracking/order-tracking.service.js'

const config = getConfig()
const app = createApp()
const server = app.listen(config.port, () => {
  logger.info('API server started', { port: config.port, environment: config.nodeEnv })
})

server.on('error', (error: Error) => {
  logger.error('API server failed to start', { error: error.message })
  process.exitCode = 1
})

let shutdownTask: Promise<void> | undefined

async function closeResource(name: string, close: () => Promise<void>): Promise<void> {
  try {
    await close()
  } catch (error) {
    logger.error('Failed to close API resource', {
      resource: name,
      errorType: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  }
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  logger.info('API shutdown started', { signal })
  await closeResource('HTTP server', () => new Promise<void>((resolve, reject) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.close((error) => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  await closeResource('order tracking subscriber', closeOrderTrackingSubscriber)
  await closeResource('Redis client', closeRedisClient)
  await closeResource('database', () => prisma.$disconnect())
  logger.info('API shutdown complete')
}

function handleShutdown(signal: NodeJS.Signals): void {
  shutdownTask ??= shutdown(signal).catch((error: unknown) => {
    logger.error('API shutdown failed', {
      errorType: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  })
}

process.once('SIGINT', () => handleShutdown('SIGINT'))
process.once('SIGTERM', () => handleShutdown('SIGTERM'))
