import type { RequestHandler } from 'express'
import { Role } from '../generated/prisma/client.js'
import { HttpError } from '../lib/http-error.js'
import { askSupport } from '../support/support.service.js'
import type { AskSupportInput } from '../support/support.schemas.js'

export const askSupportController: RequestHandler<
  Record<string, string>,
  unknown,
  AskSupportInput
> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }
  if (auth.role !== Role.CUSTOMER) {
    throw new HttpError(403, 'FORBIDDEN', 'Only customers may ask about their orders')
  }

  res.json(await askSupport(auth, req.body))
}
