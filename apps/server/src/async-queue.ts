const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined }

export const DEFAULT_ASYNC_QUEUE_CAPACITY = 2_048

export type AsyncQueueOptions<T> = {
  /** Delivered before anything pushed. */
  readonly initial?: readonly T[]
  /** Closes the queue when it aborts. */
  readonly signal?: AbortSignal
  /** Maximum buffered items before overflow closes the queue. Defaults to `DEFAULT_ASYNC_QUEUE_CAPACITY`. */
  readonly maxSize?: number
  /** Runs once when a push or unshift overflows `maxSize`, after closing and dropping buffered items. */
  readonly onOverflow?: () => void
}

/**
 * Bounded listener-to-iterator bridge. Teardown drops undelivered items and settles every parked
 * `next()` with done. Overflow closes the queue immediately and triggers `onOverflow` so slow or
 * stalled consumers release upstream listeners without growing memory.
 */
export class AsyncQueue<T> implements AsyncIterableIterator<T, undefined> {
  private readonly items: T[]
  private readonly waiters: Array<(result: IteratorResult<T, undefined>) => void> = []
  private readonly signal: AbortSignal | undefined
  private readonly maxSize: number
  private readonly onOverflowCallback: (() => void) | undefined
  private ended = false
  private didOverflow = false

  private readonly abort = () => {
    this.close()
  }

  constructor(options: AsyncQueueOptions<T> = {}) {
    this.items = options.initial ? Array.from(options.initial) : []
    this.signal = options.signal
    this.maxSize = normalizeCapacity(options.maxSize)
    this.onOverflowCallback = options.onOverflow
    this.signal?.addEventListener('abort', this.abort, { once: true })
    if (this.signal?.aborted) {
      this.close()
      return
    }
    if (this.items.length > this.maxSize) this.overflow()
  }

  get closed() {
    return this.ended
  }

  get overflowed() {
    return this.didOverflow
  }

  get size() {
    return this.items.length
  }

  push(item: T): boolean {
    return this.enqueue(item, 'back')
  }

  /** Delivers `item` before everything already queued. */
  unshift(item: T): boolean {
    return this.enqueue(item, 'front')
  }

  private enqueue(item: T, position: 'back' | 'front'): boolean {
    if (this.ended) return false

    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ done: false, value: item })
      return true
    }
    if (this.items.length >= this.maxSize) {
      this.overflow()
      return false
    }

    if (position === 'front') this.items.unshift(item)
    else this.items.push(item)
    return true
  }

  next(): Promise<IteratorResult<T, undefined>> {
    if (this.items.length > 0)
      return Promise.resolve({ done: false, value: this.items.shift() as T })
    if (this.ended) return Promise.resolve(DONE)

    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  return(): Promise<IteratorResult<T, undefined>> {
    this.close()
    return Promise.resolve(DONE)
  }

  /** Ends the queue and returns the items no consumer received. */
  close(): T[] {
    if (this.ended) return []

    this.ended = true
    this.signal?.removeEventListener('abort', this.abort)
    for (const waiter of this.waiters.splice(0)) waiter(DONE)
    return this.items.splice(0)
  }

  private overflow() {
    this.didOverflow = true
    this.close()
    this.onOverflowCallback?.()
  }

  [Symbol.asyncIterator]() {
    return this
  }
}

function normalizeCapacity(maxSize: number | undefined): number {
  if (maxSize === undefined) return DEFAULT_ASYNC_QUEUE_CAPACITY
  if (!Number.isFinite(maxSize) || maxSize < 1) return 1
  return Math.floor(maxSize)
}
