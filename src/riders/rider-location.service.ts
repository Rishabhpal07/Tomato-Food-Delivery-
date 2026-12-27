import { Role } from '../generated/prisma/client.js'
import { prisma } from '../config/db.js'
import { getRedisClient } from '../config/redis.js'
import { HttpError } from '../lib/http-error.js'
import { logger } from '../lib/logger.js'
import type { AuthContext } from '../auth/auth.service.js'
import {
  nearbyRiderSearchSchema,
  type NearbyRiderSearchInput,
  type RiderLocationInput,
} from './rider-location.schemas.js'

const RIDER_LOCATIONS_KEY = 'tomato:riders:locations'
const RIDER_LAST_SEEN_KEY_PREFIX = 'tomato:riders:last-seen:'
const RIDER_LOCATION_TTL_SECONDS = 60
const RIDER_LOCATION_MAX_AGE_MS = RIDER_LOCATION_TTL_SECONDS * 1000
const MAX_CLIENT_CLOCK_SKEW_MS = 5 * 1000

export type NearbyRider = {
  riderId: number
  latitude: number
  longitude: number
  distanceKm: number
  lastSeenAt: string
}

export type CurrentRiderLocation = {
  latitude: number
  longitude: number
  lastSeenAt: string
}

export type RiderLocationSeed = {
  riderId: number
  latitude: number
  longitude: number
}

function getLastSeenKey(riderId: number): string {
  return `${RIDER_LAST_SEEN_KEY_PREFIX}${riderId}`
}

function getErrorType(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError'
}

export async function initializeRiderLocations(locations: RiderLocationSeed[]): Promise<void> {
  if (locations.length === 0) {
    return
  }

  const nowMs = Date.now()
  try {
    const client = await getRedisClient()
    const batch = client.multi()
    for (const location of locations) {
      batch
        .geoAdd(RIDER_LOCATIONS_KEY, {
          longitude: location.longitude,
          latitude: location.latitude,
          member: String(location.riderId),
        })
        .set(getLastSeenKey(location.riderId), String(nowMs), { EX: RIDER_LOCATION_TTL_SECONDS })
    }
    await batch.exec()
  } catch (error) {
    logger.error('Failed to initialize rider locations in Redis', { errorType: getErrorType(error) })
    throw new HttpError(503, 'LOCATION_STORE_UNAVAILABLE', 'Rider location service is temporarily unavailable')
  }
}

export async function removeRiderLocations(riderIds: number[]): Promise<void> {
  if (riderIds.length === 0) {
    return
  }

  const client = await getRedisClient()
  const batch = client.multi().zRem(RIDER_LOCATIONS_KEY, riderIds.map(String))
  for (const riderId of riderIds) {
    batch.del(getLastSeenKey(riderId))
  }
  await batch.exec()
}

function assertFreshTimestamp(timestamp: string, nowMs: number): number {
  const timestampMs = Date.parse(timestamp)

  if (nowMs - timestampMs >= RIDER_LOCATION_MAX_AGE_MS) {
    throw new HttpError(400, 'STALE_LOCATION_TIMESTAMP', 'Location timestamp must be within the last 60 seconds')
  }
  if (timestampMs - nowMs > MAX_CLIENT_CLOCK_SKEW_MS) {
    throw new HttpError(400, 'FUTURE_LOCATION_TIMESTAMP', 'Location timestamp is too far in the future')
  }

  return Math.min(timestampMs, nowMs)
}

export async function updateRiderLocation(
  riderId: number,
  auth: AuthContext,
  input: RiderLocationInput,
): Promise<{ riderId: number; latitude: number; longitude: number; lastSeenAt: string }> {
  if (auth.role !== Role.RIDER && auth.role !== Role.ADMIN) {
    throw new HttpError(403, 'FORBIDDEN', 'Only riders and admins may update rider locations')
  }

  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    select: { id: true, userId: true, isAvailable: true },
  })
  if (!rider) {
    throw new HttpError(404, 'RIDER_NOT_FOUND', 'Rider not found')
  }
  if (auth.role === Role.RIDER && rider.userId !== auth.userId) {
    throw new HttpError(403, 'FORBIDDEN', 'Riders may only update their own location')
  }

  const now = new Date()
  const lastSeenAtMs = assertFreshTimestamp(input.timestamp, now.getTime())
  const remainingTtlSeconds = Math.max(
    1,
    Math.ceil((lastSeenAtMs + RIDER_LOCATION_MAX_AGE_MS - now.getTime()) / 1000),
  )

  try {
    const client = await getRedisClient()
    await client
      .multi()
      .geoAdd(RIDER_LOCATIONS_KEY, {
        longitude: input.longitude,
        latitude: input.latitude,
        member: String(riderId),
      })
      .set(getLastSeenKey(riderId), String(lastSeenAtMs), { EX: remainingTtlSeconds })
      .exec()
  } catch (error) {
    logger.error('Failed to update rider location in Redis', {
      riderId,
      errorType: getErrorType(error),
    })
    throw new HttpError(503, 'LOCATION_STORE_UNAVAILABLE', 'Rider location service is temporarily unavailable')
  }

  if (!rider.isAvailable) {
    await prisma.rider.updateMany({
      where: { id: riderId, isAvailable: false },
      data: { isAvailable: true },
    })
  }

  return {
    riderId,
    latitude: input.latitude,
    longitude: input.longitude,
    lastSeenAt: new Date(lastSeenAtMs).toISOString(),
  }
}

export async function findNearbyRiders(
  input: NearbyRiderSearchInput,
): Promise<NearbyRider[]> {
  const parsed = nearbyRiderSearchSchema.safeParse(input)
  if (!parsed.success) {
    throw new HttpError(400, 'INVALID_NEARBY_SEARCH', 'Nearby rider search parameters are invalid', parsed.error.issues)
  }

  const { latitude, longitude, radiusKm, limit } = parsed.data

  try {
    const client = await getRedisClient()
    const matches = await client.geoSearchWith(
      RIDER_LOCATIONS_KEY,
      { longitude, latitude },
      { radius: radiusKm, unit: 'km' },
      ['WITHDIST', 'WITHCOORD'],
      { SORT: 'ASC' },
    )
    if (matches.length === 0) {
      return []
    }

    const lastSeenValues = await client.mGet(matches.map(({ member }) => getLastSeenKey(Number(member))))
    const nowMs = Date.now()
    const freshRiders: NearbyRider[] = []

    matches.forEach((match, index) => {
      const riderId = Number(match.member)
      const lastSeenValue = lastSeenValues[index]
      const lastSeenMs = lastSeenValue === null ? Number.NaN : Number(lastSeenValue)
      const coordinates = match.coordinates
      const distanceKm = Number(match.distance)

      if (
        !Number.isSafeInteger(riderId)
        || riderId <= 0
        || !Number.isFinite(lastSeenMs)
        || nowMs - lastSeenMs < 0
        || nowMs - lastSeenMs >= RIDER_LOCATION_MAX_AGE_MS
        || !coordinates
        || !Number.isFinite(Number(coordinates.latitude))
        || !Number.isFinite(Number(coordinates.longitude))
        || !Number.isFinite(distanceKm)
      ) {
        return
      }

      freshRiders.push({
        riderId,
        latitude: Number(coordinates.latitude),
        longitude: Number(coordinates.longitude),
        distanceKm,
        lastSeenAt: new Date(lastSeenMs).toISOString(),
      })
    })

    return freshRiders.slice(0, limit)
  } catch (error) {
    logger.error('Failed to search nearby riders in Redis', { errorType: getErrorType(error) })
    throw new HttpError(503, 'LOCATION_STORE_UNAVAILABLE', 'Rider location service is temporarily unavailable')
  }
}

export async function getRiderCurrentLocation(riderId: number): Promise<CurrentRiderLocation | null> {
  try {
    const client = await getRedisClient()
    const [coordinates, lastSeenValue] = await Promise.all([
      client.geoPos(RIDER_LOCATIONS_KEY, String(riderId)).then(([position]) => position),
      client.get(getLastSeenKey(riderId)),
    ])
    const lastSeenAtMs = lastSeenValue === null ? Number.NaN : Number(lastSeenValue)
    const nowMs = Date.now()
    const latitude = coordinates ? Number(coordinates.latitude) : Number.NaN
    const longitude = coordinates ? Number(coordinates.longitude) : Number.NaN

    if (
      !coordinates
      || !Number.isFinite(lastSeenAtMs)
      || !Number.isFinite(latitude)
      || !Number.isFinite(longitude)
      || nowMs - lastSeenAtMs < 0
      || nowMs - lastSeenAtMs >= RIDER_LOCATION_MAX_AGE_MS
    ) {
      return null
    }

    return {
      latitude,
      longitude,
      lastSeenAt: new Date(lastSeenAtMs).toISOString(),
    }
  } catch (error) {
    logger.error('Failed to read rider location from Redis', {
      riderId,
      errorType: getErrorType(error),
    })
    throw new HttpError(503, 'LOCATION_STORE_UNAVAILABLE', 'Rider location service is temporarily unavailable')
  }
}
