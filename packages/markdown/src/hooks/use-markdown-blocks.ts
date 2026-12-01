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
  | { readonly version: number; readonly hasError: false }
  | { readonly version: number; readonly hasError: true; readonly error: unknown }

const INITIAL_SNAPSHOT: OwnerSnapshot = { version: 0, hasError: false }

type MarkdownBlockOwner = {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => OwnerSnapshot
  readonly read: (
    version: number,
    factory: MarkdownSessionAcquirer,
    remarkPlugins: PluggableList | undefined,
    inlineActive: boolean,
    text: string,
    heal: boolean,
  ) => readonly MarkdownBlock[]
  readonly sync: (text: string, heal: boolean, inlineActive: boolean) => void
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
  let activeFactory: MarkdownSessionAcquirer | null = null
  let activeRemarkPlugins: PluggableList | undefined
  let committedBlocks: readonly MarkdownBlock[] = EMPTY_BLOCKS
  let cachedBlocks: readonly MarkdownBlock[] = EMPTY_BLOCKS
  let cachedText = ''
  let cachedHeal = false
  let hasCache = false
  let generation = 0
  let latestText = ''
  let latestHeal = false
  let hasInput = false

  function notify() {
    for (const listener of listeners) listener()
  }

  function bump() {
    snapshot = { version: snapshot.version + 1, hasError: false }
    notify()
  }

  function publishError(error: unknown) {
    snapshot = { version: snapshot.version + 1, hasError: true, error }
    notify()
  }

  function install(
    token: number,
    acquired: MarkdownSession,
    factory: MarkdownSessionAcquirer,
    remarkPlugins: PluggableList | undefined,
  ) {
    if (token !== generation) {
      acquired.dispose()
      return
    }
    if (!hasInput) {
      session = acquired
      activeFactory = factory
      activeRemarkPlugins = remarkPlugins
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
    activeFactory = factory
    activeRemarkPlugins = remarkPlugins
    const unchanged = !snapshot.hasError && next === committedBlocks
    committedBlocks = next
    cachedBlocks = next
    cachedText = latestText
    cachedHeal = latestHeal
    hasCache = true
    if (!unchanged) bump()
  }

  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    read: (_version, factory, remarkPlugins, inlineActive, text, heal) => {
      if (!session || factory !== activeFactory || remarkPlugins !== activeRemarkPlugins) {
        return committedBlocks
      }
      // Keep potentially stateful caller plugins tied to committed effects so discarded renders cannot advance them.
      if (!inlineActive) {
        return committedBlocks
      }
      if (hasCache && cachedText === text && cachedHeal === heal) {
        return cachedBlocks
      }
      const next = session.update(text, { heal })
      cachedBlocks = next
      cachedText = text
      cachedHeal = heal
      hasCache = true
      return next
    },
    sync: (text, heal, inlineActive) => {
      latestText = text
      latestHeal = heal
      hasInput = true
      if (!session) return
      if (hasCache && cachedText === text && cachedHeal === heal) {
        const needsPublish = !inlineActive && committedBlocks !== cachedBlocks
        committedBlocks = cachedBlocks
        if (needsPublish) bump()
        return
      }
      const next = session.update(text, { heal })
      const unchanged = !snapshot.hasError && next === committedBlocks
      committedBlocks = next
      cachedBlocks = next
      cachedText = text
      cachedHeal = heal
      hasCache = true
      if (!unchanged) bump()
    },
    acquire: (factory, remarkPlugins) => {
      generation += 1
      const token = generation
      const acquired = factory({ remarkPlugins })
      if (!isPromise(acquired)) {
        install(token, acquired, factory, remarkPlugins)
        return
      }
      const hadVisibleState = snapshot.hasError || committedBlocks !== EMPTY_BLOCKS
      committedBlocks = EMPTY_BLOCKS
      cachedBlocks = EMPTY_BLOCKS
      hasCache = false
      if (hadVisibleState) bump()
      void acquired.then(
        (resolved) => {
          try {
            install(token, resolved, factory, remarkPlugins)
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
      activeFactory = null
      activeRemarkPlugins = undefined
      committedBlocks = EMPTY_BLOCKS
      cachedBlocks = EMPTY_BLOCKS
      hasCache = false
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
 * Caller-supplied remark plugins default to commit-only updates so discarded
 * renders cannot advance stateful plugin closures; stateless pipelines compute
 * inline once committed so streaming ticks commit in a single pass.
 */
export function useMarkdownBlocks(
  text: string,
  {
    heal,
    pureRemarkPlugins = false,
    remarkPlugins,
  }: {
    readonly heal: boolean
    readonly pureRemarkPlugins?: boolean
    readonly remarkPlugins?: PluggableList
  },
): readonly MarkdownBlock[] {
  const factory = use(MarkdownSessionContext) ?? createMarkdownSession
  const [owner] = useState(createMarkdownBlockOwner)
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getSnapshot)

  const inlineActive = pureRemarkPlugins || !remarkPlugins || remarkPlugins.length === 0

  useLayoutEffect(() => {
    owner.sync(text, heal, inlineActive)
  }, [owner, text, heal, inlineActive])

  useLayoutEffect(() => {
    owner.acquire(factory, remarkPlugins)
    return () => owner.release()
  }, [owner, factory, remarkPlugins])

  if (snapshot.hasError) throw snapshot.error
  // Pass snapshot.version so React Compiler invalidates its memo cache when effect-owned acquisition commits.
  return owner.read(snapshot.version, factory, remarkPlugins, inlineActive, text, heal)
}
