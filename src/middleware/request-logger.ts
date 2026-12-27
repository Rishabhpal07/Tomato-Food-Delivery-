import type { RequestHandler } from 'express'
import { logger } from '../lib/logger.js'

export const requestLogger: RequestHandler = (req, res, next) => {
  const startedAt = Date.now()
  const path = req.path

  res.on('finish', () => {
    logger.info('HTTP request completed', {
      method: req.method,
      path,
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
    })
  })

  next()
}
