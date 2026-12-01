import { createInternalError } from '../observability/structured-errors'

type PendingTask<Task, Result> = {
  reject: (error: unknown) => void
  resolve: (value: Result) => void
  task: Task
}

type SerialWorkerOptions = {
  onIdle?: () => void
}

/**
 * One task at a time, in enqueue order, with a drain that re-reads the queue
 * instead of capturing its tail — the property five hand-rolled queues each
 * spelled differently, and one of them (ingestion) got wrong.
 *
 * `enqueue` rejects when the handler throws. Ignoring the returned promise is
 * only safe for handlers that catch everything themselves; every caller in this
 * repo either awaits it or passes a total handler.
 */
export class SerialWorker<Task, Result = void> {
  private active = false
  private readonly handler: (task: Task) => Promise<Result>
  private readonly onIdle: (() => void) | null
  private readonly queue: Array<PendingTask<Task, Result>> = []
  private readonly waiters: Array<() => void> = []

  constructor(handler: (task: Task) => Promise<Result>, options: SerialWorkerOptions = {}) {
    this.handler = handler
    this.onIdle = options.onIdle ?? null
  }

  enqueue(task: Task): Promise<Result> {
    const { promise, reject, resolve } = Promise.withResolvers<Result>()
    this.queue.push({ reject, resolve, task })
    void this.run()

    return promise
  }

  isIdle() {
    return !this.active && this.queue.length === 0
  }

  /**
   * Resolves without rejecting once work enqueued through the current
   * synchronous turn is complete and the worker is idle.
   */
  drain() {
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve)
      void Promise.resolve().then(() => this.resolveWaitersIfIdle())
    })
  }

  private async run() {
    if (this.active) return

    this.active = true
    try {
      while (this.queue.length > 0) {
        const pending = this.queue.shift() as PendingTask<Task, Result>
        await this.runPending(pending)
      }
    } finally {
      this.active = false
      if (this.queue.length === 0) {
        this.onIdle?.()
        // Wait one microtask so enqueue() continuations can queue follow-up work before drain resolves.
        void Promise.resolve().then(() => this.resolveWaitersIfIdle())
      } else {
        void this.run()
      }
    }
  }

  private async runPending(pending: PendingTask<Task, Result>) {
    let failed = false
    let failure: unknown
    let value!: Result
    try {
      value = await this.handler(pending.task)
    } catch (error) {
      failed = true
      failure = error
    }
    const becameIdle = this.queue.length === 0
    if (becameIdle) {
      this.active = false
      this.onIdle?.()
    }
    if (failed) pending.reject(failure)
    else pending.resolve(value)
    if (becameIdle) {
      void Promise.resolve().then(() => this.resolveWaitersIfIdle())
    }
    if (!this.active && this.queue.length > 0) this.active = true
  }

  private resolveWaitersIfIdle() {
    if (!this.isIdle()) return

    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) {
      waiter()
    }
    if (this.isIdle()) this.onIdle?.()
  }
}

/**
 * One `SerialWorker` per active key (such as `sessionId`). Unrelated keys run
 * concurrently, each key stays strictly FIFO, idle workers are evicted as soon
 * as they drain, and `drain()` settles every active or continuation-enqueued worker.
 */
export class KeyedSerialWorker<Key extends string = string> {
  private closed = false
  private readonly workers = new Map<Key, SerialWorker<() => Promise<unknown>, unknown>>()

  close() {
    this.closed = true
  }

  isClosed() {
    return this.closed
  }

  enqueue<T>(key: Key, operation: () => Promise<T> | T): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        createInternalError(`Serial worker is closed and cannot accept work for key ${key}.`),
      )
    }
    const worker = this.workerFor(key)
    return worker.enqueue(async () => await operation()) as Promise<T>
  }

  isIdle(key?: Key) {
    if (key !== undefined) {
      const worker = this.workers.get(key)
      return !worker || worker.isIdle()
    }
    for (const worker of this.workers.values()) {
      if (!worker.isIdle()) return false
    }
    return true
  }

  hasWorker(key: Key) {
    return this.workers.has(key)
  }

  workerCount() {
    return this.workers.size
  }

  async drain(key?: Key) {
    await Promise.resolve()
    if (key !== undefined) {
      await this.drainKey(key)
      return
    }
    for (;;) {
      const draining: Array<Promise<void>> = []
      for (const worker of this.workers.values()) {
        if (!worker.isIdle()) draining.push(worker.drain())
      }
      if (draining.length === 0) return
      await Promise.all(draining)
    }
  }

  private async drainKey(key: Key) {
    for (;;) {
      const worker = this.workers.get(key)
      if (!worker || worker.isIdle()) return
      await worker.drain()
    }
  }

  private workerFor(key: Key) {
    const existing = this.workers.get(key)
    if (existing) return existing

    let worker!: SerialWorker<() => Promise<unknown>, unknown>
    worker = new SerialWorker((task) => task(), {
      onIdle: () => {
        if (this.workers.get(key) === worker && worker.isIdle()) this.workers.delete(key)
      },
    })
    this.workers.set(key, worker)
    return worker
  }
}
