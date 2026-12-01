import { afterEach, describe, expect, it } from 'vitest'
import * as v from 'valibot'
import { APPROVAL_ANSWER_SUBMITTED_KIND, orchestrationCommandSchema } from '@workspace/contracts'
import type { PendingOrchestrationEvent } from '../event-store'
import type { OrchestrationProjectedSession, OrchestrationReadModel } from '../read-model'
import { decideOrchestrationCommand } from '../decider'
import {
  activityAppendedEvent,
  applyIncrementally,
  createProjectionFixture,
  pendingEvent,
  sessionBootstrapEvents,
  turnDiffCompletedEvent,
  turnStartEvent,
  SESSION_ID,
} from './factories/projection'

const requestedAt = '2026-05-24T00:01:00.000Z'
const fixtures: Array<{ close: () => void }> = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.close()
  }
})

describe('pending request counters', () => {
  it('counts open approval and user-input requests in both projections', () => {
    const projected = project(
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1'),
        userInputRequested('req-2'),
      ]),
    )

    expectCounts(projected.memory, 1, 1)
    expectCounts(projected.sqlSession, 1, 1)
  })

  it('closes the counter when the request resolves', () => {
    const projected = project(
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1'),
        userInputRequested('req-2'),
        requestActivity('approval.resolved', 'activity-resolve-1', 'req-1'),
      ]),
    )

    expectCounts(projected.memory, 0, 1)
    expectCounts(projected.sqlSession, 0, 1)
  })

  it('keeps a request open through a transient respond failure and closes it on a dead one', () => {
    const projected = project(
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1'),
        requestActivity('provider.approval.respond.failed', 'activity-fail-1', 'req-1', {
          detail: 'provider timed out',
        }),
      ]),
    )

    expectCounts(projected.memory, 1, 0)
    expectCounts(projected.sqlSession, 1, 0)

    const dead = project(
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1'),
        requestActivity('provider.approval.respond.failed', 'activity-fail-2', 'req-1', {
          code: 'provider.REQUEST_GONE',
          detail: 'The agent no longer holds this request. Restart the turn to continue.',
        }),
      ]),
    )

    expectCounts(dead.memory, 0, 0)
    expectCounts(dead.sqlSession, 0, 0)
  })

  it('does not double-count a replayed request activity', () => {
    const projected = project(
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1'),
        approvalRequested('req-1', 'activity-approval-1'),
      ]),
    )

    expectCounts(projected.memory, 1, 0)
    expectCounts(projected.sqlSession, 1, 0)
  })

  it('drops the requests a revert pruned and keeps the ones it retained', () => {
    const projected = project(
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1', 'activity-approval-1', 'turn-1'),
        turnDiffCompletedEvent({ checkpointTurnCount: 1, turnId: 'turn-1' }),
        turnStartEvent('turn-2', requestedAt),
        userInputRequested('req-2', 'activity-input-2', 'turn-2'),
        turnDiffCompletedEvent({ checkpointTurnCount: 2, turnId: 'turn-2' }),
        pendingEvent(
          'session.reverted',
          { revertedAt: '2026-05-24T00:05:00.000Z', sessionId: SESSION_ID, turnCount: 1 },
          '2026-05-24T00:05:00.000Z',
        ),
      ]),
    )

    expectCounts(projected.memory, 1, 0)
    expectCounts(projected.sqlSession, 1, 0)
  })

  it('survives a storm of unrelated activities and still closes on resolve', () => {
    const noise = Array.from({ length: 50 }, (_, index) =>
      activityAppendedEvent({ id: `activity-tool-${index}` }),
    )
    const open = project(
      sessionBootstrapEvents().concat(
        [turnStartEvent('turn-1', requestedAt), approvalRequested('req-1')],
        noise,
      ),
    )

    expectCounts(open.memory, 1, 0)
    expectCounts(open.sqlSession, 1, 0)

    const closed = project(
      sessionBootstrapEvents().concat(
        [turnStartEvent('turn-1', requestedAt), approvalRequested('req-1')],
        noise,
        [requestActivity('approval.resolved', 'activity-resolve-1', 'req-1')],
      ),
    )

    expectCounts(closed.memory, 0, 0)
    expectCounts(closed.sqlSession, 0, 0)
  })

  it('recomputes both keys when a revised activity changes kind or requestId', () => {
    const fixture = createProjectionFixture()
    fixtures.push(fixture)

    // Open req-1, then revise that exact activity_id to req-2, then revise it to non-request tool.
    const model = applyIncrementally(
      fixture,
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1', 'act-mutable', 'turn-1'),
      ]),
    )
    expectCounts(projectedSession(model), 1, 0)
    expect(
      fixture.snapshots.outstandingRequests(SESSION_ID).approvals.map((a) => a.requestId),
    ).toEqual(['req-1'])

    const reassigned = fixture.append([approvalRequested('req-2', 'act-mutable', 'turn-1')])
    fixture.pipeline.applyEvents(reassigned)
    fixture.snapshots.refreshReadModel(model, reassigned)
    expectCounts(projectedSession(model), 1, 0)
    expectCounts(projectedSession(fixture.snapshots.fullReadModel()), 1, 0)
    expect(
      fixture.snapshots.outstandingRequests(SESSION_ID).approvals.map((a) => a.requestId),
    ).toEqual(['req-2'])

    const demoted = fixture.append([
      activityAppendedEvent({ id: 'act-mutable', kind: 'tool.completed', payload: {} }),
    ])
    fixture.pipeline.applyEvents(demoted)
    fixture.snapshots.refreshReadModel(model, demoted)
    expectCounts(projectedSession(model), 0, 0)
    expectCounts(projectedSession(fixture.snapshots.fullReadModel()), 0, 0)
    expect(fixture.snapshots.outstandingRequests(SESSION_ID).approvals).toEqual([])
  })

  it('handles interleaved approval and user-input activities sharing a key', () => {
    const fixture = createProjectionFixture()
    fixtures.push(fixture)

    const model = applyIncrementally(
      fixture,
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('shared-key', 'act-1', 'turn-1'),
        userInputRequested('shared-key', 'act-2', 'turn-1'),
      ]),
    )
    expectCounts(projectedSession(model), 0, 1)
    expectCounts(projectedSession(fixture.snapshots.fullReadModel()), 0, 1)

    const resolved = fixture.append([requestActivity('approval.resolved', 'act-3', 'shared-key')])
    fixture.pipeline.applyEvents(resolved)
    fixture.snapshots.refreshReadModel(model, resolved)
    expectCounts(projectedSession(model), 0, 0)
    expectCounts(projectedSession(fixture.snapshots.fullReadModel()), 0, 0)
  })

  it('tracks answering, retryable reopening, decided/ended admission, and transition-only rows', () => {
    const fixture = createProjectionFixture()
    fixtures.push(fixture)

    const model = applyIncrementally(
      fixture,
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1', 'act-open', 'turn-1'),
        requestActivity(
          APPROVAL_ANSWER_SUBMITTED_KIND,
          'act-ans',
          'req-1',
          { decision: 'accept' },
          'turn-1',
        ),
        // Transition-only resolved row (no opening approval.requested)
        requestActivity(
          'approval.resolved',
          'act-orphan-decided',
          'req-orphan',
          { decision: 'decline' },
          'turn-1',
        ),
        // Transition-only answering row (no opening approval.requested)
        requestActivity(
          APPROVAL_ANSWER_SUBMITTED_KIND,
          'act-orphan-ans',
          'req-orphan-ans',
          { decision: 'accept' },
          'turn-1',
        ),
      ]),
    )

    const lookup = (sessionId: string, requestId: string) =>
      fixture.snapshots.lookupApprovalRequestState(sessionId, requestId)

    // req-1 is answering with 'accept': identical repeat is a no-op, conflict throws.
    expect(
      decideOrchestrationCommand(approvalRespondCommand('req-1', 'accept'), model, null, {
        lookupApprovalState: lookup,
      }),
    ).toEqual([])
    expect(() =>
      decideOrchestrationCommand(approvalRespondCommand('req-1', 'decline'), model, null, {
        lookupApprovalState: lookup,
      }),
    ).toThrow()

    // Transition-only rows stay hidden from display and counts, yet participate in admission.
    expectCounts(projectedSession(model), 1, 0)
    expect(fixture.snapshots.outstandingRequests(SESSION_ID).approvals).toMatchObject([
      { requestId: 'req-1', submittedDecision: 'accept' },
    ])
    expect(
      decideOrchestrationCommand(approvalRespondCommand('req-orphan', 'decline'), model, null, {
        lookupApprovalState: lookup,
      }),
    ).toEqual([])
    expect(() =>
      decideOrchestrationCommand(approvalRespondCommand('req-orphan', 'accept'), model, null, {
        lookupApprovalState: lookup,
      }),
    ).toThrow()
    expect(
      decideOrchestrationCommand(approvalRespondCommand('req-orphan-ans', 'accept'), model, null, {
        lookupApprovalState: lookup,
      }),
    ).toEqual([])
    expect(() =>
      decideOrchestrationCommand(approvalRespondCommand('req-missing', 'accept'), model, null, {
        lookupApprovalState: lookup,
      }),
    ).toThrow()

    // Retryable failure after answering reopens req-1 cleanly.
    const retryFailed = fixture.append([
      requestActivity('provider.approval.respond.failed', 'act-retry', 'req-1', {
        detail: 'transient timeout',
      }),
    ])
    fixture.pipeline.applyEvents(retryFailed)
    fixture.snapshots.refreshReadModel(model, retryFailed)
    expect(lookup(SESSION_ID, 'req-1')).toEqual({ kind: 'open', turnId: 'turn-1' })
    expect(fixture.snapshots.outstandingRequests(SESSION_ID).approvals).toMatchObject([
      { requestId: 'req-1', submittedDecision: null },
    ])

    // REQUEST_GONE moves req-1 to ended (distinguished from unknown).
    const gone = fixture.append([
      requestActivity('provider.approval.respond.failed', 'act-gone', 'req-1', {
        code: 'provider.REQUEST_GONE',
      }),
    ])
    fixture.pipeline.applyEvents(gone)
    fixture.snapshots.refreshReadModel(model, gone)
    expect(lookup(SESSION_ID, 'req-1')).toEqual({ kind: 'ended' })
    expectCounts(projectedSession(model), 0, 0)
    expect(() =>
      decideOrchestrationCommand(approvalRespondCommand('req-1', 'accept'), model, null, {
        lookupApprovalState: lookup,
      }),
    ).toThrow()
  })

  it('reopens an earlier approval when revert prunes the later turn resolution', () => {
    const fixture = createProjectionFixture()
    fixtures.push(fixture)

    const model = applyIncrementally(
      fixture,
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        approvalRequested('req-1', 'act-open-1', 'turn-1'),
        turnDiffCompletedEvent({ checkpointTurnCount: 1, turnId: 'turn-1' }),
        turnStartEvent('turn-2', requestedAt),
        requestActivity(
          'approval.resolved',
          'act-resolve-2',
          'req-1',
          { decision: 'accept' },
          'turn-2',
        ),
        turnDiffCompletedEvent({ checkpointTurnCount: 2, turnId: 'turn-2' }),
      ]),
    )
    expectCounts(projectedSession(model), 0, 0)

    const reverted = fixture.append([
      pendingEvent(
        'session.reverted',
        { revertedAt: '2026-05-24T00:05:00.000Z', sessionId: SESSION_ID, turnCount: 1 },
        '2026-05-24T00:05:00.000Z',
      ),
    ])
    fixture.pipeline.applyEvents(reverted)
    fixture.snapshots.refreshReadModel(model, reverted)

    expectCounts(projectedSession(model), 1, 0)
    expectCounts(projectedSession(fixture.snapshots.fullReadModel()), 1, 0)
    expect(fixture.snapshots.lookupApprovalRequestState(SESSION_ID, 'req-1')).toEqual({
      kind: 'open',
      turnId: 'turn-1',
    })
  })

  it('separates admission counts from display payload for empty-question user inputs and skips request work on unrelated activities', () => {
    const fixture = createProjectionFixture()
    fixtures.push(fixture)

    const model = applyIncrementally(
      fixture,
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        requestActivity(
          'user-input.requested',
          'act-empty-msg',
          'req-empty',
          {
            responseMode: 'message',
            questions: [],
          },
          'turn-1',
        ),
      ]),
    )
    expectCounts(projectedSession(model), 0, 1)
    expect(projectedSession(model).pendingMessageQuestionCount).toBe(1)
    // Omitted from display because questions is empty, yet dismissible via admission.
    expect(fixture.snapshots.outstandingRequests(SESSION_ID).userInputs).toEqual([])
    expect(
      decideOrchestrationCommand(
        v.parse(orchestrationCommandSchema, {
          type: 'session.user-input.dismiss',
          commandId: crypto.randomUUID(),
          sessionId: SESSION_ID,
          requestId: 'req-empty',
        }),
        model,
      ),
    ).toHaveLength(1)

    // Instrument SQL statements: an unrelated tool activity must not touch projection_session_requests.
    const rawDb = fixture.database.$client as unknown as {
      query: (...args: unknown[]) => unknown
    }
    const origQuery = rawDb.query.bind(rawDb)
    const executedSql: string[] = []
    rawDb.query = ((sqlText: string, ...rest: unknown[]) => {
      executedSql.push(sqlText)
      return origQuery(sqlText, ...rest)
    }) as typeof rawDb.query
    try {
      const toolBatch = fixture.append([
        activityAppendedEvent({ id: 'act-tool-unrelated', kind: 'tool.started', payload: {} }),
      ])
      fixture.pipeline.applyEvents(toolBatch)
    } finally {
      rawDb.query = origQuery
    }
    expect(executedSql.some((text) => text.includes('projection_session_requests'))).toBe(false)
  })
  it('preserves opening sequence order when multiple user-input questions share the same timestamp', () => {
    const fixture = createProjectionFixture()
    fixtures.push(fixture)

    const question = (prompt: string) => [
      { id: 'q1', prompt, answerKind: 'text', options: [], allowOther: true, secret: false },
    ]
    applyIncrementally(
      fixture,
      sessionBootstrapEvents().concat([
        turnStartEvent('turn-1', requestedAt),
        requestActivity(
          'user-input.requested',
          'act-q-running',
          'req-running',
          { responseMode: 'message', questions: question('Running question') },
          'turn-1',
        ),
        requestActivity(
          'user-input.requested',
          'act-q-idle',
          'req-idle',
          { responseMode: 'message', questions: question('Idle question') },
          'turn-1',
        ),
        requestActivity(
          'user-input.requested',
          'act-q-dismiss',
          'req-dismiss',
          { responseMode: 'message', questions: question('Dismiss question') },
          'turn-1',
        ),
      ]),
    )

    const outstanding = fixture.snapshots.outstandingRequests(SESSION_ID)
    expect(outstanding.userInputs.map((item) => item.requestId)).toEqual([
      'req-running',
      'req-idle',
      'req-dismiss',
    ])
  })
})

function project(events: PendingOrchestrationEvent[]) {
  const fixture = createProjectionFixture()
  fixtures.push(fixture)

  const model = applyIncrementally(fixture, events)

  return {
    memory: projectedSession(model),
    sqlSession: projectedSession(fixture.snapshots.fullReadModel()),
  }
}

function projectedSession(model: OrchestrationReadModel) {
  const session = model.sessions.get(SESSION_ID)
  expect(session).toBeDefined()

  return session as OrchestrationProjectedSession
}

function expectCounts(
  session: OrchestrationProjectedSession,
  approvals: number,
  userInputs: number,
) {
  expect(session.pendingApprovalCount).toBe(approvals)
  expect(session.pendingUserInputCount).toBe(userInputs)
}

function approvalRequested(requestId: string, id = 'activity-approval-1', turnId = 'turn-1') {
  return requestActivity('approval.requested', id, requestId, { turnId }, turnId)
}

function userInputRequested(requestId: string, id = 'activity-input-1', turnId = 'turn-1') {
  return requestActivity('user-input.requested', id, requestId, { turnId }, turnId)
}

function approvalRespondCommand(requestId: string, decision: 'accept' | 'decline') {
  return v.parse(orchestrationCommandSchema, {
    type: 'session.approval.respond',
    commandId: crypto.randomUUID(),
    sessionId: SESSION_ID,
    requestId,
    decision,
    createdAt: '2026-05-24T00:03:00.000Z',
  })
}

function requestActivity(
  kind: string,
  id: string,
  requestId: string,
  extraPayload: Record<string, unknown> = {},
  turnId: string | null = null,
) {
  return activityAppendedEvent({
    id,
    kind,
    payload: { requestId, ...extraPayload },
    summary: kind,
    tone: 'info',
    turnId,
  })
}
