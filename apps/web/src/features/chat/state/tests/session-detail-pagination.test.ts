import {
  ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  eventIdSchema,
  sessionIdSchema,
  type OrchestrationMessage,
  type OrchestrationSessionActivity,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationTimelineRow,
} from '@workspace/contracts'
import * as v from 'valibot'

import { CHAT_MESSAGE_CACHE_LIMIT } from '@workspace/client-core/chat/cache-constants'
import { createInitialChatProjectionSlice } from '@workspace/client-core/chat/types'
import {
  chatSessionEarlierPageInput,
  selectChatSessionHasEarlier,
} from '@workspace/client-core/chat/selectors'
import {
  applyChatProjectionSessionDelta,
  prependChatProjectionSessionDetailPage,
  syncChatProjectionSessionDetailSnapshot,
} from '@workspace/client-core/chat/writers'
import {
  chatMessage,
  sessionActivity,
  sessionDetailSnapshot,
} from '../../../../../test/factories/chat'
import { expect, test } from '../../../../../test/fixtures'

const SESSION_ID = v.parse(sessionIdSchema, 'ad686244-5b2e-59be-805f-ef86eac80feb')

test('a snapshot reporting earlier history exposes hasEarlier, while a complete one does not', () => {
  const full = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot(windowMessages(ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE), [], {
      hasEarlier: true,
    }),
  )
  const short = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot(windowMessages(3), [], { hasEarlier: false }),
  )

  expect(selectChatSessionHasEarlier(full, SESSION_ID)).toBe(true)
  expect(selectChatSessionHasEarlier(short, SESSION_ID)).toBe(false)
})

test('an unopened session offers the page rather than hiding reachable history', () => {
  expect(selectChatSessionHasEarlier(createInitialChatProjectionSlice(), SESSION_ID)).toBe(true)
})

test('the page request carries the server keyset cursor and history generation', () => {
  const cursor100 = { rowTime: createdAt(100), kind: 'message' as const, rowId: 'message-100' }
  const cursor98 = { rowTime: createdAt(98), kind: 'message' as const, rowId: 'message-98' }
  let state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot([message(100), message(101)], [], {
      hasEarlier: true,
      nextCursor: cursor100,
      historyGeneration: 2,
    }),
  )

  expect(chatSessionEarlierPageInput(state, SESSION_ID)).toEqual({
    sessionId: SESSION_ID,
    historyGeneration: 2,
    before: cursor100,
  })

  state = prependChatProjectionSessionDetailPage(
    state,
    page([message(98), message(99)], true, { historyGeneration: 2, nextCursor: cursor98 }),
  )

  expect(chatSessionEarlierPageInput(state, SESSION_ID)).toEqual({
    sessionId: SESSION_ID,
    historyGeneration: 2,
    before: cursor98,
  })
})

test('paging backwards prepends older turns in order and terminates on the last page', () => {
  let state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot([message(4), message(5)], [], { hasEarlier: true }),
  )

  state = prependChatProjectionSessionDetailPage(state, page([message(2), message(3)], true))
  expect(selectChatSessionHasEarlier(state, SESSION_ID)).toBe(true)

  state = prependChatProjectionSessionDetailPage(state, page([message(0), message(1)], false))

  expect(state.messageIdsBySessionId[SESSION_ID]).toEqual([
    'message-0',
    'message-1',
    'message-2',
    'message-3',
    'message-4',
    'message-5',
  ])
  expect(selectChatSessionHasEarlier(state, SESSION_ID)).toBe(false)
})

test('a page that overlaps the window is idempotent instead of duplicating rows', () => {
  let state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot([message(2), message(3)], [], { hasEarlier: true }),
  )

  state = prependChatProjectionSessionDetailPage(state, page([message(1), message(2)], false))
  state = prependChatProjectionSessionDetailPage(state, page([message(1), message(2)], false))

  expect(state.messageIdsBySessionId[SESSION_ID]).toEqual(['message-1', 'message-2', 'message-3'])
})

test('a live append that trims the front re-arms hasEarlier so trimmed rows stay reachable', () => {
  let state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot(windowMessages(3), [], { hasEarlier: false }),
  )
  expect(selectChatSessionHasEarlier(state, SESSION_ID)).toBe(false)

  // Fill an unpaged session to the cache ceiling via live deltas, then trim the front.
  const fillRows: OrchestrationTimelineRow[] = Array.from(
    { length: CHAT_MESSAGE_CACHE_LIMIT - 3 },
    (_, index) => {
      const item = message(1_000 + index)
      return {
        kind: 'message',
        rowId: item.id,
        rowTime: item.createdAt,
        changeSequence: 10,
        message: item,
      }
    },
  )
  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 10,
    historyGeneration: 0,
    upsertedRows: fillRows,
    deletedRows: [],
    rewindOutcomes: [],
  })
  expect(selectChatSessionHasEarlier(state, SESSION_ID)).toBe(false)

  const live = message(9_999)
  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 42,
    historyGeneration: 0,
    upsertedRows: [
      {
        kind: 'message',
        rowId: live.id,
        rowTime: live.createdAt,
        changeSequence: 42,
        message: live,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })

  expect(state.messageIdsBySessionId[SESSION_ID]?.length).toBe(CHAT_MESSAGE_CACHE_LIMIT)
  expect(state.messageIdsBySessionId[SESSION_ID]?.[0]).toBe('message-1')
  expect(state.messageIdsBySessionId[SESSION_ID]?.at(-1)).toBe('message-9999')
  expect(selectChatSessionHasEarlier(state, SESSION_ID)).toBe(true)
  expect(state.sessionNextCursorById[SESSION_ID]).toEqual({
    kind: 'message',
    rowTime: createdAt(1),
    rowId: 'message-1',
  })
})

test('an authoritative snapshot resets older pages and restores the server window', () => {
  const messages = windowMessages(ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE + 3)
  const snapshot = detailSnapshot(messages.slice(3), [], { hasEarlier: true })
  let state = syncChatProjectionSessionDetailSnapshot(createInitialChatProjectionSlice(), snapshot)
  state = prependChatProjectionSessionDetailPage(state, page(messages.slice(0, 3), false))
  state = syncChatProjectionSessionDetailSnapshot(state, { ...snapshot, snapshotSequence: 2 })
  expect(state.messageIdsBySessionId[SESSION_ID]).toEqual(messages.slice(3).map((row) => row.id))
  expect(selectChatSessionHasEarlier(state, SESSION_ID)).toBe(true)
})

test('a delayed older page from an earlier historyGeneration is ignored after a rewind reset', () => {
  const obsoleteActivity = sessionActivity({
    id: v.parse(eventIdSchema, 'obsolete-activity'),
    sessionId: SESSION_ID,
  })
  let state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot([message(2), message(3)], [obsoleteActivity], {
      historyGeneration: 1,
      hasEarlier: true,
    }),
  )
  const stalePage = page([message(0), message(1)], true, {
    activities: [obsoleteActivity],
    historyGeneration: 1,
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    detailSnapshot([message(10)], [], {
      snapshotSequence: 5,
      historyGeneration: 2,
      hasEarlier: false,
    }),
    { reset: true },
  )

  expect(prependChatProjectionSessionDetailPage(state, stalePage)).toBe(state)
  expect(state.messageIdsBySessionId[SESSION_ID]).toEqual(['message-10'])
  expect(state.activityIdsBySessionId[SESSION_ID]).toEqual([])
  expect(selectChatSessionHasEarlier(state, SESSION_ID)).toBe(false)
})

test('live appends do not invalidate a pending page or let it advance the detail sequence', () => {
  let state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    detailSnapshot([message(2)], [], { hasEarlier: true }),
  )
  const live3 = message(3)
  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 5,
    historyGeneration: 0,
    upsertedRows: [
      {
        kind: 'message',
        rowId: live3.id,
        rowTime: live3.createdAt,
        changeSequence: 5,
        message: live3,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })
  state = prependChatProjectionSessionDetailPage(state, page([message(1)], true))
  state = prependChatProjectionSessionDetailPage(
    state,
    page([message(0)], false, { snapshotSequence: 10 }),
  )

  expect(state.messageIdsBySessionId[SESSION_ID]).toEqual([
    'message-0',
    'message-1',
    'message-2',
    'message-3',
  ])
  expect(state.sessionDetailSequenceById[SESSION_ID]).toBe(5)

  const live4 = message(4)
  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 6,
    historyGeneration: 0,
    upsertedRows: [
      {
        kind: 'message',
        rowId: live4.id,
        rowTime: live4.createdAt,
        changeSequence: 6,
        message: live4,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })
  expect(state.messageIdsBySessionId[SESSION_ID]?.at(-1)).toBe('message-4')
})

function windowMessages(count: number) {
  return Array.from({ length: count }, (_, index) => message(index))
}

function message(index: number): OrchestrationMessage {
  return chatMessage({
    createdAt: createdAt(index),
    id: `message-${index}` as OrchestrationMessage['id'],
    sessionId: SESSION_ID,
    updatedAt: createdAt(index),
  })
}

function createdAt(index: number) {
  return new Date(Date.UTC(2026, 4, 24) + index * 1_000).toISOString()
}

function detailSnapshot(
  messages: OrchestrationMessage[],
  activities: OrchestrationSessionActivity[] = [],
  options: {
    snapshotSequence?: number
    historyGeneration?: number
    hasEarlier?: boolean
    nextCursor?: OrchestrationSessionDetailSnapshot['page']['nextCursor']
  } = {},
): OrchestrationSessionDetailSnapshot {
  return sessionDetailSnapshot({
    session: { id: SESSION_ID },
    messages,
    activities,
    snapshotSequence: options.snapshotSequence ?? 1,
    historyGeneration: options.historyGeneration ?? 0,
    hasEarlier: options.hasEarlier ?? false,
    nextCursor: options.nextCursor ?? null,
  })
}

function page(
  messages: OrchestrationMessage[],
  hasEarlier: boolean,
  options: {
    activities?: OrchestrationSessionActivity[]
    historyGeneration?: number
    snapshotSequence?: number
    nextCursor?: OrchestrationSessionDetailSnapshot['page']['nextCursor']
  } = {},
): OrchestrationSessionDetailSnapshot['page'] {
  const snapshotSequence = options.snapshotSequence ?? 1
  const rows: OrchestrationTimelineRow[] = ([] as OrchestrationTimelineRow[]).concat(
    messages.map((item): OrchestrationTimelineRow => ({
      kind: 'message',
      rowId: item.id,
      rowTime: item.createdAt,
      changeSequence: snapshotSequence,
      message: item,
    })),
    (options.activities ?? []).map((activity): OrchestrationTimelineRow => ({
      kind: 'activity',
      rowId: activity.id,
      rowTime: activity.createdAt,
      changeSequence: activity.sequence ?? snapshotSequence,
      activity,
    })),
  )
  return {
    sessionId: SESSION_ID,
    snapshotSequence,
    historyGeneration: options.historyGeneration ?? 0,
    rows,
    companions: [],
    hasEarlier,
    nextCursor: options.nextCursor ?? null,
  }
}
