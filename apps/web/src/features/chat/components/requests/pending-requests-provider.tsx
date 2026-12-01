import { useMutation, useMutationState } from '@tanstack/react-query'
import type { OrchestrationSessionActivity, SessionId } from '@workspace/contracts'
import type { ReactNode } from 'react'

import { useActiveChatProjection } from '@/lib/chat-session/hooks/use-active-projection'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import {
  createApprovalRespondCommand,
  createUserInputRespondCommand,
  createUserInputDismissCommand,
} from '@workspace/client-core/chat/commands'
import {
  ChatPendingRequestsContext,
  type ChatPendingRequests,
} from '@/features/chat/providers/pending-requests-context'
import {
  selectChatSessionById,
  selectChatSessionOutstandingRequests,
} from '@workspace/client-core/chat/selectors'
import { chatMutationKeys } from '@/features/chat/utils/mutation-keys'
import {
  pendingRequestMutationOptions,
  type PendingRequestDispatch,
} from '@/features/chat/state/pending-request-dispatch'
import {
  pendingRequestResponse,
  type PendingRequestMutation,
} from '@/features/chat/utils/requests/pending-request-response'
import { errorMessage } from '@/lib/errors/error-message'

const NO_ACTIVITIES: readonly OrchestrationSessionActivity[] = []

/** Server-projected session head owns open requests; response mutations own their dispatch. */
export function ChatPendingRequestsProvider({
  children,
  disabledReason = null,
  transport,
  sessionId,
}: {
  readonly children: ReactNode
  readonly disabledReason?: string | null
  readonly transport: ChatSessionRuntime
  readonly sessionId: SessionId
}) {
  const activities = useActiveChatProjection(
    (state) => selectChatSessionById(state, sessionId)?.activities ?? NO_ACTIVITIES,
  )
  const outstandingRequests = useActiveChatProjection((state) =>
    selectChatSessionOutstandingRequests(state, sessionId),
  )
  const mutationKey = chatMutationKeys.pendingRequestResponse(transport.environmentId, sessionId)
  const mutation = useMutation(pendingRequestMutationOptions(transport, sessionId))

  const mutations = useMutationState<PendingRequestMutation>({
    filters: { mutationKey },
    select: (entry) => {
      const variables = entry.state.variables as PendingRequestDispatch | undefined
      return {
        commandId: variables?.command.commandId,
        errorMessage: entry.state.error
          ? errorMessage(entry.state.error, 'The response was not sent.')
          : null,
        requestId: variables?.requestId,
        status: entry.state.status,
      }
    },
  })
  const pendingApprovals = outstandingRequests.approvals
  const respond = (input: PendingRequestDispatch) =>
    mutation.mutateAsync(input).then(
      () => true,
      () => false,
    )
  const value: ChatPendingRequests = {
    sessionId,
    disabledReason,
    responseState: (requestId) =>
      pendingRequestResponse({
        activities,
        mutations,
        requestId,
        submittedElsewhere: pendingApprovals.some(
          (approval) => approval.requestId === requestId && approval.submittedDecision !== null,
        ),
      }),
    pendingApprovals,
    pendingUserInputs: outstandingRequests.userInputs,
    dismissUserInput: (requestId) =>
      respond({
        command: createUserInputDismissCommand({ requestId, sessionId }),
        context: {},
        requestId,
      }),
    respondToApproval: (requestId, decision) =>
      respond({
        command: createApprovalRespondCommand({ decision, requestId, sessionId }),
        context: { decision },
        requestId,
      }),
    respondToUserInput: (requestId, answers, attachmentsByQuestionId) =>
      respond({
        command: createUserInputRespondCommand({
          answers,
          attachmentsByQuestionId,
          requestId,
          sessionId,
        }),
        context: { answerCount: Object.keys(answers).length },
        requestId,
      }),
  }

  return <ChatPendingRequestsContext value={value}>{children}</ChatPendingRequestsContext>
}
