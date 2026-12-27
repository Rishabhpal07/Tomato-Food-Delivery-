import { createHmac, timingSafeEqual } from 'node:crypto'
import { HttpError } from '../lib/http-error.js'

export function verifyPaymentWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): void {
  const match = /^t=(\d+),v1=([a-f\d]{64})$/i.exec(signatureHeader ?? '')
  if (!match) {
    throw new HttpError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature is missing or malformed')
  }

  const [, timestampText, signatureHex] = match
  const timestamp = Number(timestampText)
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new HttpError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed tolerance')
  }

  const expected = createHmac('sha256', secret)
    .update(`${timestampText}.`)
    .update(rawBody)
    .digest()
  const supplied = Buffer.from(signatureHex, 'hex')

  if (!timingSafeEqual(expected, supplied)) {
    throw new HttpError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature is invalid')
  }
}
