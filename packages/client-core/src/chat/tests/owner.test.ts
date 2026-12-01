import { QueryClient } from '@tanstack/query-core'
import {
  commandIdSchema,
  environmentIdSchema,
  eventIdSchema,
  messageIdSchema,
  orchestrationShellSnapshotSchema,
  orchestrationWsClientMessageSchema,
  projectIdSchema,
  providerInstanceIdSchema,
  sessionIdSchema,
  worktreeIdSchema,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationSessionShell,
  type OrchestrationShellSnapshot,
} from '@workspace/contracts'
import * as v from 'valibot'
import { expect, test, vi } from 'vitest'
import type { Client } from '../../transport/client'
import { rpcClientFixture } from '../../../test/rpc-client'
import { createChatOwner } from '../owner'
import { selectChatSessionById } from '../selectors'
import { createInitialChatProjectionSlice } from '../types'
import {
  applyChatProjectionSessionDelta,
  syncChatProjectionSessionDetailSnapshot,
} from '../writers'

const ENV_ID = v.parse(environmentIdSchema, 'd47787b9-67dc-460c-8aa2-d4ed932b1568')
const PROJECT_ID = v.parse(projectIdSchema, '10000000-0000-4000-8000-000000000001')
const WORKTREE_ID = v.parse(worktreeIdSchema, '20000000-0000-4000-8000-000000000001')
const SESSION_A = v.parse(sessionIdSchema, '30000000-0000-4000-8000-000000000001')
const SESSION_B = v.parse(sessionIdSchema, '30000000-0000-4000-8000-000000000002')
const NOW = '2026-09-05T10:00:00.000Z'

function makeSessionShell(id = SESSION_A): OrchestrationSessionShell {
  return {
    id,
    worktreeId: WORKTREE_ID,
    origin: 'platform',
    attentionState: 'settled',
    attentionReason: null,
    acknowledgedFailureThroughSequence: null,
    hasError: false,
    title: 'Fixture',
    modelSelection: {
      providerInstanceId: v.parse(providerInstanceIdSchema, 'codex'),
      model: 'gpt-5-codex',
    },
    runtimeMode: 'full-access',
    interactionMode: 'default',
    latestTurn: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    runtime: null,
    latestUserMessageAt: null,
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
    pendingMessageQuestionCount: 0,
    hasActionableProposedPlan: false,
  }
}

function makeShellSnapshot(sequence: number): OrchestrationShellSnapshot {
  return v.parse(orchestrationShellSnapshotSchema, {
    snapshotSequence: sequence,
    updatedAt: NOW,
    projects: [
      {
        id: PROJECT_ID,
        title: 'Repo',
        repositoryKey: '/repo',
        repositoryKind: 'git',
        repositoryIdentity: { source: 'path', canonical: '/repo' },
        defaultModelSelection: null,
        createdAt: NOW,
        updatedAt: NOW,
        scripts: [],
      },
    ],
    worktrees: [
      {
        id: WORKTREE_ID,
        projectId: PROJECT_ID,
        registrationGeneration: 1,
        kind: 'current',
        ownership: 'protected',
        path: '/repo',
        canonicalPath: '/repo',
        branch: 'main',
        lifecycle: { state: 'ready' },
        operationId: null,
        baseWorktreeId: null,
        baseBranch: null,
        baseCommit: null,
        headCommit: null,
        metadataVersion: 1,
        checkout: { kind: 'external' },
        activeTerminalCount: 0,
        terminalOwnershipUnknown: false,
        externalDriverUnverified: false,
        removedAt: null,
        worktreeCreationCapability: { allowed: true },
        cleanupEligibility: {
          reason: 'protected',
          nonDeletedSessionCount: 1,
          canResolveMissing: false,
        },
        createdAt: NOW,
        updatedAt: NOW,
        retiredAt: null,
      },
    ],
    sessions: [makeSessionShell(SESSION_A), makeSessionShell(SESSION_B)],
  })
}

function makeDetailSnapshot(
  sessionId: typeof SESSION_A,
  sequence: number,
  historyGeneration: number,
  text: string,
  hasEarlier = false,
): OrchestrationSessionDetailSnapshot {
  const messageId = v.parse(messageIdSchema, 'msg-latest')
  return {
    snapshotSequence: sequence,
    historyGeneration,
    head: {
      session: makeSessionShell(sessionId),
      deletedAt: null,
      deletion: null,
      outstandingRequests: { approvals: [], userInputs: [] },
      actionableProposedPlan: null,
      pendingRewind: null,
      latestRewindOutcome: null,
    },
    page: {
      sessionId,
      snapshotSequence: sequence,
      historyGeneration,
      rows: [
        {
          kind: 'message',
          rowTime: NOW,
          rowId: messageId,
          changeSequence: sequence,
          message: {
            id: messageId,
            sessionId,
            role: 'assistant',
            text,
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: NOW,
            updatedAt: NOW,
          },
        },
      ],
      companions: [],
      hasEarlier,
      nextCursor: hasEarlier ? { rowTime: NOW, kind: 'message', rowId: messageId } : null,
    },
  }
}

function createOwnerFixture() {
  const rpcFixture = rpcClientFixture()
  const queryClient = new QueryClient()
  const resetCalls: string[][] = []
  const owner = createChatOwner({
    client: {} as Client,
    environmentId: ENV_ID,
    queryClient,
    rpc: rpcFixture.client,
    detailIdleGraceMs: 0,
    onResetSessions: (ids) => resetCalls.push([...ids]),
  })
  return { rpcFixture, queryClient, owner, resetCalls }
}

function parsedSent(socket: ReturnType<typeof rpcClientFixture>['socket']) {
  return socket.sent.map((raw) => v.parse(orchestrationWsClientMessageSchema, JSON.parse(raw)))
}

test('retains session detail over the multiplexed stream, recovers scoped overflow, and handles history-changed', async () => {
  const { rpcFixture, owner, queryClient } = createOwnerFixture()
  try {
    owner.start()
    rpcFixture.socket.open()
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscribe')).toBe(true),
    )
    const sub = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscribe')!
    if (sub.kind !== 'subscribe') return expect.unreachable()

    // Deliver shell snapshot + synchronized.
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 1,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'snapshot', snapshot: makeShellSnapshot(5) },
    })
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 2,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'synchronized', sequence: 5 },
    })
    await vi.waitFor(() => expect(owner.getSnapshot().phase).toBe('live'))

    // Retain session A -> sends subscription.interest add.
    const releaseA = owner.retainSessionDetail(SESSION_A)
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscription.interest')).toBe(
        true,
      ),
    )
    const addMsg = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscription.interest')!
    if (addMsg.kind !== 'subscription.interest') return expect.unreachable()
    const gen1 = addMsg.add[0]!.interestGeneration

    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 3,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen1 },
        kind: 'snapshot',
        snapshot: makeDetailSnapshot(SESSION_A, 5, 1, 'initial-v1', true),
      },
    })
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 4,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen1 },
        kind: 'synchronized',
        sequence: 5,
      },
    })
    await vi.waitFor(() =>
      expect(owner.getSnapshot().detailSyncBySessionId[SESSION_A]?.status).toBe('live'),
    )
    expect(
      selectChatSessionById(owner.getSnapshot().projection, SESSION_A)?.messages[0]?.text,
    ).toBe('initial-v1')

    // Scoped overflow on session A bumps interestGeneration WITHOUT tearing down shell or socket.
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 5,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen1 },
        kind: 'overflow',
        sequence: 8,
      },
    })
    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).filter((m) => m.kind === 'subscription.interest').length,
      ).toBe(2),
    )
    const retryInterest = parsedSent(rpcFixture.socket).filter(
      (m) => m.kind === 'subscription.interest',
    )[1]!
    if (retryInterest.kind !== 'subscription.interest') return expect.unreachable()
    const gen2 = retryInterest.add[0]!.interestGeneration
    expect(gen2).toBeGreaterThan(gen1)
    expect(retryInterest.add[0]!.afterSequence).toBe(0)
    expect(owner.getSnapshot().phase).toBe('live')

    // Deliver fresh snapshot at gen2.
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 6,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen2 },
        kind: 'snapshot',
        snapshot: makeDetailSnapshot(SESSION_A, 9, 1, 'recovered-v2', true),
      },
    })
    await vi.waitFor(() =>
      expect(
        selectChatSessionById(owner.getSnapshot().projection, SESSION_A)?.messages[0]?.text,
      ).toBe('recovered-v2'),
    )

    // Earlier page receives history-changed -> triggers resync interest at gen3.
    const earlierPromise = owner.loadEarlierPage(SESSION_A)
    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).some(
          (m) => m.kind === 'request' && m.method === 'sessionDetailPage',
        ),
      ).toBe(true),
    )
    const pageReq = parsedSent(rpcFixture.socket).find(
      (m) => m.kind === 'request' && m.method === 'sessionDetailPage',
    )!
    if (pageReq.kind !== 'request') return expect.unreachable()
    rpcFixture.socket.deliver({
      kind: 'response',
      requestId: pageReq.requestId,
      ok: true,
      data: {
        status: 'history-changed',
        sessionId: SESSION_A,
        snapshotSequence: 12,
        historyGeneration: 2,
      },
    })
    expect(await earlierPromise).toBe(false)
    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).filter((m) => m.kind === 'subscription.interest').length,
      ).toBe(3),
    )

    // Releasing session A sends subscription.interest remove.
    releaseA()
    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).some(
          (m) => m.kind === 'subscription.interest' && m.remove.includes(SESSION_A),
        ),
      ).toBe(true),
    )
  } finally {
    owner.dispose()
    rpcFixture.client.close()
    queryClient.clear()
  }
})

test('dispatchCommand waits for live publication fence and awaitRewind resolves from projected delta', async () => {
  const { rpcFixture, owner, queryClient } = createOwnerFixture()
  try {
    owner.start()
    rpcFixture.socket.open()
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscribe')).toBe(true),
    )
    const sub = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscribe')!
    if (sub.kind !== 'subscribe') return expect.unreachable()

    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 1,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'snapshot', snapshot: makeShellSnapshot(5) },
    })
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 2,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'synchronized', sequence: 5 },
    })
    await vi.waitFor(() => expect(owner.getSnapshot().phase).toBe('live'))

    const releaseA = owner.retainSessionDetail(SESSION_A)
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscription.interest')).toBe(
        true,
      ),
    )
    const addMsg = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscription.interest')!
    if (addMsg.kind !== 'subscription.interest') return expect.unreachable()
    const gen = addMsg.add[0]!.interestGeneration

    const commandId = v.parse(commandIdSchema, 'cmd-rewind-1')
    const dispatched = owner.dispatchCommand({
      type: 'session.checkpoint.revert',
      commandId,
      sessionId: SESSION_A,
      turnCount: 0,
      restoreFiles: true,
    })

    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).some(
          (m) => m.kind === 'request' && m.method === 'dispatchCommand',
        ),
      ).toBe(true),
    )
    const dispatchReq = parsedSent(rpcFixture.socket).find(
      (m) => m.kind === 'request' && m.method === 'dispatchCommand',
    )!
    if (dispatchReq.kind !== 'request') return expect.unreachable()

    rpcFixture.socket.deliver({
      kind: 'response',
      requestId: dispatchReq.requestId,
      ok: true,
      data: { deduped: false, sequence: 10, result: null },
    })

    // Deliver shell progress 10 + session delta 10 with terminal rewind outcome.
    const rewindPromise = owner.awaitRewind(SESSION_A, commandId)
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 3,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'progress', sequence: 10 },
    })
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 4,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen },
        kind: 'delta',
        delta: {
          sessionId: SESSION_A,
          sequence: 10,
          historyGeneration: 2,
          upsertedRows: [],
          deletedRows: [],
          rewindOutcomes: [
            {
              commandId,
              sessionId: SESSION_A,
              status: 'reverted',
              turnCount: 0,
              restoreFiles: true,
              error: null,
              updatedAt: NOW,
              sequence: 10,
            },
          ],
        },
      },
    })

    expect(await dispatched).toEqual({ deduped: false, sequence: 10, result: null })
    expect(await rewindPromise).toMatchObject({
      commandId,
      status: 'reverted',
      turnCount: 0,
      restoreFiles: true,
    })
    releaseA()
  } finally {
    owner.dispose()
    rpcFixture.client.close()
    queryClient.clear()
  }
})

test('applies incremental messageAppends deltas and resyncs when target message is missing', async () => {
  const { rpcFixture, owner, queryClient } = createOwnerFixture()
  const release = owner.retainSessionDetail(SESSION_A)
  try {
    owner.start()
    rpcFixture.socket.open()
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscribe')).toBe(true),
    )
    const sub = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscribe')!
    if (sub.kind !== 'subscribe') return expect.unreachable()
    const gen = sub.sessions[0]!.interestGeneration
    const messageId = v.parse(messageIdSchema, 'msg-latest')

    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 1,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'snapshot', snapshot: makeShellSnapshot(5) },
    })
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 2,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'synchronized', sequence: 5 },
    })
    await vi.waitFor(() => expect(owner.getSnapshot().phase).toBe('live'))
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 3,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen },
        kind: 'snapshot',
        snapshot: makeDetailSnapshot(SESSION_A, 5, 1, 'Hello'),
      },
    })
    await vi.waitFor(() =>
      expect(owner.getSnapshot().projection.sessionDetailSequenceById[SESSION_A]).toBe(5),
    )
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 4,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen },
        kind: 'delta',
        delta: {
          sessionId: SESSION_A,
          sequence: 6,
          historyGeneration: 1,
          upsertedRows: [],
          messageAppends: [
            {
              messageId,
              delta: ', world!',
              streaming: false,
              updatedAt: NOW,
              changeSequence: 6,
            },
          ],
          deletedRows: [],
          rewindOutcomes: [],
        },
      },
    })

    await vi.waitFor(() =>
      expect(
        selectChatSessionById(owner.getSnapshot().projection, SESSION_A)?.messages[0]?.text,
      ).toBe('Hello, world!'),
    )
    expect(
      selectChatSessionById(owner.getSnapshot().projection, SESSION_A)?.messages[0]?.streaming,
    ).toBe(false)

    // Receiving a messageAppend for an unknown messageId triggers a resync interest update.
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 5,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: gen },
        kind: 'delta',
        delta: {
          sessionId: SESSION_A,
          sequence: 7,
          historyGeneration: 1,
          upsertedRows: [],
          messageAppends: [
            {
              messageId: v.parse(messageIdSchema, 'msg-missing'),
              delta: 'orphan',
              streaming: true,
              updatedAt: NOW,
              changeSequence: 7,
            },
          ],
          deletedRows: [],
          rewindOutcomes: [],
        },
      },
    })

    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).some(
          (m) =>
            m.kind === 'subscription.interest' && m.add.some((item) => item.afterSequence === 0),
        ),
      ).toBe(true),
    )
  } finally {
    release()
    owner.dispose()
    rpcFixture.client.close()
    queryClient.clear()
  }
})

test('offline refresh settles promptly after offline phase is published', async () => {
  const rpcFixture = rpcClientFixture()
  const owner = createChatOwner({
    client: {} as Client,
    environmentId: ENV_ID,
    queryClient: new QueryClient(),
    rpc: rpcFixture.client,
    isOnline: () => false,
  })
  try {
    let settled = false
    const refresh = owner.refresh().then(() => {
      settled = true
    })
    expect(owner.getSnapshot().phase).toBe('offline')
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 250 })
    await refresh
  } finally {
    owner.dispose()
    rpcFixture.client.close()
  }
})

test('live append preserves already-traversed older pages and unpaged trim advances nextCursor', async () => {
  const { owner } = createOwnerFixture()
  const {
    applyChatProjectionSessionDelta,
    prependChatProjectionSessionDetailPage,
    syncChatProjectionSessionDetailSnapshot,
  } = await import('../writers')
  const generate = (n: number) => {
    const msg = makeDetailSnapshot(SESSION_A, 23, 1, String(n)).page.rows[0]!
    if (msg.kind !== 'message') throw new TypeError('Expected message')
    const id = v.parse(messageIdSchema, `message-${String(n).padStart(4, '0')}`)
    const rowTime = new Date(Date.UTC(2026, 8, 5, 10, 0, n)).toISOString()
    return { ...msg, rowId: id, rowTime, message: { ...msg.message, id, createdAt: rowTime } }
  }
  const cursor = (n: number) => {
    const row = generate(n)
    return { kind: row.kind, rowId: row.rowId, rowTime: row.rowTime }
  }
  try {
    // Case 1: older pages already loaded -> live append must never evict traversed history.
    let projection = owner.getSnapshot().projection
    const snapshot = makeDetailSnapshot(SESSION_A, 23, 1, 'head', true)
    projection = syncChatProjectionSessionDetailSnapshot(projection, {
      ...snapshot,
      page: {
        ...snapshot.page,
        rows: Array.from({ length: 200 }, (_, i) => generate(1802 + i)),
        nextCursor: cursor(1802),
      },
    })
    for (let oldest = 1602; oldest >= 2; oldest -= 200) {
      projection = prependChatProjectionSessionDetailPage(projection, {
        ...snapshot.page,
        rows: Array.from({ length: 200 }, (_, i) => generate(oldest + i)),
        nextCursor: cursor(oldest),
      })
    }
    const afterPagedAppend = applyChatProjectionSessionDelta(projection, {
      sessionId: SESSION_A,
      sequence: 24,
      historyGeneration: 1,
      upsertedRows: [generate(2002)],
      deletedRows: [],
      rewindOutcomes: [],
    })
    expect(afterPagedAppend.sessionNextCursorById[SESSION_A]).toEqual(cursor(2))
    expect(afterPagedAppend.messageIdsBySessionId[SESSION_A]?.[0]).toEqual(cursor(2).rowId)
    expect(afterPagedAppend.messageIdsBySessionId[SESSION_A]).toHaveLength(2001)

    // Case 2: unpaged session trimming on live append advances nextCursor to the oldest surviving row.
    let unpaged = syncChatProjectionSessionDetailSnapshot(owner.getSnapshot().projection, {
      ...snapshot,
      page: {
        ...snapshot.page,
        hasEarlier: false,
        rows: Array.from({ length: 2000 }, (_, i) => generate(1 + i)),
        nextCursor: null,
      },
    })
    unpaged = applyChatProjectionSessionDelta(unpaged, {
      sessionId: SESSION_A,
      sequence: 25,
      historyGeneration: 1,
      upsertedRows: [generate(2001)],
      deletedRows: [],
      rewindOutcomes: [],
    })
    expect(unpaged.sessionHasEarlierById[SESSION_A]).toBe(true)
    expect(unpaged.messageIdsBySessionId[SESSION_A]?.[0]).toEqual(cursor(2).rowId)
    expect(unpaged.sessionNextCursorById[SESSION_A]).toEqual(cursor(2))
  } finally {
    owner.dispose()
  }
})

test('authoritative reset clears rewind outcomes from abandoned history', () => {
  const { owner } = createOwnerFixture()
  const release = owner.retainSessionDetail(SESSION_A)
  try {
    const commandId = v.parse(commandIdSchema, 'rewind-abandoned')
    const snapshot = makeDetailSnapshot(SESSION_A, 23, 22, 'before reset')
    owner.applyStreamFrame({
      scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: 1 },
      kind: 'snapshot',
      snapshot: {
        ...snapshot,
        head: {
          ...snapshot.head,
          latestRewindOutcome: {
            commandId,
            sessionId: SESSION_A,
            status: 'reverted',
            sequence: 22,
            turnCount: 0,
            restoreFiles: false,
            error: null,
            updatedAt: NOW,
          },
        },
      },
    })
    owner.applyStreamFrame({
      scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: 1 },
      kind: 'snapshot',
      reset: true,
      snapshot: makeDetailSnapshot(SESSION_A, 8, 0, 'after reset'),
    })
    expect(
      owner.getSnapshot().projection.sessionRewindOutcomesById[SESSION_A]?.[commandId],
    ).toBeUndefined()
  } finally {
    release()
    owner.dispose()
  }
})

test('delayed detail frame after shell removal never resurrects a deleted chat', () => {
  const { owner } = createOwnerFixture()
  const release = owner.retainSessionDetail(SESSION_A)
  try {
    owner.syncShellSnapshot(makeShellSnapshot(4))
    owner.syncSessionDetailSnapshot(makeDetailSnapshot(SESSION_A, 4, 0, 'old'))
    owner.applyStreamFrame({
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        sequence: 5,
        upsertedProjects: [],
        removedProjectIds: [],
        upsertedWorktrees: [],
        removedWorktreeIds: [],
        upsertedSessions: [],
        removedSessionIds: [SESSION_A],
      },
    })
    expect(owner.getSnapshot().projection.sessionIds).not.toContain(SESSION_A)
    const snapshot = makeDetailSnapshot(SESSION_A, 4, 0, 'old')
    // Deleted head delta arriving after shell removal must not resurrect the session.
    owner.applyStreamFrame({
      scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: 1 },
      kind: 'delta',
      delta: {
        sequence: 5,
        historyGeneration: 0,
        sessionId: SESSION_A,
        head: { ...snapshot.head, deletedAt: NOW },
        upsertedRows: [],
        deletedRows: [],
        rewindOutcomes: [],
      },
    })
    // Pre-deletion detail snapshot arriving late must also not resurrect the session.
    owner.applyStreamFrame({
      scope: { kind: 'session', sessionId: SESSION_A, interestGeneration: 1 },
      kind: 'snapshot',
      snapshot,
    })
    expect(owner.getSnapshot().projection.sessionIds).not.toContain(SESSION_A)
    expect(owner.getSnapshot().projection.sessionById[SESSION_A]).toBeUndefined()
  } finally {
    release()
    owner.dispose()
  }
})

test('awaitRewind waits until open session detail applies the terminal rewind sequence', async () => {
  const { rpcFixture, owner, queryClient } = createOwnerFixture()
  const commandId = v.parse(commandIdSchema, 'rewind-fence-test')
  const release = owner.retainSessionDetail(SESSION_A)
  try {
    owner.start()
    rpcFixture.socket.open()
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscribe')).toBe(true),
    )
    const sub = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscribe')!
    if (sub.kind !== 'subscribe') return expect.unreachable()
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 1,
      subscriptionId: sub.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'synchronized', sequence: 5 },
    })
    const sessionScope = {
      kind: 'session',
      sessionId: SESSION_A,
      interestGeneration: sub.sessions[0]!.interestGeneration,
    } as const
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 2,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: sessionScope,
        kind: 'snapshot',
        snapshot: makeDetailSnapshot(SESSION_A, 5, 0, 'old'),
      },
    })
    await vi.waitFor(() =>
      expect(owner.getSnapshot().projection.sessionDetailSequenceById[SESSION_A]).toBe(5),
    )
    let settled = false
    const rewind = owner.awaitRewind(SESSION_A, commandId).then((result) => {
      settled = true
      return result
    })
    await vi.waitFor(
      () =>
        expect(
          parsedSent(rpcFixture.socket).some(
            (m) => m.kind === 'request' && m.method === 'rewindOutcome',
          ),
        ).toBe(true),
      { timeout: 2500 },
    )
    const req = parsedSent(rpcFixture.socket).find(
      (m) => m.kind === 'request' && m.method === 'rewindOutcome',
    )!
    if (req.kind !== 'request') return expect.unreachable()
    const outcome = {
      commandId,
      sessionId: SESSION_A,
      status: 'reverted',
      sequence: 8,
      turnCount: 0,
      restoreFiles: false,
      error: null,
      updatedAt: NOW,
    } as const
    rpcFixture.socket.deliver({
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      data: { outcome, snapshotSequence: 8 },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(owner.getSnapshot().projection.sessionDetailSequenceById[SESSION_A]).toBe(5)
    expect(settled).toBe(false)

    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 3,
      subscriptionId: sub.subscriptionId,
      item: {
        scope: sessionScope,
        kind: 'snapshot',
        reset: true,
        snapshot: makeDetailSnapshot(SESSION_A, 8, 8, 'new'),
      },
    })
    expect(await rewind).toMatchObject(outcome)
  } finally {
    release()
    owner.dispose()
    rpcFixture.client.close()
    queryClient.clear()
  }
})

test('in-flight earlier page preserves trimmed cursor when live appends advance past requested before', async () => {
  const { rpcFixture, owner, queryClient } = createOwnerFixture()
  const release = owner.retainSessionDetail(SESSION_A)
  try {
    owner.start()
    rpcFixture.socket.open()
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscribe')).toBe(true),
    )
    const sub = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscribe')!
    if (sub.kind !== 'subscribe') return expect.unreachable()
    const scope = {
      kind: 'session',
      sessionId: SESSION_A,
      interestGeneration: sub.sessions[0]!.interestGeneration,
    } as const
    const snapshot = makeDetailSnapshot(SESSION_A, 2000, 1, 'fixture')
    const template = snapshot.page.rows[0]!
    if (template.kind !== 'message') return expect.unreachable()
    const makeRow = (n: number) => {
      const rowId = v.parse(messageIdSchema, `msg-${String(n).padStart(4, '0')}`)
      return { ...template, rowId, changeSequence: n, message: { ...template.message, id: rowId } }
    }
    const row1 = makeRow(1)
    const row2 = makeRow(2)
    const row3 = makeRow(3)

    owner.syncShellSnapshot(makeShellSnapshot(2000))
    owner.syncSessionDetailSnapshot({
      ...snapshot,
      page: { ...snapshot.page, rows: Array.from({ length: 200 }, (_, i) => makeRow(i + 1)) },
    })
    const pushDelta = (sequence: number, rows: ReturnType<typeof makeRow>[]) =>
      owner.applyStreamFrame({
        scope,
        kind: 'delta',
        delta: {
          sessionId: SESSION_A,
          sequence,
          historyGeneration: 1,
          upsertedRows: rows,
          deletedRows: [],
          rewindOutcomes: [],
        },
      })
    for (let last = 400; last <= 2000; last += 200) {
      pushDelta(
        last + 2000,
        Array.from({ length: 200 }, (_, i) => makeRow(last - 199 + i)),
      )
    }

    // First trim evicts row1, advancing cursor to row2.
    pushDelta(4001, [makeRow(2001)])
    expect(owner.getSnapshot().projection.sessionNextCursorById[SESSION_A]?.rowId).toBe(row2.rowId)

    const firstPageLoad = owner.loadEarlierPage(SESSION_A)
    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).some(
          (m) => m.kind === 'request' && m.method === 'sessionDetailPage',
        ),
      ).toBe(true),
    )
    const firstReq = parsedSent(rpcFixture.socket).find(
      (m) => m.kind === 'request' && m.method === 'sessionDetailPage',
    )!
    if (firstReq.kind !== 'request') return expect.unreachable()

    // While first page is in flight, a second trim evicts row2 and advances cursor to row3.
    pushDelta(4002, [makeRow(2002)])
    expect(owner.getSnapshot().projection.sessionNextCursorById[SESSION_A]?.rowId).toBe(row3.rowId)

    rpcFixture.socket.deliver({
      kind: 'response',
      requestId: firstReq.requestId,
      ok: true,
      data: { status: 'ok', page: { ...snapshot.page, snapshotSequence: 4001, rows: [row1] } },
    })
    expect(await firstPageLoad).toBe(true)

    const midProjection = owner.getSnapshot().projection
    expect(midProjection.sessionHasEarlierById[SESSION_A]).toBe(true)
    expect(midProjection.sessionNextCursorById[SESSION_A]?.rowId).toBe(row3.rowId)

    // A subsequent page fetch before row3 recovers row2 cleanly with no permanent gap.
    const secondPageLoad = owner.loadEarlierPage(SESSION_A)
    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).filter(
          (m) => m.kind === 'request' && m.method === 'sessionDetailPage',
        ),
      ).toHaveLength(2),
    )
    const secondReq = parsedSent(rpcFixture.socket)
      .filter((m) => m.kind === 'request' && m.method === 'sessionDetailPage')
      .at(-1)!
    if (secondReq.kind !== 'request') return expect.unreachable()
    rpcFixture.socket.deliver({
      kind: 'response',
      requestId: secondReq.requestId,
      ok: true,
      data: {
        status: 'ok',
        page: { ...snapshot.page, snapshotSequence: 4002, rows: [row1, row2] },
      },
    })
    expect(await secondPageLoad).toBe(true)
    const finalProjection = owner.getSnapshot().projection
    expect(finalProjection.messageBySessionId[SESSION_A]?.[row2.rowId]).toBeDefined()
    expect(finalProjection.sessionHasEarlierById[SESSION_A]).toBe(false)
  } finally {
    release()
    owner.dispose()
    rpcFixture.client.close()
    queryClient.clear()
  }
})

test('equal-timestamp message trim preserves higher-ranked activity cursor', () => {
  const snapshot = makeDetailSnapshot(SESSION_A, 201, 0, 'fixture')
  const template = snapshot.page.rows[0]!
  if (template.kind !== 'message') return expect.unreachable()
  const makeMsg = (n: number) => {
    const id = v.parse(messageIdSchema, `m-${String(n).padStart(4, '0')}`)
    return { ...template, rowId: id, message: { ...template.message, id } }
  }
  const makeAct = (n: number) => {
    const id = v.parse(eventIdSchema, `a-${String(n).padStart(4, '0')}`)
    return {
      kind: 'activity',
      rowTime: NOW,
      rowId: id,
      changeSequence: 200,
      activity: {
        id,
        sessionId: SESSION_A,
        tone: 'info',
        kind: 'fixture',
        summary: 'Fixture',
        payload: null,
        turnId: null,
        createdAt: NOW,
      },
    } as const
  }

  let projection = syncChatProjectionSessionDetailSnapshot(createInitialChatProjectionSlice(), {
    ...snapshot,
    page: { ...snapshot.page, rows: [makeMsg(1)] },
  })
  projection = applyChatProjectionSessionDelta(projection, {
    sessionId: SESSION_A,
    sequence: 3000,
    historyGeneration: 0,
    upsertedRows: Array.from({ length: 1999 }, (_, i) => makeMsg(i + 2)),
    deletedRows: [],
    rewindOutcomes: [],
  })
  projection = applyChatProjectionSessionDelta(projection, {
    sessionId: SESSION_A,
    sequence: 4000,
    historyGeneration: 0,
    upsertedRows: Array.from({ length: 501 }, (_, i) => makeAct(i + 1)),
    deletedRows: [],
    rewindOutcomes: [],
  })
  const expectedCursor = { kind: 'activity', rowTime: NOW, rowId: makeAct(2).rowId }
  expect(projection.sessionNextCursorById[SESSION_A]).toEqual(expectedCursor)

  // Trimming an equal-timestamp message must not move the cursor backward behind activity.
  projection = applyChatProjectionSessionDelta(projection, {
    sessionId: SESSION_A,
    sequence: 4001,
    historyGeneration: 0,
    upsertedRows: [makeMsg(2001)],
    deletedRows: [],
    rewindOutcomes: [],
  })
  expect(projection.sessionNextCursorById[SESSION_A]).toEqual(expectedCursor)
})

test('ahead-cursor reset invalidates a polled rewind outcome from abandoned history', async () => {
  const { rpcFixture, owner, queryClient } = createOwnerFixture()
  const release = owner.retainSessionDetail(SESSION_A)
  try {
    owner.start()
    rpcFixture.socket.open()
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).some((m) => m.kind === 'subscribe')).toBe(true),
    )
    const sub = parsedSent(rpcFixture.socket).find((m) => m.kind === 'subscribe')!
    if (sub.kind !== 'subscribe') return expect.unreachable()
    const scope = {
      kind: 'session',
      sessionId: SESSION_A,
      interestGeneration: sub.sessions[0]!.interestGeneration,
    } as const
    owner.syncShellSnapshot(makeShellSnapshot(20))
    owner.applyStreamFrame({
      scope,
      kind: 'snapshot',
      snapshot: makeDetailSnapshot(SESSION_A, 20, 2, 'old'),
    })

    const commandId = v.parse(commandIdSchema, 'rewind-abandoned-history')
    const outcome = {
      commandId,
      sessionId: SESSION_A,
      status: 'reverted',
      sequence: 22,
      turnCount: 0,
      restoreFiles: false,
      error: null,
      updatedAt: NOW,
    } as const
    const abort = new AbortController()
    let settled = false
    const pending = owner
      .awaitRewind(SESSION_A, commandId, { signal: abort.signal })
      .then((res) => {
        settled = true
        return res
      })

    await vi.waitFor(
      () =>
        expect(
          parsedSent(rpcFixture.socket).some(
            (m) => m.kind === 'request' && m.method === 'rewindOutcome',
          ),
        ).toBe(true),
      { timeout: 2500 },
    )
    const req = parsedSent(rpcFixture.socket).find(
      (m) => m.kind === 'request' && m.method === 'rewindOutcome',
    )!
    if (req.kind !== 'request') return expect.unreachable()
    rpcFixture.socket.deliver({
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      data: { outcome, snapshotSequence: 22 },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)

    // Reconnect delivers a reset snapshot from an earlier sequence (replacement history).
    const refresh = owner.refresh()
    await vi.waitFor(() =>
      expect(parsedSent(rpcFixture.socket).filter((m) => m.kind === 'subscribe')).toHaveLength(2),
    )
    const reconnect = parsedSent(rpcFixture.socket)
      .filter((m) => m.kind === 'subscribe')
      .at(-1)!
    if (reconnect.kind !== 'subscribe') return expect.unreachable()
    const nextScope = {
      ...scope,
      interestGeneration: reconnect.sessions[0]!.interestGeneration,
    }
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 1,
      subscriptionId: reconnect.subscriptionId,
      item: {
        scope: { kind: 'shell' },
        kind: 'snapshot',
        reset: true,
        snapshot: makeShellSnapshot(8),
      },
    })
    await vi.waitFor(() =>
      expect(
        parsedSent(rpcFixture.socket).some(
          (m) =>
            m.kind === 'subscription.ack' &&
            m.subscriptionId === reconnect.subscriptionId &&
            m.deliveryId === 1,
        ),
      ).toBe(true),
    )
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 2,
      subscriptionId: reconnect.subscriptionId,
      item: {
        scope: nextScope,
        kind: 'snapshot',
        reset: true,
        snapshot: makeDetailSnapshot(SESSION_A, 8, 0, 'replacement'),
      },
    })
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 3,
      subscriptionId: reconnect.subscriptionId,
      item: { scope: { kind: 'shell' }, kind: 'synchronized', sequence: 8 },
    })
    await refresh
    await vi.waitFor(() =>
      expect(owner.getSnapshot().projection.sessionDetailSequenceById[SESSION_A]).toBe(8),
    )

    // Unrelated progress past sequence 22 must not resolve with the abandoned outcome.
    rpcFixture.socket.deliver({
      kind: 'subscription.next',
      deliveryId: 4,
      subscriptionId: reconnect.subscriptionId,
      item: { scope: nextScope, kind: 'progress', sequence: 22 },
    })
    await vi.waitFor(() =>
      expect(owner.getSnapshot().projection.sessionDetailSequenceById[SESSION_A]).toBe(22),
    )
    expect(settled).toBe(false)
    abort.abort()
    expect(await pending).toBeNull()
  } finally {
    release()
    owner.dispose()
    rpcFixture.client.close()
    queryClient.clear()
  }
})
