import type { RequestHandler } from 'express'
import type { Role } from '../generated/prisma/client.js'
import { HttpError } from '../lib/http-error.js'

export function authorizeRoles(...allowedRoles: Role[]): RequestHandler {
  return (_req, res, next) => {
    const auth = res.locals.auth

    if (!auth) {
      next(new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'))
      return
    }

    if (!allowedRoles.includes(auth.role)) {
      next(new HttpError(403, 'FORBIDDEN', 'You do not have permission to access this resource'))
      return
    }

    next()
  }
}
