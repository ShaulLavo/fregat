import { useQueryClient } from '@tanstack/react-query'
import { followLogHistory, logHistoryKey } from '@workspace/client-core/logs/history'
import type { LogDashboardFilters } from '@workspace/contracts'
import { useEffect, useEffectEvent, useState } from 'react'

import { clientForQueryClient } from '@/lib/environments/state/query-clients'

export function useLogLive(filters: LogDashboardFilters, token: string | undefined) {
  const queryClient = useQueryClient()
  const [disconnectedToken, setDisconnectedToken] = useState<string | null>(null)
  const disconnected = token !== undefined && disconnectedToken === token

  const refreshHistory = useEffectEvent(() => {
    void queryClient.invalidateQueries({ queryKey: logHistoryKey(filters), exact: true })
  })

  const follow = useEffectEvent((liveToken: string, signal: AbortSignal) =>
    followLogHistory({
      filters,
      token: liveToken,
      signal,
      queryClient,
      client: clientForQueryClient(queryClient),
      onConnected: () =>
        setDisconnectedToken((current) => (current === liveToken ? null : current)),
      onReset: refreshHistory,
      onDisconnected: () => setDisconnectedToken(liveToken),
    }),
  )

  useEffect(() => {
    if (!token) return
    const controller = new AbortController()
    void follow(token, controller.signal)
    return () => controller.abort()
  }, [queryClient, token])

  useEffect(() => {
    if (!disconnected) return
    const recover = () => refreshHistory()
    window.addEventListener('online', recover)
    return () => window.removeEventListener('online', recover)
  }, [disconnected])

  return { disconnected }
}
