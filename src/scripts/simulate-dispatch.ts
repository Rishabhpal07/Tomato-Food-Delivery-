import { createHmac } from 'node:crypto'
import { Prisma, OrderStatus } from '../generated/prisma/client.js'
import { prisma } from '../config/db.js'
import { getConfig } from '../config/env.js'

type Actor = { id: number; token: string }
type RiderActor = Actor & { capacity: number }
type EvalActorsResponse = {
  riders: RiderActor[]
  restaurants: Actor[]
  customers: Actor[]
}
type OrderResponse = { id: number; total: string }
type RiderOfferResponse = {
  offers: Array<{ offer_id: number; order_id: number }>
}
type LoadedOrder = { id: number; status: OrderStatus; riderId: number | null }

class ApiRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

function readOption(name: string, fallback: number): number {
  const option = process.argv.find((argument) => argument.startsWith(`--${name}=`))
  if (!option) {
    return fallback
  }

  const value = Number(option.slice(name.length + 3))
  if (!Number.isSafeInteger(value)) {
    throw new Error(`--${name} must be an integer`)
  }
  return value
}

const orderCount = readOption('orders', 200)
const durationSeconds = readOption('duration-seconds', 120)
const drainSeconds = readOption('drain-seconds', 180)
if (orderCount < 1 || orderCount > 500 || durationSeconds < 1 || durationSeconds > 3600 || drainSeconds < 1 || drainSeconds > 1800) {
  throw new Error('orders must be 1-500, duration-seconds 1-3600, and drain-seconds 1-1800')
}

const apiBaseUrl = (process.env.SIMULATOR_API_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
const baseLatitude = 19.076
const baseLongitude = 72.8777

async function apiRequest<T>(
  path: string,
  options: { method?: string; token?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    body: options.body,
  })
  const responseText = await response.text()
  if (!response.ok) {
    throw new ApiRequestError(`${options.method ?? 'GET'} ${path} returned ${response.status}: ${responseText}`, response.status)
  }
  if (responseText.length === 0) {
    return undefined as T
  }

  return JSON.parse(responseText) as T
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function createActors(simulationRunId: string): Promise<EvalActorsResponse> {
  return apiRequest<EvalActorsResponse>('/api/eval/actors', {
    method: 'POST',
    headers: { 'X-Simulation-Run-ID': simulationRunId },
    body: JSON.stringify({
      riders: 100,
      restaurants: 20,
      customers: orderCount,
      near: { lat: baseLatitude, lng: baseLongitude },
      rider_capacity: 1,
    }),
  })
}

async function createMenuItems(
  restaurantIds: number[],
  simulationRunId: string,
): Promise<Map<number, number>> {
  const items = await prisma.menuItem.createManyAndReturn({
    data: restaurantIds.map((restaurantId, index) => ({
      restaurantId,
      simulationRunId,
      name: `Simulation meal ${index + 1}`,
      description: 'Simulator-generated item',
      price: new Prisma.Decimal('100.00'),
      isAvailable: true,
    })),
    select: { id: true, restaurantId: true },
  })
  return new Map(items.map(({ restaurantId, id }) => [restaurantId, id]))
}

async function submitOrder(
  index: number,
  actors: EvalActorsResponse,
  menuItemIds: Map<number, number>,
  runId: string,
): Promise<number> {
  const restaurant = actors.restaurants[index % actors.restaurants.length]
  const customer = actors.customers[index]
  const menuItemId = menuItemIds.get(restaurant.id)
  if (menuItemId === undefined) {
    throw new Error(`No simulator menu item exists for restaurant ${restaurant.id}`)
  }

  const order = await apiRequest<OrderResponse>('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': `${runId}-order-${index + 1}` },
    body: JSON.stringify({
      restaurantId: restaurant.id,
      items: [{ menuItemId, quantity: 1 }],
      deliveryAddress: `Simulator destination ${index + 1}`,
      deliveryLatitude: baseLatitude + ((index % 11) - 5) * 0.0002,
      deliveryLongitude: baseLongitude + ((index % 13) - 6) * 0.0002,
    }),
  })

  const webhookTimestamp = Math.floor(Date.now() / 1000)
  const webhookBody = JSON.stringify({
    id: `${runId}-payment-${index + 1}`,
    type: 'payment.succeeded',
    data: { order_id: String(order.id), amount: Number(order.total) },
  })
  const signature = createHmac('sha256', getConfig().paymentWebhookSecret)
    .update(`${webhookTimestamp}.${webhookBody}`)
    .digest('hex')
  await apiRequest('/api/payments/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': `t=${webhookTimestamp},v1=${signature}`,
    },
    body: webhookBody,
  })
  await apiRequest(`/api/orders/${order.id}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: JSON.stringify({ status: OrderStatus.ACCEPTED }),
  })
  await apiRequest(`/api/orders/${order.id}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: JSON.stringify({ status: OrderStatus.READY }),
  })

  return order.id
}

async function processRiderOffers(rider: RiderActor, onFailure: (error: unknown) => void): Promise<void> {
  while (!stopWorkers) {
    try {
      const { offers } = await apiRequest<RiderOfferResponse>(`/api/riders/${rider.id}/offers`, {
        token: rider.token,
      })
      for (const offer of offers) {
        if (stopWorkers) {
          break
        }
        try {
          await apiRequest(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: rider.token,
          })
          await apiRequest(`/api/orders/${offer.order_id}/status`, {
            method: 'POST',
            token: rider.token,
            body: JSON.stringify({ status: OrderStatus.PICKED_UP }),
          })
          await apiRequest(`/api/orders/${offer.order_id}/status`, {
            method: 'POST',
            token: rider.token,
            body: JSON.stringify({ status: OrderStatus.DELIVERED }),
          })
        } catch (error) {
          if (error instanceof ApiRequestError && error.status === 409) {
            continue
          }
          throw error
        }
      }
    } catch (error) {
      onFailure(error)
      return
    }
    await sleep(1000)
  }
}

async function moveRider(rider: RiderActor, index: number): Promise<void> {
  const phase = Date.now() / 10_000 + index
  await apiRequest(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: JSON.stringify({
      latitude: baseLatitude + Math.sin(phase) * 0.003,
      longitude: baseLongitude + Math.cos(phase) * 0.003,
      timestamp: new Date().toISOString(),
    }),
  })
}

async function moveRiders(riders: RiderActor[], onFailure: (error: unknown) => void): Promise<void> {
  while (!stopWorkers) {
    try {
      await Promise.all(riders.map((rider, index) => moveRider(rider, index)))
    } catch (error) {
      onFailure(error)
      return
    }
    await sleep(5000)
  }
}

async function readOrders(orderIds: number[]): Promise<LoadedOrder[]> {
  return prisma.order.findMany({
    where: { id: { in: orderIds } },
    select: { id: true, status: true, riderId: true },
  })
}

async function assertDispatchInvariants(orderIds: number[], riderIds: number[]): Promise<void> {
  const doubleAcceptedOffers = await prisma.$queryRaw<Array<{ orderId: number; count: number }>>(Prisma.sql`
    SELECT "orderId", COUNT(*)::int AS "count"
    FROM "DispatchOffer"
    WHERE "orderId" IN (${Prisma.join(orderIds)})
      AND "status" = 'ACCEPTED'
    GROUP BY "orderId"
    HAVING COUNT(*) > 1
  `)
  const capacityViolations = await prisma.$queryRaw<Array<{ riderId: number; activeOrderCount: number }>>(Prisma.sql`
    SELECT rider."id" AS "riderId", COUNT(active_order."id")::int AS "activeOrderCount"
    FROM "Rider" AS rider
    LEFT JOIN "Order" AS active_order
      ON active_order."riderId" = rider."id"
      AND active_order."status" NOT IN ('DELIVERED', 'CANCELLED')
    WHERE rider."id" IN (${Prisma.join(riderIds)})
    GROUP BY rider."id", rider."capacity"
    HAVING COUNT(active_order."id") > rider."capacity"
  `)

  if (doubleAcceptedOffers.length > 0 || capacityViolations.length > 0) {
    throw new Error(JSON.stringify({
      invariantViolations: {
        doubleAcceptedOffers,
        capacityViolations,
      },
    }))
  }
}

let stopWorkers = false

async function main(): Promise<void> {
  const config = getConfig()
  const runId = config.simulationRunId
  if (!runId) {
    throw new Error('SIMULATION_RUN_ID must be a UUID before running the simulator')
  }
  if (!config.enableEvalEndpoint) {
    throw new Error('ENABLE_EVAL_ENDPOINT=true is required before running the simulator')
  }

  const readiness = await apiRequest<{ status: string }>('/readyz')
  if (readiness.status !== 'ready') {
    throw new Error('API is not ready')
  }

  console.log(`Starting simulation run ${runId}`)
  const actors = await createActors(runId)
  if (actors.riders.length !== 100 || actors.customers.length !== orderCount || actors.restaurants.length !== 20) {
    throw new Error('Eval endpoint returned actor counts different from the simulator request')
  }

  const menuItemIds = await createMenuItems(
    actors.restaurants.map(({ id }) => id),
    runId,
  )
  const riderIds = actors.riders.map(({ id }) => id)
  const workerErrors: unknown[] = []
  const recordFailure = (error: unknown) => {
    workerErrors.push(error)
    stopWorkers = true
  }
  const workerTasks = [
    ...actors.riders.map((rider) => processRiderOffers(rider, recordFailure)),
    moveRiders(actors.riders, recordFailure),
  ]
  const startedAt = Date.now()
  const workloadDurationMs = durationSeconds * 1000
  const generationTasks = Array.from({ length: orderCount }, (_, index) => (async () => {
    const targetStart = startedAt + Math.floor(index * workloadDurationMs / orderCount)
    await sleep(Math.max(0, targetStart - Date.now()))
    if (workerErrors.length > 0) {
      return null
    }
    return submitOrder(index, actors, menuItemIds, runId)
  })())
  const settledGeneration = await Promise.allSettled(generationTasks)
  const orderIds = settledGeneration.flatMap((result) =>
    result.status === 'fulfilled' && result.value !== null ? [result.value] : [])
  const generationFailures = settledGeneration.filter((result) => result.status === 'rejected')
  const drainDeadline = Date.now() + drainSeconds * 1000
  let orders = await readOrders(orderIds)

  while (
    generationFailures.length === 0
    && workerErrors.length === 0
    && orders.length === orderCount
    && orders.some((order) => order.status !== OrderStatus.DELIVERED)
    && Date.now() < drainDeadline
  ) {
    await sleep(2000)
    orders = await readOrders(orderIds)
  }

  stopWorkers = true
  await Promise.all(workerTasks)
  const finalOrders = await readOrders(orderIds)
  const incompleteOrders = finalOrders.filter((order) => order.status !== OrderStatus.DELIVERED)
  const unassignedOrders = finalOrders.filter((order) => order.riderId === null)
  const assignmentCount = finalOrders.filter((order) => order.riderId !== null).length

  if (orderIds.length > 0) {
    await assertDispatchInvariants(orderIds, riderIds)
  }

  const summary = {
    runId,
    requestedOrders: orderCount,
    createdOrders: orderIds.length,
    assignedOrders: assignmentCount,
    deliveredOrders: finalOrders.length - incompleteOrders.length,
    unassignedOrders: unassignedOrders.length,
    incompleteOrders: incompleteOrders.length,
    riders: actors.riders.length,
    requestedWorkloadSeconds: durationSeconds,
    actualElapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
    doubleAssignmentViolations: 0,
    capacityViolations: 0,
  }
  console.log(JSON.stringify(summary, null, 2))

  if (generationFailures.length > 0) {
    throw generationFailures[0].status === 'rejected' ? generationFailures[0].reason : new Error('Order generation failed')
  }
  if (workerErrors.length > 0) {
    throw workerErrors[0]
  }
  if (orderIds.length !== orderCount || incompleteOrders.length > 0 || unassignedOrders.length > 0) {
    throw new Error('Simulator workload did not fully dispatch and deliver all generated orders')
  }
}

void main()
  .catch((error: unknown) => {
    console.error('Dispatch simulator failed', error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
