import { Router } from 'express'
import { Role } from '../generated/prisma/client.js'
import {
  acceptRiderOfferController,
  getRiderOffersController,
  rejectRiderOfferController,
  updateRiderLocationController,
} from '../controllers/riders.controller.js'
import { authenticate } from '../middleware/authentication.js'
import { authorizeRoles } from '../middleware/authorization.js'
import { validateBody } from '../middleware/validate-body.js'
import { validateOfferId } from '../middleware/validate-offer-id.js'
import { validateRiderId } from '../middleware/validate-rider-id.js'
import { riderLocationSchema } from '../riders/rider-location.schemas.js'

export const ridersRouter = Router()

ridersRouter.post(
  '/:id/location',
  authenticate,
  authorizeRoles(Role.RIDER, Role.ADMIN),
  validateRiderId,
  validateBody(riderLocationSchema),
  updateRiderLocationController,
)
ridersRouter.get(
  '/:id/offers',
  authenticate,
  authorizeRoles(Role.RIDER),
  validateRiderId,
  getRiderOffersController,
)
ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorizeRoles(Role.RIDER),
  validateRiderId,
  validateOfferId,
  acceptRiderOfferController,
)
ridersRouter.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  authorizeRoles(Role.RIDER),
  validateRiderId,
  validateOfferId,
  rejectRiderOfferController,
)
