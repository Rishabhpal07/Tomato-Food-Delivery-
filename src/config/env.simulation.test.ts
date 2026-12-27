import { describe, expect, it } from 'vitest'
import { getConfig } from './env.js'

const validEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://localhost/tomato-test',
  JWT_SECRET: 'simulation-test-secret-with-at-least-32-characters',
  PAYMENT_WEBHOOK_SECRET: 'simulation-test-webhook-secret',
  REDIS_URL: 'redis://localhost:6379',
}

describe('simulation environment configuration', () => {
  it('leaves normal application Redis configuration unchanged without a run ID', () => {
    expect(getConfig(validEnv)).toMatchObject({
      simulationRunId: null,
      redisUrl: 'redis://localhost:6379',
    })
  })

  it('accepts a UUID run ID only when Redis DB 1 is selected', () => {
    const simulationEnv = {
      ...validEnv,
      SIMULATION_RUN_ID: '4ec44c88-0556-455d-b710-8f04b937228b',
      REDIS_URL: 'redis://localhost:6379/1',
    }

    expect(getConfig(simulationEnv).simulationRunId).toBe(simulationEnv.SIMULATION_RUN_ID)
    expect(() => getConfig({
      ...simulationEnv,
      REDIS_URL: 'redis://localhost:6379',
    })).toThrow('Simulation mode requires Redis database 1')
  })

  it('rejects a non-UUID simulation run ID', () => {
    expect(() => getConfig({
      ...validEnv,
      SIMULATION_RUN_ID: 'benchmark',
      REDIS_URL: 'redis://localhost:6379/1',
    })).toThrow('Invalid environment configuration')
  })
})
