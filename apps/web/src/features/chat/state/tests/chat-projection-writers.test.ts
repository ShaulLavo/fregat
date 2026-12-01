import {
  chatProject as fixtureProject,
  chatWorktree as fixtureWorktree,
  sessionDetailSnapshot,
  sessionShell as fixtureSessionShell,
  turnDiffSummary,
} from '../../../../../test/factories/chat'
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
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlan,
  type OrchestrationSessionActivity,
  type OrchestrationSessionShell,
  type SessionId,
  type TurnId,
} from '@workspace/contracts'
import * as v from 'valibot'

import {
  CHAT_ACTIVITY_CACHE_LIMIT,
  CHAT_MESSAGE_CACHE_LIMIT,
} from '@workspace/client-core/chat/cache-constants'
import { createInitialChatProjectionSlice } from '@workspace/client-core/chat/types'
import {
  applyChatProjectionSessionDelta,
  applyChatProjectionShellDelta,
  syncChatProjectionSessionDetailSnapshot,
  syncChatProjectionShellSnapshot,
} from '@workspace/client-core/chat/writers'
import { expect, test } from '../../../../../test/fixtures'

test('preserves existing detail for sessions still present in a shell snapshot', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const message = makeMessage(1, sessionId)
  let state = createInitialChatProjectionSlice()

  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 1,
      session: makeSessionShell({ id: sessionId, title: 'detail title' }),
      messages: [message],
    }),
  )
  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject()],
    snapshotSequence: 2,
    sessions: [makeSessionShell({ id: sessionId, title: 'shell title' })],
    updatedAt: timestamp(2),
  })

  expect(state.messageIdsBySessionId[sessionId]).toEqual([message.id])
  expect(state.messageBySessionId[sessionId]?.[message.id]?.text).toBe(message.text)
  expect(state.sessionById[sessionId]?.title).toBe('shell title')
})

test('removes all session-scoped state when the shell removes a session', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const otherSessionId = parseSessionId('83820f69-dec0-53d9-9ab5-fddbd1dabb2d')
  let state = createInitialChatProjectionSlice()

  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject()],
    snapshotSequence: 1,
    sessions: [makeSessionShell({ id: sessionId }), makeSessionShell({ id: otherSessionId })],
    updatedAt: timestamp(1),
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 2,
      session: makeSessionShell({ id: sessionId }),
      activities: [makeActivity(1, sessionId)],
      messages: [makeMessage(1, sessionId)],
    }),
  )
  state = applyChatProjectionShellDelta(state, {
    sequence: 3,
    upsertedProjects: [],
    removedProjectIds: [],
    upsertedWorktrees: [],
    removedWorktreeIds: [],
    upsertedSessions: [],
    removedSessionIds: [sessionId],
  })

  expect(state.sessionIds).toEqual([otherSessionId])
  expect(state.sessionById[sessionId]).toBeUndefined()
  expect(state.messageIdsBySessionId[sessionId]).toBeUndefined()
  expect(state.activityIdsBySessionId[sessionId]).toBeUndefined()
})

test('applies a detail snapshot only to the target session detail slices', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const otherSessionId = parseSessionId('83820f69-dec0-53d9-9ab5-fddbd1dabb2d')
  const otherMessage = makeMessage(2, otherSessionId)
  let state = createInitialChatProjectionSlice()

  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject()],
    snapshotSequence: 1,
    sessions: [
      makeSessionShell({ id: sessionId, title: 'shell session' }),
      makeSessionShell({ id: otherSessionId, title: 'other shell session' }),
    ],
    updatedAt: timestamp(1),
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 2,
      session: makeSessionShell({ id: otherSessionId }),
      messages: [otherMessage],
    }),
  )
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 3,
      session: makeSessionShell({ id: sessionId, title: 'detail session' }),
      messages: [makeMessage(1, sessionId)],
    }),
  )

  expect(state.messageIdsBySessionId[otherSessionId]).toEqual([otherMessage.id])
  expect(state.messageIdsBySessionId[sessionId]).toEqual([parseMessageId('message-1')])
  expect(state.sessionById[sessionId]?.title).toBe('shell session')
})

test('a session detail snapshot cannot revert shell-published metadata', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  let state = createInitialChatProjectionSlice()

  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject()],
    snapshotSequence: 1,
    sessions: [makeSessionShell({ id: sessionId, title: 'shell session' })],
    updatedAt: timestamp(1),
  })

  const sessionBefore = state.sessionById[sessionId]
  const sessionIds = state.sessionIds

  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 2,
      session: makeSessionShell({ id: sessionId, title: 'detail session' }),
    }),
  )

  expect(state.sessionById[sessionId]).toMatchObject({
    metaSource: 'shell',
    runtime: sessionBefore?.runtime,
    title: 'shell session',
    worktreeId: sessionBefore?.worktreeId,
  })
  expect(state.sessionById[sessionId]?.detailSynced).toBe(true)
  expect(state.sessionIds).toBe(sessionIds)
})

test('trims message and activity detail arrays deterministically', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const messages = Array.from({ length: CHAT_MESSAGE_CACHE_LIMIT + 5 }, (_, index) =>
    makeMessage(index, sessionId),
  )
  const activities = Array.from({ length: CHAT_ACTIVITY_CACHE_LIMIT + 5 }, (_, index) =>
    makeActivity(index, sessionId),
  )

  const state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    sessionDetailSnapshot({
      snapshotSequence: 1,
      session: makeSessionShell({ id: sessionId }),
      activities,
      messages,
    }),
  )

  expect(state.messageIdsBySessionId[sessionId]).toHaveLength(CHAT_MESSAGE_CACHE_LIMIT)
  expect(state.activityIdsBySessionId[sessionId]).toHaveLength(CHAT_ACTIVITY_CACHE_LIMIT)
  expect(state.messageIdsBySessionId[sessionId]?.[0]).toBe(messages[5]?.id)
  expect(state.activityIdsBySessionId[sessionId]?.[0]).toBe(activities[5]?.id)
})

test('ignores stale shell and detail snapshots unless reset is set', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  let state = createInitialChatProjectionSlice()

  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject({ title: 'new project' })],
    snapshotSequence: 5,
    sessions: [makeSessionShell({ id: sessionId, title: 'new session' })],
    updatedAt: timestamp(5),
  })
  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject({ title: 'old project' })],
    snapshotSequence: 4,
    sessions: [makeSessionShell({ id: sessionId, title: 'old session' })],
    updatedAt: timestamp(4),
  })
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 6,
      session: makeSessionShell({ id: sessionId }),
      messages: [makeMessage(6, sessionId)],
    }),
  )
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 5,
      session: makeSessionShell({ id: sessionId }),
      messages: [makeMessage(5, sessionId)],
    }),
  )

  expect(state.projectById[parseProjectId('609d2bd3-7993-5564-9918-c603beaa32c6')]?.title).toBe(
    'new project',
  )
  expect(state.sessionById[sessionId]?.title).toBe('new session')
  expect(state.messageIdsBySessionId[sessionId]).toEqual([parseMessageId('message-6')])

  // Server reset (e.g. ahead-cursor recovery) authoritatively replaces state at lower sequence.
  const reset = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 2,
      session: makeSessionShell({ id: sessionId }),
      messages: [makeMessage(2, sessionId)],
    }),
    { reset: true },
  )
  expect(reset.messageIdsBySessionId[sessionId]).toEqual([parseMessageId('message-2')])
})

test('applies equal-sequence detail snapshots as authoritative detail state', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const message = makeMessage(6, sessionId)
  let state = createInitialChatProjectionSlice()

  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 6,
      session: makeSessionShell({ id: sessionId }),
      messages: [],
    }),
  )
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      snapshotSequence: 6,
      session: makeSessionShell({ id: sessionId }),
      messages: [message],
    }),
  )

  expect(state.messageIdsBySessionId[sessionId]).toEqual([message.id])
  expect(state.messageBySessionId[sessionId]?.[message.id]?.text).toBe(message.text)
})

test('a detail snapshot drops plans and turn diffs the server no longer reports', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const turnId = parseTurnId('turn-1')
  const planId = parseProposedPlanId('plan-1')
  let state = createInitialChatProjectionSlice()

  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject()],
    snapshotSequence: 1,
    sessions: [makeSessionShell({ id: sessionId })],
    updatedAt: timestamp(1),
  })
  state = applyChatProjectionSessionDelta(state, {
    sessionId,
    sequence: 2,
    historyGeneration: 0,
    upsertedRows: [
      {
        kind: 'proposed-plan',
        rowId: planId,
        rowTime: timestamp(2),
        changeSequence: 2,
        proposedPlan: makeProposedPlan({ id: planId, sessionId }),
      },
      {
        kind: 'checkpoint',
        rowId: turnId,
        rowTime: timestamp(3),
        changeSequence: 2,
        checkpoint: turnDiffSummary({ sessionId, turnId }),
      },
    ],
    deletedRows: [],
    rewindOutcomes: [],
  })

  expect(state.proposedPlanIdsBySessionId[sessionId]).toEqual([planId])
  expect(state.turnDiffIdsBySessionId[sessionId]).toEqual([turnId])

  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({ snapshotSequence: 4, session: makeSessionShell({ id: sessionId }) }),
  )

  expect(state.proposedPlanIdsBySessionId[sessionId]).toEqual([])
  expect(state.proposedPlanBySessionId[sessionId]).toEqual({})
  expect(state.turnDiffIdsBySessionId[sessionId]).toEqual([])
  expect(state.turnDiffSummaryBySessionId[sessionId]).toEqual({})
})

test('a cold detail snapshot paints the plans and checkpoints it carries', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const olderPlanId = parseProposedPlanId('plan-older')
  const newerPlanId = parseProposedPlanId('plan-newer')
  const turnId = parseTurnId('turn-1')

  const state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    sessionDetailSnapshot({
      checkpoints: [
        turnDiffSummary({
          sessionId,
          turnId,
          checkpointRef: 'checkpoint-1',
          files: [{ additions: 3, deletions: 1, kind: 'modified', path: 'src/a.ts' }],
        }),
      ],
      proposedPlans: [
        makeProposedPlan({ createdAt: timestamp(4), id: newerPlanId, sessionId }),
        makeProposedPlan({ createdAt: timestamp(2), id: olderPlanId, sessionId }),
      ],
      snapshotSequence: 1,
      session: makeSessionShell({ id: sessionId }),
    }),
  )

  expect(state.proposedPlanIdsBySessionId[sessionId]).toEqual([olderPlanId, newerPlanId])
  expect(state.turnDiffIdsBySessionId[sessionId]).toEqual([turnId])
  expect(state.turnDiffSummaryBySessionId[sessionId]?.[turnId]).toMatchObject({
    checkpointRef: 'checkpoint-1',
    files: [{ additions: 3, deletions: 1, kind: 'modified', path: 'src/a.ts' }],
    sessionId,
  })
})

test('a shell resnapshot publishes the authoritative arranged pin slot', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  let state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), {
    worktrees: [fixtureWorktree()],
    projects: [makeProject()],
    snapshotSequence: 1,
    sessions: [makeSessionShell({ id: sessionId, pinOrderKey: 'm' })],
    updatedAt: timestamp(1),
  })

  expect(state.sessionById[sessionId]?.pinOrderKey).toBe('m')

  state = syncChatProjectionShellSnapshot(state, {
    worktrees: [fixtureWorktree()],
    projects: [makeProject()],
    snapshotSequence: 3,
    sessions: [makeSessionShell({ id: sessionId, pinOrderKey: null, updatedAt: timestamp(2) })],
    updatedAt: timestamp(2),
  })

  expect(state.sessionById[sessionId]?.pinOrderKey).toBeNull()
})

test('trims the oldest message when a streamed delta crosses the cache limit', () => {
  const sessionId = parseSessionId('6bd01084-e7f5-5394-a5b7-a741d79008f3')
  let state = createInitialChatProjectionSlice()

  for (let index = 1; index <= CHAT_MESSAGE_CACHE_LIMIT + 1; index += 1) {
    const message = makeMessage(index, sessionId)
    state = applyChatProjectionSessionDelta(state, {
      sessionId,
      sequence: index,
      historyGeneration: 0,
      upsertedRows: [
        {
          kind: 'message',
          rowId: message.id,
          rowTime: message.createdAt,
          changeSequence: index,
          message,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })
  }

  const firstId = parseMessageId('message-1')
  expect(state.messageIdsBySessionId[sessionId]).toHaveLength(CHAT_MESSAGE_CACHE_LIMIT)
  expect(state.messageIdsBySessionId[sessionId]).not.toContain(firstId)
  expect(state.messageBySessionId[sessionId]?.[firstId]).toBeUndefined()
  expect(state.sessionHasEarlierById[sessionId]).toBe(true)
})

test('orders out-of-sequence appended activities by sequence, not arrival', () => {
  const sessionId = parseSessionId('f0c28e51-0f0a-59da-a7da-1a6b3be9bb98')
  let state = createInitialChatProjectionSlice()

  for (const [deltaSequence, activitySequence] of [
    [1, 1],
    [2, 3],
    [3, 2],
  ] as const) {
    const activity = makeActivity(activitySequence, sessionId, { sequence: activitySequence })
    state = applyChatProjectionSessionDelta(state, {
      sessionId,
      sequence: deltaSequence,
      historyGeneration: 0,
      upsertedRows: [
        {
          kind: 'activity',
          rowId: activity.id,
          rowTime: activity.createdAt,
          changeSequence: deltaSequence,
          activity,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })
  }

  expect(state.activityIdsBySessionId[sessionId]).toEqual([
    parseEventId('event-1'),
    parseEventId('event-2'),
    parseEventId('event-3'),
  ])
})

test('trims the oldest activity when a delta crosses the cache limit', () => {
  const sessionId = parseSessionId('d5aeaecc-96f1-5a6d-8bcb-2c2483ed44f4')
  let state = createInitialChatProjectionSlice()

  for (let index = 1; index <= CHAT_ACTIVITY_CACHE_LIMIT + 1; index += 1) {
    const activity = makeActivity(index, sessionId, { sequence: index })
    state = applyChatProjectionSessionDelta(state, {
      sessionId,
      sequence: index,
      historyGeneration: 0,
      upsertedRows: [
        {
          kind: 'activity',
          rowId: activity.id,
          rowTime: activity.createdAt,
          changeSequence: index,
          activity,
        },
      ],
      deletedRows: [],
      rewindOutcomes: [],
    })
  }

  const firstId = parseEventId('event-1')
  expect(state.activityIdsBySessionId[sessionId]).toHaveLength(CHAT_ACTIVITY_CACHE_LIMIT)
  expect(state.activityIdsBySessionId[sessionId]).not.toContain(firstId)
  expect(state.activityBySessionId[sessionId]?.[firstId]).toBeUndefined()
  expect(state.sessionHasEarlierById[sessionId]).toBe(true)
})

function makeProject(
  overrides: Partial<OrchestrationProjectShell> = {},
): OrchestrationProjectShell {
  return {
    ...fixtureProject(),
    createdAt: timestamp(0),
    defaultModelSelection: null,
    id: parseProjectId('609d2bd3-7993-5564-9918-c603beaa32c6'),
    orderKey: null,
    scripts: [],
    title: 'Project',
    updatedAt: timestamp(0),
    ...overrides,
  }
}

function makeSessionShell(
  overrides: Partial<OrchestrationSessionShell> = {},
): OrchestrationSessionShell {
  return {
    ...fixtureSessionShell(),
    archivedAt: null,
    createdAt: timestamp(0),
    hasActionableProposedPlan: false,
    id: parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb'),
    interactionMode: DEFAULT_INTERACTION_MODE,
    latestTurn: null,
    latestUserMessageAt: null,
    modelSelection: {
      model: 'codex-test',
      providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID,
    },
    pendingApprovalCount: 0,
    pendingMessageQuestionCount: 0,
    pendingUserInputCount: 0,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    runtime: null,
    title: 'Session',
    updatedAt: timestamp(0),
    ...overrides,
  }
}

function makeProposedPlan(
  overrides: Partial<OrchestrationProposedPlan> = {},
): OrchestrationProposedPlan {
  return {
    createdAt: timestamp(2),
    id: parseProposedPlanId('plan-1'),
    implementationSessionId: null,
    implementedAt: null,
    planMarkdown: '# Plan',
    sessionId: parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb'),
    turnId: null,
    updatedAt: timestamp(2),
    ...overrides,
  }
}

function makeMessage(index: number, sessionId: SessionId): OrchestrationMessage {
  return {
    attachments: [],
    createdAt: timestamp(index),
    id: parseMessageId(`message-${index}`),
    role: 'assistant',
    streaming: false,
    text: `message ${index}`,
    sessionId,
    turnId: null,
    updatedAt: timestamp(index),
  }
}

function makeActivity(
  index: number,
  sessionId: SessionId,
  overrides: Partial<OrchestrationSessionActivity> = {},
): OrchestrationSessionActivity {
  return {
    createdAt: timestamp(index),
    id: parseEventId(`event-${index}`),
    kind: 'tool.started',
    payload: {},
    sequence: index,
    summary: `activity ${index}`,
    sessionId,
    tone: 'tool',
    turnId: null,
    ...overrides,
  }
}

function timestamp(index: number) {
  const totalSeconds = Math.max(0, index)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `2026-05-28T00:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.000Z`
}

function parseProjectId(value: string) {
  return v.parse(projectIdSchema, value)
}

function parseSessionId(value: string) {
  return v.parse(sessionIdSchema, value)
}

function parseTurnId(value: string): TurnId {
  return v.parse(turnIdSchema, value)
}

function parseMessageId(value: string) {
  return v.parse(messageIdSchema, value)
}

function parseEventId(value: string) {
  return v.parse(eventIdSchema, value)
}

function parseProposedPlanId(value: string) {
  return v.parse(proposedPlanIdSchema, value)
}
