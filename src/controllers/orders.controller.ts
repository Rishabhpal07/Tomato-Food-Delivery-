import type { RequestHandler } from 'express'
import { Role } from '../generated/prisma/client.js'
import { createOrder, getOrder, updateOrderStatus } from '../orders/order.service.js'
import type { CreateOrderInput, UpdateOrderStatusInput } from '../orders/order.schemas.js'
import { HttpError } from '../lib/http-error.js'

export const createOrderController: RequestHandler<
  Record<string, string>,
  unknown,
  CreateOrderInput
> = async (req, res, next) => {
  const auth = res.locals.auth
  const idempotencyKey = res.locals.idempotencyKey

  if (!auth || auth.role !== Role.CUSTOMER || !idempotencyKey) {
    next(new HttpError(401, 'AUTHENTICATION_REQUIRED', 'A customer account and Idempotency-Key are required'))
    return
  }

  const result = await createOrder(auth.userId, idempotencyKey, req.body)
  res.status(result.statusCode).json(result.body)
}

export const updateOrderStatusController: RequestHandler<
  Record<string, string>,
  unknown,
  UpdateOrderStatusInput
> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }

  const order = await updateOrderStatus(
    Number(req.params.id),
    auth,
    req.body.status,
    req.body.cancellationReason,
  )
  res.json(order)
}

export const getOrderController: RequestHandler<Record<string, string>> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }

  res.json(await getOrder(Number(req.params.id), auth))
}
