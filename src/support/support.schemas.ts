import { z } from 'zod'

export const askSupportSchema = z.object({
  orderId: z.number().int().positive(),
  question: z.string().trim().min(1).max(1000),
}).strict()

export type AskSupportInput = z.infer<typeof askSupportSchema>
