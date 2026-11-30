import { queryOptions, useQuery } from '@tanstack/react-query'
import type { ComponentProps } from 'react'

import { ModuleLoadError } from '@/components/feedback/module-load-error'
import { SearchResultsLoading } from '@/features/search/components/results-loading'
import type { SearchPane } from '@/features/workspace/components/search-pane'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

const searchPaneQuery = queryOptions({
  queryKey: ['workspace-search', 'module'],
  queryFn: () => import('@/features/workspace/components/search-pane'),
  staleTime: 'static',
  structuralSharing: false,
  gcTime: Infinity,
  networkMode: 'always',
})

export function DeferredSearchPane(props: ComponentProps<typeof SearchPane>) {
  const query = useQuery(searchPaneQuery, resourceQueryClient)
  if (query.isPending) return <SearchResultsLoading label='Loading search' />
  if (query.isError) return <ModuleLoadError label='search' onRetry={() => void query.refetch()} />

  const { SearchPane: View } = query.data
  return <View {...props} />
}
