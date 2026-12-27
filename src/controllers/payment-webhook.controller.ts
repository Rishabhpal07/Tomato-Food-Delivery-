import type { RequestHandler } from 'express'
import { getConfig } from '../config/env.js'
import { HttpError } from '../lib/http-error.js'
import { processPaymentWebhook } from '../payments/payment.service.js'
import { verifyPaymentWebhookSignature } from '../payments/webhook-signature.js'
import { paymentWebhookSchema } from '../payments/webhook.schemas.js'

export const paymentWebhookController: RequestHandler = async (req, res) => {
  if (!Buffer.isBuffer(req.body)) {
    throw new HttpError(400, 'RAW_BODY_REQUIRED', 'Webhook requests must use application/json')
  }

  const config = getConfig()
  verifyPaymentWebhookSignature(
    req.body,
    req.get('X-Signature'),
    config.paymentWebhookSecret,
    config.paymentWebhookToleranceSeconds,
  )

  let requestBody: unknown
  try {
    requestBody = JSON.parse(req.body.toString('utf8'))
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new HttpError(400, 'INVALID_JSON', 'Request body must contain valid JSON')
    }
    throw error
  }

  const parsed = paymentWebhookSchema.safeParse(requestBody)
  if (!parsed.success) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Webhook payload is invalid', parsed.error.issues)
  }

  res.json(await processPaymentWebhook(parsed.data))
}
