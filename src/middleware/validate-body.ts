import type { RequestHandler } from 'express'
import type { ZodType } from 'zod'
import { HttpError } from '../lib/http-error.js'

export function validateBody<TSchema extends ZodType>(schema: TSchema): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body)

    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      }))
      next(new HttpError(400, 'VALIDATION_ERROR', 'Request body validation failed', details))
      return
    }

    req.body = result.data
    next()
  }
}
