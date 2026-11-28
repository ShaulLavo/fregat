import { useChatInputDraftStore, type ChatInputDraftTarget } from './chat-input-draft-store'
import type { DraftIdentity } from '../utils/composer/draft-storage'
import { nextWorktreeTarget } from '../utils/projects/worktree-target'

export function advanceBackgroundDraft(target: ChatInputDraftTarget, submitted: DraftIdentity) {
  const drafts = useChatInputDraftStore.getState()
  if (drafts.getDraft(target).identity !== submitted) return
  drafts.setIdentity(target, {
    ...submitted,
    worktreeTarget: nextWorktreeTarget(submitted.worktreeTarget),
  })
}
