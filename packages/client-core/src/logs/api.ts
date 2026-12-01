import {
  logHistoryResultSchema,
  logLiveStreamItemSchema,
  type LogDashboardFilters,
  type LogHistoryResult,
  type LogLiveStreamItem,
} from '@workspace/contracts'
import * as v from 'valibot'

import type { Client } from '../transport/client'
import { parseEdenSseStream, requireEdenData } from '../transport/eden'
import { normalizeEdenDates } from '../transport/normalize-dates'
import { transportErrors } from '../transport/structured-errors'
import { createRpcError } from '../transport/rpc-error'
import { logFilterQuery } from './filters'

export async function fetchLogHistory(
  filters: LogDashboardFilters,
  signal: AbortSignal | undefined,
  client: Client,
  page: { token: string; cursor: string } | undefined = undefined,
): Promise<LogHistoryResult> {
  const response = await client._log.dashboard.history.get({
    fetch: { signal },
    query: { ...logFilterQuery(filters), limit: 300, ...page },
  })
  signal?.throwIfAborted()
  return v.parse(logHistoryResultSchema, normalizeEdenDates(requireEdenData(response)))
}

export async function* subscribeLogEvents(
  filters: LogDashboardFilters,
  token: string,
  signal: AbortSignal | undefined,
  client: Client,
  onConnected?: () => void,
): AsyncGenerator<LogLiveStreamItem> {
  const response = await client._log.dashboard.live.get({
    fetch: { signal },
    query: { ...logFilterQuery(filters), token },
  })
  if (response.error) throw createRpcError(response.error)
  if (!response.data)
    throw transportErrors.EDEN_STREAM_MISSING({
      label: 'Logs stream',
      internal: { filterKeys: Object.keys(logFilterQuery(filters)) },
    })

  onConnected?.()
  for await (const event of parseEdenSseStream(response.data)) {
    if (event.event === 'heartbeat') continue

    yield v.parse(logLiveStreamItemSchema, event.data)
  }
}
