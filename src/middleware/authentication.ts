import type { RequestHandler } from 'express'
import { verifyAccessToken, type AuthContext } from '../auth/auth.service.js'
import { HttpError } from '../lib/http-error.js'

declare global {
  namespace Express {
    interface Locals {
      auth?: AuthContext
    }
  }
}

export const authenticate: RequestHandler = async (req, res, next) => {
  const authorization = req.get('authorization')
  const match = authorization?.match(/^Bearer\s+(\S+)$/i)

  if (!match) {
    next(new HttpError(401, 'AUTHENTICATION_REQUIRED', 'A bearer access token is required'))
    return
  }

  res.locals.auth = await verifyAccessToken(match[1])
  next()
}
