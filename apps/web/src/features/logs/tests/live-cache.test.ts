import { describe, expect, it } from 'vitest'
import type { LogEventDetail, LogEventSummary, LogHistoryPage } from '@workspace/contracts'

import { mergeLiveLogEvents, mergeLiveLogItems } from '@workspace/client-core/logs/live-cache'

describe('mergeLiveLogEvents', () => {
  it('prepends unique live events and preserves history metadata', () => {
    const current = historyPage([event({ id: 'old', timestamp: '2026-05-25T09:59:00.000Z' })])
    const next = mergeLiveLogEvents(current, [
      event({ id: 'new', timestamp: '2026-05-25T10:00:00.000Z' }),
    ])

    expect(next?.events.map((candidate) => candidate.id)).toEqual(['new', 'old'])
    expect(next?.token).toBe('view-1')
    expect(next?.nextCursor).toBe('cursor-1')
  })

  it('keeps the existing cache object when live events are empty or already present', () => {
    const current = historyPage([event({ id: 'same' })])

    expect(mergeLiveLogEvents(current, [])).toBe(current)
    expect(mergeLiveLogEvents(current, [event({ id: 'same' })])).toBe(current)
  })

  it('caps the retained live event window', () => {
    const current = historyPage([event({ id: 'a' }), event({ id: 'b' })])
    const next = mergeLiveLogEvents(current, [event({ id: 'c' })], { maxEvents: 2 })

    expect(next.events.map((candidate) => candidate.id)).toEqual(['c', 'b'])
    expect(next.nextCursor).toBe('cursor-1')
  })

  it('keeps the existing cache object when backdated live rows fall outside maxEvents', () => {
    const newest = event({ id: 'newest', timestamp: '2026-05-25T10:02:00.000Z' })
    const older = event({ id: 'older', timestamp: '2026-05-25T10:01:00.000Z' })
    const backdated = event({ id: 'backdated', timestamp: '2026-05-25T10:00:00.000Z' })
    const current = historyPage([newest, older], {
      newest: detail(newest, { row: 'newest' }),
      older: detail(older, { row: 'older' }),
    })

    expect(mergeLiveLogEvents(current, [backdated], { maxEvents: 2 })).toBe(current)
    const mergedItems = mergeLiveLogItems(
      current,
      [{ kind: 'event', event: backdated, detail: detail(backdated, { row: 'backdated' }) }],
      2,
    )
    expect(mergedItems.page).toBe(current)
    expect(mergedItems.added).toEqual([])
  })

  it('places late frames by timestamp and counts only new ids even without cached details', () => {
    const current = historyPage([event({ id: 'newest', timestamp: '2026-05-25T10:02:00.000Z' })])
    const next = mergeLiveLogEvents(current, [
      event({ id: 'late', timestamp: '2026-05-25T10:01:00.000Z' }),
      event({ id: 'newest', timestamp: '2026-05-25T10:02:00.000Z' }),
    ])

    expect(next.events.map((candidate) => candidate.id)).toEqual(['newest', 'late'])
  })

  it('orders tied timestamps by stable physical identity', () => {
    const current = historyPage([event({ id: 'old' })])
    const next = mergeLiveLogEvents(current, [event({ id: 'a' }), event({ id: 'b' })])

    expect(next.events.map((candidate) => candidate.id)).toEqual(['old', 'b', 'a'])
  })

  it('deduplicates events across the existing cache and current batch', () => {
    const oldEvent = event({ id: 'old', timestamp: '2026-05-25T09:59:00.000Z' })
    const newEvent = event({ id: 'new', timestamp: '2026-05-25T10:00:00.000Z' })
    const current = historyPage([oldEvent])
    const next = mergeLiveLogEvents(current, [oldEvent, newEvent, newEvent])

    expect(next.events.map((candidate) => candidate.id)).toEqual(['new', 'old'])
  })

  it('keeps raw details aligned with retained rows and returns added events through mergeLiveLogItems', () => {
    const eventA = event({ id: 'a' })
    const eventB = event({ id: 'b' })
    const current = historyPage([eventA, eventB], {
      a: detail(eventA, { retained: 'a' }),
      b: detail(eventB, { retained: 'b' }),
    })
    const liveEvent = event({ id: 'c' })
    const merged = mergeLiveLogItems(
      current,
      [{ kind: 'event', event: liveEvent, detail: detail(liveEvent, { live: true }) }],
      2,
    )

    expect(merged.added.map((candidate) => candidate.id)).toEqual(['c'])
    expect(Object.keys(merged.page.detailsById).toSorted()).toEqual(['b', 'c'])
    expect(merged.page.detailsById.c?.rawJson).toEqual({ live: true })
    expect(merged.page.detailsById.a).toBeUndefined()
  })
})

function historyPage(
  events: LogEventSummary[],
  detailsById: Record<string, LogEventDetail> = {},
): LogHistoryPage {
  return {
    kind: 'history',
    token: 'view-1',
    detailsById,
    events,
    nextCursor: 'cursor-1',
    facets: { areas: [], sources: [] },
    summary: {
      actions: [],
      areas: [],
      durationP95Ms: null,
      errorCount: 0,
      firstTimestamp: events.at(-1)?.timestamp ?? null,
      generatedAt: '2026-05-25T10:00:00.000Z',
      lastTimestamp: events[0]?.timestamp ?? null,
      levels: [],
      slowCount: 0,
      sources: [],
      timeline: [],
      total: events.length,
      warnCount: 0,
    },
  }
}

function event(overrides: Partial<LogEventSummary>): LogEventSummary {
  return {
    action: null,
    area: null,
    durationMs: null,
    environment: null,
    errorCode: null,
    errorMessage: null,
    errorName: null,
    id: 'event',
    level: 'info',
    message: null,
    method: null,
    operation: null,
    outcome: null,
    path: null,
    requestId: null,
    service: null,
    source: null,
    status: null,
    sessionId: null,
    timestamp: '2026-05-25T10:00:00.000Z',
    ...overrides,
  }
}

function detail(event: LogEventSummary, rawJson: Record<string, unknown>): LogEventDetail {
  return { event, rawJson }
}
