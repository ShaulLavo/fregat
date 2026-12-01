import type {
  LogEventDetailsById,
  LogEventDetail,
  LogEventSummary,
  LogEventsResult,
  LogLiveStreamItem,
} from '@workspace/contracts'

type LiveEvent = Extract<LogLiveStreamItem, { kind: 'event' }>

type MergeLiveLogOptions = {
  detailsById?: LogEventDetailsById
  maxEvents?: number
}

export function mergeLiveLogEvent(
  current: LogEventsResult | undefined,
  event: LogEventSummary,
  options: { detail?: LogEventDetail; maxEvents?: number } = {},
): LogEventsResult | undefined {
  const detailsById = options.detail ? { [event.id]: options.detail } : undefined

  return mergeLiveLogEvents(current, [event], {
    detailsById,
    maxEvents: options.maxEvents,
  })
}

export function mergeLiveLogItems<T extends LogEventsResult>(
  current: T,
  items: readonly LiveEvent[],
  maxEvents?: number,
): T
export function mergeLiveLogItems<T extends LogEventsResult>(
  current: T | undefined,
  items: readonly LiveEvent[],
  maxEvents?: number,
): T | undefined
export function mergeLiveLogItems<T extends LogEventsResult>(
  current: T | undefined,
  items: readonly LiveEvent[],
  maxEvents = 500,
): T | undefined {
  return mergeLiveLogEvents(
    current,
    items.map((item) => item.event),
    {
      detailsById: detailsByIdFromLiveItems(items),
      maxEvents,
    },
  )
}

export function mergeLiveLogEvents<T extends LogEventsResult>(
  current: T,
  events: readonly LogEventSummary[],
  options?: MergeLiveLogOptions,
): T
export function mergeLiveLogEvents<T extends LogEventsResult>(
  current: T | undefined,
  events: readonly LogEventSummary[],
  options?: MergeLiveLogOptions,
): T | undefined
export function mergeLiveLogEvents<T extends LogEventsResult>(
  current: T | undefined,
  events: readonly LogEventSummary[],
  options: MergeLiveLogOptions = {},
): T | undefined {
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
      current.detailsById ?? {},
      options.detailsById ?? {},
      mergedEvents,
    ),
    events: mergedEvents,
    total: current.total + uniqueEvents.length,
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
  const timestamp = right.timestamp.localeCompare(left.timestamp)
  if (timestamp !== 0 || left.id === right.id) return timestamp
  return left.id < right.id ? 1 : -1
}
