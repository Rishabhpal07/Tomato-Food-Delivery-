import { OrderStatus, OfferStatus, Prisma, Role } from '../generated/prisma/client.js'
import { getConfig } from '../config/env.js'
import { prisma } from '../config/db.js'
import { HttpError } from '../lib/http-error.js'
import type { AuthContext } from '../auth/auth.service.js'
import { findNearbyRiders } from '../riders/rider-location.service.js'
import { broadcastRiderAssignment } from '../tracking/order-tracking.service.js'

const OFFER_TTL_MS = 30_000

type LockedOrder = {
  id: number
  status: OrderStatus
  riderId: number | null
  simulationRunId: string | null
}

type LockedRider = {
  id: number
  userId: number
  isAvailable: boolean
  capacity: number
  simulationRunId: string | null
}

type DatabaseClock = { now: Date }
type RowId = { id: number }
type CountRow = { count: number }

type CandidateOfferResult =
  | { state: 'created'; offerId: number }
  | { state: 'active-offer' | 'unavailable' | 'already-offered' | 'closed' }

export type DispatchResult = 'offered' | 'active-offer' | 'closed' | 'no-eligible-rider'

function dispatchRetryEvent(orderId: number, simulationRunId: string | null) {
  return {
    aggregateType: 'Order',
    aggregateId: String(orderId),
    eventType: 'DISPATCH_RETRY',
    simulationRunId,
    payload: { orderId },
  }
}

async function lockOrder(tx: Prisma.TransactionClient, orderId: number): Promise<LockedOrder | null> {
  const [order] = await tx.$queryRaw<LockedOrder[]>(Prisma.sql`
    SELECT "id", "status", "riderId", "simulationRunId"
    FROM "Order"
    WHERE "id" = ${orderId}
    FOR UPDATE
  `)
  return order ?? null
}

async function lockRider(tx: Prisma.TransactionClient, riderId: number): Promise<LockedRider | null> {
  const [rider] = await tx.$queryRaw<LockedRider[]>(Prisma.sql`
    SELECT rider."id", rider."userId", rider."isAvailable", rider."capacity",
      actor."simulationRunId"
    FROM "Rider" AS rider
    JOIN "User" AS actor ON actor."id" = rider."userId"
    WHERE rider."id" = ${riderId}
    FOR UPDATE OF rider
  `)
  return rider ?? null
}

async function getDatabaseClock(tx: Prisma.TransactionClient): Promise<Date> {
  const [clock] = await tx.$queryRaw<DatabaseClock[]>(Prisma.sql`
    SELECT clock_timestamp() AS "now"
  `)
  if (!clock) {
    throw new Error('Could not read the database clock')
  }
  return clock.now
}

async function countActiveOffersForRider(
  tx: Prisma.TransactionClient,
  riderId: number,
): Promise<number> {
  const [result] = await tx.$queryRaw<CountRow[]>(Prisma.sql`
    SELECT COUNT(*)::int AS "count"
    FROM "DispatchOffer"
    WHERE "riderId" = ${riderId}
      AND "status" = 'PENDING'
      AND "expiresAt" > clock_timestamp()
  `)
  return result?.count ?? 0
}

async function countActiveAssignedOrders(
  tx: Prisma.TransactionClient,
  riderId: number,
): Promise<number> {
  const [result] = await tx.$queryRaw<CountRow[]>(Prisma.sql`
    SELECT COUNT(*)::int AS "count"
    FROM "Order"
    WHERE "riderId" = ${riderId}
      AND "status" NOT IN ('DELIVERED', 'CANCELLED')
  `)
  return result?.count ?? 0
}

async function attemptOffer(
  orderId: number,
  riderId: number,
  simulationRunId: string | null,
): Promise<CandidateOfferResult> {
  return prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId)
    if (
      !order
      || order.simulationRunId !== simulationRunId
      || order.status !== OrderStatus.READY
      || order.riderId !== null
    ) {
      return { state: 'closed' }
    }

    await tx.$queryRaw<RowId[]>(Prisma.sql`
      UPDATE "DispatchOffer"
      SET "status" = 'EXPIRED', "respondedAt" = clock_timestamp()
      WHERE "orderId" = ${orderId}
        AND "status" = 'PENDING'
        AND "expiresAt" <= clock_timestamp()
      RETURNING "id"
    `)

    const [activeOffer] = await tx.$queryRaw<RowId[]>(Prisma.sql`
      SELECT "id"
      FROM "DispatchOffer"
      WHERE "orderId" = ${orderId}
        AND "status" = 'PENDING'
        AND "expiresAt" > clock_timestamp()
      LIMIT 1
    `)
    if (activeOffer) {
      return { state: 'active-offer' }
    }

    const priorOffer = await tx.dispatchOffer.findUnique({
      where: { orderId_riderId: { orderId, riderId } },
      select: { id: true },
    })
    if (priorOffer) {
      return { state: 'already-offered' }
    }

    const rider = await lockRider(tx, riderId)
    if (!rider || rider.simulationRunId !== simulationRunId || !rider.isAvailable) {
      return { state: 'unavailable' }
    }

    const activeOrderCount = await countActiveAssignedOrders(tx, riderId)
    if (activeOrderCount >= rider.capacity) {
      return { state: 'unavailable' }
    }

    const activeOfferCount = await countActiveOffersForRider(tx, riderId)
    if (activeOrderCount + activeOfferCount >= rider.capacity) {
      return { state: 'unavailable' }
    }

    const databaseNow = await getDatabaseClock(tx)
    const expiresAt = new Date(databaseNow.getTime() + OFFER_TTL_MS)
    const offer = await tx.dispatchOffer.create({
      data: { orderId, riderId, offeredAt: databaseNow, expiresAt },
      select: { id: true },
    })

    await tx.outboxEvent.create({
      data: {
        aggregateType: 'DispatchOffer',
        aggregateId: String(offer.id),
        eventType: 'DISPATCH_OFFER_CREATED',
        simulationRunId,
        payload: { orderId, offerId: offer.id, expiresAt: expiresAt.toISOString() },
      },
    })

    return { state: 'created', offerId: offer.id }
  })
}

export async function dispatchOrder(
  orderId: number,
  simulationRunId: string | null = getConfig().simulationRunId,
): Promise<DispatchResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      riderId: true,
      simulationRunId: true,
      restaurant: { select: { latitude: true, longitude: true } },
    },
  })

  if (
    !order
    || order.simulationRunId !== simulationRunId
    || order.status !== OrderStatus.READY
    || order.riderId !== null
  ) {
    return 'closed'
  }

  const activeOffer = await prisma.dispatchOffer.findFirst({
    where: { orderId, status: OfferStatus.PENDING, expiresAt: { gt: new Date() } },
    select: { id: true },
  })
  if (activeOffer) {
    return 'active-offer'
  }

  const candidates = await findNearbyRiders({
    latitude: Number(order.restaurant.latitude),
    longitude: Number(order.restaurant.longitude),
    radiusKm: getConfig().dispatchSearchRadiusKm,
    limit: 1000,
  })

  for (const candidate of candidates) {
    const result = await attemptOffer(orderId, candidate.riderId, simulationRunId)
    if (result.state === 'created') {
      return 'offered'
    }
    if (result.state === 'active-offer') {
      return 'active-offer'
    }
    if (result.state === 'closed') {
      return 'closed'
    }
  }

  return 'no-eligible-rider'
}

async function assertRiderOwner(riderId: number, auth: AuthContext): Promise<void> {
  if (auth.role !== Role.RIDER) {
    throw new HttpError(403, 'FORBIDDEN', 'Only the assigned rider may manage this offer')
  }

  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    select: { userId: true, user: { select: { simulationRunId: true } } },
  })
  if (
    !rider
    || rider.userId !== auth.userId
    || rider.user.simulationRunId !== getConfig().simulationRunId
  ) {
    throw new HttpError(404, 'RIDER_NOT_FOUND', 'Rider not found')
  }
}

async function getOfferLink(offerId: number, riderId: number): Promise<{ orderId: number }> {
  const offer = await prisma.dispatchOffer.findUnique({
    where: { id: offerId },
    select: { orderId: true, riderId: true },
  })
  if (!offer || offer.riderId !== riderId) {
    throw new HttpError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found')
  }
  return { orderId: offer.orderId }
}

async function expireOfferInTransaction(
  tx: Prisma.TransactionClient,
  offerId: number,
  riderId: number,
  simulationRunId: string | null,
): Promise<boolean> {
  const expired = await tx.$queryRaw<RowId[]>(Prisma.sql`
    UPDATE "DispatchOffer"
    SET "status" = 'EXPIRED', "respondedAt" = clock_timestamp()
    WHERE "id" = ${offerId}
      AND "riderId" = ${riderId}
      AND "status" = 'PENDING'
      AND "expiresAt" <= clock_timestamp()
    RETURNING "id"
  `)

  if (expired.length === 0) {
    return false
  }

  const offer = await tx.dispatchOffer.findUnique({
    where: { id: offerId },
    select: { orderId: true },
  })
  if (!offer) {
    throw new Error(`Dispatch offer ${offerId} disappeared while expiring`)
  }

  await tx.outboxEvent.create({ data: dispatchRetryEvent(offer.orderId, simulationRunId) })
  return true
}

export async function acceptDispatchOffer(
  riderId: number,
  offerId: number,
  auth: AuthContext,
): Promise<{ offerId: number; orderId: number; riderId: number; orderStatus: OrderStatus }> {
  await assertRiderOwner(riderId, auth)
  const { orderId } = await getOfferLink(offerId, riderId)

  return prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId)
    if (!order) {
      throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
    }
    const rider = await lockRider(tx, riderId)
    const simulationRunId = getConfig().simulationRunId
    if (!rider || rider.simulationRunId !== simulationRunId) {
      throw new HttpError(404, 'RIDER_NOT_FOUND', 'Rider not found')
    }
    if (order.simulationRunId !== simulationRunId) {
      throw new HttpError(409, 'SIMULATION_RUN_MISMATCH', 'Offer belongs to a different dispatch run')
    }

    const offer = await tx.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { orderId: true, riderId: true, status: true },
    })
    if (!offer || offer.riderId !== riderId || offer.orderId !== orderId) {
      throw new HttpError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found')
    }
    if (offer.status !== OfferStatus.PENDING) {
      throw new HttpError(409, 'OFFER_NOT_PENDING', 'Dispatch offer is no longer pending')
    }

    if (order.status !== OrderStatus.READY || order.riderId !== null) {
      await tx.dispatchOffer.updateMany({
        where: { id: offerId, status: OfferStatus.PENDING },
        data: { status: OfferStatus.CANCELLED, respondedAt: new Date() },
      })
      return { kind: 'closed' as const }
    }
    if (!rider.isAvailable) {
      throw new HttpError(409, 'RIDER_UNAVAILABLE', 'Rider is not available')
    }

    const activeOrderCount = await countActiveAssignedOrders(tx, riderId)
    const activeOfferCount = await countActiveOffersForRider(tx, riderId)
    if (activeOrderCount + activeOfferCount > rider.capacity) {
      throw new HttpError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider capacity is already fully reserved')
    }

    const acceptedOffer = await tx.$queryRaw<RowId[]>(Prisma.sql`
      UPDATE "DispatchOffer"
      SET "status" = 'ACCEPTED', "respondedAt" = clock_timestamp()
      WHERE "id" = ${offerId}
        AND "riderId" = ${riderId}
        AND "status" = 'PENDING'
        AND "expiresAt" > clock_timestamp()
      RETURNING "id"
    `)
    if (acceptedOffer.length === 0) {
      const wasExpired = await expireOfferInTransaction(tx, offerId, riderId, simulationRunId)
      if (wasExpired) {
        return { kind: 'expired' as const }
      }
      throw new HttpError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired')
    }

    const assignedOrder = await tx.order.updateMany({
      where: { id: orderId, status: OrderStatus.READY, riderId: null },
      data: { riderId },
    })
    if (assignedOrder.count !== 1) {
      throw new HttpError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment')
    }

    return {
      kind: 'accepted' as const,
      offerId,
      orderId,
      riderId,
      orderStatus: OrderStatus.READY,
    }
  }).then(async (result) => {
    if (result.kind === 'expired') {
      throw new HttpError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired')
    }
    if (result.kind === 'closed') {
      throw new HttpError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment')
    }
    if (result.kind === 'accepted') {
      await broadcastRiderAssignment(orderId, riderId)
    }
    return result
  })
}

export async function rejectDispatchOffer(
  riderId: number,
  offerId: number,
  auth: AuthContext,
): Promise<{ offerId: number; orderId: number; status: typeof OfferStatus.REJECTED }> {
  await assertRiderOwner(riderId, auth)
  const { orderId } = await getOfferLink(offerId, riderId)

  const result = await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId)
    if (!order) {
      throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found')
    }
    const simulationRunId = getConfig().simulationRunId
    const rider = await lockRider(tx, riderId)
    if (!rider || rider.simulationRunId !== simulationRunId) {
      throw new HttpError(404, 'RIDER_NOT_FOUND', 'Rider not found')
    }
    if (order.simulationRunId !== simulationRunId) {
      throw new HttpError(409, 'SIMULATION_RUN_MISMATCH', 'Offer belongs to a different dispatch run')
    }

    const offer = await tx.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { orderId: true, riderId: true, status: true },
    })
    if (!offer || offer.orderId !== orderId || offer.riderId !== riderId) {
      throw new HttpError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found')
    }
    if (offer.status !== OfferStatus.PENDING) {
      throw new HttpError(409, 'OFFER_NOT_PENDING', 'Dispatch offer is no longer pending')
    }

    if (order.status !== OrderStatus.READY || order.riderId !== null) {
      await tx.dispatchOffer.updateMany({
        where: { id: offerId, status: OfferStatus.PENDING },
        data: { status: OfferStatus.CANCELLED, respondedAt: new Date() },
      })
      return { kind: 'closed' as const }
    }

    const rejectedOffer = await tx.$queryRaw<RowId[]>(Prisma.sql`
      UPDATE "DispatchOffer"
      SET "status" = 'REJECTED', "respondedAt" = clock_timestamp()
      WHERE "id" = ${offerId}
        AND "riderId" = ${riderId}
        AND "status" = 'PENDING'
        AND "expiresAt" > clock_timestamp()
      RETURNING "id"
    `)
    if (rejectedOffer.length === 0) {
      if (await expireOfferInTransaction(tx, offerId, riderId, simulationRunId)) {
        return { kind: 'expired' as const }
      }
      throw new HttpError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired')
    }

    await tx.outboxEvent.create({
      data: dispatchRetryEvent(orderId, simulationRunId),
    })
    return { kind: 'rejected' as const }
  })

  if (result.kind === 'expired') {
    throw new HttpError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired')
  }
  if (result.kind === 'closed') {
    throw new HttpError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment')
  }

  return { offerId, orderId, status: OfferStatus.REJECTED }
}

export async function expireDispatchOffer(
  offerId: number,
  simulationRunId: string | null = getConfig().simulationRunId,
): Promise<{ state: 'expired' | 'inactive' } | { state: 'not-due'; delayMs: number }> {
  const initialOffer = await prisma.dispatchOffer.findUnique({
    where: { id: offerId },
    select: { orderId: true, riderId: true },
  })
  if (!initialOffer) {
    return { state: 'inactive' }
  }

  return prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, initialOffer.orderId)
    if (!order || order.simulationRunId !== simulationRunId) {
      return { state: 'inactive' }
    }
    const rider = await lockRider(tx, initialOffer.riderId)
    if (!rider || rider.simulationRunId !== simulationRunId) {
      return { state: 'inactive' }
    }

    const offer = await tx.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { orderId: true, riderId: true, status: true, expiresAt: true },
    })
    if (
      !offer
      || offer.orderId !== initialOffer.orderId
      || offer.riderId !== initialOffer.riderId
      || offer.status !== OfferStatus.PENDING
    ) {
      return { state: 'inactive' }
    }

    const expired = await expireOfferInTransaction(
      tx,
      offerId,
      initialOffer.riderId,
      simulationRunId,
    )
    if (expired) {
      return { state: 'expired' }
    }

    const databaseNow = await getDatabaseClock(tx)
    return {
      state: 'not-due',
      delayMs: Math.max(100, offer.expiresAt.getTime() - databaseNow.getTime()),
    }
  })
}

export async function listRiderOffers(
  riderId: number,
  auth: AuthContext,
) {
  await assertRiderOwner(riderId, auth)
  const offers = await prisma.dispatchOffer.findMany({
    where: {
      riderId,
      status: OfferStatus.PENDING,
      expiresAt: { gt: new Date() },
      order: { is: { simulationRunId: getConfig().simulationRunId } },
    },
    orderBy: { offeredAt: 'asc' },
    select: {
      id: true,
      orderId: true,
    },
  })

  return {
    offers: offers.map(({ id, orderId }) => ({
      offer_id: id,
      order_id: orderId,
    })),
  }
}
