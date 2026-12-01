import { createInitialChatProjectionSlice } from '@workspace/client-core/chat/types'
import { selectChatSessionById } from '@workspace/client-core/chat/selectors'
import { isChatSessionBusy } from '@workspace/client-core/chat/session-busy'
import {
  applyChatProjectionShellDelta,
  syncChatProjectionShellSnapshot,
} from '@workspace/client-core/chat/writers'
import {
  chatWorktree,
  fixtureSessionId,
  sessionShell,
  shellSnapshot,
  TEST_SESSION_ID,
  TEST_WORKTREE_ID,
} from '../../../../../test/factories/chat'
import { expect, test } from '../../../../../test/fixtures'

test('one lifecycle sequence updates its worktree and every referencing session in one shell delta', () => {
  const secondId = fixtureSessionId(2)
  let state = syncChatProjectionShellSnapshot(
    createInitialChatProjectionSlice(),
    shellSnapshot({ sessions: [sessionShell(), sessionShell({ id: secondId })] }),
  )
  const worktree = chatWorktree({
    lifecycle: { state: 'missing' },
    worktreeCreationCapability: { allowed: false, reason: 'base-not-ready' },
  })
  const sessions = [TEST_SESSION_ID, secondId].map((id) =>
    sessionShell({
      id,
      attentionState: 'needs-input',
      attentionReason: 'worktree',
      hasError: true,
    }),
  )
  state = applyChatProjectionShellDelta(state, {
    sequence: 2,
    upsertedProjects: [],
    removedProjectIds: [],
    upsertedWorktrees: [worktree],
    removedWorktreeIds: [],
    upsertedSessions: sessions,
    removedSessionIds: [],
  })
  expect(state.worktreeById[TEST_WORKTREE_ID]?.lifecycle.state).toBe('missing')
  expect(state.sessionById[TEST_SESSION_ID]?.attentionReason).toBe('worktree')
  expect(state.sessionById[secondId]?.attentionReason).toBe('worktree')
  expect(
    applyChatProjectionShellDelta(state, {
      sequence: 2,
      upsertedProjects: [],
      removedProjectIds: [],
      upsertedWorktrees: [chatWorktree()],
      removedWorktreeIds: [],
      upsertedSessions: [],
      removedSessionIds: [],
    }),
  ).toBe(state)
  expect(
    applyChatProjectionShellDelta(state, {
      sequence: 1,
      upsertedProjects: [],
      removedProjectIds: [],
      upsertedWorktrees: [],
      removedWorktreeIds: [],
      upsertedSessions: [sessionShell()],
      removedSessionIds: [],
    }),
  ).toBe(state)
})

test('an authoritative snapshot fences every equal-sequence delta including a previously unseen entity', () => {
  const state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), shellSnapshot())
  expect(
    applyChatProjectionShellDelta(state, {
      sequence: 1,
      upsertedProjects: [],
      removedProjectIds: [],
      upsertedWorktrees: [],
      removedWorktreeIds: [],
      upsertedSessions: [sessionShell({ id: fixtureSessionId(2) })],
      removedSessionIds: [],
    }),
  ).toBe(state)
})

test('newer worktree snapshots fence stale branch deltas', () => {
  const state = syncChatProjectionShellSnapshot(createInitialChatProjectionSlice(), shellSnapshot())
  const delta = {
    sequence: 2,
    upsertedProjects: [],
    removedProjectIds: [],
    upsertedWorktrees: [chatWorktree({ branch: 'topic', updatedAt: '2026-05-28T00:00:02.000Z' })],
    removedWorktreeIds: [],
    upsertedSessions: [],
    removedSessionIds: [],
  }
  const updated = applyChatProjectionShellDelta(state, delta)
  expect(updated.worktreeById[TEST_WORKTREE_ID]?.branch).toBe('topic')
  const snapshotted = syncChatProjectionShellSnapshot(updated, {
    ...shellSnapshot({ worktrees: [chatWorktree({ branch: 'main' })] }),
    snapshotSequence: 3,
  })
  expect(
    applyChatProjectionShellDelta(snapshotted, delta).worktreeById[TEST_WORKTREE_ID]?.branch,
  ).toBe('main')
})

test('a turn blocked on its checkout becomes idle when an interrupted shell delta arrives', () => {
  const source = sessionShell()
  const blocked = sessionShell({
    runtime: null,
    latestTurn: { ...source.latestTurn!, providerStartState: 'blocked-on-worktree' },
  })
  const state = syncChatProjectionShellSnapshot(
    createInitialChatProjectionSlice(),
    shellSnapshot({ sessions: [blocked] }),
  )
  expect(isChatSessionBusy(selectChatSessionById(state, TEST_SESSION_ID))).toBe(true)
  const interrupted = applyChatProjectionShellDelta(state, {
    sequence: 2,
    upsertedProjects: [],
    removedProjectIds: [],
    upsertedWorktrees: [],
    removedWorktreeIds: [],
    upsertedSessions: [
      sessionShell({
        runtime: null,
        latestTurn: {
          ...source.latestTurn!,
          state: 'interrupted',
          providerStartState: 'interrupted',
          completedAt: '2026-05-28T00:00:02.000Z',
        },
      }),
    ],
    removedSessionIds: [],
  })
  const session = selectChatSessionById(interrupted, TEST_SESSION_ID)
  expect(session?.latestTurn).toMatchObject({
    state: 'interrupted',
    providerStartState: 'interrupted',
  })
  expect(isChatSessionBusy(session)).toBe(false)
})
