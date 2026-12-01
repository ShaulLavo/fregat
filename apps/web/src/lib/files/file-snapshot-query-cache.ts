import { QueryObserver, type QueryClient } from '@tanstack/react-query'

import type { FilesystemPath } from '@/lib/documents/utils/types'
import {
  acquireForegroundFileSnapshotReader,
  pruneFileSnapshotQueryCache,
} from '@/lib/environments/state/file-snapshot-cache-policy'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import {
  createStaleFileSnapshotReadError,
  isStaleFileSnapshotReadError,
} from '@/lib/errors/structured-errors'
import { fetchFile } from '@/lib/files/file-server'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import type { FileResult } from '@/lib/files/file-system-types'
import { fileSystemKeys, isFileSnapshotQueryKey } from '@/lib/requests/query-keys'

export const FILE_SNAPSHOT_QUERY_GC_TIME_MS = 2 * 60 * 1000
export const FILE_SNAPSHOT_STALE_MS = 5_000
const MAX_STALE_FOREGROUND_RETRIES = 2

type FileSnapshotFetcher = (path: FilesystemPath, signal: AbortSignal) => Promise<FileResult>

type FileSnapshotQueryConfig = {
  readonly fetcher?: FileSnapshotFetcher
}

type EnsureFileSnapshotQueryConfig = FileSnapshotQueryConfig & {
  readonly retry?: boolean | number
  readonly staleTime?: number
}

type FileSnapshotFenceState = {
  nextGeneration: number
  readonly pathGenerations: Map<string, number>
  subscribed: boolean
}

const fenceStateByClient = new WeakMap<QueryClient, FileSnapshotFenceState>()

function fenceState(queryClient: QueryClient): FileSnapshotFenceState {
  let state = fenceStateByClient.get(queryClient)
  if (!state) {
    state = { nextGeneration: 0, pathGenerations: new Map(), subscribed: false }
    fenceStateByClient.set(queryClient, state)
  }
  if (!state.subscribed) {
    state.subscribed = true
    queryClient.getQueryCache().subscribe((event) => {
      if (!isFileSnapshotQueryKey(event.query.queryKey)) return
      const path = event.query.queryKey[2]
      if (event.type === 'removed') {
        bumpPathGeneration(state, path)
        return
      }
      if (event.type === 'updated' && event.action.type === 'invalidate') {
        bumpPathGeneration(state, path)
      }
    })
  }
  return state
}

function bumpPathGeneration(state: FileSnapshotFenceState, path: string): void {
  state.nextGeneration += 1
  state.pathGenerations.set(path, state.nextGeneration)
}

function currentPathGeneration(queryClient: QueryClient, path: string): number {
  return fenceState(queryClient).pathGenerations.get(path) ?? 0
}

/**
 * Advances the invalidation fence for `path` and cancels any in-flight read
 * without clearing cached data (used when an open-file reconciler takes over).
 */
export function cancelFileSnapshotPath(queryClient: QueryClient, path: FilesystemPath): void {
  bumpPathGeneration(fenceState(queryClient), path)
  void queryClient.cancelQueries({ exact: true, queryKey: fileSystemKeys.fileSnapshot(path) })
}

/**
 * Advances the invalidation fence for `path`, cancels any in-flight read, and
 * marks the cached snapshot invalidated without triggering an eager refetch.
 */
export function invalidateFileSnapshotPath(queryClient: QueryClient, path: FilesystemPath): void {
  bumpPathGeneration(fenceState(queryClient), path)
  const queryKey = fileSystemKeys.fileSnapshot(path)
  void queryClient.cancelQueries({ exact: true, queryKey })
  void queryClient.invalidateQueries({ exact: true, queryKey, refetchType: 'none' })
}

/**
 * Advances the invalidation fence for `path`, cancels any in-flight read, and
 * removes the cached snapshot entry (used on deletion or rename source removal).
 */
export function evictFileSnapshotPath(queryClient: QueryClient, path: FilesystemPath): void {
  bumpPathGeneration(fenceState(queryClient), path)
  const queryKey = fileSystemKeys.fileSnapshot(path)
  void queryClient.cancelQueries({ exact: true, queryKey })
  queryClient.removeQueries({ exact: true, queryKey })
}

// Single source of truth for file-snapshot queries. The selected-file useQuery,
// intent prefetches, and workspace event sync all build their options here so
// they share one query key, one freshness window, and one in-flight fetch
// instead of racing duplicate reads of the same file.
export function fileSnapshotQueryOptions(
  path: FilesystemPath,
  config: FileSnapshotQueryConfig = {},
) {
  return {
    gcTime: FILE_SNAPSHOT_QUERY_GC_TIME_MS,
    queryFn: async ({
      client,
      signal,
    }: {
      client: QueryClient
      signal: AbortSignal
    }): Promise<FileSnapshot> => {
      const startedGeneration = currentPathGeneration(client, path)
      const result = config.fetcher
        ? await config.fetcher(path, signal)
        : await fetchFile(path, signal, clientForQueryClient(client))
      signal.throwIfAborted()
      const latestGeneration = currentPathGeneration(client, path)
      if (latestGeneration !== startedGeneration) {
        throw createStaleFileSnapshotReadError(path, startedGeneration, latestGeneration)
      }
      return result
    },
    queryKey: fileSystemKeys.fileSnapshot(path),
    staleTime: FILE_SNAPSHOT_STALE_MS,
  }
}

export function freshCachedFileSnapshot(
  queryClient: QueryClient,
  path: FilesystemPath,
  now = Date.now(),
): FileSnapshot | null {
  const state = queryClient.getQueryState<FileSnapshot>(fileSystemKeys.fileSnapshot(path))
  if (!state || state.status !== 'success' || state.isInvalidated) return null
  if (!state.data || state.data.path !== path) return null
  if (now - state.dataUpdatedAt >= FILE_SNAPSHOT_STALE_MS) return null
  return state.data
}

export function setFileSnapshotQueryData(
  queryClient: QueryClient,
  file: FileSnapshot,
  options: { readonly updatedAt?: number } = {},
) {
  bumpPathGeneration(fenceState(queryClient), file.path)
  const queryKey = fileSystemKeys.fileSnapshot(file.path)
  const query = queryClient
    .getQueryCache()
    .build<FileSnapshot, unknown, FileSnapshot, typeof queryKey>(
      queryClient,
      queryClient.defaultQueryOptions(fileSnapshotQueryOptions(file.path)),
    )
  if (query.state.fetchStatus !== 'idle') {
    void query.cancel({ revert: true })
  }
  query.setData(file, { manual: true, updatedAt: options.updatedAt })
  pruneFileSnapshotQueryCache(queryClient)
}

/** Removes the old entry before writing the new one, so a move never overfills the cache cap. */
export function moveFileSnapshotQueryData(
  queryClient: QueryClient,
  from: FilesystemPath,
  to: FilesystemPath,
) {
  const state = fenceState(queryClient)
  bumpPathGeneration(state, from)
  bumpPathGeneration(state, to)
  const queryKey = fileSystemKeys.fileSnapshot(from)
  const file = queryClient.getQueryData<FileSnapshot>(queryKey)
  queryClient.removeQueries({ exact: true, queryKey })
  if (!file) return

  setFileSnapshotQueryData(queryClient, { ...file, path: to })
}

/**
 * Joins or starts a foreground file-snapshot read while holding a passive observer
 * and foreground reader registration so cancelling an unrelated hover interest or
 * pruning the query cache cannot abort this caller's shared fetch.
 */
export async function ensureFileSnapshotQuery(
  queryClient: QueryClient,
  path: FilesystemPath,
  config: EnsureFileSnapshotQueryConfig = {},
) {
  const baseOptions = fileSnapshotQueryOptions(path, config)
  const queryOptions = {
    ...baseOptions,
    ...(config.retry !== undefined ? { retry: config.retry } : {}),
    ...(config.staleTime !== undefined ? { staleTime: config.staleTime } : {}),
  }
  const releaseForeground = acquireForegroundFileSnapshotReader(queryClient, path)
  const observer = new QueryObserver<FileSnapshot>(queryClient, {
    ...baseOptions,
    enabled: false,
  })
  const unsubscribe = observer.subscribe(() => undefined)
  try {
    return await readForegroundFileSnapshot(queryClient, queryOptions)
  } finally {
    unsubscribe()
    observer.destroy()
    releaseForeground()
  }
}

async function readForegroundFileSnapshot(
  queryClient: QueryClient,
  options: ReturnType<typeof fileSnapshotQueryOptions> & {
    readonly retry?: boolean | number
    readonly staleTime?: number
  },
): Promise<FileSnapshot> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await queryClient.query(options)
    } catch (error) {
      if (!isStaleFileSnapshotReadError(error) || attempt >= MAX_STALE_FOREGROUND_RETRIES) {
        throw error
      }
    }
  }
}
