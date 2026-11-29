import { chatMutationKeys } from '@/features/chat/utils/mutation-keys'
import type { ClientOrchestrationCommand, OrchestrationMessage } from '@workspace/contracts'
import { runIntent } from '@workspace/client-core/optimistic/run'
import { isOrchestrationCommandRejection } from '@workspace/client-core/transport/orchestration-rpc-client'

import { log } from '@/lib/client-logging'
import { confirmedEnvironmentOrigin } from '@/lib/environments/state/domain'
import { queryClientFor } from '@/lib/environments/state/query-clients'
import { runMutation } from '@/lib/mutations/run'
import { dispatchChatCommand, replayAfterDispatch } from '@/features/chat/utils/command-dispatch'
import { scheduleSessionProjectionSyncAfterDispatch } from '@/features/chat/utils/command-sync'
import type { ChatTransport } from '@/features/chat/transport/chat-transport'
import { optimisticMessageSummary } from '@/features/chat/utils/pipeline-logging'
import { chatMessageIntents, chatMessageResource } from '@/features/chat/state/chat-message-intents'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/features/chat/state/chat-projection-store'

const CHAT_MESSAGE_ACKNOWLEDGEMENT_TIMEOUT_MS = 10_000

export async function placeChatMessage({
  action,
  command,
  context,
  message,
  transport,
}: {
  readonly action: string
  readonly command: ClientOrchestrationCommand
  readonly context?: Record<string, unknown>
  readonly message: OrchestrationMessage
  readonly transport: ChatTransport
}) {
  const { environmentId } = transport
  const placement = { environmentId, commandId: command.commandId, message }
  const summary = optimisticMessageSummary({
    commandId: command.commandId,
    messageId: message.id,
    textLength: message.text.length,
    sessionId: message.sessionId,
  })
  const slice = () => selectChatProjectionSlice(useChatProjectionStore.getState(), environmentId)
  const confirmed = () =>
    slice().messageIdsBySessionId[message.sessionId]?.includes(message.id) === true
  const sequence = () => slice().sessionDetailSequenceById[message.sessionId] ?? 0
  let acceptedSequence = 0
  const settled = () => confirmed() && sequence() >= acceptedSequence
  const canRecover = (error: unknown) => !isOrchestrationCommandRejection(error)

  async function perform(_intent: unknown, signal: AbortSignal) {
    const sequenceBefore = sequence()
    const outcome = await dispatchChatCommand({
      action,
      command,
      context: { ...context, optimistic: summary },
      dispatchCommand: transport.dispatchCommand,
    })
    if (outcome.ok) acceptedSequence = outcome.result.sequence
    if (!signal.aborted && !settled() && (outcome.ok || canRecover(outcome.error))) {
      scheduleSessionProjectionSyncAfterDispatch({
        transport,
        replayAfterSequence: outcome.ok
          ? replayAfterDispatch(command, outcome.result)
          : sequenceBefore,
        sessionId: message.sessionId,
        signal,
      })
    }
    if (!outcome.ok) throw outcome.error
    return outcome.result
  }

  const outcome = await runMutation(
    queryClientFor(confirmedEnvironmentOrigin(environmentId)),
    {
      mutationFn: () =>
        runIntent(chatMessageIntents, placement, {
          resources: [chatMessageResource(placement)],
          signal: transport.signal,
          perform,
          until: {
            subscribe: useChatProjectionStore.subscribe,
            satisfied: settled,
            timeoutMs: CHAT_MESSAGE_ACKNOWLEDGEMENT_TIMEOUT_MS,
            useResponseOnTimeout: true,
          },
          reconcile: { canRecover, satisfied: confirmed },
          record: (event) =>
            log[event.outcome === 'acknowledged' ? 'debug' : 'warn']({
              action: 'chat.message.intent',
              area: 'chat',
              pipeline: 'chat',
              ...summary,
              ...event,
            }),
        }),
      mutationKey: chatMutationKeys.message(message.id),
    },
    undefined,
  )
  if (outcome.ok) return { ...outcome, acceptance: 'accepted' as const }
  if (outcome.reason === 'transport' && !canRecover(outcome.error)) {
    return { ...outcome, acceptance: 'rejected' as const }
  }
  return { ...outcome, acceptance: 'unknown' as const }
}
