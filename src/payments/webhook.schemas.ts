import { z } from 'zod'

const orderIdSchema = z
  .string()
  .regex(/^[1-9]\d*$/, 'order_id must be a positive integer string')
  .transform(Number)
  .refine(Number.isSafeInteger, 'order_id must be a safe integer')

export const paymentWebhookSchema = z
  .object({
    id: z.string().min(1).max(200),
    type: z.literal('payment.succeeded'),
    data: z
      .object({
        order_id: orderIdSchema,
        amount: z.number().finite().positive(),
      })
      .strict(),
  })
  .strict()

export type PaymentWebhookInput = z.infer<typeof paymentWebhookSchema>
