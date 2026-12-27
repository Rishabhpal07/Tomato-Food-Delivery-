import express from 'express'
import { errorHandler } from './middleware/error-handler.js'
import { requestLogger } from './middleware/request-logger.js'
import { HttpError } from './lib/http-error.js'
import { authRouter } from './routes/auth.js'
import { ordersRouter } from './routes/orders.js'
import { paymentsRouter } from './routes/payments.js'
import { ridersRouter } from './routes/riders.js'
import { supportRouter } from './routes/support.js'
import { systemRouter } from './routes/system.js'
import { evalRouter } from './routes/eval.js'
import { getConfig } from './config/env.js'

export function createApp() {
  const app = express()

  app.use(requestLogger)
  app.use(
    '/api/payments/webhook',
    express.raw({ type: 'application/json', limit: '100kb' }),
    paymentsRouter,
  )
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.use('/api/orders', ordersRouter)
  app.use('/api/riders', ridersRouter)
  app.use('/api/support', supportRouter)
  if (getConfig().enableEvalEndpoint) {
    app.use('/api/eval', evalRouter)
  }
  app.use(systemRouter)
  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Resource not found')))
  app.use(errorHandler)

  return app
}
