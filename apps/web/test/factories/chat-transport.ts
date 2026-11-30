import { QueryClient, QueryObserver } from '@tanstack/query-core'
import {
  orchestrationWsClientMessageSchema,
  type OrchestrationSessionDetailPage,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationWsError,
  type SessionTurnStartCommand,
  type SessionTurnSteerCommand,
} from '@workspace/contracts'
import * as v from 'valibot'
import { FakeOrchestrationSocket } from '@workspace/client-core/test/orchestration-socket'
import { createOrchestrationRpcClient } from '@/lib/chat-session/transport/orchestration-rpc-client'
import { chatMessage, TEST_ENVIRONMENT_ID } from './chat'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { createClientError } from '@workspace/client-core/errors'

export function snapshotWithAcceptedMessage(
  snapshot: OrchestrationSessionDetailSnapshot,
  command: SessionTurnStartCommand | SessionTurnSteerCommand,
): OrchestrationSessionDetailSnapshot {
  return {
    ...snapshot,
    snapshotSequence: snapshot.snapshotSequence + 1,
    session: {
      ...snapshot.session,
      messages: snapshot.session.messages.concat([
        chatMessage({
          id: command.message.messageId,
          sessionId: command.sessionId,
          role: 'user',
          text: command.message.text,
          turnId: command.type === 'session.turn.steer' ? command.turnId : null,
        }),
      ]),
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
 *
 * It also means adding a transport method does not need an edit in every test
 * that happens to build an transport.
 */
export function unsupportedChatTransport(
  overrides: Partial<ChatSessionRuntime> = {},
): ChatSessionRuntime {
  const earlier = new QueryObserver<OrchestrationSessionDetailPage>(new QueryClient(), {
    queryKey: ['test', 'earlier'],
    enabled: false,
  })
  return {
    environmentId: TEST_ENVIRONMENT_ID,
    closed: false,
    signal: new AbortController().signal,
    close: () => unsupported('close'),
    retainSessionDetail: () => unsupported('retainSessionDetail'),
    loadEarlierPage: () => unsupported('loadEarlierPage'),
    earlierPageObserver: () => earlier,
    dispatchCommand: () => unsupported('dispatchCommand'),
    replayEvents: () => unsupported('replayEvents'),
    shellStream: () => unsupportedStream('shellStream'),
    sessionDetailPage: () => unsupported('sessionDetailPage'),
    sessionDetailSnapshot: () => unsupported('sessionDetailSnapshot'),
    sessionDetailStream: () => unsupportedStream('sessionDetailStream'),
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

async function* unsupportedStream(method: string) {
  unsupported(method)
  // Unreachable: `unsupported` is typed `never`. Present so the generator's
  // yield type is inferred rather than `undefined`.
  yield unsupported(method)
}
