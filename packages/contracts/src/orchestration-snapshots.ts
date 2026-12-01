import { sessionTitleEntries } from './session-titles'
import * as v from 'valibot'
import { sessionLifecycleResultSchema, isSessionLifecycleCommand } from './session-lifecycle'
import {
  approvalRequestIdSchema,
  commandIdSchema,
  eventIdSchema,
  messageIdSchema,
  projectIdSchema,
  proposedPlanIdSchema,
  worktreeIdSchema,
  sessionIdSchema,
  turnIdSchema,
} from './chat-ids'
import {
  isoDateTimeSchema,
  nonNegativeIntegerSchema,
  orchestrationCheckpointSummarySchema,
  orchestrationLatestTurnSchema,
  orchestrationMessageSchema,
  orchestrationProjectSchema,
  orchestrationWorktreeSchema,
  orchestrationProposedPlanSchema,
  sessionDeletionStateSchema,
  sessionRuntimeStateSchema,
  orchestrationSessionActivitySchema,
  orchestrationSessionSchema,
  orchestrationSessionLifecycleEntries,
  sessionAttentionEntries,
  sessionAgentSchema,
  sessionForkSourceSchema,
  sessionOriginSchema,
  trimmedNonEmptyStringSchema,
} from './chat-model'
import { orchestrationEventSchema, orchestrationAggregateKindSchema } from './orchestration-events'
import {
  interactionModeSchema,
  modelSelectionSchema,
  providerApprovalOptionSchema,
  runtimeModeSchema,
  userInputQuestionSchema,
} from './orchestration-runtime'

export const orchestrationProjectShellSchema = v.omit(orchestrationProjectSchema, ['deletedAt'])
/** Carries `retiredAt` so a retired worktree reads `worktreeCreationCapability` the same on client and server. */
export const orchestrationWorktreeShellSchema = orchestrationWorktreeSchema

/**
 * The kernel of a plan, sized for a rail row: which step the session is on and
 * how far the plan got. The steps themselves stay in the timeline — "step 3 of
 * 7: running tests" needs three fields, not the plan, and the shell is read for
 * every session on every delta.
 *
 * `turnId` is the honesty gate. A plan belongs to the turn that wrote it, so a
 * reader can refuse to narrate it once a newer turn is running; null when the
 * provider reported the plan outside any turn.
 */
export const orchestrationSessionPlanProgressSchema = v.object({
  turnId: v.nullable(turnIdSchema),
  step: trimmedNonEmptyStringSchema,
  completedSteps: nonNegativeIntegerSchema,
  totalSteps: nonNegativeIntegerSchema,
})

export const orchestrationSessionShellSchema = v.object({
  ...sessionTitleEntries,
  backgroundLiveness: v.optional(v.nullable(v.picklist(['working', 'monitoring']))),
  /** The next time a harness schedule wakes the session; null when nothing is scheduled. */
  sleepingUntil: v.optional(v.nullable(isoDateTimeSchema)),
  id: sessionIdSchema,
  worktreeId: worktreeIdSchema,
  origin: sessionOriginSchema,
  forkedFrom: v.optional(v.nullable(sessionForkSourceSchema)),
  agent: v.optional(v.nullable(sessionAgentSchema)),
  ...sessionAttentionEntries,
  ...orchestrationSessionLifecycleEntries,
  title: trimmedNonEmptyStringSchema,
  modelSelection: modelSelectionSchema,
  runtimeMode: runtimeModeSchema,
  interactionMode: interactionModeSchema,
  latestTurn: v.nullable(orchestrationLatestTurnSchema),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
  archivedAt: v.nullable(isoDateTimeSchema),
  runtime: v.nullable(sessionRuntimeStateSchema),
  latestUserMessageAt: v.nullable(isoDateTimeSchema),
  pendingApprovalCount: nonNegativeIntegerSchema,
  pendingUserInputCount: nonNegativeIntegerSchema,
  pendingMessageQuestionCount: v.optional(nonNegativeIntegerSchema),
  hasActionableProposedPlan: v.boolean(),
  /**
   * Absent and null both mean "nothing to narrate": no plan, a withdrawn one, or
   * one whose every step is done. Optional rather than defaulted because the
   * shell has more than one producer — only the delta row reader projects the
   * column today, and a producer that says nothing must not be readable as a
   * producer that said "no plan".
   */
  planProgress: v.optional(v.nullable(orchestrationSessionPlanProgressSchema)),
})

export const orchestrationPendingApprovalKindSchema = v.picklist([
  'command',
  'file-change',
  'file-read',
  'app-access',
])

export const orchestrationPendingApprovalSchema = v.object({
  options: v.array(providerApprovalOptionSchema),
  defaultToNo: v.boolean(),
  createdAt: isoDateTimeSchema,
  args: v.array(v.tuple([v.string(), v.string()])),
  detail: v.nullable(v.string()),
  requestId: approvalRequestIdSchema,
  requestKind: v.nullable(orchestrationPendingApprovalKindSchema),
  requestType: v.nullable(v.string()),
  turnId: v.nullable(turnIdSchema),
  submittedDecision: v.nullable(v.string()),
})

export const orchestrationPendingUserInputSchema = v.object({
  responseMode: v.picklist(['native', 'message']),
  createdAt: isoDateTimeSchema,
  questions: v.array(userInputQuestionSchema),
  requestId: approvalRequestIdSchema,
  turnId: v.nullable(turnIdSchema),
})

export const ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE = 200

/** Ceiling on a client-chosen page size: the page read is client-reachable. */
export const ORCHESTRATION_SESSION_DETAIL_MAX_PAGE_SIZE = 1_000

export const orchestrationOutstandingRequestsSchema = v.object({
  approvals: v.array(orchestrationPendingApprovalSchema),
  userInputs: v.array(orchestrationPendingUserInputSchema),
})

export const orchestrationRewindOutcomeSchema = v.object({
  sessionId: sessionIdSchema,
  commandId: commandIdSchema,
  status: v.picklist(['pending', 'reverted', 'failed']),
  turnCount: nonNegativeIntegerSchema,
  restoreFiles: v.boolean(),
  error: v.nullable(v.string()),
  updatedAt: isoDateTimeSchema,
  sequence: nonNegativeIntegerSchema,
})

export const orchestrationTimelineRowKindSchema = v.picklist([
  'turn',
  'message',
  'activity',
  'proposed-plan',
  'checkpoint',
])

export const TIMELINE_ROW_KIND_RANK = {
  turn: 0,
  message: 1,
  activity: 2,
  'proposed-plan': 3,
  checkpoint: 4,
} as const

export const orchestrationTimelineCursorSchema = v.object({
  rowTime: isoDateTimeSchema,
  kind: orchestrationTimelineRowKindSchema,
  rowId: trimmedNonEmptyStringSchema,
})

export const orchestrationTimelineRowSchema = v.variant('kind', [
  v.object({
    kind: v.literal('turn'),
    rowTime: isoDateTimeSchema,
    rowId: turnIdSchema,
    changeSequence: nonNegativeIntegerSchema,
    turn: orchestrationLatestTurnSchema,
  }),
  v.object({
    kind: v.literal('message'),
    rowTime: isoDateTimeSchema,
    rowId: messageIdSchema,
    changeSequence: nonNegativeIntegerSchema,
    message: orchestrationMessageSchema,
  }),
  v.object({
    kind: v.literal('activity'),
    rowTime: isoDateTimeSchema,
    rowId: eventIdSchema,
    changeSequence: nonNegativeIntegerSchema,
    activity: orchestrationSessionActivitySchema,
  }),
  v.object({
    kind: v.literal('proposed-plan'),
    rowTime: isoDateTimeSchema,
    rowId: proposedPlanIdSchema,
    changeSequence: nonNegativeIntegerSchema,
    proposedPlan: orchestrationProposedPlanSchema,
  }),
  v.object({
    kind: v.literal('checkpoint'),
    rowTime: isoDateTimeSchema,
    rowId: turnIdSchema,
    changeSequence: nonNegativeIntegerSchema,
    checkpoint: orchestrationCheckpointSummarySchema,
  }),
])

export const orchestrationSessionTimelinePageSchema = v.object({
  sessionId: sessionIdSchema,
  snapshotSequence: nonNegativeIntegerSchema,
  historyGeneration: nonNegativeIntegerSchema,
  rows: v.array(orchestrationTimelineRowSchema),
  companions: v.array(orchestrationTimelineRowSchema),
  hasEarlier: v.boolean(),
  nextCursor: v.nullable(orchestrationTimelineCursorSchema),
})

export const orchestrationSessionHeadSchema = v.object({
  session: orchestrationSessionShellSchema,
  deletedAt: v.nullable(isoDateTimeSchema),
  deletion: v.nullable(sessionDeletionStateSchema),
  outstandingRequests: orchestrationOutstandingRequestsSchema,
  actionableProposedPlan: v.nullable(orchestrationProposedPlanSchema),
  pendingRewind: v.nullable(
    v.object({
      commandId: commandIdSchema,
      restoreFiles: v.boolean(),
    }),
  ),
  latestRewindOutcome: v.nullable(orchestrationRewindOutcomeSchema),
})

export const orchestrationSessionHeadDetailSnapshotSchema = v.object({
  snapshotSequence: nonNegativeIntegerSchema,
  historyGeneration: nonNegativeIntegerSchema,
  head: orchestrationSessionHeadSchema,
  page: orchestrationSessionTimelinePageSchema,
})

export const orchestrationSessionHistoryPageInputSchema = v.object({
  sessionId: sessionIdSchema,
  historyGeneration: nonNegativeIntegerSchema,
  before: v.nullish(orchestrationTimelineCursorSchema, null),
  limit: v.optional(
    v.pipe(
      nonNegativeIntegerSchema,
      v.minValue(1),
      v.maxValue(ORCHESTRATION_SESSION_DETAIL_MAX_PAGE_SIZE),
    ),
    ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  ),
})

export const orchestrationSessionHistoryPageResultSchema = v.variant('status', [
  v.object({
    status: v.literal('ok'),
    page: orchestrationSessionTimelinePageSchema,
  }),
  v.object({
    status: v.literal('history-changed'),
    sessionId: sessionIdSchema,
    snapshotSequence: nonNegativeIntegerSchema,
    historyGeneration: nonNegativeIntegerSchema,
  }),
])

export const orchestrationSessionCheckpointsInputSchema = v.object({
  sessionId: sessionIdSchema,
  beforeTurnCount: v.nullish(nonNegativeIntegerSchema, null),
  limit: v.optional(
    v.pipe(
      nonNegativeIntegerSchema,
      v.minValue(1),
      v.maxValue(ORCHESTRATION_SESSION_DETAIL_MAX_PAGE_SIZE),
    ),
    100,
  ),
})

export const orchestrationSessionCheckpointsResultSchema = v.object({
  sessionId: sessionIdSchema,
  snapshotSequence: nonNegativeIntegerSchema,
  historyGeneration: nonNegativeIntegerSchema,
  checkpoints: v.array(orchestrationCheckpointSummarySchema),
  hasEarlier: v.boolean(),
  nextBeforeTurnCount: v.nullable(nonNegativeIntegerSchema),
})

export const orchestrationRewindOutcomeInputSchema = v.object({
  sessionId: sessionIdSchema,
  commandId: commandIdSchema,
})

export const orchestrationRewindOutcomeResultSchema = v.object({
  snapshotSequence: nonNegativeIntegerSchema,
  outcome: v.nullable(orchestrationRewindOutcomeSchema),
})

export const orchestrationShellSnapshotSchema = v.object({
  snapshotSequence: nonNegativeIntegerSchema,
  projects: v.array(orchestrationProjectShellSchema),
  worktrees: v.array(orchestrationWorktreeShellSchema),
  sessions: v.array(orchestrationSessionShellSchema),
  updatedAt: isoDateTimeSchema,
})

/**
 * Keyset boundary for one backwards walk: the oldest row the caller already
 * holds, as `(createdAt, id)`.
 *
 * Deliberately derived from row content instead of an opaque server-minted
 * token. The caller can always rebuild the boundary from what it is currently
 * holding, so trimming a client cache, a reconnect that replaces the window, or
 * a revert that rewrites projection rows can never strand history behind a
 * stale cursor — which is the only way "capped" stops meaning "unreachable".
 */
export const orchestrationSessionDetailAnchorSchema = v.object({
  id: trimmedNonEmptyStringSchema,
  createdAt: isoDateTimeSchema,
})

/**
 * `null` on a boundary means "hold nothing of this kind yet", which reads the
 * newest rows — the same slice the detail snapshot's window carries.
 */
export const orchestrationSessionDetailPageInputSchema = v.object({
  sessionId: sessionIdSchema,
  beforeMessage: v.nullish(orchestrationSessionDetailAnchorSchema, null),
  beforeActivity: v.nullish(orchestrationSessionDetailAnchorSchema, null),
  limit: v.optional(
    v.pipe(
      nonNegativeIntegerSchema,
      v.minValue(1),
      v.maxValue(ORCHESTRATION_SESSION_DETAIL_MAX_PAGE_SIZE),
    ),
    ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  ),
})

/**
 * The whole session for an export, oldest first and never windowed. Read only on
 * request: its size grows with the session.
 */
export const orchestrationSessionTranscriptSchema = v.object({
  session: orchestrationSessionSchema,
  proposedPlans: v.array(orchestrationProposedPlanSchema),
})

/** Rows are oldest-first, so a caller prepends the page as it arrives. */
export const orchestrationSessionDetailPageSchema = v.object({
  sessionId: sessionIdSchema,
  snapshotSequence: nonNegativeIntegerSchema,
  messages: v.array(orchestrationMessageSchema),
  activities: v.array(orchestrationSessionActivitySchema),
  /** False only once both walks have reached the start of the session. */
  hasEarlier: v.boolean(),
})

/**
 * Plans and checkpoints ride on the snapshot rather than on the session: they
 * are history, and the engine's in-memory session deliberately keeps only the
 * live tail. A cold reload gets them here; live updates arrive as events.
 *
 * `session.messages` and `session.activities` are the newest
 * `ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE` rows, not the whole session.
 */
export const orchestrationSessionDetailSnapshotSchema = v.object({
  snapshotSequence: nonNegativeIntegerSchema,
  session: orchestrationSessionSchema,
  proposedPlans: v.array(orchestrationProposedPlanSchema),
  checkpoints: v.array(orchestrationCheckpointSummarySchema),
})

export const orchestrationShellStreamItemSchema = v.variant('kind', [
  v.object({
    kind: v.literal('snapshot'),
    snapshot: orchestrationShellSnapshotSchema,
  }),
  v.object({
    kind: v.literal('project-upserted'),
    sequence: nonNegativeIntegerSchema,
    project: orchestrationProjectShellSchema,
  }),
  v.object({
    kind: v.literal('project-removed'),
    sequence: nonNegativeIntegerSchema,
    projectId: projectIdSchema,
  }),
  v.object({
    kind: v.literal('worktree-upserted'),
    sequence: nonNegativeIntegerSchema,
    worktree: orchestrationWorktreeShellSchema,
  }),
  v.object({
    kind: v.literal('worktree-removed'),
    sequence: nonNegativeIntegerSchema,
    worktreeId: worktreeIdSchema,
  }),
  v.object({
    kind: v.literal('session-upserted'),
    sequence: nonNegativeIntegerSchema,
    session: orchestrationSessionShellSchema,
  }),
  v.object({
    kind: v.literal('session-removed'),
    sequence: nonNegativeIntegerSchema,
    sessionId: sessionIdSchema,
  }),
])

export const orchestrationSessionStreamItemSchema = v.variant('kind', [
  v.object({
    kind: v.literal('snapshot'),
    snapshot: orchestrationSessionDetailSnapshotSchema,
  }),
  v.object({
    kind: v.literal('event'),
    event: orchestrationEventSchema,
  }),
])

export const orchestrationReplayEventsInputSchema = v.object({
  afterSequence: nonNegativeIntegerSchema,
  aggregateKind: v.optional(orchestrationAggregateKindSchema),
  aggregateId: v.optional(v.union([projectIdSchema, worktreeIdSchema, sessionIdSchema])),
  sessionId: v.optional(sessionIdSchema),
})

export const orchestrationReplayEventsResultSchema = v.object({
  events: v.array(orchestrationEventSchema),
})

export const orchestrationCheckpointHunksInputSchema = v.object({
  sessionId: sessionIdSchema,
  /** The turn whose changes are listed: the diff from turn - 1 to turn, whitespace included. */
  turnCount: v.pipe(nonNegativeIntegerSchema, v.minValue(1)),
})
export type OrchestrationCheckpointHunksInput = v.InferOutput<
  typeof orchestrationCheckpointHunksInputSchema
>

/**
 * Where one change of a turn stands in the worktree now: still `applied`, `reverted` (the
 * old text is back), or `changed` since, so it can be neither undone nor reapplied alone.
 */
export type OrchestrationCheckpointHunkState = 'applied' | 'changed' | 'reverted'

export type OrchestrationCheckpointHunk = {
  readonly hunkId: string
  readonly path: string
  readonly state: OrchestrationCheckpointHunkState
}

export const orchestrationRevertCheckpointHunkInputSchema = v.object({
  sessionId: sessionIdSchema,
  turnCount: v.pipe(nonNegativeIntegerSchema, v.minValue(1)),
  path: v.pipe(v.string(), v.minLength(1)),
  /** One change; null takes back every change the turn made to the file. */
  hunkId: v.nullable(v.pipe(v.string(), v.minLength(1))),
  /** Put an undone change back instead of undoing it. */
  reapply: v.optional(v.boolean()),
})
export type OrchestrationRevertCheckpointHunkInput = v.InferOutput<
  typeof orchestrationRevertCheckpointHunkInputSchema
>

export const orchestrationGetTurnDiffInputSchema = v.object({
  sessionId: sessionIdSchema,
  fromTurnCount: nonNegativeIntegerSchema,
  toTurnCount: nonNegativeIntegerSchema,
  /**
   * Display diffs ignore whitespace-only hunks (they are noise to a reader);
   * stat counting does not (they are real changes). Absent means git's default:
   * whitespace counts.
   */
  ignoreWhitespace: v.optional(v.boolean()),
})

export const orchestrationGetFullSessionDiffInputSchema = v.object({
  sessionId: sessionIdSchema,
  toTurnCount: nonNegativeIntegerSchema,
  ignoreWhitespace: v.optional(v.boolean()),
})

export const orchestrationCommandReceiptStatusSchema = v.picklist(['accepted', 'rejected'])

export const projectRegistrationResultSchema = v.object({
  projectId: projectIdSchema,
  worktreeId: worktreeIdSchema,
  disposition: v.picklist([
    'created-project',
    'registered-worktree',
    'existing-worktree',
    'revived-project',
  ]),
})

export const orchestrationCommandResultSchema = v.union([
  projectRegistrationResultSchema,
  sessionLifecycleResultSchema,
])
export type OrchestrationCommandResult = v.InferOutput<typeof orchestrationCommandResultSchema>

const commandReceiptEntries = {
  commandId: commandIdSchema,
  commandType: trimmedNonEmptyStringSchema,
  aggregateKind: orchestrationAggregateKindSchema,
  aggregateId: v.union([projectIdSchema, worktreeIdSchema, sessionIdSchema]),
  acceptedAt: isoDateTimeSchema,
  intentFingerprint: trimmedNonEmptyStringSchema,
} as const

export const orchestrationCommandReceiptSchema = v.pipe(
  v.variant('status', [
    v.object({
      ...commandReceiptEntries,
      status: v.literal('accepted'),
      resultSequence: nonNegativeIntegerSchema,
      result: v.nullable(orchestrationCommandResultSchema),
      error: v.null(),
    }),
    v.object({
      ...commandReceiptEntries,
      status: v.literal('rejected'),
      resultSequence: v.null(),
      result: v.null(),
      error: trimmedNonEmptyStringSchema,
    }),
  ]),
  v.check((receipt) => {
    if (receipt.status === 'rejected') return true
    const isRegistration =
      receipt.commandType === 'project.create' || receipt.commandType === 'project.revive'
    if (isRegistration) return receipt.result !== null && 'projectId' in receipt.result
    // Historical accepted receipts predate lifecycle results; new writes enforce them at insertion.
    if (isSessionLifecycleCommand(receipt.commandType))
      return receipt.result === null || 'kind' in receipt.result
    return receipt.result === null
  }, 'Accepted commands require the result declared for their kind'),
)

export type OrchestrationPendingApprovalKind = v.InferOutput<
  typeof orchestrationPendingApprovalKindSchema
>
export type OrchestrationPendingApproval = v.InferOutput<typeof orchestrationPendingApprovalSchema>
export type OrchestrationPendingUserInput = v.InferOutput<
  typeof orchestrationPendingUserInputSchema
>
export type OrchestrationOutstandingRequests = v.InferOutput<
  typeof orchestrationOutstandingRequestsSchema
>
export type OrchestrationRewindOutcome = v.InferOutput<typeof orchestrationRewindOutcomeSchema>
export type OrchestrationTimelineRowKind = v.InferOutput<typeof orchestrationTimelineRowKindSchema>
export type OrchestrationTimelineCursor = v.InferOutput<typeof orchestrationTimelineCursorSchema>
export type OrchestrationTimelineRow = v.InferOutput<typeof orchestrationTimelineRowSchema>
export type OrchestrationSessionTimelinePage = v.InferOutput<
  typeof orchestrationSessionTimelinePageSchema
>
export type OrchestrationSessionHead = v.InferOutput<typeof orchestrationSessionHeadSchema>
export type OrchestrationSessionHeadDetailSnapshot = v.InferOutput<
  typeof orchestrationSessionHeadDetailSnapshotSchema
>
export type OrchestrationSessionHistoryPageInput = v.InferInput<
  typeof orchestrationSessionHistoryPageInputSchema
>
export type OrchestrationSessionHistoryPageResult = v.InferOutput<
  typeof orchestrationSessionHistoryPageResultSchema
>
export type OrchestrationSessionCheckpointsInput = v.InferInput<
  typeof orchestrationSessionCheckpointsInputSchema
>
export type OrchestrationSessionCheckpointsResult = v.InferOutput<
  typeof orchestrationSessionCheckpointsResultSchema
>
export type OrchestrationRewindOutcomeInput = v.InferInput<
  typeof orchestrationRewindOutcomeInputSchema
>
export type OrchestrationRewindOutcomeResult = v.InferOutput<
  typeof orchestrationRewindOutcomeResultSchema
>
export type OrchestrationSessionDetailAnchor = v.InferOutput<
  typeof orchestrationSessionDetailAnchorSchema
>
/** Input side: boundaries and `limit` are the caller's to omit. */
export type OrchestrationSessionDetailPageInput = v.InferInput<
  typeof orchestrationSessionDetailPageInputSchema
>
export type OrchestrationSessionDetailPage = v.InferOutput<
  typeof orchestrationSessionDetailPageSchema
>
export type OrchestrationSessionTranscript = v.InferOutput<
  typeof orchestrationSessionTranscriptSchema
>
export type OrchestrationProjectShell = v.InferOutput<typeof orchestrationProjectShellSchema>
export type OrchestrationWorktreeShell = v.InferOutput<typeof orchestrationWorktreeShellSchema>
export type ProjectRegistrationResult = v.InferOutput<typeof projectRegistrationResultSchema>
export type OrchestrationSessionPlanProgress = v.InferOutput<
  typeof orchestrationSessionPlanProgressSchema
>
export type OrchestrationSessionShell = v.InferOutput<typeof orchestrationSessionShellSchema>
export type OrchestrationShellSnapshot = v.InferOutput<typeof orchestrationShellSnapshotSchema>
export type OrchestrationSessionDetailSnapshot = v.InferOutput<
  typeof orchestrationSessionDetailSnapshotSchema
>
export type OrchestrationShellStreamItem = v.InferOutput<typeof orchestrationShellStreamItemSchema>
export type OrchestrationSessionStreamItem = v.InferOutput<
  typeof orchestrationSessionStreamItemSchema
>
export type OrchestrationReplayEventsInput = v.InferOutput<
  typeof orchestrationReplayEventsInputSchema
>
export type OrchestrationReplayEventsResult = v.InferOutput<
  typeof orchestrationReplayEventsResultSchema
>
export type OrchestrationGetTurnDiffInput = v.InferOutput<
  typeof orchestrationGetTurnDiffInputSchema
>
export type OrchestrationGetFullSessionDiffInput = v.InferOutput<
  typeof orchestrationGetFullSessionDiffInputSchema
>
export type OrchestrationCommandReceipt = v.InferOutput<typeof orchestrationCommandReceiptSchema>
