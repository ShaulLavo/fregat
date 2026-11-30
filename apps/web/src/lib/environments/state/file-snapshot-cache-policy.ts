import type { Query, QueryClient } from '@tanstack/react-query'
import { fileSystemKeys, isFileSnapshotQueryKey } from '@/lib/requests/query-keys'

const FILE_SNAPSHOT_QUERY_CACHE_LIMIT = 64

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

  const candidates = queries
    .filter((query) => !query.isActive())
    .sort(compareFileSnapshotQueriesForEviction)
  let removed = 0
  for (const query of candidates) {
    if (removed >= overflow) break

    queryClient.removeQueries({ exact: true, queryKey: query.queryKey })
    removed += 1
  }

  return removed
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
