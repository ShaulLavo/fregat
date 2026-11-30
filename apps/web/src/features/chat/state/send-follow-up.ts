import { isChatSessionBusy } from '@workspace/client-core/chat/session-busy'
import type { ChatSession } from '@workspace/client-core/chat/types'
import { hashKey } from '@tanstack/react-query'
import { scopedSessionKey } from '@workspace/contracts'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import type {
  ChatInputSubmitPayload,
  ChatInputSubmitResult,
} from '../utils/composer/composed-message'
import { latestCompletedToolActivityId } from '../utils/timeline/follow-up-policy'
import { correctionUnavailableReason } from '../utils/composer/composer-state'
import {
  useChatInputDraftStore,
  type ChatInputDraft,
  type ChatInputDraftTarget,
} from './chat-input-draft-store'
import { useFollowUpStore, type MessageSubmission } from './follow-up-store'
import { releaseUnusedDraftAttachments } from './stash-transfer'
import { messageSubmission, submitMessage } from './submit-message'

type DraftAttempt = {
  readonly inputKey: string
  readonly submission: MessageSubmission
  readonly release: () => void
}

const directAttempts = new Map<string, DraftAttempt>()

export type FollowUpInput =
  | { kind: 'draft'; payload: ChatInputSubmitPayload; alternate: boolean; draft: ChatInputDraft }
  | { kind: 'queued'; id: string }

type SendFollowUpInput = {
  transport: ChatSessionRuntime
  session: ChatSession
  target: ChatInputDraftTarget
  followUpBehavior: 'queue' | 'steer'
  input: FollowUpInput
}

export async function sendFollowUp({
  transport,
  session,
  target,
  followUpBehavior,
  input,
}: SendFollowUpInput): Promise<ChatInputSubmitResult> {
  const ref = { environmentId: transport.environmentId, sessionId: session.id }
  const busy = isChatSessionBusy(session)
  const toolId = latestCompletedToolActivityId(session.activities)
  const store = useFollowUpStore.getState()
  if (input.kind === 'queued') return sendQueuedFollowUp({ transport, session, id: input.id })
  const { draft } = input
  const key = scopedSessionKey(ref)
  const current = useChatInputDraftStore.getState().getDraft(target) === draft
  const inputKey = hashKey([target, input.payload])
  const previous = current ? directAttempts.get(key) : undefined
  const retained = previous?.inputKey === inputKey ? previous : undefined
  if (!retained) previous?.release()
  if (!retained && busy && (followUpBehavior === 'queue') !== input.alternate) {
    store.enqueue(ref, {
      id: crypto.randomUUID(),
      target,
      payload: input.payload,
      content: {
        prompt: input.payload.text,
        attachments: draft.attachments,
        terminalContexts: draft.terminalContexts,
        reviewComments: input.payload.reviewComments ?? [],
      },
      afterToolActivityId: toolId,
      held: false,
      submission: null,
    })
    return 'queued'
  }
  if (!retained && busy && correctionUnavailableReason(session)) return 'rejected'
  const submission = retained?.submission ?? messageSubmission(session, input.payload)
  const attempt =
    retained ?? (current ? retainDraftAttempt(key, inputKey, target, draft, submission) : undefined)
  const outcome = await submitMessage(transport, submission)
  if (outcome.acceptance !== 'unknown') attempt?.release()
  if (outcome.ok) return 'sent'
  if (outcome.reason === 'aborted') return 'rejected'
  throw outcome.error
}

function retainDraftAttempt(
  key: string,
  inputKey: string,
  target: ChatInputDraftTarget,
  draft: ChatInputDraft,
  submission: MessageSubmission,
) {
  const attempt: DraftAttempt = { inputKey, submission, release }
  const unsubscribe = useChatInputDraftStore.subscribe((state) => {
    if (state.getDraft(target) !== draft) release()
  })
  function release() {
    unsubscribe()
    if (directAttempts.get(key) === attempt) directAttempts.delete(key)
  }
  directAttempts.set(key, attempt)
  return attempt
}

async function sendQueuedFollowUp({
  transport,
  session,
  id,
}: Pick<SendFollowUpInput, 'transport' | 'session'> & {
  id: string
}): Promise<ChatInputSubmitResult> {
  if (session.pendingApprovalCount || session.pendingUserInputCount) return 'rejected'
  if (isChatSessionBusy(session) && correctionUnavailableReason(session)) return 'rejected'
  const ref = { environmentId: transport.environmentId, sessionId: session.id }
  const store = useFollowUpStore.getState()
  const message = store.take(ref, id, latestCompletedToolActivityId(session.activities))
  if (!message) return 'rejected'
  const submission = message.submission ?? messageSubmission(session, message.payload)
  const outcome = await submitMessage(transport, submission).catch((error: unknown) => {
    store.hold(ref, { ...message, submission })
    throw error
  })
  if (!outcome.ok) {
    store.hold(ref, {
      ...message,
      submission: outcome.acceptance === 'unknown' ? submission : null,
    })
    if (outcome.reason === 'aborted') return 'rejected'
    throw outcome.error
  }
  await releaseUnusedDraftAttachments(ref.environmentId, message.content.attachments)
  return 'sent'
}
