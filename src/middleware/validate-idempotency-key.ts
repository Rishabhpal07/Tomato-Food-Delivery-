import type { RequestHandler } from 'express'
import { idempotencyKeySchema } from '../orders/order.schemas.js'
import { HttpError } from '../lib/http-error.js'

declare global {
  namespace Express {
    interface Locals {
      idempotencyKey?: string
    }
  }
}

export const validateIdempotencyKey: RequestHandler = (req, res, next) => {
  const result = idempotencyKeySchema.safeParse(req.get('Idempotency-Key'))

  if (!result.success) {
    next(new HttpError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'A non-empty Idempotency-Key header of at most 200 characters is required',
    ))
    return
  }

  res.locals.idempotencyKey = result.data
  next()
}
