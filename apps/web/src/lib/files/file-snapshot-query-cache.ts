import { QueryObserver, type QueryClient } from '@tanstack/react-query'

import type { FilesystemPath } from '@/lib/documents/utils/types'
import { pruneFileSnapshotQueryCache } from '@/lib/environments/state/file-snapshot-cache-policy'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { fetchFile } from '@/lib/files/file-server'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import type { FileResult } from '@/lib/files/file-system-types'
import { fileSystemKeys } from '@/lib/requests/query-keys'

export const FILE_SNAPSHOT_QUERY_GC_TIME_MS = 2 * 60 * 1000
export const FILE_SNAPSHOT_STALE_MS = 5_000

type FileSnapshotFetcher = (path: FilesystemPath, signal: AbortSignal) => Promise<FileResult>

type FileSnapshotQueryConfig = {
  readonly fetcher?: FileSnapshotFetcher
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
    queryFn: ({
      client,
      signal,
    }: {
      client: QueryClient
      signal: AbortSignal
    }): Promise<FileSnapshot> => {
      if (config.fetcher) return config.fetcher(path, signal)
      return fetchFile(path, signal, clientForQueryClient(client))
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
  const queryKey = fileSystemKeys.fileSnapshot(file.path)
  const query = queryClient
    .getQueryCache()
    .build<FileSnapshot, unknown, FileSnapshot, typeof queryKey>(
      queryClient,
      queryClient.defaultQueryOptions(fileSnapshotQueryOptions(file.path)),
    )
  query.setData(file, { manual: true, updatedAt: options.updatedAt })
  pruneFileSnapshotQueryCache(queryClient)
}

/** Removes the old entry before writing the new one, so a move never overfills the cache cap. */
export function moveFileSnapshotQueryData(
  queryClient: QueryClient,
  from: FilesystemPath,
  to: FilesystemPath,
) {
  const queryKey = fileSystemKeys.fileSnapshot(from)
  const file = queryClient.getQueryData<FileSnapshot>(queryKey)
  queryClient.removeQueries({ exact: true, queryKey })
  if (!file) return

  setFileSnapshotQueryData(queryClient, { ...file, path: to })
}

/**
 * Joins or starts a foreground file-snapshot read while holding a passive observer
 * so cancelling an unrelated hover interest cannot abort this caller's shared fetch.
 */
export async function ensureFileSnapshotQuery(
  queryClient: QueryClient,
  path: FilesystemPath,
  config: FileSnapshotQueryConfig = {},
) {
  const options = fileSnapshotQueryOptions(path, config)
  const observer = new QueryObserver<FileSnapshot>(queryClient, {
    ...options,
    enabled: false,
  })
  const unsubscribe = observer.subscribe(() => undefined)
  try {
    return await queryClient.query(options)
  } finally {
    unsubscribe()
    observer.destroy()
  }
}
