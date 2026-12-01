import { createObservableStore } from '@/host/state/observable-store'
import type { Client } from '@workspace/client-core/transport/client'
import { QueryClient } from '@tanstack/query-core'
import { followLogHistory, logHistoryQueryOptions } from '@workspace/client-core/logs/history'
import type {
  LogDashboardSummary,
  LogEventsResult,
  LogDashboardFilters,
} from '@workspace/contracts'
import { connectionFailure } from '@/connection/utils/failure'
import { addLogSummary } from '@/logs/utils/events'

type State = {
  kind: 'loading' | 'ready' | 'failed'
  result: LogEventsResult
  summary: LogDashboardSummary | null
  message: string
  live: boolean
}
export function createLogsWorkbench(client: Client) {
  const queryClient = new QueryClient()
  let controller = new AbortController()

  const store = createObservableStore<State>({
    kind: 'loading',
    result: { events: [], detailsById: {}, total: 0, nextCursor: null },
    summary: null,
    message: '',
    live: false,
  })
  const publish = store.replace
  async function refresh(filters: LogDashboardFilters = {}, paused = false) {
    if (store.disposed) return
    controller.abort()
    queryClient.clear()
    controller = new AbortController()
    const signal = controller.signal
    publish({
      ...store.value,
      kind: 'loading',
      result: { events: [], detailsById: {}, total: 0, nextCursor: null },
      message: '',
      live: false,
    })
    try {
      const result = await queryClient.query(logHistoryQueryOptions(filters, () => client))
      if (signal.aborted) return
      publish({ ...store.value, kind: 'ready', result, summary: result.summary })
      if (paused) return
      void followLogHistory({
        filters,
        signal,
        client,
        queryClient,
        token: result.token,
        onConnected: () => {
          if (!signal.aborted) publish({ ...store.value, live: true })
        },
        onEvents(snapshot, events) {
          const initial = store.value.summary ?? snapshot.summary
          const summary = events.reduce(
            (current, event) => addLogSummary(current, event, filters.slowMs ?? 500),
            initial,
          )
          publish({ ...store.value, result: snapshot, summary, live: true })
        },
        onReset: () => void refresh(filters, paused),
        onDisconnected(error) {
          const message = error
            ? connectionFailure(error).message
            : 'Live connection ended. Refresh to reconnect.'
          publish({ ...store.value, live: false, message })
        },
      })
    } catch (error) {
      if (!signal.aborted)
        publish({ ...store.value, kind: 'failed', message: connectionFailure(error).message })
    }
  }
  return {
    store: store.store,
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    refresh,
    dispose() {
      store.dispose()
      controller.abort()
      queryClient.clear()
    },
  }
}
