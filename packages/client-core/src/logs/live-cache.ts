import type {
  LogEventDetailsById,
  LogEventDetail,
  LogEventSummary,
  LogHistoryPage,
  LogLiveStreamItem,
} from '@workspace/contracts'

type LiveEvent = Extract<LogLiveStreamItem, { kind: 'event' }>

type MergeLiveLogOptions = {
  detailsById?: LogEventDetailsById
  maxEvents?: number
}

export function mergeLiveLogItems(
  current: LogHistoryPage,
  items: readonly LiveEvent[],
  maxEvents?: number,
): LogHistoryPage
export function mergeLiveLogItems(
  current: LogHistoryPage | undefined,
  items: readonly LiveEvent[],
  maxEvents?: number,
): LogHistoryPage | undefined
export function mergeLiveLogItems(
  current: LogHistoryPage | undefined,
  items: readonly LiveEvent[],
  maxEvents = 500,
): LogHistoryPage | undefined {
  return mergeLiveLogEvents(
    current,
    items.map((item) => item.event),
    {
      detailsById: detailsByIdFromLiveItems(items),
      maxEvents,
    },
  )
}

export function mergeLiveLogEvents(
  current: LogHistoryPage,
  events: readonly LogEventSummary[],
  options?: MergeLiveLogOptions,
): LogHistoryPage
export function mergeLiveLogEvents(
  current: LogHistoryPage | undefined,
  events: readonly LogEventSummary[],
  options?: MergeLiveLogOptions,
): LogHistoryPage | undefined
export function mergeLiveLogEvents(
  current: LogHistoryPage | undefined,
  events: readonly LogEventSummary[],
  options: MergeLiveLogOptions = {},
): LogHistoryPage | undefined {
  if (!current) return current
  if (events.length === 0) return current

  const maxEvents = options.maxEvents ?? 500
  const existingIds = new Set(current.events.map((candidate) => candidate.id))
  const uniqueEvents: LogEventSummary[] = []
  for (const event of events) {
    if (existingIds.has(event.id)) continue

    existingIds.add(event.id)
    uniqueEvents.push(event)
  }
  if (uniqueEvents.length === 0) return current

  const mergedEvents = uniqueEvents
    .concat(current.events)
    .sort(compareLogEvents)
    .slice(0, maxEvents)

  return {
    ...current,
    detailsById: mergeDetailsByRetainedEvents(
      current.detailsById,
      options.detailsById ?? {},
      mergedEvents,
    ),
    events: mergedEvents,
  }
}

function detailsByIdFromLiveItems(items: readonly LiveEvent[]) {
  const detailsById: Record<string, LogEventDetail> = {}

  for (const item of items) {
    detailsById[item.event.id] = item.detail
  }

  return detailsById
}

function mergeDetailsByRetainedEvents(
  current: LogEventDetailsById,
  incoming: LogEventDetailsById,
  events: readonly LogEventSummary[],
) {
  const detailsById: Record<string, LogEventDetail> = {}

  for (const event of events) {
    const detail = incoming[event.id] ?? current[event.id]
    if (!detail) continue

    detailsById[event.id] = detail
  }

  return detailsById
}

function compareLogEvents(left: LogEventSummary, right: LogEventSummary) {
  const rightMs = Date.parse(right.timestamp)
  const leftMs = Date.parse(left.timestamp)
  if (Number.isFinite(rightMs) && Number.isFinite(leftMs) && rightMs !== leftMs)
    return rightMs - leftMs
  const timestamp = right.timestamp.localeCompare(left.timestamp)
  if (timestamp !== 0 || left.id === right.id) return timestamp
  return left.id < right.id ? 1 : -1
}
