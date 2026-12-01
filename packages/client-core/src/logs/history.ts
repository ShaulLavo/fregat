import type { QueryClient, QueryFunctionContext } from '@tanstack/query-core'
import type {
  LogDashboardFilters,
  LogEventSummary,
  LogHistoryPage,
  LogLiveStreamItem,
} from '@workspace/contracts'

import { createClientError } from '../errors'
import type { Client } from '../transport/client'
import { fetchLogHistory, subscribeLogEvents } from './api'
import { logFilterQuery } from './filters'
import { mergeLiveLogItems } from './live-cache'

export type LogHistoryData = LogHistoryPage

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
  readonly setupRetryDelaysMs?: readonly number[]
  readonly quietReconnectDelayMs?: number
}

// Covers ~17.5s of consecutive setup failures so an ordinary server restart reconnects cleanly.
const DEFAULT_SETUP_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 5_000, 5_000]
const DEFAULT_QUIET_RECONNECT_DELAY_MS = 500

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
      return response
    },
  }
}

export async function followLogHistory(input: FollowHistoryInput) {
  const key = logHistoryKey(input.filters)
  const retryDelays = input.setupRetryDelaysMs ?? DEFAULT_SETUP_RETRY_DELAYS_MS
  const quietDelay = input.quietReconnectDelayMs ?? DEFAULT_QUIET_RECONNECT_DELAY_MS
  // Keep accepted resume progress outside Query data so position-only polls never trigger re-renders.
  const progress = { resumeToken: input.token }
  let setupFailures = 0
  let error: unknown
  let delayMs = 0

  while (!input.signal.aborted) {
    const current = input.queryClient.getQueryData<LogHistoryData>(key)
    if (current?.token !== input.token) return
    if (delayMs > 0) await waitForReconnect(input.signal, delayMs)
    if (input.signal.aborted) return

    const outcome = await runConnectionAttempt(input, key, progress)
    if (outcome.status === 'done') return
    if (outcome.status === 'connected') {
      setupFailures = 0
      error = outcome.error
      delayMs = outcome.error === undefined ? quietDelay : (retryDelays[0] ?? quietDelay)
      continue
    }
    error = outcome.error
    if (setupFailures >= retryDelays.length) break
    delayMs = retryDelays[setupFailures] ?? quietDelay
    setupFailures += 1
  }

  if (!input.signal.aborted) input.onDisconnected?.(error)
}

async function runConnectionAttempt(
  input: FollowHistoryInput,
  key: ReturnType<typeof logHistoryKey>,
  progress: { resumeToken: string },
): Promise<{ status: 'done' | 'connected' | 'setup-failed'; error?: unknown }> {
  const state = { connected: false }
  try {
    const done = await consumeLiveStream(input, key, progress, state)
    if (done) return { status: 'done' }
    return { status: state.connected ? 'connected' : 'setup-failed' }
  } catch (cause) {
    if (input.signal.aborted) return { status: 'done' }
    return { status: state.connected ? 'connected' : 'setup-failed', error: cause }
  }
}

async function consumeLiveStream(
  input: FollowHistoryInput,
  key: ReturnType<typeof logHistoryKey>,
  progress: { resumeToken: string },
  state: { connected: boolean },
) {
  let events: LiveEvent[] = []
  for await (const item of subscribeLogEvents(
    input.filters,
    progress.resumeToken,
    input.signal,
    input.client,
    () => {
      state.connected = true
      input.onConnected?.()
    },
  )) {
    if (input.signal.aborted) return true
    if (item.kind === 'reset') {
      input.onReset()
      return true
    }
    if (item.kind === 'position') {
      progress.resumeToken = item.token
      applyBatch(input, key, events)
      events = []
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
) {
  if (items.length === 0) return
  const previous = input.queryClient.getQueryData<LogHistoryData>(key)
  if (previous?.token !== input.token) return
  const merged = mergeLiveLogItems(previous, items)
  if (merged === previous) return
  input.queryClient.setQueryData(key, merged)
  if (!input.onEvents) return
  const keys = new Set(previous.events.map((event) => event.id))
  const added = items.flatMap(({ event }) => {
    if (keys.has(event.id)) return []
    keys.add(event.id)
    return [event]
  })
  if (added.length > 0) input.onEvents(merged, added)
}

function waitForReconnect(signal: AbortSignal, ms: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(complete, ms)
    signal.addEventListener('abort', complete, { once: true })
    if (signal.aborted) complete()

    function complete() {
      clearTimeout(timer)
      signal.removeEventListener('abort', complete)
      resolve()
    }
  })
}
