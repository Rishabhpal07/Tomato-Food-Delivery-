import { OrderStatus, PaymentStatus, Role } from '../generated/prisma/client.js'
import { prisma } from '../config/db.js'
import { HttpError } from '../lib/http-error.js'
import type { AuthContext } from '../auth/auth.service.js'
import { getRiderCurrentLocation } from '../riders/rider-location.service.js'
import { estimateEtaMinutes } from '../tracking/order-tracking.service.js'

type OwnedOrder = {
  id: number
  status: OrderStatus
  createdAt: Date
  updatedAt: Date
  riderId: number | null
  paymentStatus: PaymentStatus | null
  deliveryLatitude: { toNumber(): number }
  deliveryLongitude: { toNumber(): number }
  customer: { userId: number }
}

export type OrderDetailsToolResult = {
  orderId: number
  status: OrderStatus
  createdAt: string
  updatedAt: string
  riderId: number | null
  paymentStatus: PaymentStatus | null
}

export type RiderLocationToolResult = {
  riderId: number
  location: {
    latitude: number
    longitude: number
    lastSeenAt: string
  } | null
  etaMinutes: number | null
} | null

export type OrderTimelineToolResult = Array<{
  fromStatus: OrderStatus | null
  toStatus: OrderStatus
  changedAt: string
}>

async function loadOwnedOrder(orderId: number, auth: AuthContext): Promise<OwnedOrder> {
  if (auth.role !== Role.CUSTOMER) {
    throw new HttpError(403, 'FORBIDDEN', 'Only customers may access support for their orders')
  }

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      riderId: true,
      payments: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { status: true },
      },
      deliveryLatitude: true,
      deliveryLongitude: true,
      customer: { select: { userId: true } },
    },
  })

  if (!order || order.customer.userId !== auth.userId) {
    throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
  }

  return { ...order, paymentStatus: order.payments[0]?.status ?? null }
}

export async function getOrderDetails(
  orderId: number,
  auth: AuthContext,
): Promise<OrderDetailsToolResult> {
  const order = await loadOwnedOrder(orderId, auth)
  return {
    orderId: order.id,
    status: order.status,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    riderId: order.riderId,
    paymentStatus: order.paymentStatus,
  }
}

export async function getRiderLocation(
  orderId: number,
  auth: AuthContext,
): Promise<RiderLocationToolResult> {
  const order = await loadOwnedOrder(orderId, auth)
  if (order.riderId === null) {
    return null
  }

  const location = await getRiderCurrentLocation(order.riderId)
  if (!location) {
    return { riderId: order.riderId, location: null, etaMinutes: null }
  }

  const { etaMinutes } = estimateEtaMinutes(location, {
    latitude: order.deliveryLatitude.toNumber(),
    longitude: order.deliveryLongitude.toNumber(),
  })
  return { riderId: order.riderId, location, etaMinutes }
}

export async function getOrderTimeline(
  orderId: number,
  auth: AuthContext,
): Promise<OrderTimelineToolResult> {
  await loadOwnedOrder(orderId, auth)
  const entries = await prisma.orderStatusHistory.findMany({
    where: { orderId },
    orderBy: { changedAt: 'asc' },
    select: { fromStatus: true, toStatus: true, changedAt: true },
  })

  return entries.map((entry) => ({
    fromStatus: entry.fromStatus,
    toStatus: entry.toStatus,
    changedAt: entry.changedAt.toISOString(),
  }))
}
