import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { logger } from './lib/logger.js'

const gracefulShutdownTimeoutMs = 10_000

type ManagedChild = {
  name: string
  entrypoint: string
  child?: ChildProcess
  closed: boolean
}

let startupPromise: Promise<number> | undefined

export function startServices(spawnChild: typeof spawn = spawn): Promise<number> {
  if (startupPromise) {
    return startupPromise
  }

  let resolveExitCode: (code: number) => void = () => {}
  startupPromise = new Promise<number>((resolve) => {
    resolveExitCode = resolve
  })

  const children: ManagedChild[] = [
    { name: 'API server', entrypoint: join(__dirname, 'index.js'), closed: false },
    { name: 'BullMQ worker', entrypoint: join(__dirname, 'worker.js'), closed: false },
  ]
  let stopping = false
  let exitCode: number | undefined
  let shutdownTimer: NodeJS.Timeout | undefined

  const allChildrenClosed = () => children.every((managedChild) => managedChild.closed)

  const finishIfStopped = () => {
    if (!stopping || !allChildrenClosed()) {
      return
    }

    if (shutdownTimer) {
      clearTimeout(shutdownTimer)
    }
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    resolveExitCode(exitCode ?? 0)
  }

  const signalChildren = (signal: NodeJS.Signals) => {
    for (const managedChild of children) {
      if (!managedChild.child || managedChild.closed) {
        continue
      }

      try {
        managedChild.child.kill(signal)
      } catch (error) {
        logger.error('Failed to signal child process', {
          child: managedChild.name,
          signal,
          errorType: error instanceof Error ? error.name : 'UnknownError',
        })
      }
    }
  }

  const beginShutdown = (signal: NodeJS.Signals, failed: boolean, reason: string) => {
    if (failed) {
      exitCode = 1
    }
    if (stopping) {
      return
    }

    stopping = true
    logger.info('Combined service shutdown started', { reason, signal })
    signalChildren(signal)

    if (!allChildrenClosed()) {
      shutdownTimer = setTimeout(() => {
        logger.warn('Child shutdown timed out; sending SIGKILL')
        signalChildren('SIGKILL')
      }, gracefulShutdownTimeoutMs)
      shutdownTimer.unref()
    }

    finishIfStopped()
  }

  function onSigint(): void {
    beginShutdown('SIGINT', false, 'Received SIGINT')
  }

  function onSigterm(): void {
    beginShutdown('SIGTERM', false, 'Received SIGTERM')
  }

  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)

  let spawnFailed = false
  for (const managedChild of children) {
    try {
      const child = spawnChild(process.execPath, [managedChild.entrypoint], {
        stdio: 'inherit',
        env: process.env,
      })
      managedChild.child = child

      child.once('error', (error) => {
        logger.error('Failed to start child process', {
          child: managedChild.name,
          errorType: error.name,
          error: error.message,
        })
        if (child.pid === undefined) {
          managedChild.closed = true
        }
        beginShutdown('SIGTERM', true, `${managedChild.name} failed to start`)
        finishIfStopped()
      })

      child.once('exit', (code, signal) => {
        if (stopping) {
          return
        }

        logger.error('Child process exited unexpectedly', {
          child: managedChild.name,
          code,
          signal,
        })
        beginShutdown('SIGTERM', true, `${managedChild.name} exited unexpectedly`)
      })

      child.once('close', (code, signal) => {
        if (managedChild.closed) {
          return
        }

        managedChild.closed = true
        if (!stopping) {
          logger.error('Child process closed unexpectedly', {
            child: managedChild.name,
            code,
            signal,
          })
          beginShutdown('SIGTERM', true, `${managedChild.name} exited unexpectedly`)
        } else {
          logger.info('Child process stopped', {
            child: managedChild.name,
            code,
            signal,
          })
        }
        finishIfStopped()
      })

      logger.info('Child process started', {
        child: managedChild.name,
        pid: child.pid,
      })
    } catch (error) {
      managedChild.closed = true
      spawnFailed = true
      logger.error('Failed to spawn child process', {
        child: managedChild.name,
        errorType: error instanceof Error ? error.name : 'UnknownError',
      })
    }
  }

  if (spawnFailed) {
    beginShutdown('SIGTERM', true, 'A child process could not be spawned')
  }

  return startupPromise
}

if (require.main === module) {
  void startServices()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      logger.error('Combined service process failed', {
        errorType: error instanceof Error ? error.name : 'UnknownError',
      })
      process.exitCode = 1
    })
}
