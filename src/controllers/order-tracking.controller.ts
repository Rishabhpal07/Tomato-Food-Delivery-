import { randomUUID } from 'node:crypto'
import type { RequestHandler, Response } from 'express'
import { HttpError } from '../lib/http-error.js'
import { logger } from '../lib/logger.js'
import {
  getOrderTrackingSnapshot,
  subscribeToOrderTracking,
  type TrackingEvent,
} from '../tracking/order-tracking.service.js'

type StreamEvent = {
  id: string
  type: TrackingEvent['type'] | 'snapshot'
  data: Record<string, unknown>
}

function writeEvent(res: Response, event: StreamEvent): void {
  if (res.writableEnded || res.destroyed) {
    return
  }
  res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`)
}

export const trackOrderController: RequestHandler<Record<string, string>> = async (req, res) => {
  const auth = res.locals.auth
  if (!auth) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required')
  }

  const orderId = Number(req.params.id)
  await getOrderTrackingSnapshot(orderId, auth)

  const pendingEvents: TrackingEvent[] = []
  let streaming = false
  let disconnected = false
  let heartbeat: NodeJS.Timeout | undefined

  const unsubscribe = await subscribeToOrderTracking(orderId, (event) => {
    if (disconnected) {
      return
    }
    if (!streaming) {
      pendingEvents.push(event)
      return
    }
    writeEvent(res, event)
  })

  const cleanup = () => {
    disconnected = true
    if (heartbeat) {
      clearInterval(heartbeat)
    }
    void unsubscribe().catch((error: unknown) => {
      logger.error('Failed to unsubscribe from order tracking channel', {
        orderId,
        errorType: error instanceof Error ? error.name : 'UnknownError',
      })
    })
  }
  res.once('close', cleanup)

  try {
    const snapshot = await getOrderTrackingSnapshot(orderId, auth)
    if (disconnected) {
      await unsubscribe()
      return
    }

    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders()
    res.write('retry: 3000\n\n')
    writeEvent(res, { id: randomUUID(), type: 'snapshot', data: snapshot })
    streaming = true
    pendingEvents.splice(0).forEach((event) => writeEvent(res, event))

    heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keep-alive\n\n')
      }
    }, 15_000)
    heartbeat.unref()
  } catch (error) {
    res.off('close', cleanup)
    await unsubscribe()
    throw error
  }
}
