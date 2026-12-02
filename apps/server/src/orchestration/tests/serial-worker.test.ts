import { describe, expect, it } from 'vitest'
import { KeyedSerialWorker, SerialWorker } from '../../utils/serial-worker'

describe('SerialWorker', () => {
  it('runs tasks one at a time in enqueue order', async () => {
    const log: string[] = []
    const worker = new SerialWorker<number>(async (task) => {
      log.push(`start:${task}`)
      await Promise.resolve()
      log.push(`end:${task}`)
    })

    await Promise.all([worker.enqueue(1), worker.enqueue(2), worker.enqueue(3)])

    expect(log).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3'])
  })

  it('drain settles work enqueued while an earlier task is running', async () => {
    const handled: number[] = []
    let worker: SerialWorker<number>
    worker = new SerialWorker(async (task) => {
      handled.push(task)
      if (task !== 1) return

      void worker.enqueue(2)
    })

    void worker.enqueue(1)
    await worker.drain()

    expect(handled).toEqual([1, 2])
  })

  it('keeps follow-up work serial when a completed task enqueues it', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const log: string[] = []
    const worker = new SerialWorker<number>(async (task) => {
      log.push(`start:${task}`)
      if (task === 2) {
        started.resolve()
        await release.promise
      }
      log.push(`end:${task}`)
    })

    const second = worker.enqueue(1).then(() => worker.enqueue(2))
    await started.promise
    const third = worker.enqueue(3)
    release.resolve()
    await Promise.all([second, third])

    expect(log).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3'])
  })

  it('drain settles work enqueued after drain was called', async () => {
    const handled: number[] = []
    const worker = new SerialWorker<number>(async (task) => {
      await Promise.resolve()
      handled.push(task)
    })

    const drained = worker.drain()
    void worker.enqueue(1)
    await drained

    expect(handled).toEqual([1])
  })

  it('keeps running after a handler throws', async () => {
    const handled: number[] = []
    const worker = new SerialWorker<number>(async (task) => {
      if (task === 1) throw new Error('failed')

      handled.push(task)
    })

    await expect(worker.enqueue(1)).rejects.toThrow('failed')
    await worker.enqueue(2)
    await worker.drain()

    expect(handled).toEqual([2])
  })

  it('isIdle is false while a task is in flight and true after drain', async () => {
    const gate = Promise.withResolvers<void>()
    const worker = new SerialWorker<void>(async () => {
      await gate.promise
    })

    void worker.enqueue()
    expect(worker.isIdle()).toBe(false)

    gate.resolve()
    await worker.drain()

    expect(worker.isIdle()).toBe(true)
  })
})

describe('KeyedSerialWorker', () => {
  it('runs distinct keys concurrently while preserving FIFO order within each key', async () => {
    const workers = new KeyedSerialWorker<string>()
    const enteredA = Promise.withResolvers<void>()
    const releaseA = Promise.withResolvers<void>()
    const log: string[] = []

    const a1 = workers.enqueue('session-a', async () => {
      log.push('a1:start')
      enteredA.resolve()
      await releaseA.promise
      log.push('a1:end')
    })
    const a2 = workers.enqueue('session-a', () => {
      log.push('a2')
    })

    await enteredA.promise
    await workers.enqueue('session-b', () => {
      log.push('b1')
    })
    expect(log).toEqual(['a1:start', 'b1'])
    expect(workers.hasWorker('session-b')).toBe(false)
    expect(workers.hasWorker('session-a')).toBe(true)

    releaseA.resolve()
    await Promise.all([a1, a2])

    expect(log).toEqual(['a1:start', 'b1', 'a1:end', 'a2'])
    expect(workers.workerCount()).toBe(0)
    expect(workers.isIdle()).toBe(true)
  })

  it('evicts idle workers on drain and drains all currently active keys', async () => {
    const workers = new KeyedSerialWorker<string>()
    const gateA = Promise.withResolvers<void>()
    const gateB = Promise.withResolvers<void>()
    const completed: string[] = []

    void workers.enqueue('session-a', async () => {
      await gateA.promise
      completed.push('a')
    })
    void workers.enqueue('session-b', async () => {
      await gateB.promise
      completed.push('b')
    })

    expect(workers.workerCount()).toBe(2)
    const drained = workers.drain()
    gateB.resolve()
    await workers.drain('session-b')
    expect(workers.hasWorker('session-b')).toBe(false)
    expect(workers.hasWorker('session-a')).toBe(true)

    gateA.resolve()
    await drained
    expect(completed).toEqual(['b', 'a'])
    expect(workers.workerCount()).toBe(0)
    expect(workers.isIdle()).toBe(true)
  })

  it('drain waits for follow-up work enqueued from an enqueue() continuation on another key', async () => {
    const workers = new KeyedSerialWorker<string>()
    const gateA = Promise.withResolvers<void>()
    const gateB = Promise.withResolvers<void>()
    const bStarted = Promise.withResolvers<void>()
    const log: string[] = []

    const taskA = workers.enqueue('session-a', async () => {
      await gateA.promise
      log.push('a')
    })
    const taskB = taskA.then(() =>
      workers.enqueue('session-b', async () => {
        bStarted.resolve()
        await gateB.promise
        log.push('b')
      }),
    )

    let drainResolved = false
    const drained = workers.drain().then(() => {
      drainResolved = true
    })

    gateA.resolve()
    await bStarted.promise
    await Promise.resolve()
    await Promise.resolve()

    expect(drainResolved).toBe(false)
    expect(workers.hasWorker('session-b')).toBe(true)

    gateB.resolve()
    await Promise.all([drained, taskB])

    expect(drainResolved).toBe(true)
    expect(log).toEqual(['a', 'b'])
    expect(workers.workerCount()).toBe(0)
    expect(workers.isIdle()).toBe(true)
  })

  it('close fences new admissions while draining already-accepted work', async () => {
    const workers = new KeyedSerialWorker<string>()
    const gateA = Promise.withResolvers<void>()
    const completed: string[] = []

    const first = workers.enqueue('session-a', async () => {
      await gateA.promise
      completed.push('a1')
    })
    const second = workers.enqueue('session-a', () => {
      completed.push('a2')
    })

    workers.close()
    expect(workers.isClosed()).toBe(true)
    await expect(workers.enqueue('session-b', () => 'late')).rejects.toThrow(/closed/i)
    expect(workers.hasWorker('session-b')).toBe(false)

    const drained = workers.drain()
    gateA.resolve()
    await Promise.all([drained, first, second])

    expect(completed).toEqual(['a1', 'a2'])
    expect(workers.workerCount()).toBe(0)
    expect(workers.isIdle()).toBe(true)
  })
})
