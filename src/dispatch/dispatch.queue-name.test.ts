import { describe, expect, it } from 'vitest'
import { DISPATCH_QUEUE_NAME, getDispatchQueueName } from './dispatch.queue-name.js'

describe('dispatch queue names', () => {
  it('keeps the normal queue name stable and isolates each simulation run', () => {
    const firstRun = '4ec44c88-0556-455d-b710-8f04b937228b'
    const secondRun = 'ec6a5500-44a2-44e5-a679-d70a60677e22'

    expect(getDispatchQueueName(null)).toBe(DISPATCH_QUEUE_NAME)
    expect(getDispatchQueueName(firstRun)).toBe(`${DISPATCH_QUEUE_NAME}-simulation-${firstRun}`)
    expect(getDispatchQueueName(firstRun)).not.toBe(getDispatchQueueName(secondRun))
  })
})
