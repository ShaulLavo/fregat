import { eq } from 'drizzle-orm'
import type {
  CommandId,
  MessageId,
  OrchestrationEvent,
  OrchestrationMessageTextAppend,
  OrchestrationProjectShell,
  OrchestrationRewindOutcome,
  OrchestrationSessionDelta,
  OrchestrationSessionHead,
  OrchestrationSessionShell,
  OrchestrationShellDelta,
  OrchestrationTimelineRowDeletion,
  OrchestrationTimelineRowKind,
  OrchestrationWorktreeShell,
  ProjectId,
  SessionId,
  WorktreeId,
} from '@workspace/contracts'
import { projectionSessions } from '../../db/schema'
import type { OrchestrationDatabase } from '../event-store'
import { readRewindOutcome } from '../../db/rewind-outcomes'
import type { OrchestrationShellRowReader } from './shell-row-reader'
import { readTimelineRowsByIdentity } from './timeline-query'
import { referencingSessionIds, worktreesAffectedByEvent } from '../worktrees/worktree-projection'

type TimelineRowIdentity = {
  readonly kind: OrchestrationTimelineRowKind
  readonly rowId: string
}

export type SessionCommitChange = {
  historyReplaced: boolean
  historyGeneration: number | null
  headChanged: boolean
  readonly upsertedRows: Map<string, TimelineRowIdentity>
  readonly messageAppends: Map<MessageId, OrchestrationMessageTextAppend>
  readonly deletedRows: Map<string, TimelineRowIdentity>
  readonly rewindOutcomeCommandIds: Set<CommandId>
}

export type ProjectionCommitDelta = {
  sequence: number
  readonly dirtyProjects: Set<ProjectId>
  readonly dirtyWorktrees: Set<WorktreeId>
  readonly dirtyShellSessions: Set<SessionId>
  readonly sessionChanges: Map<SessionId, SessionCommitChange>
}

type ProjectedSessionRecord =
  | {
      readonly kind: 'replaced'
      readonly sessionId: SessionId
      readonly sequence: number
      readonly historyGeneration: number
    }
  | {
      readonly kind: 'removed'
      readonly sessionId: SessionId
      readonly sequence: number
    }
  | {
      readonly kind: 'delta'
      readonly delta: OrchestrationSessionDelta
    }

export type ProjectedCommitRecord = {
  readonly sequence: number
  readonly shellDelta: OrchestrationShellDelta | null
  readonly sessions: ReadonlyMap<SessionId, ProjectedSessionRecord>
}

export type CommitDeltaSessionHeadReader = (
  sessionId: string,
) => { readonly head: OrchestrationSessionHead; readonly historyGeneration: number } | null

export function createProjectionCommitDelta(): ProjectionCommitDelta {
  return {
    sequence: 0,
    dirtyProjects: new Set(),
    dirtyWorktrees: new Set(),
    dirtyShellSessions: new Set(),
    sessionChanges: new Map(),
  }
}

export function noteCommitSequence(delta: ProjectionCommitDelta, sequence: number) {
  if (sequence > delta.sequence) delta.sequence = sequence
}

export function markProjectDirty(delta: ProjectionCommitDelta, projectId: string) {
  delta.dirtyProjects.add(projectId as ProjectId)
}

export function markWorktreeDirty(delta: ProjectionCommitDelta, worktreeId: string) {
  delta.dirtyWorktrees.add(worktreeId as WorktreeId)
}

export function markSessionHeadDirty(delta: ProjectionCommitDelta, sessionId: string) {
  const change = ensureSessionChange(delta, sessionId)
  change.headChanged = true
  delta.dirtyShellSessions.add(sessionId as SessionId)
}

export function markSessionRowUpserted(
  delta: ProjectionCommitDelta,
  sessionId: string,
  kind: OrchestrationTimelineRowKind,
  rowId: string,
) {
  const change = ensureSessionChange(delta, sessionId)
  if (change.historyReplaced) return
  const key = `${kind}:${rowId}`
  change.deletedRows.delete(key)
  if (kind === 'message') change.messageAppends.delete(rowId as MessageId)
  change.upsertedRows.set(key, { kind, rowId })
}

export function markSessionMessageAppended(
  delta: ProjectionCommitDelta,
  sessionId: string,
  append: OrchestrationMessageTextAppend,
) {
  const change = ensureSessionChange(delta, sessionId)
  if (change.historyReplaced) return
  const key = `message:${append.messageId}`
  if (change.upsertedRows.has(key)) return
  change.deletedRows.delete(key)
  const existing = change.messageAppends.get(append.messageId)
  if (existing) {
    change.messageAppends.set(append.messageId, {
      messageId: append.messageId,
      delta: `${existing.delta}${append.delta}`,
      streaming: append.streaming,
      updatedAt: append.updatedAt,
      changeSequence: Math.max(existing.changeSequence, append.changeSequence),
    })
    return
  }
  change.messageAppends.set(append.messageId, append)
}

export function markSessionHistoryReplaced(
  delta: ProjectionCommitDelta,
  sessionId: string,
  historyGeneration: number,
) {
  const change = ensureSessionChange(delta, sessionId)
  change.historyReplaced = true
  change.historyGeneration = historyGeneration
  change.headChanged = true
  change.upsertedRows.clear()
  change.messageAppends.clear()
  change.deletedRows.clear()
  delta.dirtyShellSessions.add(sessionId as SessionId)
}

export function markRewindOutcomeDirty(
  delta: ProjectionCommitDelta,
  sessionId: string,
  commandId: string,
) {
  const change = ensureSessionChange(delta, sessionId)
  change.rewindOutcomeCommandIds.add(commandId as CommandId)
  change.headChanged = true
}

/**
 * Resolves the final committed projection rows once per dirty identity into a
 * compact hub record. History replacements carry only a tiny replacement marker
 * so imported messages never enter the hub ring or subscriber budgets.
 */
export function resolveCommitDelta(
  database: OrchestrationDatabase,
  rowReader: OrchestrationShellRowReader,
  readSessionHead: CommitDeltaSessionHeadReader,
  delta: ProjectionCommitDelta,
): ProjectedCommitRecord {
  rowReader.beginWindow()
  const shellDelta = buildShellDelta(rowReader, delta)
  const sessions = new Map<SessionId, ProjectedSessionRecord>()

  for (const [sessionId, change] of delta.sessionChanges) {
    if (change.historyReplaced) {
      sessions.set(sessionId, {
        kind: 'replaced',
        sessionId,
        sequence: delta.sequence,
        historyGeneration: change.historyGeneration ?? readHistoryGeneration(database, sessionId),
      })
      continue
    }

    const resolvedHead = change.headChanged ? readSessionHead(sessionId) : null
    if (resolvedHead && resolvedHead.head.deletedAt !== null) {
      sessions.set(sessionId, {
        kind: 'removed',
        sessionId,
        sequence: delta.sequence,
      })
      continue
    }

    const historyGeneration =
      resolvedHead?.historyGeneration ?? readHistoryGeneration(database, sessionId)
    const upsertedRows =
      change.upsertedRows.size > 0
        ? readTimelineRowsByIdentity(database, sessionId, change.upsertedRows.values())
        : []
    const messageAppends = Array.from(change.messageAppends.values())
    const deletedRows: OrchestrationTimelineRowDeletion[] = Array.from(change.deletedRows.values())
    const rewindOutcomes = resolveRewindOutcomes(
      database,
      sessionId,
      change.rewindOutcomeCommandIds,
    )

    if (
      !resolvedHead &&
      upsertedRows.length === 0 &&
      messageAppends.length === 0 &&
      deletedRows.length === 0 &&
      rewindOutcomes.length === 0
    ) {
      continue
    }

    sessions.set(sessionId, {
      kind: 'delta',
      delta: {
        sessionId,
        sequence: delta.sequence,
        historyGeneration,
        ...(resolvedHead ? { head: resolvedHead.head } : {}),
        upsertedRows,
        ...(messageAppends.length > 0 ? { messageAppends } : {}),
        deletedRows,
        rewindOutcomes,
      },
    })
  }

  return { sequence: delta.sequence, shellDelta, sessions }
}

/**
 * Derives a commit delta from an already-committed event batch (used by
 * reconciliation catch-up and direct hub-publish test helpers).
 */
export function commitDeltaFromEvents(
  database: OrchestrationDatabase | undefined,
  events: readonly OrchestrationEvent[],
): ProjectionCommitDelta {
  const delta = createProjectionCommitDelta()
  for (const event of events) {
    noteCommitSequence(delta, event.sequence)
    if (database) markDatabaseAffectedIdentities(database, delta, event)
    recordEventDirtyIdentities(delta, event)
  }
  return delta
}

function markDatabaseAffectedIdentities(
  database: OrchestrationDatabase,
  delta: ProjectionCommitDelta,
  event: OrchestrationEvent,
) {
  for (const worktreeId of worktreesAffectedByEvent(database, event)) {
    markWorktreeDirty(delta, worktreeId)
  }
  if (event.aggregateKind !== 'worktree') return
  for (const sessionId of referencingSessionIds(database, event.aggregateId)) {
    markSessionHeadDirty(delta, sessionId)
  }
}

function recordEventDirtyIdentities(delta: ProjectionCommitDelta, event: OrchestrationEvent) {
  if (event.aggregateKind === 'project') {
    markProjectDirty(delta, event.aggregateId)
    return
  }
  if (event.aggregateKind === 'worktree') {
    markWorktreeDirty(delta, event.aggregateId)
    return
  }
  if (event.aggregateKind !== 'session') return

  const sessionId = event.aggregateId
  markSessionHeadDirty(delta, sessionId)
  switch (event.type) {
    case 'session.history-imported':
    case 'session.reverted':
      markSessionHistoryReplaced(delta, sessionId, event.sequence)
      if (event.type === 'session.reverted' && event.correlationId) {
        markRewindOutcomeDirty(delta, sessionId, event.correlationId)
      }
      return
    case 'session.message-sent':
      markSessionRowUpserted(delta, sessionId, 'message', event.payload.messageId)
      if (event.payload.turnId) {
        markSessionRowUpserted(delta, sessionId, 'turn', event.payload.turnId)
      }
      return
    case 'session.activity-appended': {
      markSessionRowUpserted(delta, sessionId, 'activity', event.payload.activity.id)
      if (event.payload.activity.turnId) {
        markSessionRowUpserted(delta, sessionId, 'turn', event.payload.activity.turnId)
      }
      const failedCommandId = failedRewindCommandId(event.payload.activity)
      if (failedCommandId) markRewindOutcomeDirty(delta, sessionId, failedCommandId)
      return
    }
    case 'session.turn-start-requested':
      markSessionRowUpserted(delta, sessionId, 'turn', event.payload.turnId)
      markSessionRowUpserted(delta, sessionId, 'message', event.payload.messageId)
      return
    case 'session.turn-provider-started':
    case 'session.provider-start-claimed':
    case 'session.provider-start-adopted':
    case 'session.provider-start-settled':
    case 'session.worktree-released':
      markSessionRowUpserted(delta, sessionId, 'turn', event.payload.turnId)
      return
    case 'session.worktree-blocked':
    case 'session.turn-interrupt-requested':
    case 'session.runtime-recovered':
      if (event.payload.turnId) {
        markSessionRowUpserted(delta, sessionId, 'turn', event.payload.turnId)
      }
      return
    case 'session.proposed-plan-upserted':
      markSessionRowUpserted(delta, sessionId, 'proposed-plan', event.payload.proposedPlan.id)
      return
    case 'session.proposed-plan-implemented':
      markSessionRowUpserted(delta, sessionId, 'proposed-plan', event.payload.planId)
      return
    case 'session.turn-diff-completed':
      markSessionRowUpserted(delta, sessionId, 'checkpoint', event.payload.turnId)
      markSessionRowUpserted(delta, sessionId, 'turn', event.payload.turnId)
      return
    case 'session.checkpoint-revert-requested':
      if (event.commandId) markRewindOutcomeDirty(delta, sessionId, event.commandId)
      return
    default:
      return
  }
}

function failedRewindCommandId(activity: { readonly kind: string; readonly payload: unknown }) {
  if (activity.kind !== 'checkpoint.revert.failed') return null
  const payload = activity.payload
  if (!payload || typeof payload !== 'object' || !('commandId' in payload)) return null
  return typeof payload.commandId === 'string' ? payload.commandId : null
}

function buildShellDelta(
  rowReader: OrchestrationShellRowReader,
  delta: ProjectionCommitDelta,
): OrchestrationShellDelta | null {
  const upsertedProjects: OrchestrationProjectShell[] = []
  const removedProjectIds: ProjectId[] = []
  const upsertedWorktrees: OrchestrationWorktreeShell[] = []
  const removedWorktreeIds: WorktreeId[] = []
  const upsertedSessions: OrchestrationSessionShell[] = []
  const removedSessionIds: SessionId[] = []

  for (const projectId of delta.dirtyProjects) {
    const project = rowReader.projectShell(projectId)
    if (project) upsertedProjects.push(project)
    else removedProjectIds.push(projectId)
  }
  for (const worktreeId of delta.dirtyWorktrees) {
    const worktree = rowReader.worktreeShell(worktreeId)
    if (worktree) upsertedWorktrees.push(worktree)
    else removedWorktreeIds.push(worktreeId)
  }
  for (const sessionId of delta.dirtyShellSessions) {
    const session = rowReader.sessionShell(sessionId)
    if (session) upsertedSessions.push(session)
    else removedSessionIds.push(sessionId)
  }

  const hasChanges =
    upsertedProjects.length > 0 ||
    removedProjectIds.length > 0 ||
    upsertedWorktrees.length > 0 ||
    removedWorktreeIds.length > 0 ||
    upsertedSessions.length > 0 ||
    removedSessionIds.length > 0

  if (!hasChanges) return null
  return {
    sequence: delta.sequence,
    upsertedProjects,
    removedProjectIds,
    upsertedWorktrees,
    removedWorktreeIds,
    upsertedSessions,
    removedSessionIds,
  }
}

function resolveRewindOutcomes(
  database: OrchestrationDatabase,
  sessionId: string,
  commandIds: ReadonlySet<CommandId>,
): OrchestrationRewindOutcome[] {
  const outcomes: OrchestrationRewindOutcome[] = []
  for (const commandId of commandIds) {
    const outcome = readRewindOutcome(database, sessionId, commandId)
    if (outcome) outcomes.push(outcome)
  }
  return outcomes
}

function readHistoryGeneration(database: OrchestrationDatabase, sessionId: string) {
  return (
    database
      .select({ historyGeneration: projectionSessions.historyGeneration })
      .from(projectionSessions)
      .where(eq(projectionSessions.sessionId, sessionId))
      .get()?.historyGeneration ?? 0
  )
}

function ensureSessionChange(delta: ProjectionCommitDelta, sessionId: string): SessionCommitChange {
  const id = sessionId as SessionId
  const existing = delta.sessionChanges.get(id)
  if (existing) return existing
  const created: SessionCommitChange = {
    historyReplaced: false,
    historyGeneration: null,
    headChanged: false,
    upsertedRows: new Map(),
    messageAppends: new Map(),
    deletedRows: new Map(),
    rewindOutcomeCommandIds: new Set(),
  }
  delta.sessionChanges.set(id, created)
  return created
}
