import { Router } from 'express'
import swaggerUi from 'swagger-ui-express'
import { openApiDocument } from '../docs/openapi.js'
import { logger } from '../lib/logger.js'

export const systemRouter = Router()

systemRouter.get('/', (_req, res) => {
  res.send('Hello from TypeScript!')
})

systemRouter.get('/healthz', (_req, res) => {
  res.json({ status: 'ok' })
})

systemRouter.get('/readyz', async (_req, res) => {
  const [{ getRedisClient }, { prisma }] = await Promise.all([
    import('../config/redis.js'),
    import('../config/db.js'),
  ])
  const [database, redis] = await Promise.allSettled([
    prisma.$queryRaw`SELECT 1`,
    (async () => (await getRedisClient()).ping())(),
  ])
  const dependencies = {
    database: database.status === 'fulfilled' ? 'ok' : 'unavailable',
    redis: redis.status === 'fulfilled' ? 'ok' : 'unavailable',
  }
  if (database.status === 'rejected' || redis.status === 'rejected') {
    logger.error('Readiness check failed', {
      database: database.status,
      redis: redis.status,
    })
    res.status(503).json({ status: 'not_ready', dependencies })
    return
  }

  res.json({ status: 'ready', dependencies })
})

systemRouter.get('/openapi.json', (_req, res) => {
  res.json(openApiDocument)
})

systemRouter.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDocument))
