import { QueryClient, QueryObserver } from '@tanstack/query-core'
import { createStore } from 'zustand/vanilla'
import {
  orchestrationWsClientMessageSchema,
  type OrchestrationSessionDetailPageResult,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationTimelineRow,
  type OrchestrationWsError,
  type SessionTurnStartCommand,
  type SessionTurnSteerCommand,
} from '@workspace/contracts'
import * as v from 'valibot'
import { createInitialChatProjectionSlice } from '@workspace/client-core/chat/types'
import type { ChatOwnerSnapshot } from '@workspace/client-core/chat/owner'
import { FakeOrchestrationSocket } from '@workspace/client-core/test/orchestration-socket'
import { createOrchestrationRpcClient } from '@/lib/chat-session/transport/orchestration-rpc-client'
import { chatMessage, TEST_ENVIRONMENT_ID } from './chat'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { createClientError } from '@workspace/client-core/errors'

export function snapshotWithAcceptedMessage(
  snapshot: OrchestrationSessionDetailSnapshot,
  command: SessionTurnStartCommand | SessionTurnSteerCommand,
): OrchestrationSessionDetailSnapshot {
  const message = chatMessage({
    id: command.message.messageId,
    sessionId: command.sessionId,
    role: 'user',
    text: command.message.text,
    turnId: command.type === 'session.turn.steer' ? command.turnId : null,
  })
  const nextSequence = snapshot.snapshotSequence + 1
  const row: OrchestrationTimelineRow = {
    kind: 'message',
    rowId: message.id,
    rowTime: message.createdAt,
    changeSequence: nextSequence,
    message,
  }
  return {
    ...snapshot,
    snapshotSequence: nextSequence,
    page: {
      ...snapshot.page,
      snapshotSequence: nextSequence,
      rows: snapshot.page.rows.concat([row]),
    },
  }
}

export function rpcCommandRejection(
  error: OrchestrationWsError,
): ChatSessionRuntime['dispatchCommand'] {
  return rpcCommandFailure({ ...error, commandReceipt: 'rejected' })
}

export function rpcCommandFailure(
  error: OrchestrationWsError,
): ChatSessionRuntime['dispatchCommand'] {
  return async (command) => {
    const socket = new RejectionSocket(error)
    const rpc = createOrchestrationRpcClient({
      origin: 'http://fixture-rpc.test',
      createSocket: () => {
        queueMicrotask(() => socket.open())
        return socket
      },
    })
    try {
      return await rpc.dispatchCommand(command)
    } finally {
      rpc.close()
    }
  }
}

class RejectionSocket extends FakeOrchestrationSocket {
  constructor(private readonly error: OrchestrationWsError) {
    super()
  }

  override send(data: string) {
    super.send(data)
    const request = v.parse(orchestrationWsClientMessageSchema, JSON.parse(data))
    if (request.kind !== 'request') return
    this.deliver({ kind: 'response', requestId: request.requestId, ok: false, error: this.error })
  }
}

/**
 * A `ChatSessionRuntime` where every seam refuses loudly, for tests that exercise
 * one of them. Overriding only what a test drives keeps the refusal as the
 * assertion: a call the test did not intend fails with the method's name rather
 * than returning a plausible empty value and passing for the wrong reason.
 */
export function unsupportedChatTransport(
  overrides: Partial<ChatSessionRuntime> = {},
): ChatSessionRuntime {
  const earlier = new QueryObserver<OrchestrationSessionDetailPageResult>(new QueryClient(), {
    queryKey: ['test', 'earlier'],
    enabled: false,
  })
  const store = createStore<ChatOwnerSnapshot>(() => ({
    projection: createInitialChatProjectionSlice(),
    phase: 'live',
    attempt: 0,
    connectionError: null,
    detailSyncBySessionId: {},
    selectedSessionId: null,
    status: 'ready',
    detailLoading: false,
    loadingEarlier: false,
    error: null,
    pendingCommands: 0,
  }))
  return {
    environmentId: TEST_ENVIRONMENT_ID,
    store,
    closed: false,
    signal: new AbortController().signal,
    getSnapshot: () => store.getState(),
    subscribe: (listener) => store.subscribe(() => listener()),
    start: () => unsupported('start'),
    clearError: () => unsupported('clearError'),
    refresh: () => unsupported('refresh'),
    selectSession: () => unsupported('selectSession'),
    close: () => unsupported('close'),
    dispose: () => unsupported('dispose'),
    retainSessionDetail: () => unsupported('retainSessionDetail'),
    loadEarlierPage: () => unsupported('loadEarlierPage'),
    loadEarlier: () => unsupported('loadEarlier'),
    earlierPageObserver: () => earlier,
    dispatchCommand: () => unsupported('dispatchCommand'),
    dispatch: () => unsupported('dispatch'),
    loadSessionCheckpoints: () => unsupported('loadSessionCheckpoints'),
    awaitRewind: () => unsupported('awaitRewind'),
    readTranscriptMarkdown: () => unsupported('readTranscriptMarkdown'),
    syncShellSnapshot: () => unsupported('syncShellSnapshot'),
    syncSessionDetailSnapshot: () => unsupported('syncSessionDetailSnapshot'),
    applyStreamFrame: () => unsupported('applyStreamFrame'),
    ...overrides,
  }
}

function unsupported(method: string): never {
  throw createClientError({
    code: 'TEST_UNSUPPORTED',
    message: `${method} is not wired for this test.`,
    status: 500,
    why: 'The test built a chat transport without implementing this seam.',
    fix: `Pass a ${method} override to unsupportedChatTransport.`,
  })
}
