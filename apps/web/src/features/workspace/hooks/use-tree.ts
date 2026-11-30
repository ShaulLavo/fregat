import { isMissingTreeRoot } from '@/features/workspace/utils/is-missing-tree-root'
import { confirmTreeRoot, forgetTree, savedTree } from '@/features/workspace/state/tree-reload'
import { matchesWorkspaceRoot as isPathInWorkspace } from '@/lib/documents/utils/path-formatters'
import { tabFileResource } from '@/lib/documents/utils/capabilities'
import { filesystemPath } from '@/lib/documents/utils/identity'
import type { Client } from '@/lib/environments/client'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import type { PickedFsEntry } from '@/lib/files/file-system-types'
import { clientErrorMessage } from '@/lib/errors/client-error-taxonomy'
import { fetchTree } from '@/lib/files/file-server'
import type { TreeEntry, TreeResult } from '@/lib/files/file-system-types'
import { isDirectoryEntry } from '@/lib/files/file-system-types'
import {
  selectedTabContentForRoot,
  useEditorWorkspaceStoreApi,
} from '@/lib/workbench-layout/workspace-store'
import {
  FILE_TREE_PREFETCH_STALE_MS,
  treeDirectoryPrefetchKey,
} from '@/features/workspace/utils/file-tree-prefetch'
import { idleState, type LoadState } from '@/lib/requests/load-state'
import { log } from '@/lib/client-logging/client-logging'
import { createCoalescedLogQueue } from '@/lib/client-logging/coalesced-log'
import { canonicalTreePath, toTreePath } from '@/lib/documents/utils/path-formatters'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import { hasPrefetchRoom } from '@/lib/intent-prefetch/state/scheduler'
import {
  type DirectoryLoadOptions,
  markDirectoryError,
  markDirectoryLoading,
  mergeDirectoryLoad,
  replaceDirectoryLoad,
  shouldLoadDirectory,
  treeModelWithDirectoryLoads,
  type TreeModel,
} from '@/lib/files/tree-model'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { errorStringField } from '@workspace/contracts'

const DIRECTORY_LOAD_SKIPPED_LOG_DELAY_MS = 250
const directoryLoadSkippedLogs = createCoalescedLogQueue({
  delayMs: DIRECTORY_LOAD_SKIPPED_LOG_DELAY_MS,
  emit: (event) => log.info(event),
})

export function useWorkspaceTreeForRootPath(rootPath: string | null) {
  const { rootTreeKey, treeState } = useWorkspaceTreeQuery(rootPath)
  const queryClient = useQueryClient()

  const resetTreeLoad = () => {
    queryClient.removeQueries({ queryKey: fileSystemKeys.trees() })
  }

  const loadTreeDirectory = (
    entry: TreeEntry,
    treePath: string,
    options: DirectoryLoadOptions = {},
  ) => {
    if (!rootPath) {
      logDirectoryLoadSkipped(treePath, 'missing-root')
      return
    }
    if (treeState.status !== 'ready') {
      logDirectoryLoadSkipped(treePath, `tree-${treeState.status}`)
      return
    }
    if (!isDirectoryEntry(entry)) {
      logDirectoryLoadSkipped(treePath, 'not-directory')
      return
    }
    if (!shouldLoadDirectory(treeState.data, treePath, options)) {
      logDirectoryLoadSkipped(treePath, 'not-needed')
      return
    }

    const canonicalPath = canonicalTreePath(treePath)
    const directoryKey = treeDirectoryPrefetchKey(rootPath, canonicalPath, entry)
    log.info({
      action: 'file-tree.directory.load.start',
      area: 'file-tree',
      entryPath: entry.path,
      retry: options.retry === true,
      refresh: options.refresh === true,
      rootPath,
      treePath: canonicalPath,
    })

    queryClient.setQueryData(rootTreeKey, (model: TreeModel | undefined) => {
      if (!model) return model

      return markDirectoryLoading(model, canonicalPath)
    })

    void queryClient
      .query({
        queryFn: ({ signal, client }) =>
          fetchTree(entry.path, signal, clientForQueryClient(client)),
        queryKey: directoryKey,
        staleTime: options.refresh ? 0 : FILE_TREE_PREFETCH_STALE_MS,
      })
      .then((result) =>
        queryClient.setQueryData(rootTreeKey, (model: TreeModel | undefined) => {
          if (!model) return model

          log.info({
            action: 'file-tree.directory.load.success',
            area: 'file-tree',
            entryCount: result.entries.length,
            entryPath: entry.path,
            rootPath,
            treePath: canonicalPath,
          })
          return options.refresh
            ? replaceDirectoryLoad(model, rootPath, result)
            : mergeDirectoryLoad(model, rootPath, result, canonicalPath)
        }),
      )
      .catch((error: unknown) => {
        const message = clientErrorMessage(error)
        const denied = errorStringField(error, 'code') === 'PERMISSION_DENIED'
        log.warn({
          action: 'file-tree.directory.load.error',
          area: 'file-tree',
          entryPath: entry.path,
          error: { message },
          denied,
          rootPath,
          treePath: canonicalPath,
        })
        queryClient.setQueryData(rootTreeKey, (model: TreeModel | undefined) => {
          if (!model) return model

          return markDirectoryError(model, canonicalPath, { message, denied })
        })
      })
  }

  const prefetchTreeDirectory = (entry: TreeEntry, treePath: string) => {
    if (!rootPath) return
    if (treeState.status !== 'ready') return
    if (!isDirectoryEntry(entry)) return
    if (!shouldLoadDirectory(treeState.data, treePath)) return
    if (!hasPrefetchRoom('folders', queryClient, { queryKey: fileSystemKeys.tree(rootPath) }))
      return

    void queryClient
      .query({
        queryFn: ({ signal, client }) =>
          fetchTree(entry.path, signal, clientForQueryClient(client)),
        queryKey: treeDirectoryPrefetchKey(rootPath, treePath, entry),
        staleTime: FILE_TREE_PREFETCH_STALE_MS,
      })
      .then(() => undefined)
      .catch(() => undefined)
  }

  return {
    loadTreeDirectory,
    prefetchTreeDirectory,
    resetTreeLoad,
    treeState,
  }
}

export function useWorkspaceTreeState(rootFolder: PickedFsEntry | null) {
  return useWorkspaceTreeQuery(rootFolder?.path ?? null).treeState
}

function useWorkspaceTreeQuery(rootPath: string | null) {
  const workspaceStore = useEditorWorkspaceStoreApi()
  const owner = useQueryClient()
  const saved = savedTree(
    owner,
    rootPath ?? '',
    workspaceStore.getState().worktreeIdByRootPath[rootPath ?? ''] ?? null,
  )
  const resolvedRootPath = rootPath ?? ''
  const rootTreeKey = fileSystemKeys.tree(resolvedRootPath)
  const query = useQuery({
    enabled: Boolean(rootPath),
    queryFn: async ({ signal, client }) => {
      const selectedFilePath =
        tabFileResource(selectedTabContentForRoot(workspaceStore.getState(), resolvedRootPath))
          ?.path ?? null
      try {
        const result = await fetchInitialTree(
          resolvedRootPath,
          selectedFilePath,
          signal,
          clientForQueryClient(client),
          saved?.record.loaded,
        )
        if (!signal.aborted) confirmTreeRoot(client, resolvedRootPath)
        return treeModelWithDirectoryLoads(result.root, resolvedRootPath, result.directories)
      } catch (error) {
        if (!signal.aborted && isMissingTreeRoot(error)) forgetTree(client, resolvedRootPath)
        throw error
      }
    },
    queryKey: rootTreeKey,
  })
  const { data, error, isError, isPending } = query
  const treeState = rootPath
    ? treeLoadState({ data: data ?? saved?.model, error, isError, isPending })
    : idleState

  return {
    rootTreeKey,
    treeState: {
      ...treeState,
      refreshError:
        treeState.status === 'ready' && saved && !data && isError
          ? clientErrorMessage(error)
          : null,
    },
  }
}

function logDirectoryLoadSkipped(treePath: string, reason: string) {
  const event = {
    action: 'file-tree.directory.load.skipped',
    area: 'file-tree',
    reason,
    treePath,
  }

  directoryLoadSkippedLogs.queue(`${reason}:${treePath}`, event)
}

export function selectedFileAncestorDirectoryPaths(
  rootPath: string,
  selectedFilePath: string | null,
) {
  if (!selectedFilePath) return []
  if (!isPathInWorkspace(selectedFilePath, rootPath)) return []

  const treePath = canonicalTreePath(toTreePath(selectedFilePath, rootPath))
  const segments = treePath.split('/').filter(Boolean)
  if (segments.length <= 1) return []

  return segments.slice(0, -1).map((_, index) => {
    const directoryPath = segments.slice(0, index + 1).join('/')
    if (!rootPath) return directoryPath

    return `${rootPath}/${directoryPath}`
  })
}

async function fetchInitialTree(
  rootPath: string,
  selectedFilePath: string | null,
  signal: AbortSignal,
  client: Client,
  savedDirectories: readonly string[] = [],
) {
  const directoryPaths = [
    ...new Set(
      selectedFileAncestorDirectoryPaths(rootPath, selectedFilePath).concat(
        savedDirectories.map((path) => `${rootPath}/${path}`),
      ),
    ),
  ]
  const root = fetchTree(filesystemPath(rootPath), signal, client)
  const directories = Promise.all(
    directoryPaths.map((path) => fetchOptionalTree(path, signal, client)),
  )
  const [rootResult, directoryResults] = await Promise.all([root, directories])

  return {
    directories: directoryResults.filter(isTreeResult),
    root: rootResult,
  }
}

async function fetchOptionalTree(path: string, signal: AbortSignal, client: Client) {
  try {
    return await fetchTree(filesystemPath(path), signal, client)
  } catch (error) {
    if (signal.aborted) throw error

    return null
  }
}

function isTreeResult(result: TreeResult | null): result is TreeResult {
  return result !== null
}

function treeLoadState(query: {
  data: TreeModel | undefined
  error: Error | null
  isError: boolean
  isPending: boolean
}): LoadState<TreeModel> {
  if (query.isError && isMissingTreeRoot(query.error))
    return { status: 'error', message: clientErrorMessage(query.error) }
  if (query.data) return { status: 'ready', data: query.data }
  if (query.isError) return { status: 'error', message: clientErrorMessage(query.error) }
  if (query.isPending) return { status: 'loading' }

  return idleState
}
