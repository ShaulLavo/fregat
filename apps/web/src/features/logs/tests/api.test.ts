import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type Client, getClient, setClient } from '@/lib/environments/client'
import * as api from '@workspace/client-core/logs/api'
import {
  followLogHistory,
  logHistoryKey,
  type LogHistoryData,
} from '@workspace/client-core/logs/history'

// Eden can hand back live `Date` objects for timestamp fields; the api layer must
// normalize them to ISO strings before valibot validation. A real server returns
// JSON strings and never exercises that branch, so we inject a crafted response
// through the real client seam (`setClient`) — no `mock.module`.
let previousClient: Client | undefined

function clientWith(overrides: unknown) {
  previousClient ??= getClient()
  setClient(overrides as unknown as Client)
}

// Restore whatever was installed before, never a fixed default: the dom project
// hands every file an in-process client, and a reset-to-production would swap a
// real server for a socket halfway through a file.
afterEach(() => {
  if (previousClient) setClient(previousClient)
  previousClient = undefined
})

describe('logs api', () => {
  it('normalizes Eden Date values before validating dashboard responses', async () => {
    const historyGet = vi.fn().mockResolvedValueOnce({
      data: {
        kind: 'history',
        token: 'view-token',
        nextCursor: null,
        events: [],
        detailsById: {},
        facets: { areas: [], sources: [] },
        summary: {
          actions: [],
          areas: [],
          durationP95Ms: null,
          errorCount: 0,
          firstTimestamp: new Date('2026-05-25T10:00:00.000Z'),
          generatedAt: new Date('2026-05-25T10:01:00.000Z'),
          lastTimestamp: new Date('2026-05-25T10:00:30.000Z'),
          levels: [],
          slowCount: 0,
          sources: [],
          timeline: [
            {
              end: new Date('2026-05-25T10:01:00.000Z'),
              error: 0,
              slow: 0,
              start: new Date('2026-05-25T10:00:00.000Z'),
              total: 1,
              warn: 0,
            },
          ],
          total: 1,
          warnCount: 0,
        },
      },
    })
    clientWith({ _log: { dashboard: { history: { get: historyGet } } } })

    const result = await api.fetchLogHistory(
      {
        since: '2026-05-25T10:00:00.000Z',
        slowMs: 500,
        areas: ['chat'],
        sources: ['be'],
      },
      undefined,
      getClient(),
    )

    if (result.kind !== 'history') throw new TypeError('Expected log history')
    expect(result.summary.generatedAt).toBe('2026-05-25T10:01:00.000Z')
    expect(result.summary.timeline[0].start).toBe('2026-05-25T10:00:00.000Z')
    expect(historyGet).toHaveBeenCalledExactlyOnceWith({
      fetch: { signal: undefined },
      query: {
        areas: ['chat'],
        levels: undefined,
        search: undefined,
        since: '2026-05-25T10:00:00.000Z',
        slowMs: 500,
        sources: ['be'],
        until: undefined,
        limit: 300,
      },
    })
  })

  it('normalizes Eden Date values in event result timestamps', async () => {
    const event = {
      action: 'git.status',
      area: 'git',
      durationMs: null,
      environment: null,
      errorCode: null,
      errorMessage: null,
      errorName: null,
      id: 'event-1',
      level: 'info',
      message: null,
      method: null,
      operation: null,
      outcome: null,
      path: null,
      requestId: null,
      service: null,
      source: 'client',
      status: null,
      sessionId: null,
      timestamp: new Date('2026-05-25T10:02:00.000Z'),
    } as const

    const historyGet = vi.fn().mockResolvedValueOnce({
      data: {
        kind: 'history',
        token: 'view-token',
        facets: { areas: [], sources: [] },
        summary: {
          actions: [],
          areas: [],
          sources: [],
          levels: [],
          timeline: [],
          durationP95Ms: null,
          errorCount: 0,
          warnCount: 0,
          slowCount: 0,
          total: 1,
          firstTimestamp: event.timestamp,
          lastTimestamp: event.timestamp,
          generatedAt: event.timestamp,
        },
        detailsById: {
          'event-1': {
            event,
            rawJson: { action: 'git.status' },
          },
        },
        events: [event],
        nextCursor: null,
        total: 1,
      },
    })
    clientWith({ _log: { dashboard: { history: { get: historyGet } } } })

    const result = await api.fetchLogHistory({}, undefined, getClient(), {
      token: 'view-token',
      cursor: 'stable-key',
    })
    if (result.kind !== 'history') throw new TypeError('Expected log history')

    expect(historyGet.mock.calls[0]?.[0]?.query).toMatchObject({
      token: 'view-token',
      cursor: 'stable-key',
    })
    expect(result.events[0].timestamp).toBe('2026-05-25T10:02:00.000Z')
    expect(result.detailsById['event-1']?.event.timestamp).toBe('2026-05-25T10:02:00.000Z')
  })

  it('resumes from the last committed live position after mid-batch disconnects and resets cleanly', async () => {
    const queryClient = new QueryClient()
    const filters = { areas: ['chat'] }
    const key = logHistoryKey(filters)
    const makeEvent = (id: string, seconds: number) => ({
      action: `live.${id}`,
      area: 'chat',
      durationMs: null,
      environment: null,
      errorCode: null,
      errorMessage: null,
      errorName: null,
      id,
      level: 'info' as const,
      message: null,
      method: null,
      operation: null,
      outcome: null,
      path: null,
      requestId: null,
      service: null,
      source: 'be',
      status: null,
      sessionId: null,
      timestamp: `2026-05-25T10:00:${String(seconds).padStart(2, '0')}.000Z`,
    })
    const seed = makeEvent('seed', 0)
    const initial: LogHistoryData = {
      kind: 'history',
      token: 'view-1',
      resumeToken: 'view-1',
      nextCursor: null,
      total: 1,
      events: [seed],
      detailsById: { seed: { event: seed, rawJson: { id: 'seed' } } },
      facets: { areas: [{ value: 'chat', count: 1 }], sources: [{ value: 'be', count: 1 }] },
      summary: {
        actions: [],
        areas: [{ value: 'chat', count: 1 }],
        durationP95Ms: null,
        errorCount: 0,
        firstTimestamp: seed.timestamp,
        generatedAt: seed.timestamp,
        lastTimestamp: seed.timestamp,
        levels: [{ value: 'info', count: 1 }],
        slowCount: 0,
        sources: [{ value: 'be', count: 1 }],
        timeline: [],
        total: 1,
        warnCount: 0,
      },
    }
    queryClient.setQueryData(key, initial)

    const e1 = makeEvent('e1', 1)
    const e2 = makeEvent('e2', 2)
    const e3 = makeEvent('e3', 3)
    const seenTokens: string[] = []
    const liveGet = vi.fn().mockImplementation(async ({ query }: { query: { token: string } }) => {
      seenTokens.push(query.token)
      if (query.token === 'view-1') {
        return {
          data: (async function* () {
            yield {
              event: 'event',
              data: { kind: 'event', event: e1, detail: { event: e1, rawJson: {} } },
            }
            yield { event: 'position', data: { kind: 'position', token: 'pos-1' } }
            // Uncommitted event before sudden disconnect must not be applied early.
            yield {
              event: 'event',
              data: { kind: 'event', event: e2, detail: { event: e2, rawJson: {} } },
            }
          })(),
        }
      }
      if (query.token === 'pos-1') {
        return {
          data: (async function* () {
            yield {
              event: 'event',
              data: { kind: 'event', event: e2, detail: { event: e2, rawJson: {} } },
            }
            yield { event: 'position', data: { kind: 'position', token: 'pos-2' } }
          })(),
        }
      }
      return {
        data: (async function* () {
          yield {
            event: 'event',
            data: { kind: 'event', event: e3, detail: { event: e3, rawJson: {} } },
          }
          yield { event: 'position', data: { kind: 'position', token: 'pos-3' } }
          yield { event: 'reset', data: { kind: 'reset', reason: 'history-changed' } }
        })(),
      }
    })
    const client = { _log: { dashboard: { live: { get: liveGet } } } } as unknown as Client
    const onReset = vi.fn()
    const onDisconnected = vi.fn()
    const stop = new AbortController()

    await followLogHistory({
      client,
      filters,
      onDisconnected,
      onReset,
      queryClient,
      signal: stop.signal,
      token: 'view-1',
    })

    const final = queryClient.getQueryData<LogHistoryData>(key)
    expect(seenTokens).toEqual(['view-1', 'pos-1', 'pos-2'])
    expect(final?.events.map((candidate) => candidate.id)).toEqual(['e3', 'e2', 'e1', 'seed'])
    expect(final?.resumeToken).toBe('pos-3')
    expect(final?.total).toBe(4)
    expect(onReset).toHaveBeenCalledTimes(1)
    expect(onDisconnected).not.toHaveBeenCalled()
  })
})
