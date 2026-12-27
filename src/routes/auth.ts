import { Router } from 'express'
import { loginSchema, registerSchema } from '../auth/auth.schemas.js'
import { loginController, registerController } from '../controllers/auth.controller.js'
import { validateBody } from '../middleware/validate-body.js'

export const authRouter = Router()

authRouter.post('/register', validateBody(registerSchema), registerController)
authRouter.post('/login', validateBody(loginSchema), loginController)
