import { QueryClient } from '@tanstack/query-core'
import {
  commandIdSchema,
  environmentIdSchema,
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
