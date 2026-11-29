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
  // Only active reads can restart immediately. File-at-ref reads also serve navigation directly.
  await queryClient.cancelQueries({
    queryKey: gitKeys.all,
    type: 'active',
    predicate: (query) => followsCheckoutRevision(query) && checkoutQuery(query),
  })
  return queryClient.invalidateQueries(
    { queryKey: gitKeys.all, predicate: checkoutQuery },
    { cancelRefetch: false },
  )
}
