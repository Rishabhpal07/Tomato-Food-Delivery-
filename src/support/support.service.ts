import { OrderStatus, PaymentStatus } from '../generated/prisma/client.js'
import { HttpError } from '../lib/http-error.js'
import type { AuthContext } from '../auth/auth.service.js'
import { generateSupportTone, type SupportIntent } from './support.response-generator.js'
import {
  getOrderDetails,
  getOrderTimeline,
  getRiderLocation,
} from './support.tools.js'
import type { AskSupportInput } from './support.schemas.js'

type DelayCategory =
  | 'PAYMENT_PROCESSING'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_REFUNDED'
  | 'WAITING_FOR_RESTAURANT'
  | 'RESTAURANT_PREPARATION'
  | 'WAITING_FOR_RIDER'
  | 'RIDER_PICKUP'
  | 'RIDER_DELIVERY'
  | 'NO_ACTIVE_DELAY'

function classifyQuestion(question: string): SupportIntent {
  const normalized = question.toLowerCase()
  if (/\b(late|delay|delayed|why)\b/.test(normalized)) {
    return 'delay_explanation'
  }
  if (/\b(where|location|track|status|order)\b/.test(normalized)) {
    return 'order_location'
  }
  throw new HttpError(400, 'UNSUPPORTED_SUPPORT_QUESTION', 'Ask where your order is or why it is late')
}

function humanizeStatus(status: OrderStatus): string {
  return status.toLowerCase().replaceAll('_', ' ')
}

function delayClassification(
  status: OrderStatus,
  riderId: number | null,
  paymentStatus: PaymentStatus | null,
  timeline: Awaited<ReturnType<typeof getOrderTimeline>>,
  updatedAt: string,
): { category: DelayCategory; evidence: string; currentStageMinutes: number } {
  let category: DelayCategory
  let evidence: string

  switch (status) {
    case OrderStatus.PLACED:
      if (paymentStatus === PaymentStatus.FAILED) {
        category = 'PAYMENT_FAILED'
        evidence = 'The latest recorded payment status is FAILED.'
      } else if (paymentStatus === PaymentStatus.REFUNDED) {
        category = 'PAYMENT_REFUNDED'
        evidence = 'The latest recorded payment status is REFUNDED.'
      } else if (paymentStatus !== PaymentStatus.SUCCEEDED) {
        category = 'PAYMENT_PROCESSING'
        evidence = paymentStatus === null
          ? 'No payment record is recorded yet.'
          : `The latest recorded payment status is ${paymentStatus}.`
      } else {
        category = 'WAITING_FOR_RESTAURANT'
        evidence = 'Payment succeeded; no restaurant acceptance is recorded.'
      }
      break
    case OrderStatus.ACCEPTED:
      category = 'RESTAURANT_PREPARATION'
      evidence = 'Restaurant acceptance is recorded; READY is not recorded.'
      break
    case OrderStatus.READY:
      category = riderId === null ? 'WAITING_FOR_RIDER' : 'RIDER_PICKUP'
      evidence = riderId === null
        ? 'The order is READY and no rider assignment is recorded.'
        : `The order is READY and rider ${riderId} is assigned; pickup is not recorded.`
      break
    case OrderStatus.PICKED_UP:
      category = 'RIDER_DELIVERY'
      evidence = 'Rider pickup is recorded; delivery is not yet recorded.'
      break
    case OrderStatus.DELIVERED:
    case OrderStatus.CANCELLED:
      category = 'NO_ACTIVE_DELAY'
      evidence = `The order is ${humanizeStatus(status)}.`
      break
  }

  const latestChange = timeline.at(-1)
  const stageStartedAt = latestChange?.toStatus === status ? latestChange.changedAt : updatedAt
  const currentStageMinutes = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(stageStartedAt)) / 60_000),
  )

  return { category, evidence, currentStageMinutes }
}

function composeAnswer(
  intent: SupportIntent,
  tone: 'neutral' | 'empathetic',
  order: Awaited<ReturnType<typeof getOrderDetails>>,
  rider: Awaited<ReturnType<typeof getRiderLocation>>,
  delay: ReturnType<typeof delayClassification>,
): string {
  const opening = tone === 'empathetic' ? 'I understand waiting can be frustrating. ' : ''
  const status = `Your order is currently ${humanizeStatus(order.status)}.`

  if (intent === 'delay_explanation') {
    return `${opening}${status} Operations classify its current stage as ${delay.category}: ${delay.evidence} It has been in this state for about ${delay.currentStageMinutes} minutes.`
  }

  if (order.status === OrderStatus.DELIVERED) {
    return `${opening}${status}`
  }
  if (order.status === OrderStatus.CANCELLED) {
    return `${opening}${status}`
  }
  if (!rider) {
    return `${opening}${status} No rider is assigned yet, so a rider location and ETA are not available.`
  }
  if (!rider.location) {
    return `${opening}${status} A rider is assigned, but a fresh location and ETA are not available.`
  }

  const { latitude, longitude } = rider.location
  const eta = rider.etaMinutes === null
    ? 'An ETA is not available.'
    : `The estimated travel time is about ${rider.etaMinutes} minutes.`
  return `${opening}${status} The rider's latest reported location is ${latitude.toFixed(5)}, ${longitude.toFixed(5)}. ${eta}`
}

export async function askSupport(
  auth: AuthContext,
  input: AskSupportInput,
): Promise<{
  answer: string
  order: Awaited<ReturnType<typeof getOrderDetails>>
  rider: Awaited<ReturnType<typeof getRiderLocation>>
  timeline: Awaited<ReturnType<typeof getOrderTimeline>>
  delayClassification: ReturnType<typeof delayClassification>
}> {
  const intent = classifyQuestion(input.question)
  const [order, rider, timeline] = await Promise.all([
    getOrderDetails(input.orderId, auth),
    getRiderLocation(input.orderId, auth),
    getOrderTimeline(input.orderId, auth),
  ])
  const delay = delayClassification(order.status, order.riderId, order.paymentStatus, timeline, order.updatedAt)
  const tone = await generateSupportTone(intent)

  return {
    answer: composeAnswer(intent, tone, order, rider, delay),
    order,
    rider,
    timeline,
    delayClassification: delay,
  }
}
