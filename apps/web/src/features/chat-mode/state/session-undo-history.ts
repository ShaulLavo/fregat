import { createStore } from 'zustand/vanilla'
import type { ProjectId } from '@workspace/contracts'
import {
  createSessionLifecycleHistory,
  type SessionLifecycleUndoEntry,
} from '@workspace/client-core/chat/rail/lifecycle-undo'

export type SessionUndoEntry = SessionLifecycleUndoEntry & {
  readonly reopen: { readonly surface: 'main' | 'sidebar'; readonly projectId: ProjectId } | null
}
export const sessionUndoHistory = createSessionLifecycleHistory<SessionUndoEntry>()
export const sessionUndoStore = createStore(() => sessionUndoHistory.getSnapshot())
sessionUndoHistory.subscribe(() => sessionUndoStore.setState(sessionUndoHistory.getSnapshot()))
