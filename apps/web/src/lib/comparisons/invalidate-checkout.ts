import type { Query, QueryClient } from '@tanstack/react-query'
import { gitKeys } from '@/lib/requests/query-keys'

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
  const pending = new Set<Query>()
  const matching = queryClient.getQueryCache().findAll({
    queryKey: gitKeys.all,
    predicate: checkoutQuery,
  })
  for (const query of matching) {
    if (query.state.fetchStatus === 'idle' || !followsCheckoutRevision(query)) continue
    const request = query.promise
    if (!request) continue
    pending.add(query)
    query.invalidate()
    // Navigation can share this read, and it can pause offline while a write settles.
    void request
      .catch(() => undefined)
      .then(() =>
        queryClient.invalidateQueries(
          { queryKey: query.queryKey, exact: true, predicate: (candidate) => candidate === query },
          { cancelRefetch: false },
        ),
      )
  }

  return queryClient.invalidateQueries(
    { queryKey: gitKeys.all, predicate: (query) => !pending.has(query) && checkoutQuery(query) },
    { cancelRefetch: false },
  )
}
