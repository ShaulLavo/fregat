import { useQueryClient } from '@tanstack/react-query'
import { followLogHistory, logHistoryKey } from '@workspace/client-core/logs/history'
import type { LogDashboardFilters } from '@workspace/contracts'
import { useEffect, useEffectEvent } from 'react'

import { clientForQueryClient } from '@/lib/environments/state/query-clients'

export function useLogLive(filters: LogDashboardFilters, token: string | undefined) {
  const queryClient = useQueryClient()
  const follow = useEffectEvent((token: string, signal: AbortSignal) =>
    followLogHistory({
      filters,
      token,
      signal,
      queryClient,
      client: clientForQueryClient(queryClient),
      onReset: () => {
        void queryClient.invalidateQueries({ queryKey: logHistoryKey(filters), exact: true })
      },
    }),
  )

  useEffect(() => {
    if (!token) return
    const controller = new AbortController()
    void follow(token, controller.signal)
    return () => controller.abort()
  }, [queryClient, token])
}
