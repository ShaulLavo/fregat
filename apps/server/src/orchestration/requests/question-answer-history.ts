import * as v from 'valibot'
import { eventIdSchema, type OrchestrationCommand } from '@workspace/contracts'
import { event } from '../event-factory'
import type { ActiveUserInputRequest } from '../../db/request-projection'

export function questionAnswerHistory(
  command: Extract<OrchestrationCommand, { type: 'session.user-input.respond' }>,
  activeUserInputs: ReadonlyMap<string, ActiveUserInputRequest>,
  at: string,
) {
  const attachments = Object.values(command.attachmentsByQuestionId ?? {}).flat()
  if (attachments.length === 0) return []
  const request = activeUserInputs.get(command.requestId)
  const questionTextById = Object.fromEntries(
    (request?.questions ?? []).map((question) => [question.id, question.prompt]),
  )
  return [
    event(command, at, 'session.activity-appended', {
      sessionId: command.sessionId,
      activity: {
        id: v.parse(eventIdSchema, `question-answer:${command.commandId}`),
        sessionId: command.sessionId,
        kind: 'user-input.answer-submitted',
        summary: 'Question answer submitted',
        tone: 'info',
        turnId: request?.turnId ?? null,
        createdAt: at,
        payload: {
          requestId: command.requestId,
          answers: command.answers,
          questionTextById,
          attachmentsByQuestionId: command.attachmentsByQuestionId,
          detail: attachments.map((attachment) => attachment.name).join('\n'),
        },
      },
    }),
  ]
}
