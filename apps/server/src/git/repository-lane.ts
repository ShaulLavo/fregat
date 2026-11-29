import { AsyncLocalStorage } from 'node:async_hooks'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

const pending = new Map<string, Promise<void>>()
type RepositoryLease = { valid: boolean }
const active = new AsyncLocalStorage<ReadonlyMap<string, RepositoryLease>>()

type CommonDirectoryRunner = {
  readonly rootAbsolutePath: string
  run: (args: readonly string[]) => Promise<{ readonly stdout: string }>
}

export function outsideGitRepositoryLane<T>(action: () => T): T {
  return active.run(new Map(), action)
}

/** Realpath'd, so a symlinked root and its target key one lane and one fetch throttle. */
export async function gitCommonDirectory(runner: CommonDirectoryRunner) {
  const result = await runner.run(['rev-parse', '--git-common-dir'])
  return realpath(path.resolve(runner.rootAbsolutePath, result.stdout.trim()))
}

export async function withGitRepositoryLane<T>(
  commonDirectory: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (holdsLane(commonDirectory)) return action()

  const { context, release } = await acquireLane(commonDirectory, signal)
  try {
    signal?.throwIfAborted()
    return await active.run(context, action)
  } finally {
    release()
  }
}

export async function* withGitRepositoryLaneStream<T>(
  commonDirectory: string,
  source: () => AsyncGenerator<T>,
): AsyncGenerator<T> {
  if (holdsLane(commonDirectory)) {
    yield* source()
    return
  }
  const { context, release } = await acquireLane(commonDirectory)
  const iterator = active.run(context, source)
  try {
    while (true) {
      const next = await active.run(context, () => iterator.next())
      if (next.done) return
      yield next.value
    }
  } finally {
    await active.run(context, () => iterator.return(undefined)).finally(release)
  }
}

function holdsLane(commonDirectory: string) {
  return active.getStore()?.get(commonDirectory)?.valid === true
}

async function acquireLane(commonDirectory: string, signal?: AbortSignal) {
  const previous = pending.get(commonDirectory) ?? Promise.resolve()
  const completion = Promise.withResolvers<void>()
  // A cancelled waiter can release its reservation before its predecessor finishes.
  const tail = previous.then(() => completion.promise)
  pending.set(commonDirectory, tail)
  const lease = { valid: true }
  const release = () => {
    lease.valid = false
    completion.resolve()
    void tail.then(() => {
      if (pending.get(commonDirectory) === tail) pending.delete(commonDirectory)
    })
  }
  try {
    await waitForLane(previous, signal)
  } catch (error) {
    release()
    throw error
  }
  const context = new Map(active.getStore())
  context.set(commonDirectory, lease)
  return { context, release }
}

async function waitForLane(previous: Promise<void>, signal?: AbortSignal) {
  if (!signal) return previous
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const onAbort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await Promise.race([previous, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
