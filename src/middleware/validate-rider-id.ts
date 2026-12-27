import type { RequestHandler } from 'express'
import { HttpError } from '../lib/http-error.js'
import { riderIdSchema } from '../riders/rider-location.schemas.js'

export const validateRiderId: RequestHandler = (req, _res, next) => {
  const result = riderIdSchema.safeParse(req.params.id)

  if (!result.success) {
    next(new HttpError(400, 'INVALID_RIDER_ID', 'Rider ID must be a positive integer'))
    return
  }

  req.params.id = String(result.data)
  next()
}
