import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { logHistoryQueryOptions } from '@workspace/client-core/logs/history'
import type { LogDashboardFilters } from '@workspace/contracts'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'

export function useLogHistory(filters: LogDashboardFilters, enabled: boolean) {
  return useQuery({
    ...logHistoryQueryOptions(filters, clientForQueryClient),
    enabled,
    notifyOnChangeProps: ['data', 'isPending', 'isError', 'isFetching', 'isPlaceholderData'],
    placeholderData: keepPreviousData,
  })
}
