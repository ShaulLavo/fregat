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

type LiveEvent = Extract<LogLiveStreamItem, { kind: 'event' }>
type ResumeProgress = { readonly token: string; readonly resumeToken: string }
type FollowHistoryInput = {
  readonly filters: LogDashboardFilters
  readonly token: string
  readonly signal: AbortSignal
  readonly client: Client
  readonly queryClient: QueryClient
  readonly maxEvents?: number
  readonly onConnected?: () => void
  readonly onEvents?: (snapshot: LogHistoryPage, events: readonly LogEventSummary[]) => void
  readonly onReset: () => void
  readonly onDisconnected?: (error?: unknown) => void
  readonly setupRetryDelaysMs?: readonly number[]
  readonly quietReconnectDelayMs?: number
}

// Covers ~17.5s of consecutive setup failures so an ordinary server restart reconnects cleanly.
const DEFAULT_SETUP_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 5_000, 5_000]
const DEFAULT_QUIET_RECONNECT_DELAY_MS = 500

// Tied to TanStack's Query instance so accepted resume tokens persist across unmount/remount
// and cached filter round trips, stay out of observed Query row data, and evict with the query.
const resumeProgressByQuery = new WeakMap<object, ResumeProgress>()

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
    queryFn: async ({ signal, client }: QueryFunctionContext): Promise<LogHistoryPage> => {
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
  let setupFailures = 0
  let error: unknown
  let delayMs = 0

  while (!input.signal.aborted) {
    if (!readResumeToken(input.queryClient, key, input.token)) return
    if (delayMs > 0) await waitForReconnect(input.signal, delayMs)
    if (input.signal.aborted) return
    const resumeToken = readResumeToken(input.queryClient, key, input.token)
    if (!resumeToken) return

    const outcome = await runConnectionAttempt(input, key, resumeToken)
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
  resumeToken: string,
): Promise<{ status: 'done' | 'connected' | 'setup-failed'; error?: unknown }> {
  const state = { connected: false }
  try {
    const done = await consumeLiveStream(input, key, resumeToken, state)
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
  resumeToken: string,
  state: { connected: boolean },
) {
  let events: LiveEvent[] = []
  for await (const item of subscribeLogEvents(
    input.filters,
    resumeToken,
    input.signal,
    input.client,
    () => {
      state.connected = true
      input.onConnected?.()
    },
  )) {
    if (input.signal.aborted) return true
    if (item.kind === 'reset') {
      if (readResumeToken(input.queryClient, key, input.token)) input.onReset()
      return true
    }
    if (item.kind === 'position') {
      const accepted = applyBatch(input, key, events, item.token)
      events = []
      if (!accepted) return true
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
  const query = currentQuery(input.queryClient, key)
  const previous = query?.state.data
  if (!query || previous?.token !== input.token) {
    clearStaleProgress(query, input.token)
    return false
  }
  applyLiveItems(input, key, previous, items)
  // Accept the resume mark only after live state processing completes on the same baseline view.
  return recordResumeToken(input.queryClient, key, input.token, resumeToken)
}

function applyLiveItems(
  input: FollowHistoryInput,
  key: ReturnType<typeof logHistoryKey>,
  previous: LogHistoryPage,
  items: readonly LiveEvent[],
) {
  if (items.length === 0) return
  const { page, added } = mergeLiveLogItems(previous, items, input.maxEvents)
  if (page === previous) return
  input.queryClient.setQueryData(key, page)
  if (added.length > 0) input.onEvents?.(page, added)
}

function currentQuery(queryClient: QueryClient, key: ReturnType<typeof logHistoryKey>) {
  return queryClient.getQueryCache().find<LogHistoryPage>({ queryKey: key, exact: true })
}

function readResumeToken(
  queryClient: QueryClient,
  key: ReturnType<typeof logHistoryKey>,
  token: string,
) {
  const query = currentQuery(queryClient, key)
  if (!query || query.state.data?.token !== token) {
    clearStaleProgress(query, token)
    return null
  }
  const saved = resumeProgressByQuery.get(query)
  if (!saved) return token
  if (saved.token === token) return saved.resumeToken
  resumeProgressByQuery.delete(query)
  return token
}

function recordResumeToken(
  queryClient: QueryClient,
  key: ReturnType<typeof logHistoryKey>,
  token: string,
  resumeToken: string,
) {
  const query = currentQuery(queryClient, key)
  if (!query || query.state.data?.token !== token) {
    clearStaleProgress(query, token)
    return false
  }
  resumeProgressByQuery.set(query, { token, resumeToken })
  return true
}

function clearStaleProgress(query: object | undefined, token: string) {
  if (query && resumeProgressByQuery.get(query)?.token === token)
    resumeProgressByQuery.delete(query)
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
