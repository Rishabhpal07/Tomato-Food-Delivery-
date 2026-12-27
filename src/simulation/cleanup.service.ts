import { Queue } from 'bullmq'
import IORedis from 'ioredis'
import { z } from 'zod'
import { Prisma } from '../generated/prisma/client.js'
import { getConfig } from '../config/env.js'
import { prisma } from '../config/db.js'
import { getDispatchQueueName } from '../dispatch/dispatch.queue-name.js'
import { removeRiderLocations } from '../riders/rider-location.service.js'

const simulationRunIdSchema = z.string().uuid()

type ExternalReferences = {
  customerOrders: number
  restaurantOrders: number
  riderOrders: number
  menuItemOrderItems: number
}

export type SimulationCleanupPlan = {
  simulationRunId: string
  records: {
    users: number
    customers: number
    restaurants: number
    riders: number
    menuItems: number
    orders: number
    orderItems: number
    orderStatusHistory: number
    payments: number
    webhookEvents: number
    dispatchOffers: number
    outboxEvents: number
    idempotencyRecords: number
  }
  externalReferences: ExternalReferences
  riderIds: number[]
}

function validateRunId(simulationRunId: string): string {
  return simulationRunIdSchema.parse(simulationRunId)
}

function hasExternalReferences(references: ExternalReferences): boolean {
  return Object.values(references).some((count) => count > 0)
}

export async function getSimulationCleanupPlan(
  simulationRunIdInput: string,
): Promise<SimulationCleanupPlan> {
  const simulationRunId = validateRunId(simulationRunIdInput)
  const [users, menuItems, orders] = await Promise.all([
    prisma.user.findMany({
      where: { simulationRunId },
      select: {
        id: true,
        customer: { select: { id: true } },
        restaurant: { select: { id: true } },
        rider: { select: { id: true } },
      },
    }),
    prisma.menuItem.findMany({
      where: { simulationRunId },
      select: { id: true },
    }),
    prisma.order.findMany({
      where: { simulationRunId },
      select: { id: true },
    }),
  ])
  const userIds = users.map(({ id }) => id)
  const customerIds = users.flatMap(({ customer }) => customer ? [customer.id] : [])
  const restaurantIds = users.flatMap(({ restaurant }) => restaurant ? [restaurant.id] : [])
  const riderIds = users.flatMap(({ rider }) => rider ? [rider.id] : [])
  const orderIds = orders.map(({ id }) => id)
  const orderIdFilter = { in: orderIds }
  const userIdFilter = { in: userIds }

  const [
    orderItems,
    orderStatusHistory,
    payments,
    webhookEvents,
    dispatchOffers,
    outboxEvents,
    idempotencyRecords,
    externalReferenceRows,
  ] = await Promise.all([
    prisma.orderItem.count({ where: { orderId: orderIdFilter } }),
    prisma.orderStatusHistory.count({ where: { orderId: orderIdFilter } }),
    prisma.payment.count({ where: { orderId: orderIdFilter } }),
    prisma.webhookEvent.count({ where: { simulationRunId } }),
    prisma.dispatchOffer.count({ where: { orderId: orderIdFilter } }),
    prisma.outboxEvent.count({ where: { simulationRunId } }),
    prisma.idempotencyRecord.count({ where: { userId: userIdFilter } }),
    prisma.$queryRaw<ExternalReferences[]>(Prisma.sql`
      SELECT
        (
          SELECT COUNT(*)::int
          FROM "Order" AS order_row
          JOIN "Customer" AS actor_profile ON actor_profile."id" = order_row."customerId"
          JOIN "User" AS actor ON actor."id" = actor_profile."userId"
          WHERE actor."simulationRunId" = ${simulationRunId}::uuid
            AND order_row."simulationRunId" IS DISTINCT FROM ${simulationRunId}::uuid
        ) AS "customerOrders",
        (
          SELECT COUNT(*)::int
          FROM "Order" AS order_row
          JOIN "Restaurant" AS actor_profile ON actor_profile."id" = order_row."restaurantId"
          JOIN "User" AS actor ON actor."id" = actor_profile."userId"
          WHERE actor."simulationRunId" = ${simulationRunId}::uuid
            AND order_row."simulationRunId" IS DISTINCT FROM ${simulationRunId}::uuid
        ) AS "restaurantOrders",
        (
          SELECT COUNT(*)::int
          FROM "Order" AS order_row
          JOIN "Rider" AS actor_profile ON actor_profile."id" = order_row."riderId"
          JOIN "User" AS actor ON actor."id" = actor_profile."userId"
          WHERE actor."simulationRunId" = ${simulationRunId}::uuid
            AND order_row."simulationRunId" IS DISTINCT FROM ${simulationRunId}::uuid
        ) AS "riderOrders",
        (
          SELECT COUNT(*)::int
          FROM "OrderItem" AS order_item
          JOIN "MenuItem" AS menu_item ON menu_item."id" = order_item."menuItemId"
          JOIN "Order" AS order_row ON order_row."id" = order_item."orderId"
          WHERE menu_item."simulationRunId" = ${simulationRunId}::uuid
            AND order_row."simulationRunId" IS DISTINCT FROM ${simulationRunId}::uuid
        ) AS "menuItemOrderItems"
    `),
  ])
  const externalReferences = externalReferenceRows[0] ?? {
    customerOrders: 0,
    restaurantOrders: 0,
    riderOrders: 0,
    menuItemOrderItems: 0,
  }

  return {
    simulationRunId,
    records: {
      users: userIds.length,
      customers: customerIds.length,
      restaurants: restaurantIds.length,
      riders: riderIds.length,
      menuItems: menuItems.length,
      orders: orderIds.length,
      orderItems,
      orderStatusHistory,
      payments,
      webhookEvents,
      dispatchOffers,
      outboxEvents,
      idempotencyRecords,
    },
    externalReferences,
    riderIds,
  }
}

export async function applySimulationCleanup(
  simulationRunIdInput: string,
): Promise<SimulationCleanupPlan> {
  const simulationRunId = validateRunId(simulationRunIdInput)
  const config = getConfig()
  if (config.simulationRunId !== simulationRunId) {
    throw new Error('SIMULATION_RUN_ID must match the cleanup run ID')
  }

  const plan = await getSimulationCleanupPlan(simulationRunId)
  if (hasExternalReferences(plan.externalReferences)) {
    throw new Error('Cleanup refused: simulation records are referenced by non-simulation data')
  }

  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null })
  const queue = new Queue(getDispatchQueueName(simulationRunId), { connection })
  try {
    const jobCounts = await queue.getJobCounts('active')
    if (jobCounts.active > 0) {
      throw new Error('Cleanup refused: stop the simulation worker before applying cleanup')
    }
    await queue.obliterate({ force: false })
  } finally {
    await queue.close()
    await connection.quit()
  }

  await removeRiderLocations(plan.riderIds)

  await prisma.$transaction(async (tx) => {
    await tx.outboxEvent.deleteMany({ where: { simulationRunId } })
    await tx.webhookEvent.deleteMany({ where: { simulationRunId } })
    await tx.orderStatusHistory.deleteMany({
      where: { order: { is: { simulationRunId } } },
    })
    await tx.dispatchOffer.deleteMany({
      where: { order: { is: { simulationRunId } } },
    })
    await tx.payment.deleteMany({
      where: { order: { is: { simulationRunId } } },
    })
    await tx.orderItem.deleteMany({
      where: { order: { is: { simulationRunId } } },
    })
    await tx.idempotencyRecord.deleteMany({
      where: { user: { is: { simulationRunId } } },
    })
    await tx.order.deleteMany({ where: { simulationRunId } })
    await tx.menuItem.deleteMany({ where: { simulationRunId } })
    await tx.rider.deleteMany({
      where: { user: { simulationRunId } },
    })
    await tx.restaurant.deleteMany({
      where: { user: { simulationRunId } },
    })
    await tx.customer.deleteMany({
      where: { user: { simulationRunId } },
    })
    await tx.user.deleteMany({ where: { simulationRunId } })
  })

  return plan
}
