import { hashKey } from '@tanstack/react-query'
import type { EnvironmentId, SessionWorktreeTarget } from '@workspace/contracts'
import type { ChatInputSubmitPayload } from '../composer/composed-message'

export function draftSubmissionKey(input: {
  payload: ChatInputSubmitPayload
  environmentId: EnvironmentId
  worktreeTarget: SessionWorktreeTarget
  fanOut: boolean
}) {
  return hashKey([input])
}
