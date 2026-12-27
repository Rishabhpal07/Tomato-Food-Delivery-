import { createHash } from 'node:crypto'
import { Prisma, OrderStatus, PaymentStatus, Role } from '../generated/prisma/client.js'
import { prisma } from '../config/db.js'
import { getConfig } from '../config/env.js'
import { HttpError } from '../lib/http-error.js'
import type { AuthContext } from '../auth/auth.service.js'
import type { CreateOrderInput } from './order.schemas.js'
import { broadcastOrderStatusChanged } from '../tracking/order-tracking.service.js'

const CREATE_ORDER_SCOPE = 'POST:/api/orders'
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000

type OrderResponseSource = {
  id: number
  status: OrderStatus
  total: Prisma.Decimal
  currency: string
  deliveryAddress: string | null
  deliveryLatitude: Prisma.Decimal | null
  deliveryLongitude: Prisma.Decimal | null
  cancellationReason: string | null
  cancelledAt: Date | null
  createdAt: Date
  updatedAt: Date
  items: Array<{
    id: number
    menuItemId: number | null
    name: string
    quantity: number
    unitPrice: Prisma.Decimal
  }>
}

type OrderWithOwners = OrderResponseSource & {
  customer: { userId: number }
  restaurant: { userId: number }
  rider: { userId: number } | null
  riderId: number | null
}

type StoredResponse = {
  statusCode: number
  body: unknown
}

function requestedQuantity(requestedItems: Map<number, number>, menuItemId: number): number {
  const quantity = requestedItems.get(menuItemId)
  if (quantity === undefined) {
    throw new Error(`Menu item ${menuItemId} was not included in the validated order request`)
  }
  return quantity
}

function serializeOrder(order: OrderResponseSource): Prisma.InputJsonObject {
  return {
    id: order.id,
    status: order.status,
    total: order.total.toFixed(2),
    currency: order.currency,
    deliveryAddress: order.deliveryAddress,
    deliveryLatitude: order.deliveryLatitude?.toFixed(6) ?? null,
    deliveryLongitude: order.deliveryLongitude?.toFixed(6) ?? null,
    cancellationReason: order.cancellationReason,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    items: order.items.map((item) => ({
      id: item.id,
      menuItemId: item.menuItemId,
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice.toFixed(2),
    })),
  }
}

function hashRequest(input: CreateOrderInput): string {
  const canonicalInput = {
    ...input,
    items: [...input.items].sort((left, right) => left.menuItemId - right.menuItemId),
  }
  return createHash('sha256').update(JSON.stringify(canonicalInput)).digest('hex')
}

async function replayExistingOrder(
  userId: number,
  key: string,
  requestHash: string,
): Promise<StoredResponse> {
  const existing = await prisma.idempotencyRecord.findUnique({
    where: {
      userId_scope_key: { userId, scope: CREATE_ORDER_SCOPE, key },
    },
    select: { requestHash: true, response: true, statusCode: true },
  })

  if (!existing) {
    throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'The idempotent request could not be replayed')
  }

  if (existing.requestHash !== requestHash) {
    throw new HttpError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request')
  }

  if (existing.response === null || existing.statusCode === null) {
    throw new HttpError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still in progress')
  }

  return { statusCode: existing.statusCode, body: existing.response }
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

export async function createOrder(
  userId: number,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<StoredResponse> {
  const requestHash = hashRequest(input)

  try {
    return await prisma.$transaction(async (tx) => {
      const now = new Date()
      await tx.idempotencyRecord.deleteMany({
        where: {
          userId,
          scope: CREATE_ORDER_SCOPE,
          key: idempotencyKey,
          expiresAt: { lte: now },
        },
      })

      const idempotencyRecord = await tx.idempotencyRecord.create({
        data: {
          userId,
          scope: CREATE_ORDER_SCOPE,
          key: idempotencyKey,
          requestHash,
          expiresAt: new Date(now.getTime() + IDEMPOTENCY_RETENTION_MS),
        },
        select: { id: true },
      })

      const customer = await tx.customer.findUnique({
        where: { userId },
        select: { id: true, user: { select: { simulationRunId: true } } },
      })
      if (!customer) {
        throw new HttpError(403, 'CUSTOMER_PROFILE_REQUIRED', 'A customer profile is required to place an order')
      }

      const requestedItems = new Map(input.items.map((item) => [item.menuItemId, item.quantity]))
      const menuItems = await tx.menuItem.findMany({
        where: {
          id: { in: [...requestedItems.keys()] },
          restaurantId: input.restaurantId,
          isAvailable: true,
        },
        select: {
          id: true,
          name: true,
          price: true,
          simulationRunId: true,
          restaurant: { select: { user: { select: { simulationRunId: true } } } },
        },
      })

      if (menuItems.length !== requestedItems.size) {
        throw new HttpError(400, 'MENU_ITEM_UNAVAILABLE', 'One or more menu items are unavailable')
      }

      const simulationRunId = customer.user.simulationRunId
      if (
        simulationRunId !== getConfig().simulationRunId
        || menuItems.some((item) =>
          item.simulationRunId !== simulationRunId
          || item.restaurant.user.simulationRunId !== simulationRunId)
      ) {
        throw new HttpError(
          409,
          'SIMULATION_RUN_MISMATCH',
          'Customer, restaurant, and menu items must belong to the same simulation run',
        )
      }

      const total = menuItems.reduce(
        (sum, item) => sum.add(item.price.mul(requestedQuantity(requestedItems, item.id))),
        new Prisma.Decimal(0),
      )

      const order = await tx.order.create({
        data: {
          customerId: customer.id,
          restaurantId: input.restaurantId,
          simulationRunId,
          total,
          deliveryAddress: input.deliveryAddress,
          deliveryLatitude: new Prisma.Decimal(input.deliveryLatitude.toString()),
          deliveryLongitude: new Prisma.Decimal(input.deliveryLongitude.toString()),
          items: {
            create: menuItems.map((menuItem) => ({
              menuItemId: menuItem.id,
              name: menuItem.name,
              quantity: requestedQuantity(requestedItems, menuItem.id),
              unitPrice: menuItem.price,
            })),
          },
          statusHistory: {
            create: { fromStatus: null, toStatus: OrderStatus.PLACED, changedBy: userId },
          },
        },
        include: { items: true },
      })

      const body = serializeOrder(order)
      await tx.idempotencyRecord.update({
        where: { id: idempotencyRecord.id },
        data: { response: body, statusCode: 201 },
      })

      return { statusCode: 201, body }
    })
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return replayExistingOrder(userId, idempotencyKey, requestHash)
    }

    throw error
  }
}

function assertOrderOwner(order: OrderWithOwners, auth: AuthContext): void {
  const ownsOrder = auth.role === Role.ADMIN
    || (auth.role === Role.CUSTOMER && order.customer.userId === auth.userId)
    || (auth.role === Role.RESTAURANT && order.restaurant.userId === auth.userId)
    || (auth.role === Role.RIDER && order.rider?.userId === auth.userId)

  if (!ownsOrder) {
    throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
  }
}

export async function getOrder(orderId: number, auth: AuthContext): Promise<Prisma.InputJsonObject> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      customer: { select: { userId: true } },
      restaurant: { select: { userId: true } },
      rider: { select: { userId: true } },
    },
  })

  if (!order) {
    throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
  }

  assertOrderOwner(order, auth)
  return serializeOrder(order)
}

function authorizeStatusChange(order: OrderWithOwners, auth: AuthContext, nextStatus: OrderStatus): void {
  if (auth.role === Role.ADMIN) {
    return
  }

  if (nextStatus === OrderStatus.CANCELLED) {
    const authorized = (auth.role === Role.CUSTOMER && order.customer.userId === auth.userId)
      || (auth.role === Role.RESTAURANT && order.restaurant.userId === auth.userId)

    if (!authorized) {
      throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
    }
    return
  }

  if (nextStatus === OrderStatus.ACCEPTED || nextStatus === OrderStatus.READY) {
    if (auth.role !== Role.RESTAURANT) {
      throw new HttpError(403, 'FORBIDDEN', 'Only the restaurant may update this order status')
    }
    if (order.restaurant.userId !== auth.userId) {
      throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
    }
    return
  }

  if (auth.role !== Role.RIDER) {
    throw new HttpError(403, 'FORBIDDEN', 'Only the assigned rider may update this order status')
  }
  if (order.rider?.userId !== auth.userId) {
    throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
  }
}

const nextStatus: Partial<Record<OrderStatus, OrderStatus>> = {
  [OrderStatus.PLACED]: OrderStatus.ACCEPTED,
  [OrderStatus.ACCEPTED]: OrderStatus.READY,
  [OrderStatus.READY]: OrderStatus.PICKED_UP,
  [OrderStatus.PICKED_UP]: OrderStatus.DELIVERED,
}

export async function updateOrderStatus(
  orderId: number,
  auth: AuthContext,
  status: OrderStatus,
  cancellationReason?: string,
): Promise<Prisma.InputJsonObject> {
  const result = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        customer: { select: { userId: true } },
        restaurant: { select: { userId: true } },
        rider: { select: { userId: true } },
      },
    })

    if (!order) {
      throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
    }

    authorizeStatusChange(order, auth, status)

    const previousStatus = order.status
    if (status === OrderStatus.CANCELLED) {
      if (previousStatus !== OrderStatus.PLACED) {
        throw new HttpError(409, 'CANCELLATION_NOT_ALLOWED', 'An order may only be cancelled before acceptance')
      }
    } else if (nextStatus[previousStatus] !== status) {
      throw new HttpError(409, 'ILLEGAL_ORDER_TRANSITION', `Cannot change order from ${previousStatus} to ${status}`)
    }

    if (status === OrderStatus.ACCEPTED) {
      const successfulPayment = await tx.payment.findFirst({
        where: {
          orderId,
          status: PaymentStatus.SUCCEEDED,
          amount: order.total,
          currency: order.currency,
        },
        select: { id: true },
      })
      if (!successfulPayment) {
        throw new HttpError(409, 'PAYMENT_REQUIRED', 'A successful payment is required before acceptance')
      }
    }

    const update = await tx.order.updateMany({
      where: { id: orderId, status: previousStatus, riderId: order.riderId },
      data: {
        status,
        cancellationReason: status === OrderStatus.CANCELLED ? cancellationReason ?? null : null,
        cancelledAt: status === OrderStatus.CANCELLED ? new Date() : null,
      },
    })
    if (update.count !== 1) {
      throw new HttpError(409, 'ORDER_STATE_CHANGED', 'Order status changed concurrently; reload and retry')
    }

    await tx.orderStatusHistory.create({
      data: {
        orderId,
        fromStatus: previousStatus,
        toStatus: status,
        changedBy: auth.userId,
      },
    })

    if (status === OrderStatus.READY) {
      await tx.outboxEvent.create({
        data: {
          aggregateType: 'Order',
          aggregateId: String(orderId),
          eventType: 'ORDER_READY',
          simulationRunId: order.simulationRunId,
          payload: { orderId, status },
        },
      })
    }

    const updatedOrder = await tx.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    })
    if (!updatedOrder) {
      throw new Error(`Order ${orderId} disappeared during status update`)
    }

    return {
      response: serializeOrder(updatedOrder),
      changedAt: updatedOrder.updatedAt,
    }
  })

  await broadcastOrderStatusChanged({
    orderId,
    status,
    changedAt: result.changedAt,
  })
  return result.response
}
