import { mutationOptions } from '@tanstack/react-query'
import type {
  ApprovalRequestId,
  SessionApprovalRespondCommand,
  SessionUserInputRespondCommand,
  SessionUserInputDismissCommand,
  SessionId,
} from '@workspace/contracts'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { dispatchChatCommand, replayAfterDispatch } from '@/lib/chat-session/utils/command-dispatch'
import { syncSessionProjectionAfterDispatch } from '@/lib/chat-session/state/command-sync'
import { chatMutationKeys } from '../utils/mutation-keys'

export type PendingRequestDispatch = {
  readonly command:
    | SessionApprovalRespondCommand
    | SessionUserInputRespondCommand
    | SessionUserInputDismissCommand
  readonly context: Record<string, unknown>
  readonly requestId: ApprovalRequestId
}

export function pendingRequestMutationOptions(transport: ChatSessionRuntime, sessionId: SessionId) {
  return mutationOptions({
    mutationKey: chatMutationKeys.pendingRequestResponse(transport.environmentId, sessionId),
    scope: { id: `pending-request-response:${transport.environmentId}:${sessionId}` },
    mutationFn: (input: PendingRequestDispatch) => dispatchResponse(input, transport),
  })
}

async function dispatchResponse(input: PendingRequestDispatch, transport: ChatSessionRuntime) {
  const outcome = await dispatchChatCommand({
    action: 'chat.pending_request.respond.summary',
    command: input.command,
    context: { ...input.context, requestId: input.requestId },
    dispatchCommand: transport.dispatchCommand,
  })
  if (!outcome.ok) throw outcome.error
  await syncSessionProjectionAfterDispatch({
    transport,
    replayAfterSequence: replayAfterDispatch(input.command, outcome.result),
    sessionId: input.command.sessionId,
  })

  return outcome.result
}
