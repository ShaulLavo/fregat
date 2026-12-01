import type { QueryClient, QueryFunctionContext } from '@tanstack/query-core'
import type {
  LogDashboardFilters,
  LogEventSummary,
  LogHistoryResult,
  LogLiveStreamItem,
} from '@workspace/contracts'

import { createClientError } from '../errors'
import type { Client } from '../transport/client'
import { fetchLogHistory, subscribeLogEvents } from './api'
import { logFilterQuery } from './filters'
import { mergeLiveLogItems } from './live-cache'

export type LogHistoryData = Extract<LogHistoryResult, { kind: 'history' }> & {
  readonly resumeToken: string
  readonly total: number
}

type LiveEvent = Extract<LogLiveStreamItem, { kind: 'event' }>
type FollowHistoryInput = {
  readonly filters: LogDashboardFilters
  readonly token: string
  readonly signal: AbortSignal
  readonly client: Client
  readonly queryClient: QueryClient
  readonly onConnected?: () => void
  readonly onEvents?: (snapshot: LogHistoryData, events: readonly LogEventSummary[]) => void
  readonly onReset: () => void
  readonly onDisconnected?: (error?: unknown) => void
}

export function logHistoryKey(filters: LogDashboardFilters) {
  return ['logs', 'history', logFilterQuery(filters)] as const
}

export function logHistoryQueryOptions(
  filters: LogDashboardFilters,
  resolveClient: (client: QueryClient) => Client,
) {
  return {
    queryKey: logHistoryKey(filters),
    staleTime: 1_000,
    retry: 1,
    queryFn: async ({ signal, client }: QueryFunctionContext): Promise<LogHistoryData> => {
      const response = await fetchLogHistory(filters, signal, resolveClient(client))
      if (response.kind === 'reset')
        throw createClientError({
          code: 'logs.HISTORY_CHANGED',
          status: 409,
          message: 'The log history changed during refresh.',
          why: 'A retained log position expired.',
          fix: 'Refresh the log view.',
        })
      return { ...response, resumeToken: response.token, total: response.summary.total }
    },
  }
}

export async function followLogHistory(input: FollowHistoryInput) {
  const key = logHistoryKey(input.filters)
  let error: unknown
  let failures = 0
  let reconnect = false
  while (failures < 3) {
    const current = input.queryClient.getQueryData<LogHistoryData>(key)
    if (input.signal.aborted || current?.token !== input.token) return
    if (reconnect) await waitForReconnect(input.signal)
    if (input.signal.aborted) return
    reconnect = true
    const outcome = await runConnectionAttempt(input, key, current.resumeToken)
    if (outcome.status === 'done') return
    if (outcome.status === 'progressed') {
      failures = 0
      error = outcome.error
      continue
    }
    failures += 1
    error = outcome.error
  }
  if (!input.signal.aborted) input.onDisconnected?.(error)
}

async function runConnectionAttempt(
  input: FollowHistoryInput,
  key: ReturnType<typeof logHistoryKey>,
  resumeToken: string,
): Promise<{ status: 'done' | 'progressed' | 'disconnected'; error?: unknown }> {
  const state = { progressed: false }
  try {
    const done = await consumeLiveStream(input, key, resumeToken, state)
    if (done) return { status: 'done' }
    return { status: state.progressed ? 'progressed' : 'disconnected' }
  } catch (cause) {
    if (input.signal.aborted) return { status: 'done' }
    return { status: state.progressed ? 'progressed' : 'disconnected', error: cause }
  }
}

async function consumeLiveStream(
  input: FollowHistoryInput,
  key: ReturnType<typeof logHistoryKey>,
  resumeToken: string,
  state: { progressed: boolean },
) {
  let events: LiveEvent[] = []
  for await (const item of subscribeLogEvents(
    input.filters,
    resumeToken,
    input.signal,
    input.client,
    input.onConnected,
  )) {
    if (input.signal.aborted) return true
    if (item.kind === 'reset') {
      input.onReset()
      return true
    }
    if (item.kind === 'position') {
      applyBatch(input, key, events, item.token)
      events = []
      state.progressed = true
      continue
    }
    events.push(item)
  }
  return false
}

function applyBatch(
  input: FollowHistoryInput,
  key: ReturnType<typeof logHistoryKey>,
  items: readonly LiveEvent[],
  resumeToken: string,
) {
  const previous = input.queryClient.getQueryData<LogHistoryData>(key)
  if (previous?.token !== input.token) return
  const merged = mergeLiveLogItems(previous, items)
  const snapshot = { ...merged, resumeToken }
  input.queryClient.setQueryData(key, snapshot)
  if (!input.onEvents) return
  const keys = new Set(previous.events.map((event) => event.id))
  const added = items.flatMap(({ event }) => {
    if (keys.has(event.id)) return []
    keys.add(event.id)
    return [event]
  })
  input.onEvents(snapshot, added)
}

function waitForReconnect(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(complete, 500)
    signal.addEventListener('abort', complete, { once: true })
    if (signal.aborted) complete()

    function complete() {
      clearTimeout(timer)
      signal.removeEventListener('abort', complete)
      resolve()
    }
  })
}
