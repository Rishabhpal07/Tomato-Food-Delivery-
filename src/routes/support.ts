import { Router } from 'express'
import { Role } from '../generated/prisma/client.js'
import { askSupportController } from '../controllers/support.controller.js'
import { authenticate } from '../middleware/authentication.js'
import { authorizeRoles } from '../middleware/authorization.js'
import { validateBody } from '../middleware/validate-body.js'
import { askSupportSchema } from '../support/support.schemas.js'

export const supportRouter = Router()

supportRouter.post(
  '/ask',
  authenticate,
  authorizeRoles(Role.CUSTOMER),
  validateBody(askSupportSchema),
  askSupportController,
)
