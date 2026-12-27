import { Router } from 'express'
import { paymentWebhookController } from '../controllers/payment-webhook.controller.js'

export const paymentsRouter = Router()

paymentsRouter.post('/', paymentWebhookController)
