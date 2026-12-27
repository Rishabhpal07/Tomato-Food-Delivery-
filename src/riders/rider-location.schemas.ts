import { z } from 'zod'

export const riderIdSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .refine(Number.isSafeInteger)

export const riderLocationSchema = z
  .object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    timestamp: z.string().datetime({ offset: true }),
  })
  .strict()

export const nearbyRiderSearchSchema = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  radiusKm: z.number().finite().positive().max(100),
  limit: z.number().int().positive().max(1000).default(100),
})

export type RiderLocationInput = z.infer<typeof riderLocationSchema>
export type NearbyRiderSearchInput = z.input<typeof nearbyRiderSearchSchema>
