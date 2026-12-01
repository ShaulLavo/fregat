import * as v from 'valibot'
import { describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_PROVIDER_INSTANCE_ID,
  DEFAULT_RUNTIME_MODE,
  eventIdSchema,
  messageIdSchema,
  proposedPlanIdSchema,
  sessionIdSchema,
  turnIdSchema,
  worktreeIdSchema,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationSessionActivity,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationSessionShell,
  type OrchestrationTimelineRow,
  type TurnId,
} from '@workspace/contracts'
import {
  applyTimelineBucketMutations,
  buildChatSessionTimelineBuckets,
  segmentForKey,
  turnBucketKey,
} from '../timeline-buckets'
import { createInitialChatProjectionSlice } from '../types'
import {
  applyChatProjectionSessionDelta,
  prependChatProjectionSessionDetailPage,
  syncChatProjectionSessionDetailSnapshot,
} from '../writers'

const SESSION_ID = v.parse(sessionIdSchema, 'ad686244-5b2e-59be-805f-ef86eac80feb')
const WORKTREE_ID = v.parse(worktreeIdSchema, 'dfc43652-d2f6-554d-ab37-88239fa016f6')

function ts(seconds: number) {
  return new Date(Date.UTC(2026, 4, 24, 12, 0, 0) + seconds * 1000).toISOString()
}

function makeTurnId(name: string): TurnId {
  return v.parse(turnIdSchema, name)
}

function makeMessage(
  id: string,
  sec: number,
  role: OrchestrationMessage['role'],
  turnId: TurnId | null,
  overrides: Partial<OrchestrationMessage> = {},
): OrchestrationMessage {
  return {
    attachments: [],
    createdAt: ts(sec),
    id: v.parse(messageIdSchema, id),
    role,
    sessionId: SESSION_ID,
    streaming: false,
    text: id,
    turnId,
    updatedAt: ts(sec),
    ...overrides,
  }
}

function makeActivity(
  id: string,
  sec: number,
  turnId: TurnId | null,
  overrides: Partial<OrchestrationSessionActivity> = {},
): OrchestrationSessionActivity {
  return {
    createdAt: ts(sec),
    id: v.parse(eventIdSchema, id),
    kind: 'tool.completed',
    payload: { toolCallId: `call-${id}`, status: 'completed' },
    sessionId: SESSION_ID,
    summary: id,
    tone: 'tool',
    turnId,
    ...overrides,
  }
}

function makePlan(id: string, sec: number, turnId: TurnId | null): OrchestrationProposedPlan {
  return {
    createdAt: ts(sec),
    id: v.parse(proposedPlanIdSchema, id),
    planMarkdown: '- step',
    sessionId: SESSION_ID,
    turnId,
    updatedAt: ts(sec),
  }
}

function makeTurn(
  turnId: TurnId,
  startSec: number,
  endSec: number | null,
  state: OrchestrationLatestTurn['state'] = endSec === null ? 'running' : 'completed',
): OrchestrationLatestTurn {
  return {
    providerStartState: 'adopted',
    providerStartGeneration: 1,
    providerStartSequence: 1,
    runtimeEpoch: 'epoch-1',
    assistantMessageId: null,
    completedAt: endSec === null ? null : ts(endSec),
    requestedAt: ts(startSec),
    startedAt: ts(startSec),
    state,
    turnId,
  }
}

function makeCheckpoint(
  turnId: TurnId,
  assistantMessageId: string | null,
  turnCount: number,
  sec: number,
): OrchestrationCheckpointSummary {
  return {
    assistantMessageId: assistantMessageId ? v.parse(messageIdSchema, assistantMessageId) : null,
    checkpointRef: `ref-${turnId}`,
    checkpointTurnCount: turnCount,
    completedAt: ts(sec),
    files: [{ additions: 4, deletions: 1, kind: 'modified', path: 'src/index.ts' }],
    status: 'ready',
    turnId,
  }
}

function makeShell(latestTurn: OrchestrationLatestTurn | null = null): OrchestrationSessionShell {
  return {
    archivedAt: null,
    attentionReason: 'active',
    attentionState: 'working',
    acknowledgedFailureThroughSequence: null,
    createdAt: ts(0),
    hasActionableProposedPlan: false,
    hasError: false,
    id: SESSION_ID,
    interactionMode: DEFAULT_INTERACTION_MODE,
    latestTurn,
    latestUserMessageAt: ts(1),
    modelSelection: { model: 'gpt-5', providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID },
    origin: 'platform',
    pendingApprovalCount: 0,
    pendingMessageQuestionCount: 0,
    pendingUserInputCount: 0,
    pinOrderKey: null,
    pinnedAt: null,
    runtime: null,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    settledOverride: null,
    snoozedUntil: null,
    title: 'Buckets test',
    updatedAt: ts(1),
    worktreeId: WORKTREE_ID,
  }
}

function makeDetailSnapshot(
  rows: readonly OrchestrationTimelineRow[],
  options: {
    readonly snapshotSequence?: number
    readonly historyGeneration?: number
    readonly latestTurn?: OrchestrationLatestTurn | null
  } = {},
): OrchestrationSessionDetailSnapshot {
  const snapshotSequence = options.snapshotSequence ?? 1
  const historyGeneration = options.historyGeneration ?? 1
  return {
    snapshotSequence,
    historyGeneration,
    head: {
      session: makeShell(options.latestTurn ?? null),
      deletedAt: null,
      deletion: null,
      outstandingRequests: { approvals: [], userInputs: [] },
      actionableProposedPlan: null,
      pendingRewind: null,
      latestRewindOutcome: null,
    },
    page: {
      sessionId: SESSION_ID,
      snapshotSequence,
      historyGeneration,
      rows: Array.from(rows),
      companions: [],
      hasEarlier: false,
      nextCursor: null,
    },
  }
}

describe('per-turn timeline input buckets', () => {
  test('keeps untouched turn buckets and unbound segments referentially stable across streaming appends', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const u1 = makeMessage('u-1', 1, 'user', null)
    const a1 = makeMessage('a-1', 2, 'assistant', t1)
    const u2 = makeMessage('u-2', 3, 'user', t2)
    const a2 = makeMessage('a-2', 4, 'assistant', t2, { streaming: true, text: 'Hel' })

    const initial = syncChatProjectionSessionDetailSnapshot(
      createInitialChatProjectionSlice(),
      makeDetailSnapshot(
        [
          { kind: 'message', rowId: u1.id, rowTime: u1.createdAt, changeSequence: 1, message: u1 },
          { kind: 'message', rowId: a1.id, rowTime: a1.createdAt, changeSequence: 1, message: a1 },
          { kind: 'message', rowId: u2.id, rowTime: u2.createdAt, changeSequence: 1, message: u2 },
          { kind: 'message', rowId: a2.id, rowTime: a2.createdAt, changeSequence: 1, message: a2 },
        ],
        { snapshotSequence: 1, historyGeneration: 1 },
      ),
    )

    const before = initial.timelineBucketsBySessionId[SESSION_ID]!
    expect(before.segmentKeys).toEqual(['unbound:message:u-1', 'turn:turn-1', 'turn:turn-2'])
    expect(before.segmentsDisjoint).toBe(true)

    const updated = applyChatProjectionSessionDelta(initial, {
      sessionId: SESSION_ID,
      sequence: 2,
      historyGeneration: 1,
      upsertedRows: [],
      deletedRows: [],
      rewindOutcomes: [],
      messageAppends: [
        {
          messageId: a2.id,
          delta: 'lo',
          streaming: true,
          updatedAt: ts(5),
          changeSequence: 2,
        },
      ],
    })

    const after = updated.timelineBucketsBySessionId[SESSION_ID]!
    expect(after.unboundSegments['unbound:message:u-1']).toBe(
      before.unboundSegments['unbound:message:u-1'],
    )
    expect(after.turnBuckets[t1]).toBe(before.turnBuckets[t1])
    expect(after.turnBuckets[t2]).not.toBe(before.turnBuckets[t2])
    expect(after.turnBuckets[t2]?.revision).toBeGreaterThan(before.turnBuckets[t2]!.revision)
    expect(after.turnBuckets[t2]?.messages[1]?.text).toBe('Hello')
    expect(after.segmentKeys).toBe(before.segmentKeys)
    expect(updated.messageIdsBySessionId[SESSION_ID]).toBe(
      initial.messageIdsBySessionId[SESSION_ID],
    )
  })

  test('updates both old and new buckets when a row changes turn assignment', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const t3 = makeTurnId('turn-3')
    const m1 = makeMessage('m-1', 1, 'assistant', t1)
    const m2 = makeMessage('m-2', 2, 'assistant', t2)
    const m3 = makeMessage('m-3', 3, 'assistant', t3)

    const initial = syncChatProjectionSessionDetailSnapshot(
      createInitialChatProjectionSlice(),
      makeDetailSnapshot([
        { kind: 'message', rowId: m1.id, rowTime: m1.createdAt, changeSequence: 1, message: m1 },
        { kind: 'message', rowId: m2.id, rowTime: m2.createdAt, changeSequence: 1, message: m2 },
        { kind: 'message', rowId: m3.id, rowTime: m3.createdAt, changeSequence: 1, message: m3 },
      ]),
    )
    const before = initial.timelineBucketsBySessionId[SESSION_ID]!

    // Reassign m2 from turn-2 to turn-1
    const reassigned = { ...m2, turnId: t1 }
    const next = applyChatProjectionSessionDelta(initial, {
      sessionId: SESSION_ID,
      sequence: 2,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'message',
          rowId: reassigned.id,
          rowTime: reassigned.createdAt,
          changeSequence: 2,
          message: reassigned,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })
    const after = next.timelineBucketsBySessionId[SESSION_ID]!

    expect(after.turnBuckets[t1]?.messages.map((m) => m.id)).toEqual(['m-1', 'm-2'])
    expect(after.turnBuckets[t1]?.revision).toBeGreaterThan(before.turnBuckets[t1]!.revision)
    expect(after.turnBuckets[t2]).toBeUndefined()
    expect(after.turnBuckets[t3]).toBe(before.turnBuckets[t3])
    expect(after.segmentKeys).toEqual(['turn:turn-1', 'turn:turn-3'])
  })

  test('increments revision on reused turn receiving a late event and marks overlapping intervals', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const m1 = makeMessage('m-1', 1, 'assistant', t1)
    const m2 = makeMessage('m-2', 3, 'assistant', t2)

    const initial = syncChatProjectionSessionDetailSnapshot(
      createInitialChatProjectionSlice(),
      makeDetailSnapshot([
        { kind: 'message', rowId: m1.id, rowTime: m1.createdAt, changeSequence: 1, message: m1 },
        { kind: 'message', rowId: m2.id, rowTime: m2.createdAt, changeSequence: 1, message: m2 },
      ]),
    )
    const before = initial.timelineBucketsBySessionId[SESSION_ID]!
    expect(before.segmentsDisjoint).toBe(true)

    const lateAct = makeActivity('act-late', 5, t1)
    const next = applyChatProjectionSessionDelta(initial, {
      sessionId: SESSION_ID,
      sequence: 2,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'activity',
          rowId: lateAct.id,
          rowTime: lateAct.createdAt,
          changeSequence: 2,
          activity: lateAct,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    const after = next.timelineBucketsBySessionId[SESSION_ID]!
    expect(after.turnBuckets[t1]?.revision).toBeGreaterThan(before.turnBuckets[t1]!.revision)
    expect(after.turnBuckets[t2]).toBe(before.turnBuckets[t2])
    expect(after.segmentsDisjoint).toBe(false)
  })

  test('preserves newer turn buckets when prepending an earlier page that completes a boundary turn', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const t3 = makeTurnId('turn-3')
    const a2 = makeMessage('a-2', 5, 'assistant', t2)
    const u3 = makeMessage('u-3', 6, 'user', t3)
    const a3 = makeMessage('a-3', 7, 'assistant', t3)

    const initial = syncChatProjectionSessionDetailSnapshot(
      createInitialChatProjectionSlice(),
      makeDetailSnapshot([
        { kind: 'message', rowId: a2.id, rowTime: a2.createdAt, changeSequence: 5, message: a2 },
        { kind: 'message', rowId: u3.id, rowTime: u3.createdAt, changeSequence: 5, message: u3 },
        { kind: 'message', rowId: a3.id, rowTime: a3.createdAt, changeSequence: 5, message: a3 },
      ]),
    )
    const before = initial.timelineBucketsBySessionId[SESSION_ID]!

    const u1 = makeMessage('u-1', 1, 'user', t1)
    const a1 = makeMessage('a-1', 2, 'assistant', t1)
    const u2 = makeMessage('u-2', 3, 'user', t2)
    const act2 = makeActivity('act-2', 4, t2)

    const prepended = prependChatProjectionSessionDetailPage(initial, {
      sessionId: SESSION_ID,
      snapshotSequence: 5,
      historyGeneration: 1,
      rows: [
        { kind: 'message', rowId: u1.id, rowTime: u1.createdAt, changeSequence: 5, message: u1 },
        { kind: 'message', rowId: a1.id, rowTime: a1.createdAt, changeSequence: 5, message: a1 },
        { kind: 'message', rowId: u2.id, rowTime: u2.createdAt, changeSequence: 5, message: u2 },
        {
          kind: 'activity',
          rowId: act2.id,
          rowTime: act2.createdAt,
          changeSequence: 5,
          activity: act2,
        },
      ],
      companions: [],
      hasEarlier: false,
      nextCursor: null,
    })

    const after = prepended.timelineBucketsBySessionId[SESSION_ID]!
    expect(after.segmentKeys).toEqual(['turn:turn-1', 'turn:turn-2', 'turn:turn-3'])
    expect(after.turnBuckets[t3]).toBe(before.turnBuckets[t3])
    expect(after.turnBuckets[t2]?.revision).toBeGreaterThan(before.turnBuckets[t2]!.revision)
    expect(after.turnBuckets[t2]?.messages.map((m) => m.id)).toEqual(['u-2', 'a-2'])
    expect(after.turnBuckets[t2]?.activities.map((a) => a.id)).toEqual(['act-2'])
  })

  test('tracks foreign checkpoint targets and reconciles unbound agent activities to their owner turn', () => {
    const t1 = makeTurnId('turn-1')
    const unboundAssistant = makeMessage('a-unbound', 2, 'assistant', null)
    const unboundAgentAct = makeActivity('agent-1', 3, null, {
      kind: 'task.progress',
      payload: { agent: { threadId: 'sub-1', status: 'running' } },
    })
    const ownedAgentAct = makeActivity('agent-2', 4, t1, {
      kind: 'task.completed',
      payload: { agent: { threadId: 'sub-1', status: 'idle' } },
    })
    const checkpoint = makeCheckpoint(t1, unboundAssistant.id, 1, 5)
    const plan = makePlan('plan-1', 6, t1)

    let buckets = buildChatSessionTimelineBuckets({
      sessionId: SESSION_ID,
      historyGeneration: 1,
      messages: [unboundAssistant],
      activities: [unboundAgentAct],
      proposedPlans: [],
    })
    expect(buckets.segmentKeys).toEqual(['unbound:message:a-unbound'])

    buckets = applyTimelineBucketMutations(buckets, [
      { kind: 'upsert-activity', activity: ownedAgentAct },
      {
        kind: 'upsert-checkpoint',
        summary: { ...checkpoint, sessionId: SESSION_ID },
      },
      { kind: 'upsert-proposed-plan', proposedPlan: plan },
      { kind: 'upsert-turn', turn: makeTurn(t1, 1, 6) },
    ])

    expect(buckets.turnBuckets[t1]?.activities.map((a) => a.id)).toEqual(['agent-1', 'agent-2'])
    expect(buckets.turnBuckets[t1]?.proposedPlans.map((p) => p.id)).toEqual(['plan-1'])
    expect(buckets.foreignCheckpointByMessageId[unboundAssistant.id]).toBe(t1)
    expect(segmentForKey(buckets, turnBucketKey(t1))?.rowCount).toBe(3)
    expect(buckets.unboundSegments['unbound:message:a-unbound']?.activities).toEqual([])
  })

  test('replaces buckets cleanly on history-generation reset (revert)', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const m1 = makeMessage('m-1', 1, 'assistant', t1)
    const m2 = makeMessage('m-2', 2, 'assistant', t2)

    const beforeRevert = syncChatProjectionSessionDetailSnapshot(
      createInitialChatProjectionSlice(),
      makeDetailSnapshot(
        [
          { kind: 'message', rowId: m1.id, rowTime: m1.createdAt, changeSequence: 1, message: m1 },
          { kind: 'message', rowId: m2.id, rowTime: m2.createdAt, changeSequence: 1, message: m2 },
        ],
        { snapshotSequence: 1, historyGeneration: 1 },
      ),
    )

    const reverted = syncChatProjectionSessionDetailSnapshot(
      beforeRevert,
      makeDetailSnapshot(
        [{ kind: 'message', rowId: m1.id, rowTime: m1.createdAt, changeSequence: 2, message: m1 }],
        { snapshotSequence: 2, historyGeneration: 2 },
      ),
      { reset: true },
    )

    const buckets = reverted.timelineBucketsBySessionId[SESSION_ID]!
    expect(buckets.historyGeneration).toBe(2)
    expect(buckets.segmentKeys).toEqual(['turn:turn-1'])
    expect(buckets.turnBuckets[t2]).toBeUndefined()
  })

  test('evicts an older unbound activity trimmed in the same delta batch as its upsert', () => {
    const t1 = makeTurnId('turn-1')
    const initialRows: OrchestrationTimelineRow[] = Array.from({ length: 500 }, (_, index) => {
      const activity = makeActivity(`act-${String(index + 1).padStart(4, '0')}`, 100 + index, t1)
      return {
        kind: 'activity',
        rowId: activity.id,
        rowTime: activity.createdAt,
        changeSequence: 1,
        activity,
      }
    })

    const initial = syncChatProjectionSessionDetailSnapshot(
      createInitialChatProjectionSlice(),
      makeDetailSnapshot(initialRows, { snapshotSequence: 1, historyGeneration: 1 }),
    )
    expect(initial.activityIdsBySessionId[SESSION_ID]).toHaveLength(500)

    const evictedUnbound = makeActivity('act-old-unbound', 1, null)
    const next = applyChatProjectionSessionDelta(initial, {
      sessionId: SESSION_ID,
      sequence: 2,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'activity',
          rowId: evictedUnbound.id,
          rowTime: evictedUnbound.createdAt,
          changeSequence: 2,
          activity: evictedUnbound,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    expect(next.activityIdsBySessionId[SESSION_ID]).toHaveLength(500)
    expect(next.activityBySessionId[SESSION_ID]?.[evictedUnbound.id]).toBeUndefined()

    const buckets = next.timelineBucketsBySessionId[SESSION_ID]!
    expect(Object.keys(buckets.unboundSegments)).toEqual([])
    expect(buckets.rowBucketByKey[`activity:${evictedUnbound.id}`]).toBeUndefined()
    expect(buckets.turnBuckets[t1]?.activities).toHaveLength(500)
  })

  test('reassigns unbound agent activities when an earlier tagged event prepends or anchor deletes', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const newerTagged = makeActivity('agent-newer', 20, t2, {
      kind: 'task.started',
      payload: {
        agent: { threadId: 'sub-1', status: 'running', updatedAt: ts(20) },
      },
    })
    const unboundFollowup = makeActivity('agent-unbound', 25, null, {
      kind: 'task.progress',
      payload: {
        agent: { threadId: 'sub-1', status: 'running', updatedAt: ts(25) },
      },
    })
    const earlierTagged = makeActivity('agent-earlier', 10, t1, {
      kind: 'task.started',
      payload: {
        agent: { threadId: 'sub-1', status: 'running', updatedAt: ts(10) },
      },
    })

    let buckets = buildChatSessionTimelineBuckets({
      sessionId: SESSION_ID,
      historyGeneration: 1,
      messages: [],
      activities: [newerTagged, unboundFollowup],
      proposedPlans: [],
    })
    expect(buckets.agentOwnerTurnByThreadId['sub-1']).toBe(t2)
    expect(buckets.turnBuckets[t2]?.activities.map((a) => a.id)).toEqual([
      'agent-newer',
      'agent-unbound',
    ])

    // Prepending an earlier tagged event shifts ownership from turn-2 to turn-1.
    buckets = applyTimelineBucketMutations(buckets, [
      { kind: 'upsert-activity', activity: earlierTagged },
    ])
    expect(buckets.agentOwnerTurnByThreadId['sub-1']).toBe(t1)
    expect(buckets.turnBuckets[t1]?.activities.map((a) => a.id)).toEqual([
      'agent-earlier',
      'agent-unbound',
    ])
    expect(buckets.turnBuckets[t2]?.activities.map((a) => a.id)).toEqual(['agent-newer'])

    // Deleting the earlier anchor rescans and restores ownership to turn-2.
    buckets = applyTimelineBucketMutations(buckets, [
      { kind: 'delete', rowKind: 'activity', rowId: earlierTagged.id },
    ])
    expect(buckets.agentOwnerTurnByThreadId['sub-1']).toBe(t2)
    expect(buckets.turnBuckets[t1]).toBeUndefined()
    expect(buckets.turnBuckets[t2]?.activities.map((a) => a.id)).toEqual([
      'agent-newer',
      'agent-unbound',
    ])
  })

  test('recomputes old agent thread owner when an anchor activity ID is replaced with a different thread or non-agent payload', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const anchorT1 = makeActivity('agent-anchor', 10, t1, {
      kind: 'task.started',
      payload: { agent: { threadId: 'thread-a', status: 'running', updatedAt: ts(10) } },
    })
    const taggedT2 = makeActivity('agent-t2', 20, t2, {
      kind: 'task.started',
      payload: { agent: { threadId: 'thread-a', status: 'running', updatedAt: ts(20) } },
    })
    const unboundFollowup = makeActivity('agent-unbound', 25, null, {
      kind: 'task.progress',
      payload: { agent: { threadId: 'thread-a', status: 'running', updatedAt: ts(25) } },
    })

    let buckets = buildChatSessionTimelineBuckets({
      sessionId: SESSION_ID,
      historyGeneration: 1,
      messages: [],
      activities: [anchorT1, taggedT2, unboundFollowup],
      proposedPlans: [],
    })
    expect(buckets.agentOwnerTurnByThreadId['thread-a']).toBe(t1)
    expect(buckets.turnBuckets[t1]?.activities.map((a) => a.id)).toEqual([
      'agent-anchor',
      'agent-unbound',
    ])

    // Reusing anchorT1's ID for a different agent thread must shift thread-a to turn-2.
    const reassignedToThreadB = makeActivity('agent-anchor', 10, t1, {
      kind: 'task.started',
      payload: { agent: { threadId: 'thread-b', status: 'running', updatedAt: ts(10) } },
    })
    buckets = applyTimelineBucketMutations(buckets, [
      { kind: 'upsert-activity', activity: reassignedToThreadB },
    ])
    expect(buckets.agentOwnerTurnByThreadId['thread-a']).toBe(t2)
    expect(buckets.agentOwnerTurnByThreadId['thread-b']).toBe(t1)
    expect(buckets.turnBuckets[t1]?.activities.map((a) => a.id)).toEqual(['agent-anchor'])
    expect(buckets.turnBuckets[t2]?.activities.map((a) => a.id)).toEqual([
      'agent-t2',
      'agent-unbound',
    ])

    // Reusing anchorT1's ID with a non-agent payload must clear thread-b ownership cleanly.
    const nonAgent = makeActivity('agent-anchor', 10, t1, {
      kind: 'tool.completed',
      payload: { toolCallId: 'call-plain', itemType: 'command_execution', status: 'completed' },
    })
    buckets = applyTimelineBucketMutations(buckets, [
      { kind: 'upsert-activity', activity: nonAgent },
    ])
    expect(buckets.agentOwnerTurnByThreadId['thread-b']).toBeUndefined()
    expect(buckets.agentOwnerTurnByThreadId['thread-a']).toBe(t2)

    const coldRebuild = buildChatSessionTimelineBuckets({
      sessionId: SESSION_ID,
      historyGeneration: 1,
      messages: [],
      activities: [nonAgent, taggedT2, unboundFollowup],
      proposedPlans: [],
    })
    expect(buckets.agentOwnerTurnByThreadId).toEqual(coldRebuild.agentOwnerTurnByThreadId)
    expect(buckets.turnBuckets[t1]?.activities.map((a) => a.id)).toEqual(
      coldRebuild.turnBuckets[t1]?.activities.map((a) => a.id),
    )
    expect(buckets.turnBuckets[t2]?.activities.map((a) => a.id)).toEqual(
      coldRebuild.turnBuckets[t2]?.activities.map((a) => a.id),
    )
  })

  test('builds 500 distinct tagged agent anchors in O(N) without per-upsert anchor enumeration', () => {
    const t1 = makeTurnId('turn-1')
    const activities = Array.from({ length: 500 }, (_, index) =>
      makeActivity(`agent-bulk-${index}`, index + 1, t1, {
        kind: 'task.started',
        payload: {
          agent: { threadId: `thread-bulk-${index}`, status: 'running', updatedAt: ts(index + 1) },
        },
      }),
    )

    const entriesSpy = vi.spyOn(Object, 'entries')
    try {
      const buckets = buildChatSessionTimelineBuckets({
        sessionId: SESSION_ID,
        historyGeneration: 1,
        messages: [],
        activities,
        proposedPlans: [],
      })
      expect(entriesSpy.mock.calls.length).toBeLessThanOrEqual(2)
      expect(Object.keys(buckets.agentOwnerAnchorByThreadId)).toHaveLength(500)
      expect(Object.keys(buckets.agentAnchorThreadByActivityId)).toHaveLength(500)
      expect(buckets.agentAnchorThreadByActivityId[activities[250]!.id]).toBe('thread-bulk-250')
    } finally {
      entriesSpy.mockRestore()
    }
  })

  test('tracks and clears an agent anchor whose activity ID is __proto__', () => {
    const t1 = makeTurnId('turn-1')
    const t2 = makeTurnId('turn-2')
    const protoAnchor = makeActivity('__proto__', 1, t1, {
      kind: 'task.started',
      payload: { agent: { threadId: 'thread-proto', status: 'running', updatedAt: ts(1) } },
    })
    const secondAnchor = makeActivity('agent-t2', 2, t2, {
      kind: 'task.started',
      payload: { agent: { threadId: 'thread-proto', status: 'running', updatedAt: ts(2) } },
    })
    const unboundFollowup = makeActivity('agent-followup', 3, null, {
      kind: 'task.completed',
      payload: { agent: { threadId: 'thread-proto', status: 'closed', updatedAt: ts(3) } },
    })

    let buckets = buildChatSessionTimelineBuckets({
      sessionId: SESSION_ID,
      historyGeneration: 1,
      messages: [],
      activities: [protoAnchor, secondAnchor, unboundFollowup],
      proposedPlans: [],
    })
    expect(buckets.agentOwnerTurnByThreadId['thread-proto']).toBe(t1)
    expect(buckets.agentAnchorThreadByActivityId[protoAnchor.id]).toBe('thread-proto')

    buckets = applyTimelineBucketMutations(buckets, [
      { kind: 'delete', rowKind: 'activity', rowId: protoAnchor.id },
    ])
    expect(buckets.agentOwnerTurnByThreadId['thread-proto']).toBe(t2)
    expect(buckets.turnBuckets[t1]).toBeUndefined()
    expect(buckets.turnBuckets[t2]?.activities.map((a) => a.id)).toEqual([
      secondAnchor.id,
      unboundFollowup.id,
    ])
  })
})
