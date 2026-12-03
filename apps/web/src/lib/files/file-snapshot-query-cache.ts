import { QueryObserver, type Query, type QueryClient } from '@tanstack/react-query'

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

type ActiveFetchRecord = {
  readonly hadPriorData: boolean
  readonly id: number
  invalidated: boolean
  readonly priorData: FileSnapshot | undefined
  readonly priorDataUpdatedAt: number
  refetchAfterRevert: boolean
  readonly startedGeneration: number
}

type FileSnapshotFenceState = {
  readonly activeFetches: Map<string, ActiveFetchRecord>
  generation: number
  readonly invalidationListeners: Set<(targetPath: string) => void>
  nextFetchId: number
  subscribed: boolean
}

const fenceStateByClient = new WeakMap<QueryClient, FileSnapshotFenceState>()

function fenceState(queryClient: QueryClient): FileSnapshotFenceState {
  let state = fenceStateByClient.get(queryClient)
  if (!state) {
    state = {
      activeFetches: new Map(),
      generation: 0,
      invalidationListeners: new Set(),
      nextFetchId: 0,
      subscribed: false,
    }
    fenceStateByClient.set(queryClient, state)
  }
  if (!state.subscribed) {
    state.subscribed = true
    queryClient.getQueryCache().subscribe((event) => {
      if (!isFileSnapshotQueryKey(event.query.queryKey)) return
      handleFileSnapshotCacheEvent(queryClient, state, event.query.queryKey[2], event)
    })
  }
  return state
}

function handleFileSnapshotCacheEvent(
  queryClient: QueryClient,
  state: FileSnapshotFenceState,
  path: string,
  event: {
    readonly type: string
    readonly query: Query
    readonly action?: { readonly type: string; readonly manual?: boolean }
  },
): void {
  if (event.type === 'removed') {
    markPathInvalidated(state, path)
    state.activeFetches.delete(path)
    return
  }
  if (event.type !== 'updated' || !event.action) return
  if (event.action.type === 'invalidate') {
    markPathInvalidated(state, path)
    return
  }
  if (event.action.type === 'success') {
    if (event.action.manual) return
    const active = state.activeFetches.get(path)
    if (!active) return
    state.activeFetches.delete(path)
    if (!active.invalidated) return
    revertInvalidatedCommit(event.query, active)
    scheduleActiveRefetchIfRequested(queryClient, event.query, active)
    return
  }
  if (event.action.type === 'error') {
    const active = state.activeFetches.get(path)
    state.activeFetches.delete(path)
    if (active) scheduleActiveRefetchIfRequested(queryClient, event.query, active)
    return
  }
  if (event.action.type === 'setState' && event.query.state.fetchStatus === 'idle') {
    const active = state.activeFetches.get(path)
    if (!active) return
    active.invalidated = true
    state.activeFetches.delete(path)
  }
}

function scheduleActiveRefetchIfRequested(
  queryClient: QueryClient,
  query: Query,
  active: ActiveFetchRecord,
): void {
  if (!active.refetchAfterRevert || !query.isActive()) return
  const queryKey = query.queryKey
  queueMicrotask(() => {
    void queryClient.invalidateQueries({ exact: true, queryKey, refetchType: 'active' })
  })
}

function revertInvalidatedCommit(query: Query, active: ActiveFetchRecord): void {
  if (active.hadPriorData) {
    query.setState({
      data: active.priorData,
      dataUpdatedAt: active.priorDataUpdatedAt,
      isInvalidated: true,
    })
    return
  }
  query.setState({
    data: undefined,
    dataUpdatedAt: 0,
    isInvalidated: true,
    status: 'pending',
  })
}

function markPathInvalidated(
  state: FileSnapshotFenceState,
  path: string,
  options: { readonly refetchAfterRevert?: boolean } = {},
): void {
  state.generation += 1
  const active = state.activeFetches.get(path)
  if (active) {
    active.invalidated = true
    if (options.refetchAfterRevert) active.refetchAfterRevert = true
  }
  notifyInvalidationListeners(state, path)
}

function notifyInvalidationListeners(state: FileSnapshotFenceState, targetPath: string): void {
  for (const listener of state.invalidationListeners) {
    listener(targetPath)
  }
}

export function subscribeFileSnapshotInvalidation(
  queryClient: QueryClient,
  listener: (targetPath: string) => void,
): () => void {
  const state = fenceState(queryClient)
  state.invalidationListeners.add(listener)
  return () => {
    state.invalidationListeners.delete(listener)
  }
}

export function invalidateFileSnapshotTarget(queryClient: QueryClient, targetPath: string): void {
  const state = fenceStateByClient.get(queryClient)
  if (!state || state.invalidationListeners.size === 0) return
  notifyInvalidationListeners(state, targetPath)
}

/** Reports how many in-flight file-snapshot fetches currently hold fence entries. */
export function activeFileSnapshotFenceCount(queryClient: QueryClient): number {
  return fenceStateByClient.get(queryClient)?.activeFetches.size ?? 0
}

/**
 * Marks any in-flight read for `path` stale and cancels it without clearing
 * cached data (used when an open-file reconciler takes over).
 */
export function cancelFileSnapshotPath(queryClient: QueryClient, path: FilesystemPath): void {
  markPathInvalidated(fenceState(queryClient), path)
  void queryClient.cancelQueries({ exact: true, queryKey: fileSystemKeys.fileSnapshot(path) })
}

/**
 * Marks any in-flight read for `path` stale, cancels it, and triggers an active
 * refetch when an observer (such as a tab's first open) is currently mounted.
 */
export function refetchFileSnapshotPath(queryClient: QueryClient, path: FilesystemPath): void {
  markPathInvalidated(fenceState(queryClient), path, { refetchAfterRevert: true })
  const queryKey = fileSystemKeys.fileSnapshot(path)
  void queryClient.cancelQueries({ exact: true, queryKey })
  void queryClient.invalidateQueries({ exact: true, queryKey, refetchType: 'active' })
}

/**
 * Marks any in-flight read for `path` stale, cancels it, and marks the cached
 * snapshot invalidated without triggering an eager refetch.
 */
export function invalidateFileSnapshotPath(queryClient: QueryClient, path: FilesystemPath): void {
  markPathInvalidated(fenceState(queryClient), path)
  const queryKey = fileSystemKeys.fileSnapshot(path)
  void queryClient.cancelQueries({ exact: true, queryKey })
  void queryClient.invalidateQueries({ exact: true, queryKey, refetchType: 'none' })
}

/**
 * Marks any in-flight read for `path` stale, cancels it, and removes the cached
 * snapshot entry (used on deletion or rename source removal).
 */
export function evictFileSnapshotPath(queryClient: QueryClient, path: FilesystemPath): void {
  markPathInvalidated(fenceState(queryClient), path)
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
      const state = fenceState(client)
      const existing = client.getQueryState<FileSnapshot>(fileSystemKeys.fileSnapshot(path))
      const record: ActiveFetchRecord = {
        hadPriorData: existing?.data !== undefined,
        id: ++state.nextFetchId,
        invalidated: false,
        priorData: existing?.data,
        priorDataUpdatedAt: existing?.dataUpdatedAt ?? 0,
        refetchAfterRevert: false,
        startedGeneration: state.generation,
      }
      state.activeFetches.set(path, record)
      try {
        const result = config.fetcher
          ? await config.fetcher(path, signal)
          : await fetchFile(path, signal, clientForQueryClient(client))
        signal.throwIfAborted()
        if (record.invalidated) {
          throw createStaleFileSnapshotReadError(path, record.startedGeneration, state.generation)
        }
        return result
      } catch (error) {
        if (state.activeFetches.get(path) === record) {
          state.activeFetches.delete(path)
        }
        throw error
      }
    },
    queryKey: fileSystemKeys.fileSnapshot(path),
    staleTime: FILE_SNAPSHOT_STALE_MS,
  }
}

export function freshCachedFileSnapshot(
  queryClient: QueryClient,
  path: FilesystemPath,
  now = Date.now(),
  staleTime = FILE_SNAPSHOT_STALE_MS,
): FileSnapshot | null {
  const state = queryClient.getQueryState<FileSnapshot>(fileSystemKeys.fileSnapshot(path))
  if (!state || state.status !== 'success' || state.isInvalidated) return null
  if (!state.data || state.data.path !== path) return null
  if (now - state.dataUpdatedAt >= staleTime) return null
  return state.data
}

export function setFileSnapshotQueryData(
  queryClient: QueryClient,
  file: FileSnapshot,
  options: { readonly updatedAt?: number } = {},
) {
  const state = fenceState(queryClient)
  markPathInvalidated(state, file.path)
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
  state.activeFetches.delete(file.path)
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
  markPathInvalidated(state, from)
  markPathInvalidated(state, to)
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
    return await readForegroundFileSnapshot(queryClient, path, queryOptions)
  } finally {
    unsubscribe()
    observer.destroy()
    releaseForeground()
  }
}

async function readForegroundFileSnapshot(
  queryClient: QueryClient,
  path: FilesystemPath,
  options: ReturnType<typeof fileSnapshotQueryOptions> & {
    readonly retry?: boolean | number
    readonly staleTime?: number
  },
): Promise<FileSnapshot> {
  const state = fenceState(queryClient)
  const effectiveStaleTime = options.staleTime ?? FILE_SNAPSHOT_STALE_MS
  for (let attempt = 0; ; attempt += 1) {
    const beforeGeneration = state.generation
    const beforeState = queryClient.getQueryState<FileSnapshot>(options.queryKey)
    const beforeUpdateCount = beforeState?.dataUpdateCount ?? 0
    const requiredFreshRead =
      effectiveStaleTime === 0 ||
      !freshCachedFileSnapshot(queryClient, path, Date.now(), effectiveStaleTime)
    let result: FileSnapshot
    try {
      result = await queryClient.query(options)
    } catch (error) {
      if (
        !isStaleFileSnapshotReadError(error) ||
        options.retry === false ||
        attempt >= MAX_STALE_FOREGROUND_RETRIES
      ) {
        throw error
      }
      continue
    }
    const afterState = queryClient.getQueryState<FileSnapshot>(options.queryKey)
    const revertedOrInvalidated =
      afterState === undefined ||
      afterState.isInvalidated ||
      (requiredFreshRead && afterState.dataUpdateCount <= beforeUpdateCount)
    if (!revertedOrInvalidated) return result
    if (
      afterState?.isInvalidated &&
      options.retry !== false &&
      attempt < MAX_STALE_FOREGROUND_RETRIES
    ) {
      continue
    }
    throw createStaleFileSnapshotReadError(path, beforeGeneration, state.generation)
  }
}
