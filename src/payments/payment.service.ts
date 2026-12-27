import { isDeepStrictEqual } from 'node:util'
import { PaymentStatus, Prisma } from '../generated/prisma/client.js'
import { prisma } from '../config/db.js'
import { HttpError } from '../lib/http-error.js'
import type { PaymentWebhookInput } from './webhook.schemas.js'

const PAYMENT_PROVIDER = 'mock'

type WebhookResult = {
  received: true
  duplicate: false
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

function eventPayload(event: PaymentWebhookInput): Prisma.InputJsonObject {
  return {
    id: event.id,
    type: event.type,
    data: {
      order_id: String(event.data.order_id),
      amount: event.data.amount,
    },
  }
}

export async function processPaymentWebhook(event: PaymentWebhookInput): Promise<WebhookResult> {
  const payload = eventPayload(event)
  const amount = new Prisma.Decimal(event.data.amount.toString())

  try {
    return await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: event.data.order_id },
        select: { id: true, total: true, currency: true, simulationRunId: true },
      })
      if (!order) {
        throw new HttpError(404, 'ORDER_NOT_FOUND', 'The payment event references an unknown order')
      }

      const webhookEvent = await tx.webhookEvent.create({
        data: {
          provider: PAYMENT_PROVIDER,
          providerEventId: event.id,
          eventType: event.type,
          payload,
          simulationRunId: order.simulationRunId,
        },
        select: { id: true },
      })

      if (!amount.equals(order.total)) {
        throw new HttpError(409, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match the order total')
      }

      const providerPaymentId = `mock-order-${order.id}`
      const paymentKey = {
        provider_providerPaymentId: {
          provider: PAYMENT_PROVIDER,
          providerPaymentId,
        },
      }
      const existingPayment = await tx.payment.findUnique({
        where: paymentKey,
        select: { id: true, orderId: true, status: true, amount: true, currency: true },
      })

      if (existingPayment && existingPayment.orderId !== order.id) {
        throw new HttpError(409, 'PAYMENT_CONFLICT', 'Mock payment is already associated with another order')
      }
      if (existingPayment?.status === PaymentStatus.REFUNDED) {
        throw new HttpError(409, 'PAYMENT_ALREADY_REFUNDED', 'A refunded payment cannot be marked successful')
      }
      if (
        existingPayment?.status === PaymentStatus.SUCCEEDED
        && (!existingPayment.amount.equals(order.total) || existingPayment.currency !== order.currency)
      ) {
        throw new HttpError(409, 'PAYMENT_CONFLICT', 'Existing successful payment does not match the order')
      }

      const payment = existingPayment?.status === PaymentStatus.SUCCEEDED
        ? existingPayment
        : await tx.payment.upsert({
            where: paymentKey,
            create: {
              orderId: order.id,
              provider: PAYMENT_PROVIDER,
              providerPaymentId,
              status: PaymentStatus.SUCCEEDED,
              amount,
              currency: order.currency,
            },
            update: {
              status: PaymentStatus.SUCCEEDED,
              amount,
              currency: order.currency,
            },
            select: { id: true },
          })

      await tx.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: { paymentId: payment.id, processedAt: new Date() },
      })

      return { received: true, duplicate: false }
    })
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error
    }

    const existingEvent = await prisma.webhookEvent.findUnique({
      where: {
        provider_providerEventId: {
          provider: PAYMENT_PROVIDER,
          providerEventId: event.id,
        },
      },
      select: { payload: true, processedAt: true },
    })

    if (!existingEvent) {
      throw error
    }
    if (!isDeepStrictEqual(existingEvent.payload, payload)) {
      throw new HttpError(409, 'WEBHOOK_EVENT_ID_CONFLICT', 'Webhook event ID was reused with a different payload')
    }
    if (!existingEvent.processedAt) {
      throw new HttpError(409, 'WEBHOOK_EVENT_IN_PROGRESS', 'Webhook event is not yet fully processed')
    }

    throw new HttpError(409, 'WEBHOOK_EVENT_REPLAYED', 'Webhook event has already been processed')
  }
}
