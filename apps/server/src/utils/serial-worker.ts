type PendingTask<Task> = {
  reject: (error: unknown) => void
  resolve: () => void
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
export class SerialWorker<Task> {
  private active = false
  private readonly handler: (task: Task) => Promise<void>
  private readonly onIdle: (() => void) | null
  private readonly queue: Array<PendingTask<Task>> = []
  private readonly waiters: Array<() => void> = []

  constructor(handler: (task: Task) => Promise<void>, options: SerialWorkerOptions = {}) {
    this.handler = handler
    this.onIdle = options.onIdle ?? null
  }

  enqueue(task: Task) {
    const { promise, reject, resolve } = Promise.withResolvers<void>()
    this.queue.push({ reject, resolve: () => resolve(), task })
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
        const pending = this.queue.shift() as PendingTask<Task>
        await this.runPending(pending)
      }
    } finally {
      this.active = false
      this.resolveWaitersIfIdle()
      if (this.queue.length > 0) void this.run()
    }
  }

  private async runPending(pending: PendingTask<Task>) {
    let failed = false
    let failure: unknown
    try {
      await this.handler(pending.task)
    } catch (error) {
      failed = true
      failure = error
    }
    if (this.queue.length === 0) {
      this.active = false
      this.resolveWaitersIfIdle()
    }
    if (failed) pending.reject(failure)
    else pending.resolve()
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
 * as they drain, and `drain()` settles every currently active worker.
 */
export class KeyedSerialWorker<Key extends string = string> {
  private readonly workers = new Map<Key, SerialWorker<() => Promise<void>>>()

  enqueue<T>(key: Key, operation: () => Promise<T> | T): Promise<T> {
    const worker = this.workerFor(key)
    let result!: T
    let failed = false
    let failure: unknown
    return worker
      .enqueue(async () => {
        try {
          result = await operation()
        } catch (error) {
          failed = true
          failure = error
        }
      })
      .then(() => {
        if (failed) throw failure
        return result
      })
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

    let worker!: SerialWorker<() => Promise<void>>
    worker = new SerialWorker((task) => task(), {
      onIdle: () => {
        if (this.workers.get(key) === worker && worker.isIdle()) this.workers.delete(key)
      },
    })
    this.workers.set(key, worker)
    return worker
  }
}
