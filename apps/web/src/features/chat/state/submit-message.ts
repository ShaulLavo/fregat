import { createSteerSubmission, createTurnSubmission } from '@workspace/client-core/chat/commands'
import { isChatSessionBusy } from '@workspace/client-core/chat/session-busy'
import type { ChatSession } from '@workspace/client-core/chat/types'
import type { ChatInputSubmitPayload } from '../utils/composer/composed-message'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { placeChatMessage } from './place-chat-message'
import type { MessageSubmission } from './follow-up-store'

export function messageSubmission(
  session: ChatSession,
  payload: ChatInputSubmitPayload,
): MessageSubmission {
  const input = { ...payload, createdAt: new Date().toISOString(), sessionId: session.id }
  if (isChatSessionBusy(session) && session.latestTurn)
    return createSteerSubmission({ ...input, turnId: session.latestTurn.turnId })
  return createTurnSubmission(input)
}

export function submitMessage(transport: ChatSessionRuntime, submission: MessageSubmission) {
  return placeChatMessage({
    action: 'chat.command.dispatch.summary',
    command: submission.command,
    message: submission.optimisticMessage,
    transport,
  })
}
