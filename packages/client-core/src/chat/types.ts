import type {
  CommandId,
  EventId,
  MessageId,
  OrchestrationCheckpointFile,
  OrchestrationCheckpointStatus,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationOutstandingRequests,
  OrchestrationProjectShell,
  OrchestrationProposedPlan,
  OrchestrationRewindOutcome,
  OrchestrationSession,
  OrchestrationSessionActivity,
  OrchestrationSessionHead,
  OrchestrationSessionShell,
  OrchestrationTimelineCursor,
  OrchestrationWorktreeShell,
  ProjectId,
  ProposedPlanId,
  SessionId,
  TurnId,
  WorktreeId,
} from '@workspace/contracts'
import type { ChatSessionTimelineBuckets } from './timeline-buckets'

export type ProjectionSession = OrchestrationSessionShell & {
  turns?: OrchestrationSession['turns']
  outstandingRequests?: OrchestrationOutstandingRequests
  actionableProposedPlan?: OrchestrationProposedPlan | null
  pendingRewind?: OrchestrationSessionHead['pendingRewind']
  latestRewindOutcome?: OrchestrationRewindOutcome | null
  pinOrderKey: string | null
  detailSynced: boolean
  liveTurn: OrchestrationLatestTurn | null
  metaSource: 'shell' | 'detail'
  pendingSourceProposedPlan?: OrchestrationLatestTurn['sourceProposedPlan']
  runtimeKnown: boolean
}

export type ChatTurnDiffSummary = {
  assistantMessageId: MessageId | null
  checkpointRef: string
  checkpointTurnCount: number
  completedAt: string
  files: OrchestrationCheckpointFile[]
  status: OrchestrationCheckpointStatus
  sessionId: SessionId
  turnId: TurnId
}

/**
 * A session with its timelines attached — what the transcript renders. `latestTurn`
 * here is the *live* turn corrected for the session's terminal states, not the
 * shell-published one; `liveTurn` is therefore omitted rather than shipped alongside.
 */
export type ChatSession = Omit<
  ProjectionSession,
  | 'liveTurn'
  | 'outstandingRequests'
  | 'actionableProposedPlan'
  | 'pendingRewind'
  | 'latestRewindOutcome'
> & {
  project: OrchestrationProjectShell
  worktree: OrchestrationWorktreeShell
  activities: OrchestrationSessionActivity[]
  messages: OrchestrationMessage[]
  proposedPlans: OrchestrationProposedPlan[]
  timelineBuckets?: ChatSessionTimelineBuckets
  turnDiffSummaries: ChatTurnDiffSummary[]
  outstandingRequests: OrchestrationOutstandingRequests
  actionableProposedPlan: OrchestrationProposedPlan | null
  pendingRewind: OrchestrationSessionHead['pendingRewind']
  latestRewindOutcome: OrchestrationRewindOutcome | null
}

export type ChatProjectionSlice = {
  activityBySessionId: Record<SessionId, Record<EventId, OrchestrationSessionActivity>>
  activityIdsBySessionId: Record<SessionId, EventId[]>
  bootstrapComplete: boolean
  lastAppliedShellSequence: number
  lastAppliedShellUpdatedAt: string | null
  messageBySessionId: Record<SessionId, Record<MessageId, OrchestrationMessage>>
  messageIdsBySessionId: Record<SessionId, MessageId[]>
  projectById: Record<ProjectId, OrchestrationProjectShell>
  projectIds: ProjectId[]
  worktreeById: Record<WorktreeId, OrchestrationWorktreeShell>
  worktreeIds: WorktreeId[]
  proposedPlanBySessionId: Record<SessionId, Record<ProposedPlanId, OrchestrationProposedPlan>>
  proposedPlanIdsBySessionId: Record<SessionId, ProposedPlanId[]>
  removedSessionSequenceById: Record<SessionId, number>
  sessionById: Record<SessionId, ProjectionSession>
  sessionDetailSequenceById: Record<SessionId, number>
  sessionHasEarlierById: Record<SessionId, boolean>
  sessionHistoryGenerationById: Record<SessionId, number>
  sessionIds: SessionId[]
  sessionLoadedEarlierById: Record<SessionId, boolean>
  sessionNextCursorById: Record<SessionId, OrchestrationTimelineCursor | null>
  sessionRewindOutcomesById: Record<SessionId, Record<CommandId, OrchestrationRewindOutcome>>
  sessionRowChangeSequenceById: Record<SessionId, Record<string, number>>
  timelineBucketsBySessionId: Record<SessionId, ChatSessionTimelineBuckets>
  turnDiffIdsBySessionId: Record<SessionId, TurnId[]>
  turnDiffSummaryBySessionId: Record<SessionId, Record<TurnId, ChatTurnDiffSummary>>
}

export function createInitialChatProjectionSlice(): ChatProjectionSlice {
  return {
    activityBySessionId: {},
    activityIdsBySessionId: {},
    bootstrapComplete: false,
    lastAppliedShellSequence: 0,
    lastAppliedShellUpdatedAt: null,
    messageBySessionId: {},
    messageIdsBySessionId: {},
    projectById: {},
    projectIds: [],
    worktreeById: {},
    worktreeIds: [],
    proposedPlanBySessionId: {},
    proposedPlanIdsBySessionId: {},
    removedSessionSequenceById: {},
    sessionById: {},
    sessionDetailSequenceById: {},
    sessionHasEarlierById: {},
    sessionHistoryGenerationById: {},
    sessionIds: [],
    sessionLoadedEarlierById: {},
    sessionNextCursorById: {},
    sessionRewindOutcomesById: {},
    sessionRowChangeSequenceById: {},
    timelineBucketsBySessionId: {},
    turnDiffIdsBySessionId: {},
    turnDiffSummaryBySessionId: {},
  }
}
