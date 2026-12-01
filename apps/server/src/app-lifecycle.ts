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
 * `dispose()` is idempotent and reentrant-safe: `pending` is published before
 * synchronous `beforeAwait` hooks execute, so concurrent, repeated, or
 * reentrant callers share one promise while process-signalled resources (such
 * as language servers) still run synchronous teardown before returning.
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

  isDisposing(): boolean {
    return this.pending !== null
  }

  dispose(): Promise<void> {
    if (this.pending) return this.pending

    const deferred = Promise.withResolvers<void>()
    this.pending = deferred.promise
    const snapshot = this.entries.toReversed()
    const syncError = this.runBeforeAwait(snapshot)
    this.runAsyncDisposers(snapshot, syncError).then(deferred.resolve, deferred.reject)
    return this.pending
  }

  private runBeforeAwait(snapshot: readonly DisposalEntry[]): { error: unknown } | null {
    let firstError: { error: unknown } | null = null
    for (const entry of snapshot) {
      if (!entry.beforeAwait) continue
      const caught = invokeSync(entry.beforeAwait)
      if (caught && !firstError) firstError = caught
      if (entry.dispose) continue
      const observed = this.notifyDisposed(entry.name)
      if (observed && !firstError) firstError = observed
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
      if (caught && !firstError) firstError = caught
      const observed = this.notifyDisposed(entry.name)
      if (observed && !firstError) firstError = observed
    }
    if (this.onFinally) {
      const caught = await invokeAsync(this.onFinally)
      if (caught && !firstError) firstError = caught
    }
    if (firstError) throw firstError.error
  }

  private notifyDisposed(name: string): { error: unknown } | null {
    const observer = this.onDispose
    if (!observer) return null
    return invokeSync(() => observer(name))
  }
}

export type StartableServer = {
  readonly ready: Promise<void>
  dispose: () => Promise<void>
}

/**
 * Starts a server's listener and waits for asynchronous bootstrap readiness.
 * If either listener binding or bootstrap readiness fails, both the server
 * handle and any partially started listener are rolled back before rethrowing.
 */
export async function startServer<T extends StartableServer>(
  server: T,
  listen: () => void | Promise<void>,
  stopListener?: () => void | Promise<void>,
): Promise<T> {
  try {
    await listen()
    await server.ready
    return server
  } catch (error) {
    await invokeAsync(() => server.dispose())
    if (stopListener) await invokeAsync(stopListener)
    throw error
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
