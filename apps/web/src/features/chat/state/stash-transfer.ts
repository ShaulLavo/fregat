import type { EnvironmentId } from '@workspace/contracts'
import type { ChatInputAttachment } from '../utils/composer/attachment-draft'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import {
  chatInputAttachmentsPreparing,
  useChatInputDraftStore,
  type ChatInputDraftTarget,
} from './chat-input-draft-store'
import {
  MAX_PROMPT_STASH_ENTRIES,
  promptStashStoreFor,
  type PromptStashEntry,
} from './prompt-stash-store'
import { cloneStashAttachments, releaseStashAttachments } from './stash-attachments'
import { composedMessageEmpty, stashMessage } from '../utils/drafts/stash-message'
import { useFollowUpStore } from './follow-up-store'
import {
  addReviewComment,
  inDestination,
  removeReviewComments,
  useReviewDraftStore,
} from '@/lib/chat-session/review-draft/state/store'

export async function transferStash(
  target: ChatInputDraftTarget,
  action: { kind: 'stash' } | { kind: 'restore' | 'remove'; entry: PromptStashEntry },
  /** Other roots this composer's review comments may name, such as a worktree's checkout. */
  aliasRoots: readonly string[] = [],
) {
  const store = promptStashStoreFor(target.environmentId)
  const entries = store.getState().entries
  if (action.kind === 'remove') {
    if (!store.getState().commit(entries.filter((item) => item.id !== action.entry.id)))
      throw createClientInvariantError('Could not save the stash. The message was kept.')
    await releaseUnusedDraftAttachments(target.environmentId, action.entry.attachments)
    return null
  }
  const drafts = useChatInputDraftStore.getState()
  if (chatInputAttachmentsPreparing(drafts, target))
    throw createClientInvariantError('Wait for attachments to finish preparing before stashing.')
  const expected = drafts.getDraft(target)
  // Read as the transfer runs: the outgoing message, stashed or swapped out, takes its review.
  const reviewComments = composerReviewComments(target, aliasRoots)
  if (expected.attachments.some((item) => item.upload && item.upload.status !== 'ready'))
    throw createClientInvariantError('Retry or remove unfinished attachments before stashing.')
  if (action.kind === 'stash' && composedMessageEmpty(expected, reviewComments)) return null
  const incoming =
    action.kind === 'restore' ? entries.find((item) => item.id === action.entry.id) : null
  if (action.kind === 'restore' && !incoming) return null
  const outgoingAttachments = await cloneStashAttachments(
    target.environmentId,
    expected.attachments,
  )
  let incomingAttachments: Awaited<ReturnType<typeof cloneStashAttachments>> = []
  let committed = false
  try {
    incomingAttachments = await cloneStashAttachments(
      target.environmentId,
      incoming?.attachments ?? [],
    )
    const nextEntries = entries.filter((item) => item.id !== incoming?.id)
    if (!composedMessageEmpty(expected, reviewComments))
      nextEntries.unshift(
        stashMessage({ ...expected, attachments: outgoingAttachments }, reviewComments),
      )
    const evicted = nextEntries.splice(MAX_PROMPT_STASH_ENTRIES)
    const content = {
      prompt: incoming?.prompt ?? '',
      attachments: incomingAttachments,
      terminalContexts: incoming?.terminalContexts ?? [],
    }
    if (
      store.getState().entries !== entries ||
      !store.getState().commit(nextEntries, { target, expected, content })
    )
      throw createClientInvariantError(
        'The draft changed or storage is unavailable. Your draft and stash were kept.',
      )
    committed = true
    // The review moves with the message: out of the composer on stash, back on restore.
    removeReviewComments(reviewComments.map((comment) => comment.id))
    for (const comment of incoming?.reviewComments ?? [])
      addReviewComment({
        ...comment,
        destination: { environmentId: target.environmentId, rootPath: target.rootPath },
      })
    await releaseUnusedDraftAttachments(
      target.environmentId,
      expected.attachments.concat(
        incoming?.attachments ?? [],
        evicted.flatMap((item) => item.attachments),
      ),
    )
    return content
  } finally {
    if (!committed)
      await releaseStashAttachments(
        target.environmentId,
        outgoingAttachments.concat(incomingAttachments),
      )
  }
}

function composerReviewComments(target: ChatInputDraftTarget, aliasRoots: readonly string[]) {
  const composer = {
    environmentId: target.environmentId,
    rootPaths: [target.rootPath].concat(aliasRoots),
  }
  return useReviewDraftStore
    .getState()
    .comments.filter((comment) => inDestination(comment, composer))
}

export async function releaseUnusedDraftAttachments(
  environmentId: EnvironmentId,
  attachments: readonly ChatInputAttachment[],
) {
  const draftAttachments = Object.entries(useChatInputDraftStore.getState().draftsByKey)
    .filter(([key]) => key.startsWith(`${environmentId}:`))
    .flatMap(([, draft]) => draft.attachments)
  const stashed = promptStashStoreFor(environmentId)
    .getState()
    .entries.flatMap((entry) => entry.attachments)
  const queued = Object.values(useFollowUpStore.getState().queues)
    .flatMap((queue) => queue)
    .filter((entry) => entry.target.environmentId === environmentId)
    .flatMap((entry) => entry.content.attachments)
  const used = new Set(
    draftAttachments
      .concat(stashed, queued)
      .flatMap((item) =>
        item.upload?.status === 'ready' ? [item.id, item.upload.attachment.id] : [item.id],
      ),
  )
  await releaseStashAttachments(
    environmentId,
    attachments.filter(
      (item) =>
        !used.has(item.id) &&
        !(item.upload?.status === 'ready' && used.has(item.upload.attachment.id)),
    ),
  )
}
