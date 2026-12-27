import { createClient } from 'redis'
import { getConfig } from './env.js'
import { logger } from '../lib/logger.js'

const redisClient = createClient({
  url: getConfig().redisUrl,
  disableOfflineQueue: true,
  socket: {
    connectTimeout: 1500,
    reconnectStrategy: (retries) => (retries >= 2 ? false : Math.min((retries + 1) * 200, 1000)),
  },
})

export function createRedisSubscriber() {
  return redisClient.duplicate()
}

redisClient.on('error', (error) => {
  logger.error('Redis client error', { errorType: error.name })
})

let connectionAttempt: ReturnType<typeof redisClient.connect> | undefined

export async function getRedisClient() {
  if (redisClient.isReady) {
    return redisClient
  }

  if (connectionAttempt) {
    await connectionAttempt
  } else if (!redisClient.isOpen) {
    connectionAttempt = redisClient.connect().finally(() => {
      connectionAttempt = undefined
    })
    await connectionAttempt
  }

  if (!redisClient.isReady) {
    throw new Error('Redis client is not ready')
  }

  return redisClient
}

export async function closeRedisClient(): Promise<void> {
  if (connectionAttempt) {
    await connectionAttempt
  }

  if (redisClient.isReady) {
    await redisClient.close()
  } else if (redisClient.isOpen) {
    redisClient.destroy()
  }
}
