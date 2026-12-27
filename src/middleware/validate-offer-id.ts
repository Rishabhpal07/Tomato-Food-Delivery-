import type { RequestHandler } from 'express'
import { HttpError } from '../lib/http-error.js'
import { riderIdSchema } from '../riders/rider-location.schemas.js'

export const validateOfferId: RequestHandler = (req, _res, next) => {
  const result = riderIdSchema.safeParse(req.params.offerId)

  if (!result.success) {
    next(new HttpError(400, 'INVALID_OFFER_ID', 'Offer ID must be a positive integer'))
    return
  }

  req.params.offerId = String(result.data)
  next()
}
