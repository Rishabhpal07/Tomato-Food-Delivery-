import { randomUUID } from 'node:crypto'
import { OrderStatus, Role } from '../generated/prisma/client.js'
import { getConfig } from '../config/env.js'
import { prisma } from '../config/db.js'
import { createRedisSubscriber, getRedisClient } from '../config/redis.js'
import { HttpError } from '../lib/http-error.js'
import { logger } from '../lib/logger.js'
import type { AuthContext } from '../auth/auth.service.js'
import { z } from 'zod'
import {
  getRiderCurrentLocation,
  type CurrentRiderLocation,
} from '../riders/rider-location.service.js'

const ORDER_TRACKING_CHANNEL_PREFIX = 'tomato:orders:'
const ORDER_TRACKING_CHANNEL_SUFFIX = ':tracking'

export const trackingEventTypes = ['order.status', 'rider.assigned', 'rider.location'] as const
export type TrackingEventType = typeof trackingEventTypes[number]

const trackingEventSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string().uuid(),
    type: z.literal('order.status'),
    data: z.object({
      orderId: z.number().int().positive(),
      status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
      changedAt: z.string().datetime({ offset: true }),
    }),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal('rider.assigned'),
    data: z.object({
      orderId: z.number().int().positive(),
      riderId: z.number().int().positive(),
      location: z.object({
        latitude: z.number().finite(),
        longitude: z.number().finite(),
        lastSeenAt: z.string().datetime({ offset: true }),
      }).nullable(),
      etaMinutes: z.number().int().nonnegative().nullable(),
    }),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal('rider.location'),
    data: z.object({
      orderId: z.number().int().positive(),
      riderId: z.number().int().positive(),
      latitude: z.number().finite(),
      longitude: z.number().finite(),
      lastSeenAt: z.string().datetime({ offset: true }),
      distanceKm: z.number().finite().nonnegative(),
      etaMinutes: z.number().int().nonnegative(),
    }),
  }),
])

export type TrackingEvent = z.infer<typeof trackingEventSchema>

type TrackingSnapshot = {
  orderId: number
  status: OrderStatus
  updatedAt: string
  rider: {
    id: number
    location: CurrentRiderLocation | null
    etaMinutes: number | null
  } | null
}

type ChannelState = {
  listeners: Set<(event: TrackingEvent) => void>
  subscribed: boolean
}

const channelStates = new Map<string, ChannelState>()
const channelOperations = new Map<string, Promise<void>>()
let subscriber: ReturnType<typeof createRedisSubscriber> | undefined
let subscriberConnection: Promise<ReturnType<typeof createRedisSubscriber>> | undefined

function channelForOrder(orderId: number): string {
  return `${ORDER_TRACKING_CHANNEL_PREFIX}${orderId}${ORDER_TRACKING_CHANNEL_SUFFIX}`
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError'
}

async function withChannelLock<T>(channel: string, operation: () => Promise<T>): Promise<T> {
  const previous = channelOperations.get(channel) ?? Promise.resolve()
  let release = () => {}
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  channelOperations.set(channel, current)
  await previous

  try {
    return await operation()
  } finally {
    if (channelOperations.get(channel) === current) {
      channelOperations.delete(channel)
    }
    release()
  }
}

async function getSubscriber() {
  if (!subscriber) {
    subscriber = createRedisSubscriber()
    subscriber.on('error', (error) => {
      logger.error('Order tracking Redis subscriber error', { errorType: error.name })
    })
  }

  if (subscriber.isReady) {
    return subscriber
  }

  if (!subscriberConnection) {
    const currentSubscriber = subscriber
    subscriberConnection = (async () => {
      if (!currentSubscriber.isOpen) {
        await currentSubscriber.connect()
      }
      if (!currentSubscriber.isReady) {
        throw new Error('Order tracking Redis subscriber is not ready')
      }
      return currentSubscriber
    })().finally(() => {
      subscriberConnection = undefined
    })
  }

  return subscriberConnection
}

export async function closeOrderTrackingSubscriber(): Promise<void> {
  const currentSubscriber = subscriber
  subscriber = undefined
  subscriberConnection = undefined
  channelStates.clear()
  channelOperations.clear()

  if (!currentSubscriber) {
    return
  }
  if (currentSubscriber.isReady) {
    await currentSubscriber.unsubscribe()
    await currentSubscriber.close()
  } else if (currentSubscriber.isOpen) {
    currentSubscriber.destroy()
  }
}

function deliverMessage(channel: string, message: string): void {
  let decoded: unknown
  try {
    decoded = JSON.parse(message)
  } catch {
    logger.warn('Ignoring malformed order tracking message', { channel })
    return
  }

  const parsed = trackingEventSchema.safeParse(decoded)
  if (!parsed.success) {
    logger.warn('Ignoring invalid order tracking message', { channel })
    return
  }

  for (const listener of channelStates.get(channel)?.listeners ?? []) {
    listener(parsed.data)
  }
}

export async function subscribeToOrderTracking(
  orderId: number,
  listener: (event: TrackingEvent) => void,
): Promise<() => Promise<void>> {
  const channel = channelForOrder(orderId)

  await withChannelLock(channel, async () => {
    let state = channelStates.get(channel)
    if (!state) {
      state = { listeners: new Set(), subscribed: false }
      channelStates.set(channel, state)
    }
    state.listeners.add(listener)

    if (state.subscribed) {
      return
    }

    try {
      const client = await getSubscriber()
      await client.subscribe(channel, (message) => deliverMessage(channel, message))
      state.subscribed = true
    } catch (error) {
      state.listeners.delete(listener)
      if (state.listeners.size === 0) {
        channelStates.delete(channel)
      }
      logger.error('Failed to subscribe to order tracking channel', {
        orderId,
        errorType: errorType(error),
      })
      throw new HttpError(503, 'TRACKING_UNAVAILABLE', 'Order tracking is temporarily unavailable')
    }
  })

  let active = true
  return async () => {
    if (!active) {
      return
    }
    active = false
    await withChannelLock(channel, async () => {
      const state = channelStates.get(channel)
      if (!state) {
        return
      }
      state.listeners.delete(listener)
      if (state.listeners.size !== 0) {
        return
      }
      if (state.subscribed && subscriber?.isReady) {
        await subscriber.unsubscribe(channel)
      }
      channelStates.delete(channel)
    })
  }
}

async function publishTrackingEvent(
  orderId: number,
  type: TrackingEventType,
  data: Record<string, unknown>,
): Promise<void> {
  const redis = await getRedisClient()
  await redis.publish(channelForOrder(orderId), JSON.stringify({
    id: randomUUID(),
    type,
    data,
  }))
}

export async function broadcastOrderStatusChanged(input: {
  orderId: number
  status: OrderStatus
  changedAt: Date
}): Promise<void> {
  try {
    await publishTrackingEvent(input.orderId, 'order.status', {
      orderId: input.orderId,
      status: input.status,
      changedAt: input.changedAt.toISOString(),
    })
  } catch (error) {
    logger.error('Failed to broadcast order status update', {
      orderId: input.orderId,
      errorType: errorType(error),
    })
  }
}

export async function broadcastRiderAssignment(orderId: number, riderId: number): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { riderId: true, deliveryLatitude: true, deliveryLongitude: true },
    })
    if (!order || order.riderId !== riderId) {
      return
    }

    let location: CurrentRiderLocation | null = null
    try {
      location = await getRiderCurrentLocation(riderId)
    } catch (error) {
      logger.error('Failed to read rider location for assignment event', {
        orderId,
        riderId,
        errorType: errorType(error),
      })
    }

    const etaMinutes = location
      ? estimateEtaMinutes(location, {
        latitude: order.deliveryLatitude.toNumber(),
        longitude: order.deliveryLongitude.toNumber(),
      }).etaMinutes
      : null

    await publishTrackingEvent(orderId, 'rider.assigned', {
      orderId,
      riderId,
      location,
      etaMinutes,
    })
  } catch (error) {
    logger.error('Failed to broadcast rider assignment', {
      orderId,
      riderId,
      errorType: errorType(error),
    })
  }
}

function distanceKm(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
): number {
  const radians = (degrees: number) => degrees * Math.PI / 180
  const latitudeDelta = radians(to.latitude - from.latitude)
  const longitudeDelta = radians(to.longitude - from.longitude)
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(from.latitude))
    * Math.cos(radians(to.latitude))
    * Math.sin(longitudeDelta / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine))
}

export function estimateEtaMinutes(
  location: { latitude: number; longitude: number },
  destination: { latitude: number; longitude: number },
): { distanceKm: number; etaMinutes: number } {
  const distance = distanceKm(location, destination)
  const speed = getConfig().etaEstimatedSpeedKmh
  return {
    distanceKm: Math.round(distance * 100) / 100,
    etaMinutes: Math.ceil(distance / speed * 60),
  }
}

export async function broadcastRiderLocationUpdate(
  riderId: number,
  location: CurrentRiderLocation,
): Promise<void> {
  let orders: Array<{
    id: number
    deliveryLatitude: { toNumber(): number }
    deliveryLongitude: { toNumber(): number }
  }>

  try {
    orders = await prisma.order.findMany({
      where: {
        riderId,
        status: { in: [OrderStatus.READY, OrderStatus.PICKED_UP] },
      },
      select: { id: true, deliveryLatitude: true, deliveryLongitude: true },
    })
  } catch (error) {
    logger.error('Failed to load active orders for rider tracking', {
      riderId,
      errorType: errorType(error),
    })
    return
  }

  await Promise.all(orders.map(async (order) => {
    const eta = estimateEtaMinutes(location, {
      latitude: order.deliveryLatitude.toNumber(),
      longitude: order.deliveryLongitude.toNumber(),
    })
    try {
      await publishTrackingEvent(order.id, 'rider.location', {
        orderId: order.id,
        riderId,
        latitude: location.latitude,
        longitude: location.longitude,
        lastSeenAt: location.lastSeenAt,
        ...eta,
      })
    } catch (error) {
      logger.error('Failed to broadcast rider location update', {
        orderId: order.id,
        riderId,
        errorType: errorType(error),
      })
    }
  }))
}

export async function getOrderTrackingSnapshot(
  orderId: number,
  auth: AuthContext,
): Promise<TrackingSnapshot> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      updatedAt: true,
      riderId: true,
      deliveryLatitude: true,
      deliveryLongitude: true,
      customer: { select: { userId: true } },
      restaurant: { select: { userId: true } },
    },
  })

  if (!order) {
    throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
  }

  const authorized = auth.role === Role.ADMIN
    || (auth.role === Role.CUSTOMER && order.customer.userId === auth.userId)
    || (auth.role === Role.RESTAURANT && order.restaurant.userId === auth.userId)
  if (!authorized) {
    throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
  }

  let location: CurrentRiderLocation | null = null
  let etaMinutes: number | null = null
  if (order.riderId !== null) {
    location = await getRiderCurrentLocation(order.riderId)
    if (location) {
      etaMinutes = estimateEtaMinutes(location, {
        latitude: order.deliveryLatitude.toNumber(),
        longitude: order.deliveryLongitude.toNumber(),
      }).etaMinutes
    }
  }

  return {
    orderId: order.id,
    status: order.status,
    updatedAt: order.updatedAt.toISOString(),
    rider: order.riderId === null
      ? null
      : { id: order.riderId, location, etaMinutes },
  }
}
