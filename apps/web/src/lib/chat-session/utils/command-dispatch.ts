import { elapsedMs } from '@workspace/utils/timing'
import { chatCommandSummary } from '@workspace/contracts'
import type { ClientOrchestrationCommand, OrchestrationDispatchResult } from '@workspace/contracts'

import { errorMessage } from '@/lib/errors/error-message'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'

import {
  createChatPipelineScope,
  type ChatPipelineScope,
} from '@/lib/chat-session/utils/pipeline-logging'

export type DispatchCommand = ChatSessionRuntime['dispatchCommand']

export type ChatCommandDispatchOutcome =
  | { readonly ok: true; readonly result: OrchestrationDispatchResult }
  | { readonly error: unknown; readonly message: string; readonly ok: false }

export async function dispatchChatCommand({
  action,
  beforeDispatch,
  command,
  context,
  dispatchCommand,
  onAccepted,
  onFailed,
}: {
  readonly action: string
  readonly beforeDispatch?: (scope: ChatPipelineScope) => void
  readonly command: ClientOrchestrationCommand
  readonly context?: Record<string, unknown>
  readonly dispatchCommand: DispatchCommand
  readonly onAccepted?: (result: OrchestrationDispatchResult) => void
  readonly onFailed?: (error: unknown) => void
}): Promise<ChatCommandDispatchOutcome> {
  const startedAt = performance.now()
  const scope = createChatPipelineScope(action, {
    ...chatCommandSummary(command),
    ...context,
  })

  try {
    beforeDispatch?.(scope)
    scope.increment('command.dispatchStartCount')
    const result = await dispatchCommand(command)
    scope.increment('command.dispatchAcceptedCount')
    scope.set({ deduped: result.deduped, outcome: 'ok', sequence: result.sequence })
    runGuarded(() => onAccepted?.(result), scope, 'command.acceptedCallbackFailedCount')

    return { ok: true, result }
  } catch (error) {
    runGuarded(() => onFailed?.(error), scope, 'command.failedCallbackFailedCount')
    scope.increment('command.dispatchFailedCount')
    scope.warn('Chat command dispatch failed.', { error })
    scope.set({ outcome: 'error' })

    return { error, message: errorMessage(error, 'Chat command failed.'), ok: false }
  } finally {
    scope.end({ durationMs: elapsedMs(startedAt) })
  }
}

function runGuarded(run: () => void, scope: ChatPipelineScope, counter: string) {
  try {
    run()
  } catch (error) {
    scope.increment(counter)
    scope.warn('Chat command dispatch callback failed.', { error })
  }
}
