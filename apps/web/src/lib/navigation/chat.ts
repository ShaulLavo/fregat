import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  SessionId,
  WorktreeId,
} from '@workspace/contracts'
import type { NavigationResult } from '@/lib/navigation/result'

export type ChatDestination = {
  readonly environmentId: EnvironmentId
  readonly sessionId: SessionId | null
  readonly projectId?: ProjectId
  readonly worktreeId?: WorktreeId
  readonly surface: 'main' | 'sidebar'
  readonly replace?: boolean
  readonly newDraft?: boolean
  readonly draftId?: string
}

export type SessionRemoval = {
  readonly environmentId: EnvironmentId
  readonly projectId: ProjectId
  readonly removedSessionIds: readonly SessionId[]
  readonly successorSessionId: SessionId | null
}

export type ChatNavigation = {
  readonly openChat: (destination: ChatDestination) => Promise<NavigationResult>
  readonly startDraft: (
    project: ScopedProjectRef,
    worktreeId?: WorktreeId,
  ) => Promise<NavigationResult>
  readonly reconcileSessions: (removal: SessionRemoval) => Promise<NavigationResult>
}
