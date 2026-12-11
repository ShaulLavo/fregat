import type { Query, QueryClient } from '@tanstack/react-query'
import { fileSystemKeys, isFileSnapshotQueryKey } from '@/lib/requests/query-keys'

const FILE_SNAPSHOT_QUERY_CACHE_LIMIT = 64
const foregroundReadersByClient = new WeakMap<QueryClient, Map<string, number>>()

export function acquireForegroundFileSnapshotReader(queryClient: QueryClient, path: string) {
  let readers = foregroundReadersByClient.get(queryClient)
  if (!readers) {
    readers = new Map()
    foregroundReadersByClient.set(queryClient, readers)
  }
  readers.set(path, (readers.get(path) ?? 0) + 1)

  let released = false
  return () => {
    if (released) return
    released = true
    const current = readers.get(path) ?? 0
    if (current <= 1) readers.delete(path)
    else readers.set(path, current - 1)
  }
}

function hasForegroundFileSnapshotReader(queryClient: QueryClient, path: string): boolean {
  return (foregroundReadersByClient.get(queryClient)?.get(path) ?? 0) > 0
}

export function installFileSnapshotQueryCachePolicy(queryClient: QueryClient) {
  let pruneQueued = false

  return queryClient.getQueryCache().subscribe((event) => {
    if (!isFileSnapshotQueryKey(event.query.queryKey)) return

    if (pruneQueued) return

    pruneQueued = true
    queueMicrotask(() => {
      pruneQueued = false
      pruneFileSnapshotQueryCache(queryClient)
    })
  })
}

export function pruneFileSnapshotQueryCache(
  queryClient: QueryClient,
  limit = FILE_SNAPSHOT_QUERY_CACHE_LIMIT,
) {
  const queries = fileSnapshotQueries(queryClient)
  const overflow = queries.length - limit
  if (overflow <= 0) return 0

  const candidates = queries.filter((query) => !isProtectedFileSnapshotQuery(queryClient, query))
  candidates.sort(compareFileSnapshotQueriesForEviction)
  let removed = 0
  for (const query of candidates) {
    if (removed >= overflow) break

    queryClient.removeQueries({ exact: true, queryKey: query.queryKey })
    removed += 1
  }

  return removed
}

function isProtectedFileSnapshotQuery(queryClient: QueryClient, query: Query): boolean {
  if (query.isActive()) return true
  if (query.state.fetchStatus === 'fetching') return true
  if (!isFileSnapshotQueryKey(query.queryKey)) return false
  return hasForegroundFileSnapshotReader(queryClient, query.queryKey[2])
}

function fileSnapshotQueries(queryClient: QueryClient) {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: fileSystemKeys.fileSnapshots() })
    .filter(isCachedFileSnapshotQuery)
}

function isCachedFileSnapshotQuery(query: Query) {
  if (!isFileSnapshotQueryKey(query.queryKey)) return false

  return query.state.data !== undefined
}

function compareFileSnapshotQueriesForEviction(left: Query, right: Query) {
  return left.state.dataUpdatedAt - right.state.dataUpdatedAt
}
