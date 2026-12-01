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

      const shell = sessionShell({ id: SESSION_ID, latestTurn })
      let state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
        projects: [chatProject()],
        worktrees: [chatWorktree()],
        sessions: [shell],
        snapshotSequence: 1,
        updatedAt: ts(sec),
      })
      state = syncChatProjectionSessionDetailSnapshot(
        state,
        sessionDetailSnapshot({
          session: shell,
          messages,
          activities,
          turns,
          snapshotSequence: 2,
          historyGeneration: 1,
        }),
      )
      if ((state.messageIdsBySessionId[SESSION_ID]?.length ?? 0) < messages.length) {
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
        )
        state = prependChatProjectionSessionDetailPage(state, {
          sessionId: SESSION_ID,
          snapshotSequence: 2,
          historyGeneration: 1,
          rows: allRows,
          companions: [],
          hasEarlier: false,
          nextCursor: null,
        })
      }

      const initial = projectBoth(state)
      expect(initial.incremental.items).toEqual(initial.freshFromArrays)

      state = applyChatProjectionSessionDelta(state, {
        sessionId: SESSION_ID,
        sequence: 10,
        historyGeneration: 1,
        upsertedRows: [],
        deletedRows: [],
        rewindOutcomes: [],
        messageAppends: [
          {
            messageId: liveAssistant.id,
            delta: ' more text',
            streaming: true,
            updatedAt: ts(sec + 5),
            changeSequence: 10,
          },
        ],
      })

      const after = projectBoth(state)
      expect(after.incremental.items).toEqual(after.freshFromArrays)
      expect(after.incremental.metrics.dirtySegments).toBe(1)
      expect(after.incremental.metrics.cleanSegments).toBe(turnCount)
      expect(after.incremental.metrics.rowsVisited).toBe(2)

      // Every item belonging to clean turns retained strict object identity.
      const cleanPrefixCount = initial.incremental.items.length - 4
      for (let index = 0; index < cleanPrefixCount; index += 1) {
        expect(after.incremental.items[index]).toBe(initial.incremental.items[index])
      }
    }
  })
})
