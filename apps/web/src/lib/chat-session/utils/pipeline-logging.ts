import type { SessionId } from '@workspace/contracts'

import { log } from '@/lib/client-logging/client-logging'
import { createWideEventScope } from '@/lib/client-logging/wide-event-scope'
import type { WideEventScope } from '@workspace/observability/scope'

type ChatLogContext = Record<string, unknown>
export type ChatPipelineScope = WideEventScope

export function logChatPipelineWarn(action: string, context: ChatLogContext = {}) {
  log.warn(chatLogEvent(action, context))
}

export function createChatPipelineScope(action: string, context: ChatLogContext = {}) {
  return createWideEventScope(chatLogEvent(action, context))
}

export function optimisticMessageSummary(input: {
  commandId?: string
  messageId: string
  textLength?: number
  sessionId: SessionId
}) {
  return {
    commandId: input.commandId,
    messageId: input.messageId,
    textLength: input.textLength,
    sessionId: input.sessionId,
  }
}

function chatLogEvent(action: string, context: ChatLogContext) {
  return {
    action,
    area: 'chat',
    pipeline: 'chat',
    ...context,
  }
}
