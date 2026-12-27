import { randomUUID } from 'node:crypto'
import bcrypt from 'bcrypt'
import { Prisma, Role } from '../generated/prisma/client.js'
import { prisma } from '../config/db.js'
import { getConfig } from '../config/env.js'
import { logger } from '../lib/logger.js'
import { initializeRiderLocations, removeRiderLocations } from '../riders/rider-location.service.js'
import { issueAccessToken } from '../auth/auth.service.js'
import type { EvalActorsInput } from './eval.schemas.js'

type ActorKind = 'rider' | 'restaurant' | 'customer'
type EvalUser = {
  id: number
  email: string
  name: string | null
  role: Role
}
type EvalProfile = { id: number; userId: number }

type CreatedActors = {
  users: EvalUser[]
  riders: EvalProfile[]
  restaurants: EvalProfile[]
  customers: EvalProfile[]
}

function actorEmail(kind: ActorKind): string {
  return `eval-${kind}-${randomUUID()}@tomato.invalid`
}

async function createActorRecords(input: EvalActorsInput, passwordHash: string): Promise<CreatedActors> {
  const now = new Date()
  const definitions: Array<{ kind: ActorKind; email: string; name: string; role: Role }> = [
    ...Array.from({ length: input.riders }, (_, index) => ({
      kind: 'rider' as const,
      email: actorEmail('rider'),
      name: `Evaluation Rider ${index + 1}`,
      role: Role.RIDER,
    })),
    ...Array.from({ length: input.restaurants }, (_, index) => ({
      kind: 'restaurant' as const,
      email: actorEmail('restaurant'),
      name: `Evaluation Restaurant ${index + 1}`,
      role: Role.RESTAURANT,
    })),
    ...Array.from({ length: input.customers }, (_, index) => ({
      kind: 'customer' as const,
      email: actorEmail('customer'),
      name: `Evaluation Customer ${index + 1}`,
      role: Role.CUSTOMER,
    })),
  ]

  return prisma.$transaction(async (tx) => {
    const users = definitions.length === 0
      ? []
      : await tx.user.createManyAndReturn({
          data: definitions.map((definition) => ({
            email: definition.email,
            name: definition.name,
            role: definition.role,
            passwordHash,
            simulationRunId: getConfig().simulationRunId,
            updatedAt: now,
          })),
          select: { id: true, email: true, name: true, role: true },
        })
    const usersByEmail = new Map(users.map((user) => [user.email, user]))
    const kindUsers = (kind: ActorKind) => definitions
      .filter((definition) => definition.kind === kind)
      .map((definition) => usersByEmail.get(definition.email))
      .filter((user): user is EvalUser => user !== undefined)

    const customerUsers = kindUsers('customer')
    const customers = customerUsers.length === 0
      ? []
      : await tx.customer.createManyAndReturn({
          data: customerUsers.map(({ id }) => ({ userId: id, updatedAt: now })),
          select: { id: true, userId: true },
        })

    const restaurantUsers = kindUsers('restaurant')
    const restaurants = restaurantUsers.length === 0
      ? []
      : await tx.restaurant.createManyAndReturn({
          data: restaurantUsers.map((user, index) => ({
            userId: user.id,
            name: user.name ?? `Evaluation Restaurant ${index + 1}`,
            address: `Near ${input.near.lat}, ${input.near.lng}`,
            latitude: new Prisma.Decimal(input.near.lat.toString()),
            longitude: new Prisma.Decimal(input.near.lng.toString()),
            updatedAt: now,
          })),
          select: { id: true, userId: true },
        })

    const riderUsers = kindUsers('rider')
    const riders = riderUsers.length === 0
      ? []
      : await tx.rider.createManyAndReturn({
          data: riderUsers.map((user) => ({
            userId: user.id,
            capacity: input.rider_capacity,
            isAvailable: false,
            updatedAt: now,
          })),
          select: { id: true, userId: true },
        })

    return { users, riders, restaurants, customers }
  })
}

async function deleteActorRecords(actors: CreatedActors): Promise<void> {
  const userIds = actors.users.map(({ id }) => id)
  await prisma.$transaction(async (tx) => {
    if (actors.riders.length > 0) {
      await tx.rider.deleteMany({ where: { id: { in: actors.riders.map(({ id }) => id) } } })
    }
    if (actors.restaurants.length > 0) {
      await tx.restaurant.deleteMany({ where: { id: { in: actors.restaurants.map(({ id }) => id) } } })
    }
    if (actors.customers.length > 0) {
      await tx.customer.deleteMany({ where: { id: { in: actors.customers.map(({ id }) => id) } } })
    }
    if (userIds.length > 0) {
      await tx.user.deleteMany({ where: { id: { in: userIds } } })
    }
  })
}

function getActorUser(actors: CreatedActors, userId: number): EvalUser {
  const user = actors.users.find((candidate) => candidate.id === userId)
  if (!user) {
    throw new Error(`Evaluation actor user ${userId} was not returned from actor creation`)
  }
  return user
}

export async function createEvaluationActors(input: EvalActorsInput): Promise<{
  riders: Array<{ id: number; token: string; capacity: number }>
  restaurants: Array<{ id: number; token: string }>
  customers: Array<{ id: number; token: string }>
}> {
  const total = input.riders + input.restaurants + input.customers
  const passwordHash = total > 0 ? await bcrypt.hash(randomUUID(), 12) : ''
  const actors = await createActorRecords(input, passwordHash)

  try {
    await initializeRiderLocations(actors.riders.map(({ id }) => ({
      riderId: id,
      latitude: input.near.lat,
      longitude: input.near.lng,
    })))

    if (actors.riders.length > 0) {
      const activation = await prisma.rider.updateMany({
        where: { id: { in: actors.riders.map(({ id }) => id) }, isAvailable: false },
        data: { isAvailable: true, lastSeenAt: new Date() },
      })
      if (activation.count !== actors.riders.length) {
        throw new Error('Not all evaluation riders became available')
      }
    }
  } catch (error) {
    try {
      await removeRiderLocations(actors.riders.map(({ id }) => id))
    } catch (cleanupError) {
      logger.error('Failed to remove evaluation rider locations after setup failure', {
        errorType: cleanupError instanceof Error ? cleanupError.name : 'UnknownError',
      })
    }
    try {
      await deleteActorRecords(actors)
    } catch (cleanupError) {
      logger.error('Failed to remove evaluation actors after setup failure', {
        errorType: cleanupError instanceof Error ? cleanupError.name : 'UnknownError',
      })
    }
    throw error
  }

  const responseUser = (userId: number) => issueAccessToken(getActorUser(actors, userId)).accessToken
  return {
    riders: actors.riders.map(({ id, userId }) => ({
      id,
      token: responseUser(userId),
      capacity: input.rider_capacity,
    })),
    restaurants: actors.restaurants.map(({ id, userId }) => ({
      id,
      token: responseUser(userId),
    })),
    customers: actors.customers.map(({ id, userId }) => ({
      id,
      token: responseUser(userId),
    })),
  }
}
