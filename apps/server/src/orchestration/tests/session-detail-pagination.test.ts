import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as v from 'valibot'
import {
  commandIdSchema,
  ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  type OrchestrationTimelineCursor,
  type OrchestrationTimelineRow,
} from '@workspace/contracts'
import { createMetadataDatabase } from '../../db/client'
import { initializePlatformDatabase } from '../../db/initialize'
import * as schema from '../../db/schema'
import { OrchestrationEngine } from '../engine'
import { OrchestrationEventStore } from '../event-store'
import { OrchestrationProjectionPipeline } from '../projection-pipeline'
import { OrchestrationSnapshotQuery } from '../snapshot-query'
import {
  activityAppendedEvent,
  createProjectionFixture,
  messageSentEvent,
  pendingEvent,
  proposedPlanUpsertedEvent,
  sessionBootstrapEvents,
  turnDiffCompletedEvent,
  turnStartEvent,
  SESSION_ID,
} from './factories/projection'

const MESSAGE_COUNT = 5_000
const ACTIVITY_COUNT = 320
const SEED_TIMEOUT_MS = 60_000
const attachment = {
  id: 'transcript-notes',
  type: 'file',
  mimeType: 'text/plain',
  name: 'notes.txt',
  sizeBytes: 16,
}

/**
 * Seeded once: every test here is a read, and re-projecting five thousand events
 * per test is what turns a pagination suite into a minute of wall clock. The
 * timeout is generous because the seed runs the real event store and projector,
 * which under a fully parallel suite is far slower than it is alone.
 */
let fixture: ReturnType<typeof createProjectionFixture>
let snapshots: OrchestrationSnapshotQuery

beforeAll(() => {
  fixture = createProjectionFixture()
  snapshots = fixture.snapshots
  fixture.pipeline.applyEvents(fixture.append(sessionBootstrapEvents()))
  fixture.pipeline.applyEvents(
    fixture.append(
      Array.from({ length: MESSAGE_COUNT }, (_, index) =>
        messageSentEvent({
          createdAt: messageCreatedAt(index),
          messageId: messageId(index),
          role: index === 0 ? 'system' : 'assistant',
          attachments: index === 1 ? [attachment] : [],
          streaming: false,
          text: `message ${index}`,
        }),
      ),
    ),
  )
  fixture.pipeline.applyEvents(
    fixture.append(
      Array.from({ length: ACTIVITY_COUNT }, (_, index) =>
        activityAppendedEvent({ createdAt: activityCreatedAt(index), id: activityId(index) }),
      ),
    ),
  )
  fixture.pipeline.applyEvents(
    fixture.append([
      proposedPlanUpsertedEvent({ planId: 'plan-1', planMarkdown: 'Prepare' }),
      proposedPlanUpsertedEvent({ planId: 'plan-2', planMarkdown: 'Review' }),
    ]),
  )
}, SEED_TIMEOUT_MS)

afterAll(() => {
  fixture.close()
})

it('exports a single SQLite snapshot when an import commits between reads', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fregat-transcript-'))
  const databasePath = join(directory, 'metadata.sqlite')
  const writer = createMetadataDatabase({ databasePath })
  const reader = createMetadataDatabase({ databasePath })
  try {
    initializePlatformDatabase(writer.db)
    const store = new OrchestrationEventStore(writer.db)
    const pipeline = new OrchestrationProjectionPipeline(writer.db, store)
    const oldPlan = { planId: 'old-plan', planMarkdown: 'Original plan' }
    pipeline.applyEvents(
      store.append(
        sessionBootstrapEvents().concat([
          messageSentEvent({ messageId: 'old-message', text: 'Original', streaming: false }),
          activityAppendedEvent({ id: 'old-activity' }),
          proposedPlanUpsertedEvent(oldPlan),
        ]),
      ),
    )
    const original = new OrchestrationSnapshotQuery(reader.db).sessionTranscript(SESSION_ID)
    let replaced = false
    const replace = () => {
      const createdAt = '2026-05-27T00:00:00.000Z'
      writer.db.transaction(() => {
        pipeline.applyEvents(
          store.append([
            pendingEvent('session.history-imported', {
              sessionId: SESSION_ID,
              sourceUpdatedAt: createdAt,
              messages: [
                {
                  id: 'replacement-message',
                  role: 'assistant',
                  text: 'Replacement',
                  attachments: [],
                  createdAt,
                  turnId: null,
                },
              ],
            }),
            activityAppendedEvent({ id: 'new-activity', createdAt }),
            proposedPlanUpsertedEvent({
              planId: 'new-plan',
              planMarkdown: 'New plan',
              createdAt,
            }),
          ]),
        )
      })
    }
    const database = drizzle({
      client: reader.db.$client,
      schema,
      logger: {
        logQuery(query) {
          if (replaced || !query.includes('from "projection_session_messages"')) return
          replaced = true
          replace()
        },
      },
    })
    const readerSnapshots = new OrchestrationSnapshotQuery(database)
    expect(readerSnapshots.sessionTranscript(SESSION_ID)).toEqual(original)
    expect(replaced).toBe(true)
    const next = readerSnapshots.sessionTranscript(SESSION_ID)
    expect(next.session.messages.map(({ text }) => text)).toEqual(['Replacement'])
    expect(next.session.activities.map(({ id }) => id)).toEqual(['old-activity', 'new-activity'])
    expect(next.proposedPlans.map(({ id }) => id)).toEqual(['old-plan', 'new-plan'])
  } finally {
    reader.close()
    writer.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('session detail pagination', () => {
  it('opens a five thousand message session on a bounded window', () => {
    const detail = snapshots.sessionDetailSnapshot(SESSION_ID)

    expect(detail.page.rows).toHaveLength(ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE)
    expect(detail.page.hasEarlier).toBe(true)
    expect(detail.page.nextCursor).not.toBeNull()
  })

  it('walks backwards in order until the session is exhausted, reaching every row', () => {
    const detail = snapshots.sessionDetailSnapshot(SESSION_ID)
    const rows = [...detail.page.rows]
    let cursor = detail.page.nextCursor
    let pages = 0

    while (pages < MESSAGE_COUNT && cursor) {
      const result = snapshots.sessionDetailPage({
        before: cursor,
        historyGeneration: detail.historyGeneration,
        sessionId: SESSION_ID,
      })
      expect(result.status).toBe('ok')
      if (result.status !== 'ok') break
      pages += 1
      expect(result.page.rows.length).toBeLessThanOrEqual(ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE)
      rows.unshift(...result.page.rows)
      cursor = result.page.nextCursor
      if (!result.page.hasEarlier) break
    }

    const messages = rows.filter((row) => row.kind === 'message').map((row) => row.message.id)
    const activities = rows.filter((row) => row.kind === 'activity').map((row) => row.activity.id)
    const plans = rows
      .filter((row) => row.kind === 'proposed-plan')
      .map((row) => row.proposedPlan.id)

    // The walk terminated on `hasEarlier`, not on the loop guard.
    expect(pages).toBeLessThan(MESSAGE_COUNT)
    expect(messages).toEqual(Array.from({ length: MESSAGE_COUNT }, (_, index) => messageId(index)))
    expect(activities).toEqual(
      Array.from({ length: ACTIVITY_COUNT }, (_, index) => activityId(index)),
    )
    expect(plans).toEqual(['plan-1', 'plan-2'])
  })

  it('reports no earlier rows once the walk reaches the start of the session', () => {
    const detail = snapshots.sessionDetailSnapshot(SESSION_ID)
    const result = snapshots.sessionDetailPage({
      before: { rowTime: messageCreatedAt(5), kind: 'message', rowId: messageId(5) },
      historyGeneration: detail.historyGeneration,
      limit: 10,
      sessionId: SESSION_ID,
    })

    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return
    expect(
      result.page.rows.filter((row) => row.kind === 'message').map((row) => row.message.id),
    ).toEqual(Array.from({ length: 5 }, (_, index) => messageId(index)))
    expect(result.page.hasEarlier).toBe(false)
  })

  it('reads the whole session for a transcript, oldest first', () => {
    const transcript = snapshots.sessionTranscript(SESSION_ID)

    expect(transcript.session.messages).toHaveLength(MESSAGE_COUNT)
    expect(transcript.session.messages[0]?.id).toBe(messageId(0))
    expect(transcript.session.messages[0]?.role).toBe('system')
    expect(transcript.session.messages[1]?.attachments).toEqual([attachment])
    expect(transcript.session.messages.at(-1)?.id).toBe(messageId(MESSAGE_COUNT - 1))
    expect(transcript.session.activities).toHaveLength(ACTIVITY_COUNT)
    expect(transcript.session.activities[0]?.id).toBe(activityId(0))
    expect(transcript.proposedPlans.map((plan) => plan.planMarkdown)).toEqual(['Prepare', 'Review'])
    expect(() => snapshots.sessionTranscript('missing-session')).toThrow()
  })

  it('rejects a page read for a session that does not exist', () => {
    expect(() =>
      snapshots.sessionDetailPage({
        sessionId: '00000000-0000-4000-8000-000000999999',
        historyGeneration: 0,
      }),
    ).toThrow()
  })

  it('is reachable from the engine, which is what the RPC method calls', async () => {
    const engine = new OrchestrationEngine(fixture.database)
    const detail = await engine.sessionDetailSnapshot(SESSION_ID)
    const result = await engine.sessionDetailPage({
      historyGeneration: detail.historyGeneration,
      limit: 3,
      sessionId: SESSION_ID,
    })

    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return
    expect(result.page.rows).toHaveLength(3)
    expect(result.page.hasEarlier).toBe(true)
  })
})

describe('bounded head, 5-way keyset history, generations, and rewind outcomes', () => {
  it('walks all 5 row kinds across tied timestamps with exact order and zero duplicates', () => {
    const local = createProjectionFixture()
    try {
      const tiedTime = '2026-06-01T00:01:00.000Z'
      local.pipeline.applyEvents(
        local.append(
          sessionBootstrapEvents().concat([
            // Tied timestamp across all 5 kinds!
            turnStartEvent('turn-1', tiedTime),
            messageSentEvent({
              messageId: 'message-user-turn-1',
              role: 'user',
              text: 'prompt 1',
              turnId: 'turn-1',
              createdAt: tiedTime,
              streaming: false,
            }),
            activityAppendedEvent({
              id: 'act-1',
              turnId: 'turn-1',
              createdAt: tiedTime,
            }),
            proposedPlanUpsertedEvent({
              planId: 'plan-1',
              planMarkdown: 'Step 1',
              turnId: 'turn-1',
              createdAt: tiedTime,
              updatedAt: tiedTime,
            }),
            turnDiffCompletedEvent({
              turnId: 'turn-1',
              checkpointTurnCount: 1,
              assistantMessageId: null,
              completedAt: tiedTime,
            }),
            // Second turn later in time with an assistant message + checkpoint whose row_time anchors to assistant message.
            turnStartEvent('turn-2', '2026-06-01T00:02:00.000Z'),
            messageSentEvent({
              messageId: 'message-user-turn-2',
              role: 'user',
              text: 'prompt 2',
              turnId: 'turn-2',
              createdAt: '2026-06-01T00:02:00.000Z',
              streaming: false,
            }),
            messageSentEvent({
              messageId: 'msg-asst-2',
              role: 'assistant',
              text: 'reply 2',
              turnId: 'turn-2',
              createdAt: '2026-06-01T00:02:05.000Z',
              streaming: false,
            }),
            turnDiffCompletedEvent({
              turnId: 'turn-2',
              checkpointTurnCount: 2,
              assistantMessageId: 'msg-asst-2',
              completedAt: '2026-06-01T00:02:10.000Z',
            }),
          ]),
        ),
      )

      const collected: OrchestrationTimelineRow[] = []
      const initial = local.snapshots.sessionDetailSnapshot(SESSION_ID)
      expect(initial.head.actionableProposedPlan?.id).toBe('plan-1')

      // Walk with tiny page size = 2 so every kind boundary and companion split is exercised!
      let cursor: OrchestrationTimelineCursor | null = null
      let iterations = 0
      while (iterations < 20) {
        const res = local.snapshots.sessionDetailPage({
          sessionId: SESSION_ID,
          historyGeneration: initial.historyGeneration,
          before: cursor,
          limit: 2,
        })
        expect(res.status).toBe('ok')
        if (res.status !== 'ok') break
        collected.unshift(...res.page.rows)
        cursor = res.page.nextCursor
        iterations += 1
        if (!res.page.hasEarlier) break
      }

      // 5 rows at tiedTime (turn, message, activity, proposed-plan, checkpoint) + 4 rows for turn-2.
      expect(collected.map((row) => `${row.kind}:${row.rowId}`)).toEqual([
        'turn:turn-1',
        'message:message-user-turn-1',
        'activity:act-1',
        'proposed-plan:plan-1',
        'checkpoint:turn-1',
        'turn:turn-2',
        'message:message-user-turn-2',
        'message:msg-asst-2',
        'checkpoint:turn-2',
      ])
      // Checkpoint for turn-2 anchored to assistant message createdAt (00:02:05), not completedAt (00:02:10).
      expect(collected.at(-1)?.rowTime).toBe('2026-06-01T00:02:05.000Z')

      // Companion hydration: requesting newest 1 row (checkpoint:turn-2) attaches turn:turn-2 without advancing nextCursor!
      const newestOne = local.snapshots.sessionDetailPage({
        sessionId: SESSION_ID,
        historyGeneration: initial.historyGeneration,
        before: null,
        limit: 1,
      })
      expect(newestOne.status).toBe('ok')
      if (newestOne.status === 'ok') {
        expect(newestOne.page.rows.map((r) => `${r.kind}:${r.rowId}`)).toEqual([
          'checkpoint:turn-2',
        ])
        expect(newestOne.page.companions.map((r) => `${r.kind}:${r.rowId}`)).toEqual([
          'turn:turn-2',
        ])
        expect(newestOne.page.nextCursor).toEqual({
          rowTime: '2026-06-01T00:02:05.000Z',
          kind: 'checkpoint',
          rowId: 'turn-2',
        })
      }
    } finally {
      local.close()
    }
  })

  it('handles empty, plan-only, and checkpoint-only sessions cleanly', () => {
    const empty = createProjectionFixture()
    const planOnly = createProjectionFixture()
    const checkpointOnly = createProjectionFixture()
    try {
      empty.pipeline.applyEvents(empty.append(sessionBootstrapEvents()))
      const emptySnap = empty.snapshots.sessionDetailSnapshot(SESSION_ID)
      expect(emptySnap.page.rows).toEqual([])
      expect(emptySnap.page.hasEarlier).toBe(false)
      expect(emptySnap.page.nextCursor).toBeNull()

      planOnly.pipeline.applyEvents(
        planOnly.append(
          sessionBootstrapEvents().concat([
            proposedPlanUpsertedEvent({ planId: 'plan-only-1', planMarkdown: 'Only a plan' }),
          ]),
        ),
      )
      const planSnap = planOnly.snapshots.sessionDetailSnapshot(SESSION_ID)
      expect(planSnap.page.rows.map((r) => `${r.kind}:${r.rowId}`)).toEqual([
        'proposed-plan:plan-only-1',
      ])
      expect(planSnap.head.actionableProposedPlan?.id).toBe('plan-only-1')

      checkpointOnly.pipeline.applyEvents(
        checkpointOnly.append(
          sessionBootstrapEvents().concat([
            turnDiffCompletedEvent({ turnId: 'cp-1', checkpointTurnCount: 1 }),
            turnDiffCompletedEvent({ turnId: 'cp-2', checkpointTurnCount: 2 }),
            turnDiffCompletedEvent({ turnId: 'cp-3', checkpointTurnCount: 3 }),
          ]),
        ),
      )
      const cpPage1 = checkpointOnly.snapshots.sessionCheckpoints({
        sessionId: SESSION_ID,
        limit: 2,
      })
      expect(cpPage1.checkpoints.map((c) => c.checkpointTurnCount)).toEqual([2, 3])
      expect(cpPage1.hasEarlier).toBe(true)
      expect(cpPage1.nextBeforeTurnCount).toBe(2)

      const cpPage2 = checkpointOnly.snapshots.sessionCheckpoints({
        sessionId: SESSION_ID,
        beforeTurnCount: cpPage1.nextBeforeTurnCount,
        limit: 2,
      })
      expect(cpPage2.checkpoints.map((c) => c.checkpointTurnCount)).toEqual([1])
      expect(cpPage2.hasEarlier).toBe(false)
    } finally {
      empty.close()
      planOnly.close()
      checkpointOnly.close()
    }
  })

  it('rejects stale historyGeneration with history-changed after revert or import and projects rewind outcomes', async () => {
    const local = createProjectionFixture()
    try {
      local.pipeline.applyEvents(
        local.append(
          sessionBootstrapEvents().concat([
            turnStartEvent('turn-1', '2026-06-01T00:01:00.000Z'),
            messageSentEvent({
              messageId: 'message-user-turn-1',
              role: 'user',
              text: 'first',
              turnId: 'turn-1',
              createdAt: '2026-06-01T00:01:00.000Z',
              streaming: false,
            }),
            turnDiffCompletedEvent({ turnId: 'turn-1', checkpointTurnCount: 1 }),
            turnStartEvent('turn-2', '2026-06-01T00:02:00.000Z'),
            messageSentEvent({
              messageId: 'message-user-turn-2',
              role: 'user',
              text: 'second',
              turnId: 'turn-2',
              createdAt: '2026-06-01T00:02:00.000Z',
              streaming: false,
            }),
            turnDiffCompletedEvent({ turnId: 'turn-2', checkpointTurnCount: 2 }),
          ]),
        ),
      )

      const beforeSnap = local.snapshots.sessionDetailSnapshot(SESSION_ID)
      expect(beforeSnap.historyGeneration).toBe(0)

      // Failed rewind #1
      const failCommandId = v.parse(commandIdSchema, 'cmd-rewind-fail')
      const failReq = local.append([
        {
          ...pendingEvent(
            'session.checkpoint-revert-requested',
            {
              sessionId: SESSION_ID,
              turnCount: 1,
              restoreFiles: true,
              createdAt: '2026-06-01T00:03:00.000Z',
            },
            '2026-06-01T00:03:00.000Z',
          ),
          commandId: failCommandId,
        },
      ])
      local.pipeline.applyEvents(failReq)
      expect(
        local.snapshots.rewindOutcome({ sessionId: SESSION_ID, commandId: failCommandId }).outcome,
      ).toMatchObject({ status: 'pending', restoreFiles: true, turnCount: 1 })

      const failDone = local.append([
        activityAppendedEvent({
          id: 'act-revert-failed',
          kind: 'checkpoint.revert.failed',
          summary: 'Git conflict',
          payload: {
            commandId: failCommandId,
            turnCount: 1,
            restoreFiles: true,
            detail: 'Dirty worktree',
          },
        }),
      ])
      local.pipeline.applyEvents(failDone)
      expect(
        local.snapshots.rewindOutcome({ sessionId: SESSION_ID, commandId: failCommandId }).outcome,
      ).toMatchObject({ status: 'failed', error: 'Dirty worktree', restoreFiles: true })

      // Succeeded rewind #2
      const okCommandId = v.parse(commandIdSchema, 'cmd-rewind-ok')
      const okReq = local.append([
        {
          ...pendingEvent(
            'session.checkpoint-revert-requested',
            {
              sessionId: SESSION_ID,
              turnCount: 1,
              restoreFiles: true,
              createdAt: '2026-06-01T00:04:00.000Z',
            },
            '2026-06-01T00:04:00.000Z',
          ),
          commandId: okCommandId,
        },
        {
          ...pendingEvent(
            'session.reverted',
            {
              sessionId: SESSION_ID,
              turnCount: 1,
              revertedAt: '2026-06-01T00:04:05.000Z',
            },
            '2026-06-01T00:04:05.000Z',
          ),
          correlationId: okCommandId,
        },
      ])
      local.pipeline.applyEvents(okReq)

      const afterSnap = local.snapshots.sessionDetailSnapshot(SESSION_ID)
      expect(afterSnap.historyGeneration).toBeGreaterThan(beforeSnap.historyGeneration)
      expect(afterSnap.head.latestRewindOutcome).toMatchObject({
        commandId: okCommandId,
        status: 'reverted',
        turnCount: 1,
        restoreFiles: true,
      })

      // Old generation page request gets explicit history-changed!
      const stale = local.snapshots.sessionDetailPage({
        sessionId: SESSION_ID,
        historyGeneration: beforeSnap.historyGeneration,
        before: null,
        limit: 10,
      })
      expect(stale).toEqual({
        status: 'history-changed',
        sessionId: SESSION_ID,
        snapshotSequence: afterSnap.snapshotSequence,
        historyGeneration: afterSnap.historyGeneration,
      })

      // Engine wrappers are reachable too.
      const engine = new OrchestrationEngine(local.database)
      const outcome = await engine.rewindOutcome({
        sessionId: SESSION_ID,
        commandId: okCommandId,
      })
      expect(outcome.outcome?.status).toBe('reverted')
      const headSnap = await engine.sessionDetailSnapshot(SESSION_ID)
      expect(headSnap.historyGeneration).toBe(afterSnap.historyGeneration)
      const cpList = await engine.sessionCheckpoints({ sessionId: SESSION_ID })
      expect(cpList.checkpoints.map((c) => c.checkpointTurnCount)).toEqual([1])
      const pageRes = await engine.sessionDetailPage({
        sessionId: SESSION_ID,
        historyGeneration: afterSnap.historyGeneration,
        limit: 10,
      })
      expect(pageRes.status).toBe('ok')
    } finally {
      local.close()
    }
  })
})

/** Zero padded so the id tiebreak orders the same way the index does. */
function messageId(index: number) {
  return `message-${String(index).padStart(5, '0')}`
}

function activityId(index: number) {
  return `activity-${String(index).padStart(5, '0')}`
}

function messageCreatedAt(index: number) {
  // Each timestamp spans multiple pages, so the walk must use the ID tie breaker.
  return new Date(Date.UTC(2026, 4, 24) + Math.floor(index / 500) * 1000).toISOString()
}

function activityCreatedAt(index: number) {
  return new Date(Date.UTC(2026, 4, 25) + index * 1000).toISOString()
}
