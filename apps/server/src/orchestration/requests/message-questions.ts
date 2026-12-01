import * as v from 'valibot'
import {
  eventIdSchema,
  type ApprovalRequestId,
  type OrchestrationCommand,
  type ProviderUserInputAnswers,
  type SessionId,
  type TurnId,
  type UserInputAttachments,
  type UserInputQuestion,
} from '@workspace/contracts'
import { event } from '../event-factory'
import { createInternalError } from '../../observability/structured-errors'
import type { ActiveUserInputRequest } from '../../db/request-projection'

export type DismissibleMessageQuestion = {
  readonly requestId: ApprovalRequestId
  readonly turnId: TurnId | null
  readonly questions: readonly UserInputQuestion[]
}

export function activeDismissibleMessageQuestions(
  activeUserInputs: ReadonlyMap<string, ActiveUserInputRequest>,
): ActiveUserInputRequest[] {
  const result: ActiveUserInputRequest[] = []
  for (const request of activeUserInputs.values()) {
    if (request.dismissibleMessageQuestion) result.push(request)
  }
  return result
}

export function messageQuestionAnswer(
  request: DismissibleMessageQuestion,
  answers: ProviderUserInputAnswers,
  attachments?: UserInputAttachments,
) {
  if (request.questions.length === 0)
    throw createInternalError('This question has no answer fields. Dismiss it instead.')
  return request.questions
    .map((question) => {
      const answer = answers[question.id]
      if (
        typeof answer !== 'string' ||
        (answer.trim().length === 0 &&
          !(
            attachments?.[question.id]?.length &&
            (question.allowOther || question.answerKind === 'text')
          ))
      ) {
        throw createInternalError('Answer each question before sending.')
      }
      return `${question.prompt}\n${answer.trim()}`
    })
    .join('\n\n')
}

export function messageQuestionResolutionEvent(
  command: OrchestrationCommand,
  sessionId: SessionId,
  request: DismissibleMessageQuestion,
  at: string,
  answers?: ProviderUserInputAnswers,
  attachmentsByQuestionId?: UserInputAttachments,
) {
  const action = answers ? 'answer' : 'dismiss'
  return event(command, at, 'session.activity-appended', {
    sessionId,
    activity: {
      sessionId,
      id: v.parse(eventIdSchema, `async-${action}:${request.requestId}`),
      kind: 'user-input.resolved',
      summary: answers ? 'User input submitted' : 'User input dismissed',
      tone: 'info',
      turnId: request.turnId,
      createdAt: at,
      payload: {
        requestId: request.requestId,
        responseMode: 'message',
        ...(answers ? { answers } : {}),
        ...(attachmentsByQuestionId ? { attachmentsByQuestionId } : {}),
      },
    },
  })
}

export function messageQuestionDismissalEvents(
  command: OrchestrationCommand,
  sessionId: SessionId,
  requests: readonly DismissibleMessageQuestion[],
  at: string,
) {
  return requests.map((request) => messageQuestionResolutionEvent(command, sessionId, request, at))
}
