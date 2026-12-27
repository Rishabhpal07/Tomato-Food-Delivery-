import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const childProcessMock = vi.hoisted(() => ({ spawn: vi.fn() }))

vi.mock('node:child_process', () => ({ spawn: childProcessMock.spawn }))

class FakeChild extends EventEmitter {
  readonly kill = vi.fn((_signal: NodeJS.Signals) => true)

  constructor(readonly pid: number) {
    super()
  }
}

beforeEach(() => {
  vi.resetModules()
  childProcessMock.spawn.mockReset()
})

describe('combined process orchestrator', () => {
  it('starts only one API and worker and exits non-zero if either exits unexpectedly', async () => {
    const api = new FakeChild(101)
    const worker = new FakeChild(102)
    childProcessMock.spawn
      .mockReturnValueOnce(api as unknown as ChildProcess)
      .mockReturnValueOnce(worker as unknown as ChildProcess)

    const { startServices } = await import('./start.js')
    const exitPromise = startServices()

    expect(childProcessMock.spawn).toHaveBeenCalledTimes(2)
    expect(childProcessMock.spawn.mock.calls.map(([command, args]) => [command, args])).toEqual([
      [process.execPath, [expect.stringMatching(/index\.js$/)]],
      [process.execPath, [expect.stringMatching(/worker\.js$/)]],
    ])
    expect(startServices()).toBe(exitPromise)
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(2)

    api.emit('exit', 1, null)
    expect(worker.kill).toHaveBeenCalledWith('SIGTERM')
    api.emit('close', 1, null)
    worker.emit('close', null, 'SIGTERM')

    await expect(exitPromise).resolves.toBe(1)
  })

  it.each(['SIGTERM', 'SIGINT'] as const)(
    'gracefully forwards %s to both children',
    async (signal) => {
      const api = new FakeChild(201)
      const worker = new FakeChild(202)
      childProcessMock.spawn
        .mockReturnValueOnce(api as unknown as ChildProcess)
        .mockReturnValueOnce(worker as unknown as ChildProcess)

      const previousListeners = new Set(process.listeners(signal))
      const { startServices } = await import('./start.js')
      const exitPromise = startServices()
      const handler = process.listeners(signal).find((listener) => !previousListeners.has(listener))

      expect(handler).toBeDefined()
      handler?.call(process, signal)

      expect(api.kill).toHaveBeenCalledWith(signal)
      expect(worker.kill).toHaveBeenCalledWith(signal)
      api.emit('close', null, signal)
      worker.emit('close', null, signal)

      await expect(exitPromise).resolves.toBe(0)
    },
  )
})
