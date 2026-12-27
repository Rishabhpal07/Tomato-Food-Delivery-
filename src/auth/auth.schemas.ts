import { z } from 'zod'

const emailSchema = z.string().trim().email().transform((email) => email.toLowerCase())
const passwordSchema = z
  .string()
  .min(7)
  .max(72)
  .refine((password) => Buffer.byteLength(password, 'utf8') <= 72, {
    message: 'Password must be 72 bytes or fewer',
  })

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().trim().min(1).max(100).optional(),
}).strict()

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(72).refine((password) => Buffer.byteLength(password, 'utf8') <= 72, {
    message: 'Password must be 72 bytes or fewer',
  }),
}).strict()

export type RegisterInput = z.infer<typeof registerSchema>
export type LoginInput = z.infer<typeof loginSchema>
