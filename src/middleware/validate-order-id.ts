import type { RequestHandler } from 'express'
import { orderIdSchema } from '../orders/order.schemas.js'
import { HttpError } from '../lib/http-error.js'

export const validateOrderId: RequestHandler = (req, _res, next) => {
  const result = orderIdSchema.safeParse(req.params.id)

  if (!result.success) {
    next(new HttpError(400, 'INVALID_ORDER_ID', 'Order ID must be a positive integer'))
    return
  }

  req.params.id = String(result.data)
  next()
}
