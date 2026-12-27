import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applySimulationCleanup,
  getSimulationCleanupPlan,
} from './cleanup.service.js'

const mocks = vi.hoisted(() => {
  const model = () => ({ count: vi.fn(), deleteMany: vi.fn() })
  return {
    users: { findMany: vi.fn() },
    menuItems: { findMany: vi.fn(), ...model() },
    orders: { findMany: vi.fn(), ...model() },
    customers: model(),
    restaurants: model(),
    riders: model(),
    orderItems: model(),
    orderStatusHistory: model(),
    payments: model(),
    webhookEvents: model(),
    dispatchOffers: model(),
    outboxEvents: model(),
    idempotencyRecords: model(),
    rawQuery: vi.fn(),
    transaction: vi.fn(),
    redisQuit: vi.fn(),
    queueGetJobCounts: vi.fn(),
    queueObliterate: vi.fn(),
    queueClose: vi.fn(),
    removeLocations: vi.fn(),
  }
})

vi.mock('../config/db.js', () => ({
  prisma: {
    user: mocks.users,
    menuItem: mocks.menuItems,
    order: mocks.orders,
    customer: mocks.customers,
    restaurant: mocks.restaurants,
    rider: mocks.riders,
    orderItem: mocks.orderItems,
    orderStatusHistory: mocks.orderStatusHistory,
    payment: mocks.payments,
    webhookEvent: mocks.webhookEvents,
    dispatchOffer: mocks.dispatchOffers,
    outboxEvent: mocks.outboxEvents,
    idempotencyRecord: mocks.idempotencyRecords,
    $queryRaw: mocks.rawQuery,
    $transaction: mocks.transaction,
  },
}))

vi.mock('../riders/rider-location.service.js', () => ({
  removeRiderLocations: mocks.removeLocations,
}))

vi.mock('ioredis', () => ({
  default: class MockRedis {
    quit = mocks.redisQuit
  },
}))

vi.mock('bullmq', () => ({
  Queue: class MockQueue {
    getJobCounts = mocks.queueGetJobCounts
    obliterate = mocks.queueObliterate
    close = mocks.queueClose
  },
}))

const runId = '4ec44c88-0556-455d-b710-8f04b937228b'
const tx = {
  outboxEvent: { deleteMany: vi.fn() },
  webhookEvent: { deleteMany: vi.fn() },
  orderStatusHistory: { deleteMany: vi.fn() },
  dispatchOffer: { deleteMany: vi.fn() },
  payment: { deleteMany: vi.fn() },
  orderItem: { deleteMany: vi.fn() },
  idempotencyRecord: { deleteMany: vi.fn() },
  order: { deleteMany: vi.fn() },
  menuItem: { deleteMany: vi.fn() },
  rider: { deleteMany: vi.fn() },
  restaurant: { deleteMany: vi.fn() },
  customer: { deleteMany: vi.fn() },
  user: { deleteMany: vi.fn() },
}

beforeEach(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'simulation-cleanup-test-secret-with-32-chars'
  process.env.PAYMENT_WEBHOOK_SECRET = 'cleanup-test-secret'
  process.env.SIMULATION_RUN_ID = runId
  process.env.REDIS_URL = 'redis://localhost:6379/1'

  mocks.users.findMany.mockReset().mockResolvedValue([{
    id: 1,
    customer: { id: 11 },
    restaurant: null,
    rider: { id: 12 },
  }])
  mocks.menuItems.findMany.mockReset().mockResolvedValue([{ id: 21 }])
  mocks.orders.findMany.mockReset().mockResolvedValue([{ id: 31 }])
  for (const model of [
    mocks.orderItems,
    mocks.orderStatusHistory,
    mocks.payments,
    mocks.webhookEvents,
    mocks.dispatchOffers,
    mocks.outboxEvents,
    mocks.idempotencyRecords,
  ]) {
    model.count.mockReset().mockResolvedValue(1)
  }
  mocks.rawQuery.mockReset().mockResolvedValue([{
    customerOrders: 0,
    restaurantOrders: 0,
    riderOrders: 0,
    menuItemOrderItems: 0,
  }])
  mocks.transaction.mockReset().mockImplementation(async (callback: (transaction: typeof tx) => unknown) =>
    callback(tx))
  for (const model of Object.values(tx)) {
    model.deleteMany.mockReset().mockResolvedValue({ count: 1 })
  }
  mocks.redisQuit.mockReset().mockResolvedValue('OK')
  mocks.queueGetJobCounts.mockReset().mockResolvedValue({ active: 0 })
  mocks.queueObliterate.mockReset().mockResolvedValue(undefined)
  mocks.queueClose.mockReset().mockResolvedValue(undefined)
  mocks.removeLocations.mockReset().mockResolvedValue(undefined)
})

describe('simulation cleanup', () => {
  it('dry-run only counts run-owned records and performs no mutation', async () => {
    const plan = await getSimulationCleanupPlan(runId)

    expect(plan.records).toMatchObject({
      users: 1,
      customers: 1,
      riders: 1,
      menuItems: 1,
      orders: 1,
    })
    expect(mocks.users.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { simulationRunId: runId },
    }))
    expect(mocks.menuItems.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { simulationRunId: runId },
    }))
    expect(mocks.orders.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { simulationRunId: runId },
    }))
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.queueObliterate).not.toHaveBeenCalled()
    expect(mocks.removeLocations).not.toHaveBeenCalled()
  })

  it('requires Redis DB 1 and refuses cleanup when non-run data references run records', async () => {
    mocks.rawQuery.mockResolvedValue([{
      customerOrders: 1,
      restaurantOrders: 0,
      riderOrders: 0,
      menuItemOrderItems: 0,
    }])

    await expect(applySimulationCleanup(runId)).rejects.toThrow(
      'Cleanup refused: simulation records are referenced by non-simulation data',
    )

    expect(mocks.queueObliterate).not.toHaveBeenCalled()
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.removeLocations).not.toHaveBeenCalled()

    process.env.REDIS_URL = 'redis://localhost:6379'
    await expect(applySimulationCleanup(runId)).rejects.toThrow(
      'Simulation mode requires Redis database 1',
    )
  })

  it('applies cleanup only to the selected run and its dependent rows', async () => {
    const plan = await applySimulationCleanup(runId)

    expect(plan.simulationRunId).toBe(runId)
    expect(mocks.queueObliterate).toHaveBeenCalledWith({ force: false })
    expect(mocks.removeLocations).toHaveBeenCalledWith([12])
    expect(tx.outboxEvent.deleteMany).toHaveBeenCalledWith({ where: { simulationRunId: runId } })
    expect(tx.webhookEvent.deleteMany).toHaveBeenCalledWith({ where: { simulationRunId: runId } })
    expect(tx.order.deleteMany).toHaveBeenCalledWith({ where: { simulationRunId: runId } })
    expect(tx.menuItem.deleteMany).toHaveBeenCalledWith({ where: { simulationRunId: runId } })
    expect(tx.user.deleteMany).toHaveBeenCalledWith({ where: { simulationRunId: runId } })
    expect(tx.orderItem.deleteMany).toHaveBeenCalledWith({
      where: { order: { is: { simulationRunId: runId } } },
    })
    expect(tx.customer.deleteMany).toHaveBeenCalledWith({
      where: { user: { simulationRunId: runId } },
    })
    expect(tx.rider.deleteMany).toHaveBeenCalledWith({
      where: { user: { simulationRunId: runId } },
    })
  })

  it('refuses database cleanup if the run queue still has active jobs', async () => {
    mocks.queueGetJobCounts.mockResolvedValue({ active: 1 })

    await expect(applySimulationCleanup(runId)).rejects.toThrow(
      'Cleanup refused: stop the simulation worker before applying cleanup',
    )

    expect(mocks.queueObliterate).not.toHaveBeenCalled()
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.removeLocations).not.toHaveBeenCalled()
  })
})
