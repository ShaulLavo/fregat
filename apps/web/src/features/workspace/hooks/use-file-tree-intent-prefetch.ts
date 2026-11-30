import type { FileTreeModel } from '@shaulavo/workbench/tree/model'
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'

import { useFileTreeActions } from '@/features/workspace/hooks/use-file-tree-actions'
import type { TreeRowElement, TreeRowElements } from '@/features/workspace/state/tree-row-elements'
import { fileTreeFileOpenIntent } from '@/features/workspace/utils/file-tree-prefetch'
import {
  createIntentPrefetchRegistry,
  type IntentPrefetchRegistry,
  type IntentPrefetchTarget,
} from '@/features/workspace/utils/intent-prefetch-registry'
import { createIdleScheduler } from '@/features/workspace/utils/intent-prefetch-scheduler'
import { useFileIntent } from '@/lib/file-open-intent/hooks/use-file-intent'
import type { FileOpenIntentTrigger } from '@/lib/file-open-intent/state/service'
import { FILE_SNAPSHOT_STALE_MS } from '@/lib/files/file-snapshot-query-cache'
import { isDirectoryEntry } from '@/lib/files/file-system-types'
import { INTENT_PREFETCH_HIT_SLOP_PX } from '@/lib/requests/intent-prefetch-options'
import { canonicalTreePath } from '@/lib/documents/utils/path-formatters'
import { entryForTreePath, type TreeModel } from '@/lib/files/tree-model'

type FileTreeIntentPrefetchOptions = {
  model: TreeModel
  rootPath: string
  rowElements: TreeRowElements
  tree: FileTreeModel
}

export function useFileTreeIntentPrefetch({
  model,
  rootPath,
  rowElements,
  tree,
}: FileTreeIntentPrefetchOptions) {
  const prepareFile = useFileIntent('file-tree')
  const { prefetchDirectory } = useFileTreeActions()
  const modelRef = useRef(model)

  useLayoutEffect(() => {
    modelRef.current = model
  }, [model])

  const prefetchTreePath = useEffectEvent(
    (treePath: string, trigger: FileOpenIntentTrigger = 'trajectory') => {
      const entry = entryForTreePath(modelRef.current, treePath)
      if (!entry) return
      if (isDirectoryEntry(entry)) {
        prefetchDirectory(entry, `${treePath}/`)
        return
      }
      const intent = fileTreeFileOpenIntent(rootPath, entry, trigger)
      if (!intent) return

      const interest = prepareFile(intent.path, trigger, {
        knownSize: intent.knownSize,
        rootPath: intent.rootPath,
      })
      return () => interest.release()
    },
  )

  // Tree focus owns an interest independently of each rendered row.
  useEffect(() => {
    let focused = tree.getSnapshot().focusedPath
    let release = focused ? prefetchTreePath(canonicalTreePath(focused), 'focus') : undefined
    const unsubscribe = tree.subscribe(() => {
      const next = tree.getSnapshot().focusedPath
      if (next === focused) return
      const previous = release
      focused = next
      release = next ? prefetchTreePath(canonicalTreePath(next), 'focus') : undefined
      previous?.()
    })
    return () => {
      unsubscribe()
      release?.()
    }
  }, [tree, model, rootPath, prepareFile])

  const syncRegistrations = useEffectEvent((registry: IntentPrefetchRegistry<string>) => {
    registry.sync(rowElements.rows().map(fileTreeRowTarget), prefetchTreePath)
  })

  useEffect(() => {
    if (typeof window === 'undefined') return

    const registry = createIntentPrefetchRegistry<string>({
      hitSlop: INTENT_PREFETCH_HIT_SLOP_PX,
      reactivateAfter: FILE_SNAPSHOT_STALE_MS,
    })
    const schedule = createIdleScheduler(() => syncRegistrations(registry))
    const unsubscribe = rowElements.subscribe(schedule.request)

    schedule.request()

    return () => {
      unsubscribe()
      schedule.cancel()
      registry.clear()
    }
  }, [rootPath, rowElements, model, prepareFile])
}

function fileTreeRowTarget({ element, path }: TreeRowElement): IntentPrefetchTarget<string> {
  const treePath = canonicalTreePath(path)

  return {
    element,
    row: {
      intent: treePath,
      key: treePath,
      meta: { treePath },
      name: `file-tree:${treePath}`,
    },
  }
}
