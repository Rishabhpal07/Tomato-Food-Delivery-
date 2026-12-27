import type { RequestHandler } from 'express'
import { HttpError } from '../lib/http-error.js'
import {
  broadcastRiderLocationUpdate,
} from '../tracking/order-tracking.service.js'
import {
  acceptDispatchOffer,
  listRiderOffers,
  rejectDispatchOffer,
} from '../dispatch/dispatch.service.js'
import { updateRiderLocation } from '../riders/rider-location.service.js'
import type { RiderLocationInput } from '../riders/rider-location.schemas.js'

export const updateRiderLocationController: RequestHandler<
  Record<string, string>,
  unknown,
  RiderLocationInput
> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }

  const location = await updateRiderLocation(Number(req.params.id), auth, req.body)
  await broadcastRiderLocationUpdate(location.riderId, {
    latitude: location.latitude,
    longitude: location.longitude,
    lastSeenAt: location.lastSeenAt,
  })
  res.json(location)
}

export const getRiderOffersController: RequestHandler<Record<string, string>> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }

  res.json(await listRiderOffers(Number(req.params.id), auth))
}

export const acceptRiderOfferController: RequestHandler<Record<string, string>> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }

  res.json(await acceptDispatchOffer(Number(req.params.id), Number(req.params.offerId), auth))
}

export const rejectRiderOfferController: RequestHandler<Record<string, string>> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }

  res.json(await rejectDispatchOffer(Number(req.params.id), Number(req.params.offerId), auth))
}
