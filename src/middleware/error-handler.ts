import type { ErrorRequestHandler } from 'express'
import { logger } from '../lib/logger.js'
import { HttpError } from '../lib/http-error.js'

type ApiError = {
  status: number
  code: string
  message: string
  details?: unknown
}

function getApiError(error: unknown): ApiError {
  if (error instanceof Error && 'type' in error && error.type === 'entity.too.large') {
    return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds the size limit' }
  }

  if (error instanceof SyntaxError && 'status' in error && error.status === 400) {
    return { status: 400, code: 'INVALID_JSON', message: 'Request body must contain valid JSON' }
  }

  if (error instanceof HttpError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    }
  }

  return { status: 500, code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' }
}

export const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(error)
    return
  }

  const apiError = getApiError(error)

  if (apiError.status === 500) {
    logger.error('Unhandled request error', {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  res.status(apiError.status).json({
    error: {
      code: apiError.code,
      message: apiError.message,
      ...(apiError.details === undefined ? {} : { details: apiError.details }),
    },
  })
}
