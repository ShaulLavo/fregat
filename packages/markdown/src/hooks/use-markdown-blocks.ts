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

type MarkdownBlockOwner = {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => readonly MarkdownBlock[]
  readonly sync: (text: string, heal: boolean) => void
  readonly acquire: (
    factory: MarkdownSessionAcquirer,
    remarkPlugins: PluggableList | undefined,
  ) => void
  readonly release: () => void
}

function createMarkdownBlockOwner(): MarkdownBlockOwner {
  const listeners = new Set<() => void>()
  let snapshot: readonly MarkdownBlock[] = EMPTY_BLOCKS
  let session: MarkdownSession | null = null
  let generation = 0
  let latestText = ''
  let latestHeal = false
  let hasInput = false

  function notify() {
    for (const listener of listeners) listener()
  }

  function publish(next: readonly MarkdownBlock[]) {
    if (next === snapshot) return
    snapshot = next
    notify()
  }

  function install(token: number, acquired: MarkdownSession) {
    if (token !== generation) {
      acquired.dispose()
      return
    }
    session = acquired
    if (!hasInput) return
    publish(acquired.update(latestText, { heal: latestHeal }))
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
        (resolved) => install(token, resolved),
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
  const blocks = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getSnapshot)

  useLayoutEffect(() => {
    owner.sync(text, heal)
  }, [owner, text, heal])

  useLayoutEffect(() => {
    owner.acquire(factory, remarkPlugins)
    return () => owner.release()
  }, [owner, factory, remarkPlugins])

  return blocks
}
