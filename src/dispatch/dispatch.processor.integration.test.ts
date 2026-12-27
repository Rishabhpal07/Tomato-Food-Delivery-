import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpError } from '../lib/http-error.js'
import { processDispatchJob } from './dispatch.processor.js'

const processorMock = vi.hoisted(() => ({
  addJob: vi.fn(),
  dispatchOrder: vi.fn(),
  expireDispatchOffer: vi.fn(),
}))

vi.mock('./dispatch.queue.js', () => ({
  DISPATCH_ORDER_JOB: 'dispatch-order',
  EXPIRE_OFFER_JOB: 'expire-offer',
  dispatchQueue: { add: processorMock.addJob },
}))

vi.mock('./dispatch.service.js', () => ({
  dispatchOrder: processorMock.dispatchOrder,
  expireDispatchOffer: processorMock.expireDispatchOffer,
}))

beforeEach(() => {
  delete process.env.SIMULATION_RUN_ID
  process.env.REDIS_URL = 'redis://localhost:6379'
  processorMock.addJob.mockReset()
  processorMock.addJob.mockResolvedValue({})
  processorMock.dispatchOrder.mockReset()
  processorMock.expireDispatchOffer.mockReset()
})

describe('dispatch queue processor', () => {
  it('retries orders with no eligible riders using capped exponential backoff', async () => {
    processorMock.dispatchOrder.mockResolvedValue('no-eligible-rider')

    await processDispatchJob({
      name: 'dispatch-order',
      data: { orderId: 55, sourceKey: 'outbox-12', retryAttempt: 0, simulationRunId: null },
    })

    expect(processorMock.addJob).toHaveBeenCalledWith(
      'dispatch-order',
      { orderId: 55, sourceKey: 'outbox-12', retryAttempt: 1, simulationRunId: null },
      { jobId: 'dispatch-retry-outbox-12-1', delay: 5000 },
    )
  })

  it('reschedules an expiry job if the database clock says it is not due yet', async () => {
    processorMock.expireDispatchOffer.mockResolvedValue({ state: 'not-due', delayMs: 250 })

    await processDispatchJob({
      name: 'expire-offer',
      data: { offerId: 501, retryAttempt: 0, simulationRunId: null },
    })

    expect(processorMock.addJob).toHaveBeenCalledWith(
      'expire-offer',
      { offerId: 501, retryAttempt: 1, simulationRunId: null },
      { jobId: 'offer-expiry-501-1', delay: 250 },
    )
  })

  it('retries dispatch if Redis location selection is unavailable', async () => {
    processorMock.dispatchOrder.mockRejectedValue(
      new HttpError(503, 'LOCATION_STORE_UNAVAILABLE', 'Location service is unavailable'),
    )

    await processDispatchJob({
      name: 'dispatch-order',
      data: { orderId: 55, sourceKey: 'outbox-12', retryAttempt: 1, simulationRunId: null },
    })

    expect(processorMock.addJob).toHaveBeenCalledWith(
      'dispatch-order',
      { orderId: 55, sourceKey: 'outbox-12', retryAttempt: 2, simulationRunId: null },
      { jobId: 'dispatch-retry-outbox-12-2', delay: 10000 },
    )
  })

  it('rejects a simulation job when it does not belong to this worker run', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    process.env.SIMULATION_RUN_ID = runId
    process.env.REDIS_URL = 'redis://localhost:6379/1'

    await expect(processDispatchJob({
      name: 'dispatch-order',
      data: {
        orderId: 55,
        sourceKey: 'outbox-12',
        retryAttempt: 0,
        simulationRunId: null,
      },
    })).rejects.toThrow('Dispatch job simulation run does not match this worker')
    expect(processorMock.dispatchOrder).not.toHaveBeenCalled()
  })

  it('passes a matching run ID to the dispatch service', async () => {
    const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
    process.env.SIMULATION_RUN_ID = runId
    process.env.REDIS_URL = 'redis://localhost:6379/1'
    processorMock.dispatchOrder.mockResolvedValue('offered')

    await processDispatchJob({
      name: 'dispatch-order',
      data: { orderId: 55, sourceKey: 'outbox-12', retryAttempt: 0, simulationRunId: runId },
    })

    expect(processorMock.dispatchOrder).toHaveBeenCalledWith(55, runId)
  })
})
