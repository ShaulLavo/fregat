import type { Query, QueryClient } from '@tanstack/react-query'
import { gitKeys } from '@/lib/query-keys'

const movingGitQueries = new Set([
  'branches',
  'branch-remote-state',
  'history',
  'pull-request-state',
  'statuses',
])

function followsCheckoutRevision({ queryKey }: Query) {
  const group = queryKey[1]
  if (group === 'diffs') return typeof queryKey[3] === 'boolean'
  return typeof group === 'string' && movingGitQueries.has(group)
}

export async function invalidateCheckout(
  queryClient: QueryClient,
  rootPath: string,
  viewRoot = rootPath,
) {
  const checkoutQuery = ({ queryKey }: Query) => {
    const path = queryKey[2]
    if (path === rootPath || path === viewRoot) return true
    if (typeof path !== 'string' || !['diffs', 'file'].includes(String(queryKey[1]))) return false
    return rootPath === '' || path.startsWith(`${rootPath}/`)
  }
  const pending = new Map<Query, Promise<unknown>>()
  const matching = queryClient.getQueryCache().findAll({
    queryKey: gitKeys.all,
    predicate: checkoutQuery,
  })
  for (const query of matching) {
    if (query.state.fetchStatus === 'idle' || !followsCheckoutRevision(query)) continue
    if (query.promise) pending.set(query, query.promise)
  }

  // Navigation can share a mounted query's promise. Refresh after that read publishes its result.
  const deferred = Array.from(pending, async ([query, promise]) => {
    await promise.catch(() => undefined)
    await queryClient.invalidateQueries(
      { queryKey: query.queryKey, exact: true, predicate: (candidate) => candidate === query },
      { cancelRefetch: false },
    )
  })
  const immediate = queryClient.invalidateQueries(
    { queryKey: gitKeys.all, predicate: (query) => !pending.has(query) && checkoutQuery(query) },
    { cancelRefetch: false },
  )
  await Promise.all(deferred.concat(immediate))
}
