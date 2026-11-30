import { useChatInputDraftStore, type ChatInputDraftTarget } from './chat-input-draft-store'
import type { DraftIdentity } from '../utils/drafts/draft-storage'
import { nextWorktreeTarget } from '../utils/drafts/worktree-target'

export function advanceBackgroundDraft(target: ChatInputDraftTarget, submitted: DraftIdentity) {
  const drafts = useChatInputDraftStore.getState()
  if (drafts.getDraft(target).identity !== submitted) return
  drafts.setIdentity(target, {
    ...submitted,
    worktreeTarget: nextWorktreeTarget(submitted.worktreeTarget),
  })
}
