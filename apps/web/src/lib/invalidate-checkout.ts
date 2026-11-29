import type { QueryClient, QueryFilters } from '@tanstack/react-query'
import { gitKeys } from '@/lib/query-keys'

export async function invalidateCheckout(
  queryClient: QueryClient,
  rootPath: string,
  viewRoot = rootPath,
) {
  const filters: QueryFilters = {
    queryKey: gitKeys.all,
    predicate: ({ queryKey }) => {
      const path = queryKey[2]
      if (path === rootPath || path === viewRoot) return true
      if (typeof path !== 'string' || !['diffs', 'file'].includes(String(queryKey[1]))) return false
      return rootPath === '' || path.startsWith(`${rootPath}/`)
    },
  }
  // TanStack coalesces a refetch with an initial read until the first result exists.
  await queryClient.cancelQueries(filters)
  return queryClient.invalidateQueries(filters)
}
