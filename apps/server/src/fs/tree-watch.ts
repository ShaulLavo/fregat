import { operatorErrorSummary } from '../observability'
import type { WatchServerMessage } from '@workspace/contracts'
import type { WorkspacePaths } from './path'
import type { FileChangeHub } from './watch/service'

export type TreeWatch = {
  /** Absolute directory. */
  readonly path: string
  readonly depth: 'recursive' | 'shallow'
}

export type TreeWatchChange = {
  /** Absolute path. */
  readonly path: string
  readonly type: 'created' | 'changed' | 'deleted'
  /** Known for entries that exist; a deleted path's kind is gone with it. */
  readonly directory?: boolean
}

type TreeWatchCallbacks = {
  readonly change: (change: TreeWatchChange) => void
  readonly error: (message: string) => void
  /** Invoked when the watch stream overflows and reattaches so consumers can resync missed bursts. */
  readonly resync?: () => void
}

/** Resolves once the native watch is attached; the returned function detaches it. */
export type TreeWatchSource = (
  watch: TreeWatch,
  callbacks: TreeWatchCallbacks,
) => Promise<() => Promise<void>>

/**
 * Server-side consumers of the hub, such as language servers, watch through the same native
 * watchers as the browser's streams, including the paths the tree hides.
 */
export function treeWatchSource(changes: FileChangeHub, paths: WorkspacePaths): TreeWatchSource {
  return async (watch, callbacks) => {
    const relative = paths.toRelative(watch.path)
    const controller = new AbortController()
    const ready = Promise.withResolvers<void>()
    let settledReady = false
    const resolveReady = () => {
      if (settledReady) return
      settledReady = true
      ready.resolve()
    }
    const drained = runTreeWatchLoop(
      changes,
      paths,
      relative,
      watch,
      callbacks,
      controller.signal,
      resolveReady,
    ).catch((error: unknown) => {
      if (!settledReady) {
        settledReady = true
        ready.reject(error)
      }
      callbacks.error(operatorErrorSummary(error).message)
    })
    await ready.promise
    return async () => {
      controller.abort()
      await drained
    }
  }
}

async function runTreeWatchLoop(
  changes: FileChangeHub,
  paths: WorkspacePaths,
  relative: string,
  watch: TreeWatch,
  callbacks: TreeWatchCallbacks,
  signal: AbortSignal,
  onReady: () => void,
) {
  let needsResync = false
  while (!signal.aborted) {
    let overflowed = false
    const events = changes.stream([relative], signal, {
      includeIgnored: true,
      shallow: watch.depth === 'shallow',
      onOverflow: () => {
        overflowed = true
      },
    })
    const sawReady = await drainTreeWatchStream(events, paths, callbacks, () => {
      onReady()
      if (!needsResync) return
      needsResync = false
      callbacks.resync?.()
    })
    if (signal.aborted) break
    if (overflowed) {
      // Reattach even when overflow hits before the first `ready`; resync once the replacement is ready.
      needsResync = true
      continue
    }
    if (!sawReady) callbacks.error('File watch stream ended before ready.')
    break
  }
  onReady()
}

async function drainTreeWatchStream(
  events: AsyncIterable<WatchServerMessage>,
  paths: WorkspacePaths,
  callbacks: TreeWatchCallbacks,
  onReady: () => void,
) {
  let sawReady = false
  for await (const event of events) {
    if (event.type === 'ready') {
      sawReady = true
      onReady()
    }
    deliver(event, paths, callbacks)
  }
  return sawReady
}

function deliver(event: WatchServerMessage, paths: WorkspacePaths, callbacks: TreeWatchCallbacks) {
  if (event.type === 'error') {
    callbacks.error(event.message)
    return
  }
  if (event.type === 'renamed') {
    callbacks.change({ path: paths.resolve(event.oldPath).absolutePath, type: 'deleted' })
    callbacks.change({ path: paths.resolve(event.path).absolutePath, type: 'created' })
    return
  }
  if (event.type === 'deleted') {
    callbacks.change({ path: paths.resolve(event.path).absolutePath, type: event.type })
    return
  }
  if (event.type !== 'created' && event.type !== 'changed') return
  callbacks.change({
    path: paths.resolve(event.path).absolutePath,
    type: event.type,
    directory: event.entry?.type === 'directory' || event.entry?.targetType === 'directory',
  })
}
