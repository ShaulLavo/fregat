import * as v from 'valibot'
import { describe } from 'vitest'
import {
  commandIdSchema,
  eventIdSchema,
  messageIdSchema,
  providerInstanceIdSchema,
  sessionIdSchema,
  turnIdSchema,
  type ModelSelection,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationSessionActivity,
  type OrchestrationTimelineRow,
  type TurnId,
} from '@workspace/contracts'
import { selectChatSessionById } from '@workspace/client-core/chat/selectors'
import { createInitialChatProjectionSlice } from '@workspace/client-core/chat/types'
import {
  applyChatProjectionSessionDelta,
  prependChatProjectionSessionDetailPage,
  syncChatProjectionSessionDetailSnapshot,
  syncChatProjectionShellSnapshot,
} from '@workspace/client-core/chat/writers'
import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import {
  chatTimelineItems,
  chatTimelineItemsWithMetrics,
  type ChatTimelineItem,
} from '@/features/chat/utils/timeline/timeline-items'
import { expect, test } from '../../../../../test/fixtures'
import {
  chatProject,
  chatWorktree,
  sessionDetailSnapshot,
  sessionShell,
} from '../../../../../test/factories/chat'

const SESSION_ID = v.parse(sessionIdSchema, 'ad686244-5b2e-59be-805f-ef86eac80feb')
const PROVIDER_ID = v.parse(providerInstanceIdSchema, 'codex')

function ts(seconds: number) {
  return new Date(Date.UTC(2026, 4, 24, 12, 0, 0) + seconds * 1000).toISOString()
}

function turnId(name: string): TurnId {
  return v.parse(turnIdSchema, name)
}

function modelSel(model: string, effort = 'high'): ModelSelection {
  return { model, options: { reasoningEffort: effort }, providerInstanceId: PROVIDER_ID }
}

function makeMessage(
  id: string,
  sec: number,
  role: OrchestrationMessage['role'],
  turn: TurnId | null,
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
    turnId: turn,
    updatedAt: ts(sec),
    ...overrides,
  }
}

function makeOptimistic(id: string, sec: number, turn: TurnId): OptimisticChatMessage {
  return {
    ...makeMessage(id, sec, 'user', turn),
    commandId: v.parse(commandIdSchema, `cmd-${id}`),
    optimistic: true,
  }
}

function makeActivity(
  id: string,
  sec: number,
  turn: TurnId | null,
  overrides: Partial<OrchestrationSessionActivity> = {},
): OrchestrationSessionActivity {
  return {
    createdAt: ts(sec),
    id: v.parse(eventIdSchema, id),
    kind: 'tool.completed',
    payload: { toolCallId: `call-${id}`, itemType: 'command_execution', status: 'completed' },
    sessionId: SESSION_ID,
    summary: id,
    tone: 'tool',
    turnId: turn,
    ...overrides,
  }
}

function makeTurn(
  id: TurnId,
  startSec: number,
  endSec: number | null,
  assistantMessageId: string | null = null,
  state: OrchestrationLatestTurn['state'] = endSec === null ? 'running' : 'completed',
): OrchestrationLatestTurn {
  return {
    providerStartState: 'adopted',
    providerStartGeneration: 1,
    providerStartSequence: 1,
    runtimeEpoch: 'parity-epoch',
    assistantMessageId: assistantMessageId ? v.parse(messageIdSchema, assistantMessageId) : null,
    completedAt: endSec === null ? null : ts(endSec),
    requestedAt: ts(startSec),
    startedAt: ts(startSec),
    state,
    turnId: id,
  }
}

function makeCheckpoint(
  id: TurnId,
  assistantMessageId: string | null,
  turnCount: number,
  sec: number,
): OrchestrationCheckpointSummary {
  return {
    assistantMessageId: assistantMessageId ? v.parse(messageIdSchema, assistantMessageId) : null,
    checkpointRef: `ref-${id}`,
    checkpointTurnCount: turnCount,
    completedAt: ts(sec),
    files: [{ additions: 5, deletions: 2, kind: 'modified', path: 'src/app.ts' }],
    status: 'ready',
    turnId: id,
  }
}

function projectBoth(
  state: ReturnType<typeof createInitialChatProjectionSlice>,
  optimisticMessages: readonly OptimisticChatMessage[] = [],
) {
  const session = selectChatSessionById(state, SESSION_ID)!
  const incremental = chatTimelineItemsWithMetrics({
    activities: session.activities,
    latestTurn: session.latestTurn,
    turns: session.turns,
    messages: session.messages,
    optimisticMessages,
    proposedPlans: session.proposedPlans,
    timelineBuckets: session.timelineBuckets,
    turnDiffSummaries: session.turnDiffSummaries,
  })
  // Cold uncached derivation without passing timelineBuckets establishes full-walk parity.
  const freshFromArrays = chatTimelineItems({
    activities: session.activities.map((entry) => ({ ...entry })),
    latestTurn: session.latestTurn ? { ...session.latestTurn } : null,
    turns: session.turns ? { ...session.turns } : undefined,
    messages: session.messages.map((message) => ({ ...message })),
    optimisticMessages: optimisticMessages.map((message) => ({ ...message })),
    proposedPlans: session.proposedPlans.map((plan) => ({ ...plan })),
    turnDiffSummaries: session.turnDiffSummaries.map((diff) => ({ ...diff })),
  })
  return { incremental, freshFromArrays }
}

function itemById(items: readonly ChatTimelineItem[], id: string) {
  return items.find((item) => item.id === id)
}

describe('per-turn timeline buckets derivation parity and incremental stability', () => {
  test('matches cold derivation across partial page prepend, late diffs, model markers, turn reassignment, reused turn late event, optimistic reconciliation, and revert', () => {
    const t1 = turnId('turn-1')
    const t2 = turnId('turn-2')
    const t3 = turnId('turn-3')
    const t4 = turnId('turn-4')
    const t5 = turnId('turn-5')

    // Step 1: Cold head snapshot starts partway through turn-3 (only assistant answer loaded), plus turn-4.
    const a3 = makeMessage('a-3', 30, 'assistant', t3)
    const u4 = makeMessage('u-4', 40, 'user', t4, { modelSelection: modelSel('gpt-5.2') })
    const act4 = makeActivity('act-4', 41, t4)
    const a4 = makeMessage('a-4', 42, 'assistant', t4)
    const turn3Record = makeTurn(t3, 25, 30, 'a-3')
    const turn4Record = makeTurn(t4, 40, 42, 'a-4')

    const shell = sessionShell({ id: SESSION_ID, latestTurn: turn4Record })
    let state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
      projects: [chatProject()],
      worktrees: [chatWorktree()],
      sessions: [shell],
      snapshotSequence: 1,
      updatedAt: ts(42),
    })
    state = syncChatProjectionSessionDetailSnapshot(
      state,
      sessionDetailSnapshot({
        session: shell,
        messages: [a3, u4, a4],
        activities: [act4],
        turns: [turn3Record, turn4Record],
        snapshotSequence: 2,
        historyGeneration: 1,
        hasEarlier: true,
      }),
    )

    const step1 = projectBoth(state)
    expect(step1.incremental.items).toEqual(step1.freshFromArrays)
    const u4ItemStep1 = itemById(step1.incremental.items, 'message:u-4')
    const fold4Step1 = itemById(step1.incremental.items, 'turn-fold:turn-4')
    const a4ItemStep1 = itemById(step1.incremental.items, 'message:a-4')

    // Step 2: Earlier page prepends turn-1, unbound user prompt + turn-2, and completes partial turn-3 (with same modelSelection as u-4).
    const u1 = makeMessage('u-1', 10, 'user', t1, { modelSelection: modelSel('gpt-5.0') })
    const a1 = makeMessage('a-1', 12, 'assistant', t1)
    const u2Unbound = makeMessage('u-2', 20, 'user', null, { modelSelection: modelSel('gpt-5.2') })
    const act2 = makeActivity('act-2', 21, t2)
    const a2 = makeMessage('a-2', 22, 'assistant', t2)
    const u3 = makeMessage('u-3', 25, 'user', t3, { modelSelection: modelSel('gpt-5.2') })
    const act3 = makeActivity('act-3', 28, t3)
    const turn1Record = makeTurn(t1, 10, 12, 'a-1')
    const turn2Record = makeTurn(t2, 20, 22, 'a-2')

    const pageRows: OrchestrationTimelineRow[] = [
      { kind: 'message', rowId: u1.id, rowTime: u1.createdAt, changeSequence: 2, message: u1 },
      { kind: 'message', rowId: a1.id, rowTime: a1.createdAt, changeSequence: 2, message: a1 },
      {
        kind: 'message',
        rowId: u2Unbound.id,
        rowTime: u2Unbound.createdAt,
        changeSequence: 2,
        message: u2Unbound,
      },
      {
        kind: 'activity',
        rowId: act2.id,
        rowTime: act2.createdAt,
        changeSequence: 2,
        activity: act2,
      },
      { kind: 'message', rowId: a2.id, rowTime: a2.createdAt, changeSequence: 2, message: a2 },
      { kind: 'message', rowId: u3.id, rowTime: u3.createdAt, changeSequence: 2, message: u3 },
      {
        kind: 'activity',
        rowId: act3.id,
        rowTime: act3.createdAt,
        changeSequence: 2,
        activity: act3,
      },
      {
        kind: 'turn',
        rowId: t1,
        rowTime: turn1Record.requestedAt,
        changeSequence: 2,
        turn: turn1Record,
      },
      {
        kind: 'turn',
        rowId: t2,
        rowTime: turn2Record.requestedAt,
        changeSequence: 2,
        turn: turn2Record,
      },
    ]
    state = prependChatProjectionSessionDetailPage(state, {
      sessionId: SESSION_ID,
      snapshotSequence: 2,
      historyGeneration: 1,
      rows: pageRows,
      companions: [],
      hasEarlier: false,
      nextCursor: null,
    })

    const step2 = projectBoth(state)
    expect(step2.incremental.items).toEqual(step2.freshFromArrays)
    // Partial turn-3 now folds its newly prepended tool activity.
    expect(itemById(step2.incremental.items, 'turn-fold:turn-3')).toBeDefined()
    // Model switch marker appears above u-2 (gpt-5.0 -> gpt-5.2), while u-4 had the same incoming model after u-3 so no switch above u-4.
    expect(itemById(step2.incremental.items, 'model-switch:u-2')).toBeDefined()
    expect(itemById(step2.incremental.items, 'model-switch:u-4')).toBeUndefined()
    // Turn-4 had incomingModelSelection change from null -> gpt-5.2, so let's capture fresh refs for subsequent steps.
    expect(u4ItemStep1).toBeDefined()
    expect(fold4Step1).toBeDefined()
    expect(a4ItemStep1).toBeDefined()
    const u1Step2 = itemById(step2.incremental.items, 'message:u-1')
    const a1Step2 = itemById(step2.incremental.items, 'message:a-1')
    const fold3Step2 = itemById(step2.incremental.items, 'turn-fold:turn-3')
    const u4Step2 = itemById(step2.incremental.items, 'message:u-4')
    const fold4Step2 = itemById(step2.incremental.items, 'turn-fold:turn-4')

    // Step 3: Late tool diff / checkpoint arrives for turn-2 (updates a-2 and unbound u-2's revertTurnCount, leaves turn-1, turn-3, turn-4 untouched!).
    const diff2 = makeCheckpoint(t2, 'a-2', 3, 23)
    state = applyChatProjectionSessionDelta(state, {
      sessionId: SESSION_ID,
      sequence: 3,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'checkpoint',
          rowId: t2,
          rowTime: diff2.completedAt,
          changeSequence: 3,
          checkpoint: diff2,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    const step3 = projectBoth(state)
    expect(step3.incremental.items).toEqual(step3.freshFromArrays)
    expect(itemById(step3.incremental.items, 'message:a-2')).toMatchObject({
      turnDiffSummary: { checkpointTurnCount: 3 },
    })
    expect(itemById(step3.incremental.items, 'message:u-2')).toMatchObject({
      revertTurnCount: 2,
    })
    expect(itemById(step3.incremental.items, 'message:u-1')).toBe(u1Step2)
    expect(itemById(step3.incremental.items, 'message:a-1')).toBe(a1Step2)
    expect(itemById(step3.incremental.items, 'turn-fold:turn-3')).toBe(fold3Step2)
    expect(itemById(step3.incremental.items, 'message:u-4')).toBe(u4Step2)
    expect(itemById(step3.incremental.items, 'turn-fold:turn-4')).toBe(fold4Step2)

    // Step 4: Late model.rerouted marker arrives for turn-3.
    const reroute3 = makeActivity('reroute-3', 26, t3, {
      kind: 'model.rerouted',
      tone: 'info',
      payload: { toModel: 'gpt-5.3' },
    })
    state = applyChatProjectionSessionDelta(state, {
      sessionId: SESSION_ID,
      sequence: 4,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'activity',
          rowId: reroute3.id,
          rowTime: reroute3.createdAt,
          changeSequence: 4,
          activity: reroute3,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    const step4 = projectBoth(state)
    expect(step4.incremental.items).toEqual(step4.freshFromArrays)
    expect(itemById(step4.incremental.items, 'model-switch:reroute-3')).toMatchObject({
      kind: 'rerouted',
      selection: { model: 'gpt-5.3' },
    })
    expect(itemById(step4.incremental.items, 'message:u-1')).toBe(u1Step2)
    expect(itemById(step4.incremental.items, 'message:u-4')).toBe(u4Step2)

    // Step 5: Turn reassignment — u-2 moves from unbound to turn-2.
    const u2Bound = { ...u2Unbound, turnId: t2 }
    state = applyChatProjectionSessionDelta(state, {
      sessionId: SESSION_ID,
      sequence: 5,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'message',
          rowId: u2Bound.id,
          rowTime: u2Bound.createdAt,
          changeSequence: 5,
          message: u2Bound,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    const step5 = projectBoth(state)
    expect(step5.incremental.items).toEqual(step5.freshFromArrays)
    expect(itemById(step5.incremental.items, 'message:u-1')).toBe(u1Step2)
    expect(itemById(step5.incremental.items, 'message:u-4')).toBe(u4Step2)

    // Step 6: Optimistic message for turn-5 before server confirms, then server reconciles it.
    const opt5 = makeOptimistic('u-5', 50, t5)
    const step6Optimistic = projectBoth(state, [opt5])
    expect(step6Optimistic.incremental.items).toEqual(step6Optimistic.freshFromArrays)
    expect(itemById(step6Optimistic.incremental.items, 'message:u-5')).toBeDefined()
    expect(itemById(step6Optimistic.incremental.items, 'message:u-1')).toBe(u1Step2)
    expect(itemById(step6Optimistic.incremental.items, 'message:u-4')).toBe(u4Step2)

    const u5Server = makeMessage('u-5', 50, 'user', t5, { modelSelection: modelSel('gpt-5.2') })
    const turn5Running = makeTurn(t5, 50, null)
    state = applyChatProjectionSessionDelta(state, {
      sessionId: SESSION_ID,
      sequence: 6,
      historyGeneration: 1,
      head: {
        session: sessionShell({ id: SESSION_ID, latestTurn: turn5Running }),
        deletedAt: null,
        deletion: null,
        outstandingRequests: { approvals: [], userInputs: [] },
        actionableProposedPlan: null,
        pendingRewind: null,
        latestRewindOutcome: null,
      },
      upsertedRows: [
        {
          kind: 'message',
          rowId: u5Server.id,
          rowTime: u5Server.createdAt,
          changeSequence: 6,
          message: u5Server,
        },
        {
          kind: 'turn',
          rowId: t5,
          rowTime: turn5Running.requestedAt,
          changeSequence: 6,
          turn: turn5Running,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    const step6Reconciled = projectBoth(state, [opt5])
    expect(step6Reconciled.incremental.items).toEqual(step6Reconciled.freshFromArrays)
    expect(
      step6Reconciled.incremental.items.filter((item) => item.id === 'message:u-5'),
    ).toHaveLength(1)
    expect(itemById(step6Reconciled.incremental.items, 'message:u-1')).toBe(u1Step2)

    // Step 7: Reused earlier turn-1 receives a late event with a timestamp after turn-2 (interleaving!).
    const lateAct1 = makeActivity('act-1-late', 24, t1)
    state = applyChatProjectionSessionDelta(state, {
      sessionId: SESSION_ID,
      sequence: 7,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'activity',
          rowId: lateAct1.id,
          rowTime: lateAct1.createdAt,
          changeSequence: 7,
          activity: lateAct1,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    const step7 = projectBoth(state)
    expect(step7.incremental.items).toEqual(step7.freshFromArrays)
    // Turn-4 does not overlap [10..24], so it remains untouched!
    expect(itemById(step7.incremental.items, 'message:u-4')).toBe(u4Step2)

    // Step 8: Revert resets historyGeneration to 2, retaining only turn-1.
    state = syncChatProjectionSessionDetailSnapshot(
      state,
      sessionDetailSnapshot({
        session: sessionShell({ id: SESSION_ID, latestTurn: turn1Record }),
        messages: [u1, a1],
        turns: [turn1Record],
        snapshotSequence: 8,
        historyGeneration: 2,
      }),
      { reset: true },
    )

    const step8 = projectBoth(state)
    expect(step8.incremental.items).toEqual(step8.freshFromArrays)
    expect(step8.incremental.items.map((item) => item.id)).toEqual([
      'message:u-1',
      'turn-status:turn-1',
      'message:a-1',
    ])
  })

  test('visits only the dirty turn bucket on streaming appends in 200-row and 1,000-row histories', () => {
    for (const turnCount of [50, 250]) {
      const built = buildLargeHistoryState(turnCount)
      const initial = projectBoth(built.state)
      expect(initial.incremental.items).toEqual(initial.freshFromArrays)

      const updated = applyChatProjectionSessionDelta(built.state, {
        sessionId: SESSION_ID,
        sequence: 10,
        historyGeneration: 1,
        upsertedRows: [],
        deletedRows: [],
        rewindOutcomes: [],
        messageAppends: [
          {
            messageId: built.liveAssistant.id,
            delta: ' more text',
            streaming: true,
            updatedAt: ts(built.nextSec + 5),
            changeSequence: 10,
          },
        ],
      })

      const after = projectBoth(updated)
      expect(after.incremental.items).toEqual(after.freshFromArrays)
      expect(after.incremental.metrics.dirtySegments).toBe(1)
      expect(after.incremental.metrics.cleanSegments).toBe(turnCount)
      expect(after.incremental.metrics.rowsVisited).toBe(2)

      assertCleanPrefixIdentity(initial.incremental.items, after.incremental.items, 4)
    }
  })

  test('matches origin/main golden outputs across eviction, rewind, unbound lifecycles, reroute, late-event duration, and historical overlap', () => {
    // 1. Evicted older unbound activity at 500-activity cap does not render in Web timeline.
    const evictionState = buildEvictedUnboundActivityState()
    const evictionProjected = projectBoth(evictionState)
    expect(evictionProjected.incremental.items).toEqual(evictionProjected.freshFromArrays)
    const evictionActivityIds = evictionProjected.incremental.items.flatMap((item) =>
      item.type === 'activity-group' ? item.activities.map((entry) => entry.id) : [],
    )
    expect(evictionActivityIds).not.toContain('act-evicted-unbound')

    // 2. Rewind picks the first checkpointed assistant in assistant order across foreign and local checkpoints.
    const rewindProjected = projectRewindMixedCheckpoints()
    expect(rewindProjected.incremental.items).toEqual(rewindProjected.freshFromArrays)
    const rewindUser = itemById(rewindProjected.incremental.items, 'message:u-rewind')
    expect(rewindUser?.type === 'message' ? rewindUser.revertTurnCount : null).toBe(1)

    // 3a. Cross-boundary unbound tool lifecycle merges into one completed row; unbound agent merges without duplicate IDs.
    const unboundLifecycle = projectCrossBoundaryUnboundLifecycles()
    expect(unboundLifecycle.incremental.items).toEqual(unboundLifecycle.freshFromArrays)
    expect(unboundLifecycle.incremental.items.map((item) => item.id)).toEqual([
      'activity-group:u-tool-start',
      `agents:${SESSION_ID}:agent-unbound-thread`,
      'message:u-mid-prompt',
    ])
    const mergedToolGroup = itemById(
      unboundLifecycle.incremental.items,
      'activity-group:u-tool-start',
    )
    expect(mergedToolGroup?.type === 'activity-group' ? mergedToolGroup.activities.length : 0).toBe(
      1,
    )
    expect(
      mergedToolGroup?.type === 'activity-group' ? mergedToolGroup.activities[0]?.lifecycle : null,
    ).toBe('completed')

    // 3b. Prepending an earlier tagged agent event moves unbound agent activity from turn-2 to turn-1.
    const prependedAgent = projectPrependedEarlierAgentOwner()
    expect(prependedAgent.incremental.items).toEqual(prependedAgent.freshFromArrays)
    const agentGroupIds = prependedAgent.incremental.items
      .filter((item) => item.type === 'agent-group')
      .map((item) => item.id)
    expect(agentGroupIds).toEqual([`agents:${SESSION_ID}:turn-1`, `agents:${SESSION_ID}:turn-2`])
    const turn1Agents = itemById(prependedAgent.incremental.items, `agents:${SESSION_ID}:turn-1`)
    expect(
      turn1Agents?.type === 'agent-group' ? turn1Agents.group.agents[0]?.updatedAt : null,
    ).toBe(ts(25))

    // 4. Prepending an unconfigured unbound prompt suppresses unbound reroute attribution (origin/main parity).
    const rerouteProjected = projectPrependedUnconfiguredPromptReroute()
    expect(rerouteProjected.incremental.items).toEqual(rerouteProjected.freshFromArrays)
    expect(rerouteProjected.incremental.items.some((item) => item.type === 'model-switch')).toBe(
      false,
    )

    // 5. Late assistant for an already-seen turn does not consume a new unbound prompt's fold duration.
    const lateDurationProjected = projectLateAssistantPreservesNextTurnDuration()
    expect(lateDurationProjected.incremental.items).toEqual(lateDurationProjected.freshFromArrays)
    const turn2Fold = itemById(lateDurationProjected.incremental.items, 'turn-fold:turn-2')
    expect(turn2Fold?.type === 'turn-fold' ? turn2Fold.label : null).toBe('Worked for 6.0s')

    // 6a. Two unbound tool updates separated by a tagged tool stay separate (origin/main parity).
    const unboundSplitByTagged = projectUnboundToolsSeparatedByTaggedTool()
    expect(unboundSplitByTagged.incremental.items).toEqual(unboundSplitByTagged.freshFromArrays)
    expect(unboundSplitByTagged.incremental.items.map((item) => item.id)).toEqual([
      'activity-group:u-tool-1',
      'turn-fold:turn-1',
      'activity-group:u-tool-2',
    ])
    const unboundFirstGroup = itemById(
      unboundSplitByTagged.incremental.items,
      'activity-group:u-tool-1',
    )
    const unboundSecondGroup = itemById(
      unboundSplitByTagged.incremental.items,
      'activity-group:u-tool-2',
    )
    expect(
      unboundFirstGroup?.type === 'activity-group'
        ? unboundFirstGroup.activities.map((entry) => entry.id)
        : [],
    ).toEqual(['u-tool-1'])
    expect(
      unboundSecondGroup?.type === 'activity-group'
        ? unboundSecondGroup.activities.map((entry) => entry.id)
        : [],
    ).toEqual(['u-tool-2'])

    // 6b. Two tagged tool updates separated by an unbound plan stay separate (origin/main parity).
    const taggedSplitByPlan = projectTaggedToolsSeparatedByUnboundPlan()
    expect(taggedSplitByPlan.incremental.items).toEqual(taggedSplitByPlan.freshFromArrays)
    const taggedPlanFold = itemById(taggedSplitByPlan.incremental.items, 'turn-fold:turn-1')
    const taggedFoldGroup =
      taggedPlanFold?.type === 'turn-fold' ? taggedPlanFold.items[0] : undefined
    expect(
      taggedFoldGroup?.type === 'activity-group'
        ? taggedFoldGroup.activities.map((entry) => entry.id)
        : [],
    ).toEqual(['t-tool-1', 't-tool-2'])

    // 7. Reused turn spanning 250 retained turns keeps streaming appends incremental with 0 clean-turn row reads.
    const overlap = runHistoricalOverlapStreamingCheck()
    expect(overlap.after.incremental.items).toEqual(overlap.after.freshFromArrays)
    expect(overlap.after.incremental.metrics.dirtySegments).toBe(1)
    expect(overlap.after.incremental.metrics.rowsVisited).toBe(2)
    expect(overlap.after.incremental.metrics.cleanSegments).toBeGreaterThanOrEqual(250)
    expect(overlap.historicalRowReads).toBe(0)

    // 8. Hidden leading activity at previous turn's final timestamp shrinks active turn start without dirtying previous turn.
    const hiddenStart = runHiddenLeadingActivityOverlapCheck()
    expect(hiddenStart.after.incremental.items).toEqual(hiddenStart.after.freshFromArrays)
    expect(hiddenStart.after.incremental.metrics.cleanSegments).toBe(1)
    expect(hiddenStart.after.incremental.metrics.dirtySegments).toBe(1)
    expect(hiddenStart.after.incremental.metrics.rowsVisited).toBe(3)
    expect(hiddenStart.previousTurnRowReads).toBe(0)

    // 9. Contained historical turn between two unbound activities stays cached with 0 row reads on streaming append.
    const interleaved = runInterleavedUnboundCleanTurnCheck()
    expect(interleaved.after.incremental.items).toEqual(interleaved.after.freshFromArrays)
    expect(interleaved.after.incremental.metrics.dirtySegments).toBe(1)
    expect(interleaved.after.incremental.metrics.rowsVisited).toBe(2)
    expect(interleaved.containedTurnRowReads).toBe(0)

    // 10. Two forked updates from the same snapshot with distinct activity payloads never reuse stale overrides.
    const forked = runForkedInterleavedOverrideCheck()
    expect(forked.branchA.incremental.items).toEqual(forked.branchA.freshFromArrays)
    expect(forked.branchB.incremental.items).toEqual(forked.branchB.freshFromArrays)
    expect(forked.branchA.incremental.items).not.toEqual(forked.branchB.incremental.items)

    // 11. Updating one segment in a large interleaved component deduplicates candidate cache checks in O(N).
    const deduped = runLargeInterleavedCacheMissCheck()
    expect(deduped.after.incremental.items).toEqual(deduped.after.freshFromArrays)
    expect(deduped.revisionReads).toBeLessThan(deduped.segmentCount * 4)
  })
})

function buildLargeHistoryState(turnCount: number) {
  const messages: OrchestrationMessage[] = []
  const activities: OrchestrationSessionActivity[] = []
  const turns: OrchestrationLatestTurn[] = []
  let sec = 1

  for (let index = 1; index <= turnCount; index += 1) {
    const id = turnId(`t-${index}`)
    const start = sec
    messages.push(makeMessage(`u-${index}`, sec++, 'user', id))
    activities.push(makeActivity(`act-${index}-1`, sec++, id))
    activities.push(makeActivity(`act-${index}-2`, sec++, id))
    const end = sec
    messages.push(makeMessage(`a-${index}`, sec++, 'assistant', id))
    turns.push(makeTurn(id, start, end, `a-${index}`))
  }

  const liveId = turnId(`t-${turnCount + 1}`)
  const liveStart = sec
  const liveUser = makeMessage('u-live', sec++, 'user', liveId)
  const liveAssistant = makeMessage('a-live', sec++, 'assistant', liveId, {
    streaming: true,
    text: 'Init',
  })
  messages.push(liveUser, liveAssistant)
  const latestTurn = makeTurn(liveId, liveStart, null, 'a-live', 'running')
  turns.push(latestTurn)

  const state = loadFullSessionState({ messages, activities, turns, latestTurn, updatedAtSec: sec })
  return { state, liveAssistant, nextSec: sec }
}

function loadFullSessionState({
  messages,
  activities,
  turns,
  checkpoints = [],
  latestTurn,
  updatedAtSec,
}: {
  readonly messages: readonly OrchestrationMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly turns: readonly OrchestrationLatestTurn[]
  readonly checkpoints?: readonly OrchestrationCheckpointSummary[]
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly updatedAtSec: number
}) {
  const shell = sessionShell({ id: SESSION_ID, latestTurn })
  let state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
    projects: [chatProject()],
    worktrees: [chatWorktree()],
    sessions: [shell],
    snapshotSequence: 1,
    updatedAt: ts(updatedAtSec),
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      session: shell,
      messages,
      activities,
      turns,
      checkpoints: checkpoints.map((checkpoint) => ({ ...checkpoint, sessionId: SESSION_ID })),
      snapshotSequence: 2,
      historyGeneration: 1,
    }),
  )
  const needsPrepend =
    (state.messageIdsBySessionId[SESSION_ID]?.length ?? 0) < messages.length ||
    (state.activityIdsBySessionId[SESSION_ID]?.length ?? 0) < activities.length
  if (!needsPrepend) return state

  const allRows: OrchestrationTimelineRow[] = ([] as OrchestrationTimelineRow[]).concat(
    messages.map((message) => ({
      kind: 'message',
      rowId: message.id,
      rowTime: message.createdAt,
      changeSequence: 2,
      message,
    })),
    activities.map((activity) => ({
      kind: 'activity',
      rowId: activity.id,
      rowTime: activity.createdAt,
      changeSequence: 2,
      activity,
    })),
    turns.map((turn) => ({
      kind: 'turn',
      rowId: turn.turnId,
      rowTime: turn.requestedAt,
      changeSequence: 2,
      turn,
    })),
    checkpoints.map((checkpoint) => ({
      kind: 'checkpoint',
      rowId: checkpoint.turnId,
      rowTime: checkpoint.completedAt,
      changeSequence: 2,
      checkpoint,
    })),
  )
  return prependChatProjectionSessionDetailPage(state, {
    sessionId: SESSION_ID,
    snapshotSequence: 2,
    historyGeneration: 1,
    rows: allRows,
    companions: [],
    hasEarlier: false,
    nextCursor: null,
  })
}

function assertCleanPrefixIdentity(
  before: readonly ChatTimelineItem[],
  after: readonly ChatTimelineItem[],
  trailingDirtyCount: number,
) {
  const cleanPrefixCount = before.length - trailingDirtyCount
  for (let index = 0; index < cleanPrefixCount; index += 1) {
    expect(after[index]).toBe(before[index])
  }
}

function buildEvictedUnboundActivityState() {
  const t1 = turnId('turn-1')
  const activities = Array.from({ length: 500 }, (_, index) =>
    makeActivity(`act-${String(index + 1).padStart(4, '0')}`, 100 + index, t1),
  )
  const shell = sessionShell({ id: SESSION_ID, latestTurn: null })
  let state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
    projects: [chatProject()],
    worktrees: [chatWorktree()],
    sessions: [shell],
    snapshotSequence: 1,
    updatedAt: ts(600),
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      session: shell,
      activities,
      snapshotSequence: 2,
      historyGeneration: 1,
    }),
  )
  const evicted = makeActivity('act-evicted-unbound', 1, null)
  return applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 3,
    historyGeneration: 1,
    upsertedRows: [
      {
        kind: 'activity',
        rowId: evicted.id,
        rowTime: evicted.createdAt,
        changeSequence: 3,
        activity: evicted,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })
}

function projectRewindMixedCheckpoints() {
  const t1 = turnId('turn-1')
  const t2 = turnId('turn-2')
  const t3 = turnId('turn-3')
  const user = makeMessage('u-rewind', 1, 'user', t1)
  const unchecked = makeMessage('a-unchecked', 10, 'assistant', t2)
  const foreignTarget = makeMessage('a-foreign', 11, 'assistant', t2)
  const localTarget = makeMessage('a-local', 12, 'assistant', t2)
  const foreignCp = makeCheckpoint(t3, foreignTarget.id, 2, 11)
  const localCp = makeCheckpoint(t2, localTarget.id, 5, 12)
  const state = loadFullSessionState({
    messages: [user, unchecked, foreignTarget, localTarget],
    activities: [],
    turns: [],
    checkpoints: [foreignCp, localCp],
    latestTurn: null,
    updatedAtSec: 15,
  })
  return projectBoth(state)
}

function projectCrossBoundaryUnboundLifecycles() {
  const toolStart = makeActivity('u-tool-start', 10, null, {
    kind: 'tool.started',
    payload: { toolCallId: 'shared-call', itemType: 'command_execution', status: 'inProgress' },
  })
  const agentStart = makeActivity('u-agent-start', 11, null, {
    kind: 'task.started',
    payload: {
      agent: { threadId: 'agent-unbound-thread', status: 'running', updatedAt: ts(11) },
    },
  })
  const midPrompt = makeMessage('u-mid-prompt', 20, 'user', null)
  const toolDone = makeActivity('u-tool-done', 30, null, {
    kind: 'tool.completed',
    payload: { toolCallId: 'shared-call', itemType: 'command_execution', status: 'completed' },
  })
  const agentDone = makeActivity('u-agent-done', 31, null, {
    kind: 'task.completed',
    payload: {
      agent: { threadId: 'agent-unbound-thread', status: 'closed', updatedAt: ts(31) },
    },
  })
  const state = loadFullSessionState({
    messages: [midPrompt],
    activities: [toolStart, agentStart, toolDone, agentDone],
    turns: [],
    latestTurn: null,
    updatedAtSec: 35,
  })
  return projectBoth(state)
}

function projectPrependedEarlierAgentOwner() {
  const t1 = turnId('turn-1')
  const t2 = turnId('turn-2')
  const newerTagged = makeActivity('agent-t2', 20, t2, {
    kind: 'task.started',
    payload: { agent: { threadId: 'sub-prep', status: 'running', updatedAt: ts(20) } },
  })
  const unboundEvent = makeActivity('agent-unbound', 25, null, {
    kind: 'task.completed',
    payload: { agent: { threadId: 'sub-prep', status: 'closed', updatedAt: ts(25) } },
  })
  const shell = sessionShell({ id: SESSION_ID, latestTurn: null })
  let state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
    projects: [chatProject()],
    worktrees: [chatWorktree()],
    sessions: [shell],
    snapshotSequence: 1,
    updatedAt: ts(30),
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      session: shell,
      activities: [newerTagged, unboundEvent],
      snapshotSequence: 2,
      historyGeneration: 1,
    }),
  )
  const earlierTagged = makeActivity('agent-t1', 10, t1, {
    kind: 'task.started',
    payload: { agent: { threadId: 'sub-prep', status: 'running', updatedAt: ts(10) } },
  })
  state = prependChatProjectionSessionDetailPage(state, {
    sessionId: SESSION_ID,
    snapshotSequence: 2,
    historyGeneration: 1,
    rows: [
      {
        kind: 'activity',
        rowId: earlierTagged.id,
        rowTime: earlierTagged.createdAt,
        changeSequence: 2,
        activity: earlierTagged,
      },
    ],
    companions: [],
    hasEarlier: false,
    nextCursor: null,
  })
  return projectBoth(state)
}

function projectPrependedUnconfiguredPromptReroute() {
  const configuredUser = makeMessage('u-configured', 20, 'user', null, {
    modelSelection: modelSel('gpt-5.2'),
  })
  const unboundReroute = makeActivity('act-reroute', 21, null, {
    kind: 'model.rerouted',
    payload: { toModel: 'gpt-5.3' },
    tone: 'info',
  })
  const shell = sessionShell({ id: SESSION_ID, latestTurn: null })
  let state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
    projects: [chatProject()],
    worktrees: [chatWorktree()],
    sessions: [shell],
    snapshotSequence: 1,
    updatedAt: ts(25),
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      session: shell,
      messages: [configuredUser],
      activities: [unboundReroute],
      snapshotSequence: 2,
      historyGeneration: 1,
    }),
  )
  const earlierUnconfigured = makeMessage('u-unconfigured', 10, 'user', null)
  state = prependChatProjectionSessionDetailPage(state, {
    sessionId: SESSION_ID,
    snapshotSequence: 2,
    historyGeneration: 1,
    rows: [
      {
        kind: 'message',
        rowId: earlierUnconfigured.id,
        rowTime: earlierUnconfigured.createdAt,
        changeSequence: 2,
        message: earlierUnconfigured,
      },
    ],
    companions: [],
    hasEarlier: false,
    nextCursor: null,
  })
  return projectBoth(state)
}

function projectLateAssistantPreservesNextTurnDuration() {
  const t1 = turnId('turn-1')
  const t2 = turnId('turn-2')
  const u1 = makeMessage('u-1', 1, 'user', t1)
  const a1 = makeMessage('a-1', 2, 'assistant', t1)
  const uUnbound = makeMessage('u-unbound', 10, 'user', null)
  const a1Late = makeMessage('a-1-late', 13, 'assistant', t1)
  const tool2 = makeActivity('tool-2', 14, t2)
  const a2 = makeMessage('a-2', 16, 'assistant', t2)
  const state = loadFullSessionState({
    messages: [u1, a1, uUnbound, a1Late, a2],
    activities: [tool2],
    turns: [],
    latestTurn: null,
    updatedAtSec: 20,
  })
  return projectBoth(state)
}

function projectUnboundToolsSeparatedByTaggedTool() {
  const t1 = turnId('turn-1')
  const uTool1 = makeActivity('u-tool-1', 10, null, {
    kind: 'tool.updated',
    payload: { itemType: 'command_execution', detail: 'bun test', status: 'inProgress' },
    summary: 'bun test',
  })
  const taggedMid = makeActivity('t-tool-mid', 20, t1, {
    kind: 'tool.completed',
    payload: { toolCallId: 'call-mid', itemType: 'command_execution', status: 'completed' },
    summary: 'mid tool',
  })
  const uTool2 = makeActivity('u-tool-2', 30, null, {
    kind: 'tool.completed',
    payload: { itemType: 'command_execution', detail: 'bun test', status: 'completed' },
    summary: 'bun test',
  })
  const state = loadFullSessionState({
    messages: [],
    activities: [uTool1, taggedMid, uTool2],
    turns: [],
    latestTurn: null,
    updatedAtSec: 35,
  })
  return projectBoth(state)
}

function projectTaggedToolsSeparatedByUnboundPlan() {
  const t1 = turnId('turn-1')
  const tTool1 = makeActivity('t-tool-1', 10, t1, {
    kind: 'tool.updated',
    payload: { itemType: 'command_execution', detail: 'bun test', status: 'inProgress' },
    summary: 'bun test',
  })
  const unboundPlan = makeActivity('u-plan-mid', 20, null, {
    kind: 'turn.plan.updated',
    payload: { plan: [{ step: 'Run tests', status: 'inProgress' }] },
    summary: 'Plan updated',
    tone: 'info',
  })
  const tTool2 = makeActivity('t-tool-2', 30, t1, {
    kind: 'tool.completed',
    payload: { itemType: 'command_execution', detail: 'bun test', status: 'completed' },
    summary: 'bun test',
  })
  const state = loadFullSessionState({
    messages: [],
    activities: [tTool1, unboundPlan, tTool2],
    turns: [],
    latestTurn: null,
    updatedAtSec: 35,
  })
  return projectBoth(state)
}

function instrumentTurnBucketsByIds(
  state: ReturnType<typeof createInitialChatProjectionSlice>,
  turnIds: readonly TurnId[],
  onRowRead: () => void,
) {
  const rawBuckets = state.timelineBucketsBySessionId[SESSION_ID]!
  const turnBuckets = { ...rawBuckets.turnBuckets }
  for (const id of turnIds) {
    const original = turnBuckets[id]
    if (!original) continue
    turnBuckets[id] = wrapBucketWithRowReadCounter(original, onRowRead)
  }
  return {
    ...state,
    timelineBucketsBySessionId: {
      ...state.timelineBucketsBySessionId,
      [SESSION_ID]: { ...rawBuckets, turnBuckets },
    },
  }
}

function wrapBucketWithRowReadCounter<TBucket extends object>(
  bucket: TBucket,
  onRowRead: () => void,
): TBucket {
  return new Proxy(bucket, {
    get(target, prop, receiver) {
      if (prop === 'messages' || prop === 'activities' || prop === 'proposedPlans') {
        onRowRead()
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

function runHistoricalOverlapStreamingCheck() {
  const built = buildLargeHistoryState(250)
  const lateTurn1 = makeMessage('a-1-late-overlap', built.nextSec + 10, 'assistant', turnId('t-1'))
  let state = applyChatProjectionSessionDelta(built.state, {
    sessionId: SESSION_ID,
    sequence: 9,
    historyGeneration: 1,
    upsertedRows: [
      {
        kind: 'message',
        rowId: lateTurn1.id,
        rowTime: lateTurn1.createdAt,
        changeSequence: 9,
        message: lateTurn1,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })

  let historicalRowReads = 0
  const cleanTurnIds = Array.from({ length: 249 }, (_, index) => turnId(`t-${index + 2}`))
  state = instrumentTurnBucketsByIds(state, cleanTurnIds, () => {
    historicalRowReads += 1
  })

  // Warm the projection with the spanning turn and instrumented clean buckets present.
  projectBoth(state)
  historicalRowReads = 0

  // Stream a text append into the active turn (t-251): none of the 249 unchanged historical
  // turn buckets (t-2..t-250) may have their rows read during cluster construction or derivation.
  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 10,
    historyGeneration: 1,
    upsertedRows: [],
    deletedRows: [],
    rewindOutcomes: [],
    messageAppends: [
      {
        messageId: built.liveAssistant.id,
        delta: ' streamed',
        streaming: true,
        updatedAt: ts(built.nextSec + 2),
        changeSequence: 10,
      },
    ],
  })

  const after = projectBoth(state)
  return { after, historicalRowReads }
}

function runHiddenLeadingActivityOverlapCheck() {
  const t1 = turnId('turn-1')
  const t2 = turnId('turn-2')
  const u1 = makeMessage('u-1', 1, 'user', t1)
  const a1 = makeMessage('a-1', 10, 'assistant', t1)
  const hiddenCtx = makeActivity('ctx-1', 10, t2, {
    kind: 'context-window.updated',
    payload: { usedTokens: 1000, maxTokens: 200000 },
    summary: 'Context window updated',
    tone: 'info',
  })
  const u2 = makeMessage('u-2', 11, 'user', t2)
  const a2 = makeMessage('a-2', 12, 'assistant', t2, { streaming: true, text: 'Init' })
  const latestTurn = makeTurn(t2, 11, null, a2.id, 'running')

  let state = loadFullSessionState({
    messages: [u1, a1, u2, a2],
    activities: [hiddenCtx],
    turns: [makeTurn(t1, 1, 10, a1.id), latestTurn],
    latestTurn,
    updatedAtSec: 12,
  })

  let previousTurnRowReads = 0
  state = instrumentTurnBucketsByIds(state, [t1], () => {
    previousTurnRowReads += 1
  })
  projectBoth(state)
  previousTurnRowReads = 0

  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 10,
    historyGeneration: 1,
    upsertedRows: [],
    deletedRows: [],
    rewindOutcomes: [],
    messageAppends: [
      {
        messageId: a2.id,
        delta: ' more',
        streaming: true,
        updatedAt: ts(13),
        changeSequence: 10,
      },
    ],
  })

  return { after: projectBoth(state), previousTurnRowReads }
}

function runInterleavedUnboundCleanTurnCheck() {
  const tMid = turnId('turn-mid')
  const tLive = turnId('turn-live')
  const uAct1 = makeActivity('u-act-1', 1, null, {
    kind: 'tool.started',
    payload: {
      toolCallId: 'unbound-span-call',
      itemType: 'command_execution',
      status: 'inProgress',
    },
  })
  const uMid = makeMessage('u-mid', 10, 'user', tMid)
  const midAct = makeActivity('mid-act', 11, tMid)
  const aMid = makeMessage('a-mid', 12, 'assistant', tMid)
  const uAct2 = makeActivity('u-act-2', 20, null, {
    kind: 'tool.completed',
    payload: {
      toolCallId: 'unbound-span-call',
      itemType: 'command_execution',
      status: 'completed',
    },
  })
  const uLive = makeMessage('u-live', 30, 'user', tLive)
  const aLive = makeMessage('a-live', 31, 'assistant', tLive, { streaming: true, text: 'Init' })
  const latestTurn = makeTurn(tLive, 30, null, aLive.id, 'running')

  let state = loadFullSessionState({
    messages: [uMid, aMid, uLive, aLive],
    activities: [uAct1, midAct, uAct2],
    turns: [makeTurn(tMid, 10, 12, aMid.id), latestTurn],
    latestTurn,
    updatedAtSec: 31,
  })

  let containedTurnRowReads = 0
  state = instrumentTurnBucketsByIds(state, [tMid], () => {
    containedTurnRowReads += 1
  })
  projectBoth(state)
  containedTurnRowReads = 0

  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 10,
    historyGeneration: 1,
    upsertedRows: [],
    deletedRows: [],
    rewindOutcomes: [],
    messageAppends: [
      {
        messageId: aLive.id,
        delta: ' chunk',
        streaming: true,
        updatedAt: ts(32),
        changeSequence: 10,
      },
    ],
  })

  return { after: projectBoth(state), containedTurnRowReads }
}

function runForkedInterleavedOverrideCheck() {
  const t1 = turnId('turn-fork-1')
  const u1 = makeMessage('u-fork-1', 10, 'user', t1)
  const actStart = makeActivity('act-fork-start', 11, t1, {
    kind: 'tool.started',
    payload: { toolCallId: 'fork-call', itemType: 'command_execution', status: 'inProgress' },
  })
  const uSpanStart = makeActivity('u-fork-span-start', 1, null, {
    kind: 'tool.started',
    payload: { toolCallId: 'fork-outer', itemType: 'command_execution', status: 'inProgress' },
  })
  const uSpanEnd = makeActivity('u-fork-span-end', 30, null, {
    kind: 'tool.completed',
    payload: { toolCallId: 'fork-outer', itemType: 'command_execution', status: 'completed' },
  })
  const base = loadFullSessionState({
    messages: [u1],
    activities: [uSpanStart, actStart, uSpanEnd],
    turns: [makeTurn(t1, 10, null, null, 'running')],
    latestTurn: makeTurn(t1, 10, null, null, 'running'),
    updatedAtSec: 30,
  })
  projectBoth(base)

  const failedUpdate = makeActivity('act-fork-end', 12, t1, {
    kind: 'tool.completed',
    payload: { toolCallId: 'fork-call', itemType: 'command_execution', status: 'failed' },
  })
  const progressUpdate = makeActivity('act-fork-end', 12, t1, {
    kind: 'tool.updated',
    payload: { toolCallId: 'fork-call', itemType: 'command_execution', status: 'inProgress' },
  })
  const stateA = applyChatProjectionSessionDelta(base, {
    sessionId: SESSION_ID,
    sequence: 10,
    historyGeneration: 1,
    upsertedRows: [
      {
        kind: 'activity',
        rowId: failedUpdate.id,
        rowTime: failedUpdate.createdAt,
        changeSequence: 10,
        activity: failedUpdate,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })
  const stateB = applyChatProjectionSessionDelta(base, {
    sessionId: SESSION_ID,
    sequence: 10,
    historyGeneration: 1,
    upsertedRows: [
      {
        kind: 'activity',
        rowId: progressUpdate.id,
        rowTime: progressUpdate.createdAt,
        changeSequence: 10,
        activity: progressUpdate,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })

  return { branchA: projectBoth(stateA), branchB: projectBoth(stateB) }
}

function runLargeInterleavedCacheMissCheck() {
  const turnCount = 50
  const messages: OrchestrationMessage[] = []
  const activities: OrchestrationSessionActivity[] = [
    makeActivity('u-large-span-start', 1, null, {
      kind: 'tool.started',
      payload: { toolCallId: 'large-outer', itemType: 'command_execution', status: 'inProgress' },
    }),
  ]
  const turns: OrchestrationLatestTurn[] = []
  for (let index = 1; index <= turnCount; index += 1) {
    const id = turnId(`turn-large-${index}`)
    const baseSec = index * 10
    const user = makeMessage(`u-large-${index}`, baseSec, 'user', id)
    const act = makeActivity(`a-large-${index}`, baseSec + 1, id)
    const assistant = makeMessage(`m-large-${index}`, baseSec + 2, 'assistant', id)
    messages.push(user, assistant)
    activities.push(act)
    turns.push(makeTurn(id, baseSec, baseSec + 2, assistant.id))
  }
  const endSec = (turnCount + 2) * 10
  activities.push(
    makeActivity('u-large-span-end', endSec, null, {
      kind: 'tool.completed',
      payload: { toolCallId: 'large-outer', itemType: 'command_execution', status: 'completed' },
    }),
  )
  let state = loadFullSessionState({
    messages,
    activities,
    turns,
    latestTurn: turns.at(-1) ?? null,
    updatedAtSec: endSec,
  })
  projectBoth(state)

  const lastTurnId = turnId(`turn-large-${turnCount}`)
  const updatedAct = makeActivity(`a-large-${turnCount}-extra`, turnCount * 10 + 3, lastTurnId)
  state = applyChatProjectionSessionDelta(state, {
    sessionId: SESSION_ID,
    sequence: 10,
    historyGeneration: 1,
    upsertedRows: [
      {
        kind: 'activity',
        rowId: updatedAct.id,
        rowTime: updatedAct.createdAt,
        changeSequence: 10,
        activity: updatedAct,
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })

  let revisionReads = 0
  const buckets = state.timelineBucketsBySessionId[SESSION_ID]!
  const proxiedTurnBuckets: Record<TurnId, (typeof buckets.turnBuckets)[TurnId]> = {}
  for (const [id, bucket] of Object.entries(buckets.turnBuckets)) {
    proxiedTurnBuckets[id as TurnId] = new Proxy(bucket, {
      get(target, property, receiver) {
        if (property === 'activitiesRevision') revisionReads += 1
        return Reflect.get(target, property, receiver)
      },
    })
  }
  const proxiedState: typeof state = {
    ...state,
    timelineBucketsBySessionId: {
      ...state.timelineBucketsBySessionId,
      [SESSION_ID]: { ...buckets, turnBuckets: proxiedTurnBuckets },
    },
  }

  return {
    after: projectBoth(proxiedState),
    revisionReads,
    segmentCount: buckets.segmentKeys.length,
  }
}
