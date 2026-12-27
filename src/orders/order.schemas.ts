import { OrderStatus } from '../generated/prisma/client.js'
import { z } from 'zod'

export const createOrderSchema = z.object({
  restaurantId: z.number().int().positive(),
  items: z.array(z.object({
    menuItemId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(100),
  }).strict()).min(1).max(50),
  deliveryAddress: z.string().trim().min(1).max(500),
  deliveryLatitude: z.number().finite().min(-90).max(90),
  deliveryLongitude: z.number().finite().min(-180).max(180),
}).strict().superRefine((order, context) => {
  const menuItemIds = order.items.map((item) => item.menuItemId)
  if (new Set(menuItemIds).size !== menuItemIds.length) {
    context.addIssue({
      code: 'custom',
      path: ['items'],
      message: 'Each menu item may only appear once',
    })
  }
})

export const updateOrderStatusSchema = z.object({
  status: z.enum(OrderStatus),
  cancellationReason: z.string().trim().max(500).optional(),
}).strict()

export const orderIdSchema = z.coerce.number().int().positive()

export const idempotencyKeySchema = z.string().trim().min(1).max(200)

export type CreateOrderInput = z.infer<typeof createOrderSchema>
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>
