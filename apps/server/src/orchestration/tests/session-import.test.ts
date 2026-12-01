import { expect, test } from 'vitest'
import * as v from 'valibot'
import {
  ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  commandIdSchema,
  sessionIdSchema,
  type OrchestrationStreamFrame,
} from '@workspace/contracts'
import type { ProviderHistoryMessage } from '../../provider/types'
import { discoveryHistory, sessionImportFixture } from './factories/discovery'
import { sessionDetailMessages } from './session-detail-helpers'
import type { MultiplexedOrchestrationStream } from '../streams'

test('startup updates only imported chats and manual import selects one provider', async () => {
  const fixture = await sessionImportFixture()
  const { reconciler, source, row, sessionId, instance, otherInstance } = fixture
  const unseen = v.parse(sessionIdSchema, 'c92e79b6-c6cb-4b58-ae17-2a77a5bf721e')
  source.rows.push({ ...row, providerInstanceId: otherInstance, sessionId: unseen })
  try {
    reconciler.start()
    await reconciler.refresh()
    expect((await fixture.engine.shellSnapshot()).sessions).toEqual([])
    expect(source.reads).toEqual([])

    source.scans.length = 0
    expect(await reconciler.scan(instance)).toMatchObject({ imported: 1, messages: 2 })
    expect(source.scans).toEqual([instance])
    expect((await fixture.engine.shellSnapshot()).sessions.map((session) => session.id)).toEqual([
      sessionId,
    ])

    source.messages = discoveryHistory('External update')
    row.sourceUpdatedAt = '2026-09-05T01:00:00.000Z'
    expect(await reconciler.refresh()).toMatchObject({ imported: 0, refreshed: 1 })
    expect((await fixture.engine.shellSnapshot()).sessions.map((session) => session.id)).toEqual([
      sessionId,
    ])
    expect(
      sessionDetailMessages(await fixture.engine.sessionDetailSnapshot(sessionId))[0]?.text,
    ).toBe('External update')
    expect(source.reads).not.toContain(unseen)
  } finally {
    await fixture.close()
  }
})

test('imports long conversation text into SQL pagination and search without running a turn', async () => {
  const fixture = await sessionImportFixture()
  const { source, reconciler, sessionId, instance } = fixture
  const count = ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE + 3
  source.messages = Array.from({ length: count }, (_, index): ProviderHistoryMessage => ({
    sourceId: `source-${count - index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: index === 0 ? 'Buried kingfisher decision' : `Historical message ${index}`,
    createdAt: null,
  }))
  try {
    expect(await reconciler.scan(instance)).toMatchObject({ imported: 1, messages: count })
    const detail = await fixture.engine.sessionDetailSnapshot(sessionId)
    const detailMessages = sessionDetailMessages(detail)
    expect(detailMessages).toHaveLength(ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE)
    expect(detail.head.session.latestTurn).toBeNull()
    expect(detail.head.session.runtime).toBeNull()
    expect(detail.page.nextCursor).not.toBeNull()
    const earlier = await fixture.engine.sessionDetailPage({
      sessionId,
      historyGeneration: detail.historyGeneration,
      before: detail.page.nextCursor,
    })
    expect(earlier.status).toBe('ok')
    if (earlier.status !== 'ok') return
    const earlierMessages = earlier.page.rows
      .filter((row) => row.kind === 'message')
      .map((row) => row.message)
    expect(earlierMessages.concat(detailMessages).map((message) => message.text)).toEqual(
      source.messages.map((message) => message.text),
    )
    expect(fixture.search.search({ query: 'kingfisher' }).matches).toMatchObject([
      { sessionId, source: 'user', snippet: 'Buried kingfisher decision' },
    ])
    const events = (await fixture.engine.replay({ afterSequence: 0 })).events
    expect(events.some((event) => event.type === 'session.turn-start-requested')).toBe(false)
    const sequence = (await fixture.engine.shellSnapshot()).snapshotSequence
    expect(await reconciler.scan(instance)).toMatchObject({
      imported: 0,
      refreshed: 0,
      messages: 0,
    })
    expect((await fixture.engine.shellSnapshot()).snapshotSequence).toBe(sequence)
    expect(source.reads).toEqual([sessionId])
  } finally {
    await fixture.close()
  }
})

test('replaces rewritten history and accepts source A again after source B', async () => {
  const fixture = await sessionImportFixture()
  const { source, row, reconciler, sessionId, instance } = fixture
  const original = source.messages
  const originalUpdatedAt = row.sourceUpdatedAt
  try {
    await reconciler.scan(instance)
    const originalDetail = await fixture.engine.sessionDetailSnapshot(sessionId)
    source.messages = discoveryHistory('Replacement conversation').slice(0, 1)
    row.sourceUpdatedAt = '2026-09-05T02:00:00.000Z'
    await reconciler.refresh()
    expect(
      sessionDetailMessages(await fixture.engine.sessionDetailSnapshot(sessionId)).map(
        (message) => message.text,
      ),
    ).toEqual(['Replacement conversation'])
    expect(fixture.search.search({ query: 'Existing answer' }).matches).toEqual([])

    source.messages = original
    row.sourceUpdatedAt = originalUpdatedAt
    expect(await reconciler.refresh()).toMatchObject({ refreshed: 1, messages: 2 })
    expect(sessionDetailMessages(await fixture.engine.sessionDetailSnapshot(sessionId))).toEqual(
      sessionDetailMessages(originalDetail),
    )
    const events = (await fixture.engine.replay({ afterSequence: 0 })).events
    expect(events.filter((event) => event.type === 'session.history-imported')).toHaveLength(3)
  } finally {
    await fixture.close()
  }
})

test('stops external updates at the first Platform message even when source reading races it', async () => {
  const fixture = await sessionImportFixture()
  const { source, row, reconciler, sessionId, instance } = fixture
  try {
    await reconciler.scan(instance)
    source.messages = discoveryHistory('External text that must not replace Platform text')
    row.sourceUpdatedAt = '2026-09-05T03:00:00.000Z'
    source.beforeRead = async () => {
      await fixture.engine.dispatchClientCommand({
        type: 'session.turn.start',
        commandId: 'continue-imported-session',
        sessionId,
        turnId: 'platform-turn',
        message: { messageId: 'platform-message', role: 'user', text: 'Continue here' },
      })
    }
    expect(await reconciler.refresh()).toMatchObject({ refreshed: 0, messages: 0 })
    const texts = sessionDetailMessages(await fixture.engine.sessionDetailSnapshot(sessionId)).map(
      (message) => message.text,
    )
    expect(texts).toEqual(['Existing conversation', 'Existing answer', 'Continue here'])
    expect(fixture.engine.canImportSessionHistory(sessionId)).toBe(false)
    expect(await reconciler.scan(instance)).toMatchObject({
      skipped: { 'continued-in-platform': 1 },
    })

    await fixture.engine.dispatch({
      type: 'session.revert.complete',
      revertCommandId: v.parse(commandIdSchema, 'cmd-revert'),
      commandId: v.parse(commandIdSchema, 'revert-imported-turn'),
      sessionId,
      turnCount: 0,
      createdAt: '2026-09-05T04:00:00.000Z',
    })
    expect(
      (await fixture.engine.sessionDetailSnapshot(sessionId)).head.session.latestTurn,
    ).toBeNull()
    expect(fixture.engine.canImportSessionHistory(sessionId)).toBe(false)
    expect(
      await fixture.engine.importSessionHistory(sessionId, source.messages, row.sourceUpdatedAt),
    ).toBe(false)
  } finally {
    await fixture.close()
  }
})

test('does not create empty chat rows when a source has no conversation text', async () => {
  const fixture = await sessionImportFixture()
  try {
    fixture.source.messages = []
    expect(await fixture.reconciler.scan(fixture.instance)).toMatchObject({
      imported: 0,
      skipped: { 'no-conversation-text': 1 },
    })
    expect((await fixture.engine.shellSnapshot()).sessions).toEqual([])
  } finally {
    await fixture.close()
  }
})

test('history replacement sends a bounded reset snapshot to live and reconnecting session readers', async () => {
  const fixture = await sessionImportFixture()
  const { source, row, reconciler, sessionId, instance } = fixture
  const abort = new AbortController()
  await reconciler.scan(instance)
  const stream = await fixture.engine.openMultiplexedStream({
    sessions: [{ sessionId, interestGeneration: 1, afterSequence: 0 }],
    signal: abort.signal,
  })
  try {
    const initial = drainSessionFrames(stream, sessionId)
    expect(initial.map((frame) => frame.kind)).toEqual(['snapshot', 'synchronized'])
    const synchronized = initial[1]
    if (!synchronized || synchronized.kind !== 'synchronized') return

    source.messages = Array.from(
      { length: ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE + 5 },
      (_, index): ProviderHistoryMessage => ({
        sourceId: `stream-message-${index}`,
        role: 'assistant',
        text: `Replacement ${index}`,
        createdAt: null,
      }),
    )
    row.sourceUpdatedAt = '2026-09-05T05:00:00.000Z'
    await reconciler.refresh()

    const liveFrames = drainSessionFrames(stream, sessionId)
    const live = liveFrames.find((frame) => frame.kind === 'snapshot')
    expect(live).toMatchObject({ kind: 'snapshot', reset: true })
    if (!live || live.kind !== 'snapshot' || !('page' in live.snapshot)) return
    const liveMessages = sessionDetailMessages(live.snapshot)
    expect(liveMessages).toHaveLength(ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE)
    expect(liveMessages[0]?.text).toBe('Replacement 5')

    const resumed = await fixture.engine.openMultiplexedStream({
      shellAfterSequence: synchronized.sequence,
      sessions: [{ sessionId, interestGeneration: 2, afterSequence: synchronized.sequence }],
      signal: abort.signal,
    })
    try {
      const resumedFrames = drainSessionFrames(resumed, sessionId)
      const resumedSnapshot = resumedFrames.find((frame) => frame.kind === 'snapshot')
      expect(resumedSnapshot).toMatchObject({
        kind: 'snapshot',
        reset: true,
        snapshot: live.snapshot,
      })
    } finally {
      resumed.close()
    }
  } finally {
    abort.abort()
    stream.close()
    await fixture.close()
  }
})

function drainSessionFrames(
  stream: MultiplexedOrchestrationStream,
  sessionId: string,
): OrchestrationStreamFrame[] {
  const frames: OrchestrationStreamFrame[] = []
  let deliveryId = 1
  for (;;) {
    const ready = stream.pollNextReady()
    if (!ready) break
    stream.markScopeInFlight(ready.scopeKey, deliveryId)
    stream.ackScope(ready.scopeKey, deliveryId)
    deliveryId += 1
    if (ready.frame.scope.kind === 'session' && ready.frame.scope.sessionId === sessionId) {
      frames.push(ready.frame)
    }
  }
  return frames
}
