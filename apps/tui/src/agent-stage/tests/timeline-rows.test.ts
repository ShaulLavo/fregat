import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as v from 'valibot'
import { describe, expect, test } from 'vitest'
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_PROVIDER_INSTANCE_ID,
  DEFAULT_RUNTIME_MODE,
  eventIdSchema,
  messageIdSchema,
  projectIdSchema,
  proposedPlanIdSchema,
  sessionIdSchema,
  turnIdSchema,
  worktreeIdSchema,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationSessionActivity,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationSessionShell,
  type OrchestrationTimelineRow,
  type TurnId,
} from '@workspace/contracts'
import { selectChatSessionById } from '@workspace/client-core/chat/selectors'
import { createInitialChatProjectionSlice } from '@workspace/client-core/chat/types'
import {
  applyChatProjectionSessionDelta,
  syncChatProjectionSessionDetailSnapshot,
  syncChatProjectionShellSnapshot,
} from '@workspace/client-core/chat/writers'
import { groupTimelineRows, timelineRows } from '@/agent-stage/utils/timeline'

const SESSION_ID = v.parse(sessionIdSchema, 'ad686244-5b2e-59be-805f-ef86eac80feb')
const PROJECT_ID = v.parse(projectIdSchema, '11111111-1111-4111-8111-111111111111')
const WORKTREE_ID = v.parse(worktreeIdSchema, '22222222-2222-4222-8222-222222222222')

function tuiTs(seconds: number) {
  return new Date(Date.UTC(2026, 4, 24, 12, 0, 0) + seconds * 1000).toISOString()
}

function tuiMessage(
  id: string,
  sec: number,
  role: OrchestrationMessage['role'],
  turnId: TurnId | null,
): OrchestrationMessage {
  return {
    attachments: [],
    createdAt: tuiTs(sec),
    id: v.parse(messageIdSchema, id),
    role,
    sessionId: SESSION_ID,
    streaming: false,
    text: id,
    turnId,
    updatedAt: tuiTs(sec),
  }
}

function tuiActivity(id: string, sec: number, turnId: TurnId | null): OrchestrationSessionActivity {
  return {
    createdAt: tuiTs(sec),
    id: v.parse(eventIdSchema, id),
    kind: 'tool.completed',
    payload: { toolCallId: `call-${id}`, itemType: 'command_execution', status: 'completed' },
    sessionId: SESSION_ID,
    summary: id,
    tone: 'tool',
    turnId,
  }
}

function tuiPlan(id: string, sec: number, turnId: TurnId | null): OrchestrationProposedPlan {
  return {
    createdAt: tuiTs(sec),
    id: v.parse(proposedPlanIdSchema, id),
    planMarkdown: `# ${id}`,
    sessionId: SESSION_ID,
    turnId,
    updatedAt: tuiTs(sec),
  }
}

function tuiShell(): OrchestrationSessionShell {
  return {
    archivedAt: null,
    attentionReason: 'active',
    attentionState: 'working',
    acknowledgedFailureThroughSequence: null,
    createdAt: tuiTs(0),
    hasActionableProposedPlan: false,
    hasError: false,
    id: SESSION_ID,
    interactionMode: DEFAULT_INTERACTION_MODE,
    latestTurn: null,
    latestUserMessageAt: tuiTs(1),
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
    title: 'TUI Timeline Parity',
    updatedAt: tuiTs(1),
    worktreeId: WORKTREE_ID,
  }
}

function tuiProjectionState(rows: readonly OrchestrationTimelineRow[]) {
  const session = tuiShell()
  const root = join(tmpdir(), 'tui-parity')
  const seeded = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
    projects: [
      {
        createdAt: tuiTs(0),
        defaultModelSelection: null,
        id: PROJECT_ID,
        orderKey: null,
        repositoryKey: 'tui-parity-key',
        repositoryKind: 'git',
        repositoryIdentity: {
          source: 'git-remote',
          remoteName: 'origin',
          canonical: 'github.com/example/tui-parity',
          host: 'github.com',
          path: 'example/tui-parity',
        },
        scripts: [],
        title: 'TUI Parity',
        updatedAt: tuiTs(1),
      },
    ],
    worktrees: [
      {
        id: WORKTREE_ID,
        projectId: PROJECT_ID,
        registrationGeneration: 0,
        operationId: null,
        lifecycle: { state: 'ready' },
        baseWorktreeId: null,
        baseCommit: null,
        headCommit: null,
        metadataVersion: 0,
        checkout: { kind: 'external' },
        activeTerminalCount: 0,
        terminalOwnershipUnknown: false,
        externalDriverUnverified: false,
        removedAt: null,
        pullRequest: null,
        setup: null,
        worktreeCreationCapability: { allowed: true },
        cleanupEligibility: {
          reason: 'protected',
          nonDeletedSessionCount: 0,
          canResolveMissing: false,
        },
        canonicalPath: root,
        path: root,
        branch: null,
        kind: 'current',
        ownership: 'protected',
        createdAt: tuiTs(0),
        updatedAt: tuiTs(1),
        retiredAt: null,
      },
    ],
    sessions: [session],
    snapshotSequence: 1,
    updatedAt: tuiTs(1),
  })
  const snapshot: OrchestrationSessionDetailSnapshot = {
    snapshotSequence: 1,
    historyGeneration: 1,
    head: {
      session,
      deletedAt: null,
      deletion: null,
      outstandingRequests: { approvals: [], userInputs: [] },
      actionableProposedPlan: null,
      pendingRewind: null,
      latestRewindOutcome: null,
    },
    page: {
      sessionId: SESSION_ID,
      snapshotSequence: 1,
      historyGeneration: 1,
      rows: Array.from(rows),
      companions: [],
      hasEarlier: false,
      nextCursor: null,
    },
  }
  return syncChatProjectionSessionDetailSnapshot(seeded, snapshot)
}

describe('TUI timelineRows bucket parity', () => {
  test('preserves global kind (messages < activities < plans) and id tie-break on shared timestamps across turns', () => {
    const t1 = v.parse(turnIdSchema, 'turn-1')
    const t2 = v.parse(turnIdSchema, 'turn-2')
    const u1 = tuiMessage('u-1', 1, 'user', t1)
    const tool1 = tuiActivity('tool-1', 10, t1)
    const assistant2 = tuiMessage('a-2', 10, 'assistant', t2)
    const plan1 = tuiPlan('plan-1', 10, t1)
    const tool2 = tuiActivity('tool-2', 10, t2)

    const state = tuiProjectionState([
      { kind: 'message', rowId: u1.id, rowTime: u1.createdAt, changeSequence: 1, message: u1 },
      {
        kind: 'activity',
        rowId: tool1.id,
        rowTime: tool1.createdAt,
        changeSequence: 1,
        activity: tool1,
      },
      {
        kind: 'message',
        rowId: assistant2.id,
        rowTime: assistant2.createdAt,
        changeSequence: 1,
        message: assistant2,
      },
      {
        kind: 'proposed-plan',
        rowId: plan1.id,
        rowTime: plan1.createdAt,
        changeSequence: 1,
        proposedPlan: plan1,
      },
      {
        kind: 'activity',
        rowId: tool2.id,
        rowTime: tool2.createdAt,
        changeSequence: 1,
        activity: tool2,
      },
    ])
    const session = selectChatSessionById(state, SESSION_ID)!
    const bucketedRows = timelineRows(session)
    const arrayRows = timelineRows({ ...session, timelineBuckets: undefined })

    // Golden order from origin/main: messages first, then activities (grouped consecutively), then plans.
    expect(bucketedRows.map((row) => `${row.kind}:${row.id}`)).toEqual([
      'message:u-1',
      'message:a-2',
      'activity:tool-1',
      'activity:tool-2',
      'plan:plan-1',
    ])
    expect(bucketedRows).toEqual(arrayRows)

    const grouped = groupTimelineRows(bucketedRows)
    expect(grouped.map((row) => `${row.kind}:${row.id}`)).toEqual([
      'message:u-1',
      'message:a-2',
      'activity-group:group:tool-1',
      'plan:plan-1',
    ])
  })

  test('omits older unbound activities evicted in the same delta batch at the 500-row limit', () => {
    const t1 = v.parse(turnIdSchema, 'turn-1')
    const initialRows: OrchestrationTimelineRow[] = Array.from({ length: 500 }, (_, index) => {
      const activity = tuiActivity(`act-${String(index + 1).padStart(4, '0')}`, 100 + index, t1)
      return {
        kind: 'activity',
        rowId: activity.id,
        rowTime: activity.createdAt,
        changeSequence: 1,
        activity,
      }
    })
    let state = tuiProjectionState(initialRows)

    const evicted = tuiActivity('act-evicted-unbound', 1, null)
    state = applyChatProjectionSessionDelta(state, {
      sessionId: SESSION_ID,
      sequence: 2,
      historyGeneration: 1,
      upsertedRows: [
        {
          kind: 'activity',
          rowId: evicted.id,
          rowTime: evicted.createdAt,
          changeSequence: 2,
          activity: evicted,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })

    const session = selectChatSessionById(state, SESSION_ID)!
    const rows = timelineRows(session)
    expect(rows).toHaveLength(500)
    expect(rows.some((row) => row.id === evicted.id)).toBe(false)
  })
})
