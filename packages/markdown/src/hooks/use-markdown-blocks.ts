import { use, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import type { PluggableList } from 'unified'

import { MarkdownSessionContext } from '../providers/session-context'
import type { MarkdownBlock } from '../utils/blocks'
import {
  createMarkdownSession,
  type MarkdownSession,
  type MarkdownSessionAcquirer,
} from '../utils/session'

const EMPTY_BLOCKS: readonly MarkdownBlock[] = []

type OwnerSnapshot =
  | { readonly hasError: false; readonly blocks: readonly MarkdownBlock[] }
  | { readonly hasError: true; readonly blocks: readonly MarkdownBlock[]; readonly error: unknown }

const INITIAL_SNAPSHOT: OwnerSnapshot = { hasError: false, blocks: EMPTY_BLOCKS }

type MarkdownBlockOwner = {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => OwnerSnapshot
  readonly sync: (text: string, heal: boolean) => void
  readonly acquire: (
    factory: MarkdownSessionAcquirer,
    remarkPlugins: PluggableList | undefined,
  ) => void
  readonly release: () => void
}

function createMarkdownBlockOwner(): MarkdownBlockOwner {
  const listeners = new Set<() => void>()
  let snapshot: OwnerSnapshot = INITIAL_SNAPSHOT
  let session: MarkdownSession | null = null
  let generation = 0
  let latestText = ''
  let latestHeal = false
  let hasInput = false

  function notify() {
    for (const listener of listeners) listener()
  }

  function publish(next: readonly MarkdownBlock[]) {
    if (!snapshot.hasError && next === snapshot.blocks) return
    snapshot = { hasError: false, blocks: next }
    notify()
  }

  function publishError(error: unknown) {
    snapshot = { hasError: true, blocks: EMPTY_BLOCKS, error }
    notify()
  }

  function install(token: number, acquired: MarkdownSession) {
    if (token !== generation) {
      acquired.dispose()
      return
    }
    if (!hasInput) {
      session = acquired
      return
    }
    let next: readonly MarkdownBlock[]
    try {
      next = acquired.update(latestText, { heal: latestHeal })
    } catch (error) {
      acquired.dispose()
      throw error
    }
    session = acquired
    publish(next)
  }

  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    sync: (text, heal) => {
      latestText = text
      latestHeal = heal
      hasInput = true
      if (!session) return
      publish(session.update(text, { heal }))
    },
    acquire: (factory, remarkPlugins) => {
      generation += 1
      const token = generation
      const acquired = factory({ remarkPlugins })
      if (!isPromise(acquired)) {
        install(token, acquired)
        return
      }
      publish(EMPTY_BLOCKS)
      void acquired.then(
        (resolved) => {
          try {
            install(token, resolved)
          } catch (error) {
            if (token === generation) publishError(error)
          }
        },
        () => {
          // A rejected async acquirer publishes no handle; callers surface runtime load errors at the provider boundary.
        },
      )
    },
    release: () => {
      generation += 1
      const current = session
      session = null
      current?.dispose()
    },
  }
}

function isPromise(
  value: MarkdownSession | Promise<MarkdownSession>,
): value is Promise<MarkdownSession> {
  return typeof (value as PromiseLike<MarkdownSession>).then === 'function'
}

/**
 * Acquires one retained Markdown session only in a committed layout effect and
 * disposes it on cleanup, Strict Mode remount, or factory/plugin replacement.
 * Render reads only the last published immutable block snapshot and allocates
 * no native handle, so abandoned renders cannot leak.
 */
export function useMarkdownBlocks(
  text: string,
  { heal, remarkPlugins }: { readonly heal: boolean; readonly remarkPlugins?: PluggableList },
): readonly MarkdownBlock[] {
  const factory = use(MarkdownSessionContext) ?? createMarkdownSession
  const [owner] = useState(createMarkdownBlockOwner)
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getSnapshot)

  useLayoutEffect(() => {
    owner.sync(text, heal)
  }, [owner, text, heal])

  useLayoutEffect(() => {
    owner.acquire(factory, remarkPlugins)
    return () => owner.release()
  }, [owner, factory, remarkPlugins])

  if (snapshot.hasError) throw snapshot.error
  return snapshot.blocks
}
