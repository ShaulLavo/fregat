import { describe, expect, it } from 'vitest'
import { createServicePort, DisposalStack, startServer } from '../app-lifecycle'
import { createInternalError } from '../observability/structured-errors'

describe('ServicePort', () => {
  it('refuses reads before connection and refuses double connection', () => {
    const port = createServicePort<{ readonly id: string }>('sample')
    expect(port.isConnected()).toBe(false)
    expect(() => port.get()).toThrow('before connection')

    port.connect({ id: 'live' })
    expect(port.isConnected()).toBe(true)
    expect(port.get()).toEqual({ id: 'live' })
    expect(() => port.connect({ id: 'second' })).toThrow('already connected')
  })
})

describe('DisposalStack', () => {
  it('returns the same promise and runs hooks once on reentrant dispose from beforeAwait and onDispose', async () => {
    const calls: string[] = []
    let reentrantFromHook: Promise<void> | null = null
    let reentrantFromObserver: Promise<void> | null = null

    const stack = new DisposalStack({
      onDispose: (name) => {
        calls.push(`observed:${name}`)
        if (name === 'sync-service') reentrantFromObserver = stack.dispose()
      },
    })

    stack.add({
      name: 'async-base',
      dispose: async () => {
        await Promise.resolve()
        calls.push('dispose:async-base')
      },
    })
    stack.add({
      name: 'sync-service',
      beforeAwait: () => {
        calls.push('beforeAwait:sync-service')
        reentrantFromHook = stack.dispose()
      },
    })

    const first = stack.dispose()
    // Synchronous teardown runs before dispose() returns, and reentrant calls share the same promise.
    expect(calls).toEqual(['beforeAwait:sync-service', 'observed:sync-service'])
    expect(reentrantFromHook).toBe(first)
    expect(reentrantFromObserver).toBe(first)

    await first
    await stack.dispose()

    expect(calls).toEqual([
      'beforeAwait:sync-service',
      'observed:sync-service',
      'dispose:async-base',
      'observed:async-base',
    ])
  })

  it('settles the shared promise and runs remaining disposers when a beforeAwait observer throws after reentering dispose', async () => {
    const calls: string[] = []
    const observerFailure = createInternalError('Observer threw during beforeAwait')
    let reentrant: Promise<void> | null = null

    const stack = new DisposalStack({
      onDispose: (name) => {
        calls.push(`observed:${name}`)
        if (name === 'sync-top') {
          reentrant = stack.dispose()
          throw observerFailure
        }
      },
      onFinally: async () => {
        calls.push('finally')
      },
    })

    stack.add({
      name: 'async-bottom',
      dispose: async () => {
        await Promise.resolve()
        calls.push('dispose:async-bottom')
      },
    })
    stack.add({
      name: 'sync-lower',
      beforeAwait: () => {
        calls.push('beforeAwait:sync-lower')
      },
    })
    stack.add({
      name: 'sync-top',
      beforeAwait: () => {
        calls.push('beforeAwait:sync-top')
      },
    })

    const first = stack.dispose()
    expect(reentrant).toBe(first)
    await expect(first).rejects.toBe(observerFailure)
    await expect(reentrant).rejects.toBe(observerFailure)

    expect(calls).toEqual([
      'beforeAwait:sync-top',
      'observed:sync-top',
      'beforeAwait:sync-lower',
      'observed:sync-lower',
      'dispose:async-bottom',
      'observed:async-bottom',
      'finally',
    ])
  })
})

describe('startServer', () => {
  it('disposes the server and stops any listener when listener binding fails', async () => {
    const events: string[] = []
    const failure = createInternalError('Port already in use')
    const handle = {
      ready: Promise.resolve(),
      dispose: async () => {
        events.push('dispose')
      },
    }

    await expect(
      startServer(
        handle,
        async () => {
          events.push('listen')
          throw failure
        },
        async () => {
          events.push('stopListener')
        },
      ),
    ).rejects.toBe(failure)

    expect(events).toEqual(['listen', 'dispose', 'stopListener'])
  })

  it('disposes the server and stops the listener when async readiness rejects', async () => {
    const events: string[] = []
    const failure = createInternalError('Bootstrap failed')
    const ready = Promise.reject(failure)
    ready.catch(() => {})
    const handle = {
      ready,
      dispose: async () => {
        events.push('dispose')
      },
    }

    await expect(
      startServer(
        handle,
        async () => {
          events.push('listen')
        },
        async () => {
          events.push('stopListener')
        },
      ),
    ).rejects.toBe(failure)

    expect(events).toEqual(['listen', 'dispose', 'stopListener'])
  })

  it('preserves the original startup error when stopListener throws synchronously during rollback', async () => {
    const events: string[] = []
    const startupFailure = createInternalError('Original bind failure')
    const cleanupFailure = createInternalError('Synchronous stopListener failure')
    const handle = {
      ready: Promise.resolve(),
      dispose: async () => {
        events.push('dispose')
      },
    }

    await expect(
      startServer(
        handle,
        () => {
          events.push('listen')
          throw startupFailure
        },
        () => {
          events.push('stopListener')
          throw cleanupFailure
        },
      ),
    ).rejects.toBe(startupFailure)

    expect(events).toEqual(['listen', 'dispose', 'stopListener'])
  })
})
