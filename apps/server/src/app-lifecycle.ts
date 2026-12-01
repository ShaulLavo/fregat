import { createInternalError } from './observability/structured-errors'

/**
 * Narrow late-bound port for genuine cyclic dependencies between server owners.
 * Every port is connected after all owners are constructed and before any reactor
 * or listener starts, so no service ever closes over an unassigned binding.
 */
export type ServicePort<T> = {
  connect(target: T): void
  get(): T
  isConnected(): boolean
}

export function createServicePort<T>(name: string): ServicePort<T> {
  let target: T | undefined

  return {
    connect(next) {
      if (target !== undefined)
        throw createInternalError(`Server port '${name}' is already connected`)
      target = next
    },
    get() {
      if (target === undefined)
        throw createInternalError(`Server port '${name}' was read before connection`)
      return target
    },
    isConnected() {
      return target !== undefined
    },
  }
}

export type DisposalEntry = {
  readonly name: string
  /** Runs synchronously before the first await when disposal begins. */
  readonly beforeAwait?: () => void
  /** Runs in reverse registration order during async disposal. */
  readonly dispose?: () => void | Promise<void>
}

export type DisposalStackOptions = {
  readonly onDispose?: (name: string) => void
  readonly onFinally?: () => Promise<void>
}

/**
 * LIFO disposal stack shared by normal shutdown and partial-startup rollback.
 *
 * `dispose()` is idempotent: concurrent or repeated callers share one promise.
 * Synchronous `beforeAwait` hooks fire in reverse order before returning so
 * process-signalled resources (for example language servers) are marked closed
 * before any async teardown yields.
 */
export class DisposalStack {
  private readonly entries: DisposalEntry[] = []
  private readonly onDispose?: (name: string) => void
  private readonly onFinally?: () => Promise<void>
  private pending: Promise<void> | null = null

  constructor(options: DisposalStackOptions = {}) {
    this.onDispose = options.onDispose
    this.onFinally = options.onFinally
  }

  add(entry: DisposalEntry) {
    this.entries.push(entry)
  }

  dispose(): Promise<void> {
    if (this.pending) return this.pending

    const snapshot = this.entries.toReversed()
    const syncError = this.runBeforeAwait(snapshot)
    this.pending = this.runAsyncDisposers(snapshot, syncError)
    return this.pending
  }

  private runBeforeAwait(snapshot: readonly DisposalEntry[]): { error: unknown } | null {
    let firstError: { error: unknown } | null = null
    for (const entry of snapshot) {
      if (!entry.beforeAwait) continue
      const caught = invokeSync(entry.beforeAwait)
      if (caught && !firstError) firstError = caught
      if (!entry.dispose) this.onDispose?.(entry.name)
    }
    return firstError
  }

  private async runAsyncDisposers(
    snapshot: readonly DisposalEntry[],
    syncError: { error: unknown } | null,
  ): Promise<void> {
    let firstError = syncError
    for (const entry of snapshot) {
      if (!entry.dispose) continue
      const caught = await invokeAsync(entry.dispose)
      this.onDispose?.(entry.name)
      if (caught && !firstError) firstError = caught
    }
    if (this.onFinally) {
      const caught = await invokeAsync(this.onFinally)
      if (caught && !firstError) firstError = caught
    }
    if (firstError) throw firstError.error
  }
}

function invokeSync(fn: () => void): { error: unknown } | null {
  try {
    fn()
    return null
  } catch (error) {
    return { error }
  }
}

async function invokeAsync(fn: () => void | Promise<void>): Promise<{ error: unknown } | null> {
  try {
    await fn()
    return null
  } catch (error) {
    return { error }
  }
}
