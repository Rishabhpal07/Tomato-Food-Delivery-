import { Router } from 'express'
import { Role } from '../generated/prisma/client.js'
import {
  createOrderController,
  getOrderController,
  updateOrderStatusController,
} from '../controllers/orders.controller.js'
import { trackOrderController } from '../controllers/order-tracking.controller.js'
import { authenticate } from '../middleware/authentication.js'
import { authorizeRoles } from '../middleware/authorization.js'
import { validateBody } from '../middleware/validate-body.js'
import { validateIdempotencyKey } from '../middleware/validate-idempotency-key.js'
import { validateOrderId } from '../middleware/validate-order-id.js'
import { createOrderSchema, updateOrderStatusSchema } from '../orders/order.schemas.js'

export const ordersRouter = Router()

ordersRouter.post(
  '/',
  authenticate,
  authorizeRoles(Role.CUSTOMER),
  validateIdempotencyKey,
  validateBody(createOrderSchema),
  createOrderController,
)
ordersRouter.post(
  '/:id/status',
  authenticate,
  validateOrderId,
  validateBody(updateOrderStatusSchema),
  updateOrderStatusController,
)
ordersRouter.get('/:id', authenticate, validateOrderId, getOrderController)
ordersRouter.get('/:id/track', authenticate, validateOrderId, trackOrderController)
