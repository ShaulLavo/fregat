import {
  createEmptyActiveRequests,
  lookupApprovalRequestState,
  readActiveSessionRequests,
  readActiveSessionRequestsForAllSessions,
  readOutstandingRequests,
  REQUEST_TRANSITION_ACTIVITY_KINDS,
} from './requests/request-projection'
import { terminalLeaseSchema } from '@workspace/contracts'
import { worktreesAffectedByEvent, referencingSessionIds } from './worktrees/worktree-projection'
import { and, asc, desc, eq, inArray, isNull, lt, or, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import * as v from 'valibot'
import {
  ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  orchestrationRewindOutcomeInputSchema,
  orchestrationRewindOutcomeResultSchema,
  orchestrationSessionCheckpointsInputSchema,
  orchestrationSessionCheckpointsResultSchema,
  orchestrationSessionDetailPageInputSchema,
  orchestrationSessionDetailPageSchema,
  orchestrationSessionHeadDetailSnapshotSchema,
  orchestrationSessionHistoryPageInputSchema,
  orchestrationSessionHistoryPageResultSchema,
  orchestrationSessionTranscriptSchema,
  type OrchestrationRewindOutcomeInput,
  type OrchestrationRewindOutcomeResult,
  type OrchestrationSessionCheckpointsInput,
  type OrchestrationSessionCheckpointsResult,
  type OrchestrationSessionDetailAnchor,
  type OrchestrationSessionDetailPage,
  type OrchestrationSessionDetailPageInput,
  type OrchestrationSessionHeadDetailSnapshot,
  type OrchestrationSessionHistoryPageInput,
  type OrchestrationSessionHistoryPageResult,
  type OrchestrationSessionTranscript,
} from '@workspace/contracts'
import { orchestrationErrors } from '../observability'
import {
  orchestrationShellSnapshotSchema,
  orchestrationSessionDetailSnapshotSchema,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationSessionDetailSnapshot,
} from '@workspace/contracts'
import { getDefaultPlatformDatabase } from '../db/client'
import {
  projectionProjects,
  projectionWorktrees,
  projectionTerminalLeases,
  projectionTurns,
  projectionState,
  projectionSessionActivities,
  projectionSessionCheckpoints,
  projectionSessionMessages,
  projectionSessionProposedPlans,
  projectionSessionRuntime,
  projectionSessions,
  type ProjectionSessionCheckpointRow,
  type ProjectionSessionRuntimeRow,
} from '../db/schema'
import type { OrchestrationDatabase } from './event-store'
import {
  appendBounded,
  boundCheckpoints,
  createEmptyReadModel,
  MAX_SESSION_ACTIVITIES,
  MAX_SESSION_MESSAGES,
  type OrchestrationProjectedCheckpoint,
  type OrchestrationProjectedSession,
  type OrchestrationReadModel,
} from './read-model'
import { ORCHESTRATION_PROJECTOR_NAME } from './projection-pipeline'
import { readLatestRewindOutcome, readRewindOutcome } from './rewind-outcomes'
import { readSessionCheckpointsPage, readTimelinePage } from './timeline-query'
import {
  projectFromRow,
  projectShellFromRow,
  projectedWorktreeFromRow,
  worktreeShellFromRow,
  sessionFromRow,
  sessionShellFromRow,
  messageFromRow,
  activityFromRow,
  checkpointFromRow,
  proposedPlanFromRow,
  deletionFromRow,
} from './utils/projection-rows'

export class OrchestrationSnapshotQuery {
  private readonly database: OrchestrationDatabase
  readonly backgroundLiveness: (sessionId: string) => 'working' | 'monitoring' | null
  readonly sleepingUntil: (sessionId: string) => string | null

  constructor(
    database: OrchestrationDatabase = getDefaultPlatformDatabase(),
    backgroundLiveness: (sessionId: string) => 'working' | 'monitoring' | null = () => null,
    sleepingUntil: (sessionId: string) => string | null = () => null,
  ) {
    this.database = database
    this.backgroundLiveness = backgroundLiveness
    this.sleepingUntil = sleepingUntil
  }

  latestProposedPlan(sessionId: string) {
    return (
      this.database
        .select()
        .from(projectionSessionProposedPlans)
        .where(eq(projectionSessionProposedPlans.sessionId, sessionId))
        .orderBy(
          desc(projectionSessionProposedPlans.updatedAt),
          desc(projectionSessionProposedPlans.planId),
        )
        .limit(1)
        .get() ?? null
    )
  }

  lookupApprovalRequestState(sessionId: string, requestId: string) {
    return lookupApprovalRequestState(this.database, sessionId, requestId)
  }

  outstandingRequests(
    sessionId: string,
    latestTurn: OrchestrationProjectedSession['latestTurn'] = null,
  ) {
    return readOutstandingRequests(this.database, sessionId, latestTurn)
  }

  /**
   * Hydrates the engine's in-memory model, so it takes only the tail of each
   * session: the decider and the provider reactor ask about the live turn, and
   * loading every message of every session at boot is how a server runs out of
   * memory. Full history stays one `sessionDetailSnapshot` away.
   */
  fullReadModel(sequence = this.currentSequence()): OrchestrationReadModel {
    const model = createEmptyReadModel(sequence)

    for (const row of this.database.select().from(projectionTerminalLeases).all())
      model.terminalLeases.set(row.terminalLeaseId, v.parse(terminalLeaseSchema, row))
    for (const row of this.database.select().from(projectionProjects).all()) {
      model.projects.set(row.projectId, projectFromRow(row))
    }
    for (const row of this.database.select().from(projectionWorktrees).all()) {
      model.worktrees.set(row.worktreeId, projectedWorktreeFromRow(row))
    }
    const activeRequestsBySession = readActiveSessionRequestsForAllSessions(this.database)
    const runtimeBySession = this.allSessionRuntimes()
    for (const row of this.database.select().from(projectionSessions).all()) {
      const activeRequests =
        activeRequestsBySession.get(row.sessionId) ?? createEmptyActiveRequests()
      const session = sessionFromRow(
        row,
        this.recentSessionMessages(row.sessionId),
        this.recentSessionActivities(row.sessionId),
        runtimeBySession.get(row.sessionId),
      )
      model.sessions.set(row.sessionId, {
        ...session,
        lifecycleRevision: row.lifecycleRevision,
        latestFailureSequence: row.latestFailureSequence,
        latestInterruptionSequence: row.latestInterruptionSequence,
        runtimeSequence: row.runtimeSequence,
        checkpointByTurnId: boundCheckpoints(this.sessionCheckpointIndex(row.sessionId)),
        hasActionableProposedPlan: row.hasActionableProposedPlan,
        latestUserMessageAt: row.latestUserMessageAt,
        pendingRewindCommandId: row.pendingRewindCommandId,
        pendingRewindRestoreFiles: row.pendingRewindRestoreFiles,
        activeApprovals: activeRequests.activeApprovals,
        activeUserInputs: activeRequests.activeUserInputs,
        pendingApprovalCount: row.pendingApprovalCount,
        pendingUserInputCount: row.pendingUserInputCount,
        pendingMessageQuestionCount: row.pendingMessageQuestionCount,
      })
    }

    return model
  }

  /**
   * Refreshes the engine's in-memory model from the rows the committed batch
   * just wrote. This folds nothing: `projection-pipeline.ts` has already applied
   * `events` inside the command transaction, so the model is a *cache* of that
   * projection and every projection rule lives in exactly one place.
   *
   * Cost is the batch, never the session. A session's scalars and session are two
   * point reads; a message or activity event re-reads only the single row it
   * wrote and splices it into the array the model already holds.
   * `tests/read-model-bounds.test.ts` pins that as object identity — a refresh
   * that rebuilt the retained rows would fail it and would put dispatch cost
   * back on a curve with session length, which is the regression that killed the
   * old per-event clone.
   */
  refreshReadModel(model: OrchestrationReadModel, events: OrchestrationEvent[]) {
    for (const projectId of touchedProjectIds(events)) {
      this.refreshProject(model, projectId)
    }
    const worktreeIds = new Set(
      events.flatMap((event) => worktreesAffectedByEvent(this.database, event)),
    )
    for (const worktreeId of worktreeIds) {
      const row = this.database
        .select()
        .from(projectionWorktrees)
        .where(eq(projectionWorktrees.worktreeId, worktreeId))
        .get()
      if (row) model.worktrees.set(row.worktreeId, projectedWorktreeFromRow(row))
    }
    for (const event of events) {
      if (event.type !== 'terminal.lease-updated') continue
      model.terminalLeases.set(event.payload.terminalLeaseId, event.payload)
    }
    // Scalars first: a `session.created` in this batch has to land in the map
    // before the message that shares the batch can splice into it. Order is
    // otherwise irrelevant — every row the batch wrote is already final.
    const sessionIds = new Set<string>(touchedSessionIds(events))
    for (const event of events) {
      if (event.aggregateKind !== 'worktree') continue
      for (const id of referencingSessionIds(this.database, event.aggregateId)) sessionIds.add(id)
    }
    for (const sessionId of sessionIds) {
      this.hydrateSession(model, sessionId, model.sessions.get(sessionId))
    }
    for (const event of events) {
      model.sequence = Math.max(model.sequence, event.sequence)
      this.refreshSessionStreams(model, event)
    }

    return model
  }

  shellSnapshot(): OrchestrationShellSnapshot {
    const projects = this.database
      .select()
      .from(projectionProjects)
      .where(isNull(projectionProjects.deletedAt))
      .orderBy(asc(projectionProjects.updatedAt))
      .all()
      .map(projectShellFromRow)
    const worktrees = this.database
      .select({ worktree: projectionWorktrees })
      .from(projectionWorktrees)
      .innerJoin(
        projectionProjects,
        eq(projectionProjects.projectId, projectionWorktrees.projectId),
      )
      .where(
        and(
          isNull(projectionProjects.deletedAt),
          or(
            isNull(projectionWorktrees.retiredAt),
            eq(projectionWorktrees.lifecycleState, 'removed'),
          ),
        ),
      )
      .orderBy(asc(projectionWorktrees.createdAt))
      .all()
      .map(({ worktree }) => worktreeShellFromRow(worktree))
    const runtimeBySession = this.allSessionRuntimes()
    const sessions = this.database
      .select()
      .from(projectionSessions)
      .where(isNull(projectionSessions.deletedAt))
      .orderBy(asc(projectionSessions.createdAt))
      .all()
      .map((session) => ({
        ...sessionShellFromRow(session, runtimeBySession.get(session.sessionId)),
        backgroundLiveness: this.backgroundLiveness(session.sessionId),
        sleepingUntil: this.sleepingUntil(session.sessionId),
      }))

    return v.parse(orchestrationShellSnapshotSchema, {
      projects,
      worktrees,
      snapshotSequence: this.currentSequence(),
      sessions,
      updatedAt: latestShellSnapshotUpdatedAt(projects, worktrees, sessions),
    })
  }

  /**
   * The newest window of the session, never the whole session: opening a 5,000
   * message session has to cost the same as opening a 5 message one. Older rows
   * are reached with `sessionDetailPage`, walking backwards from the oldest row
   * the caller holds — nothing here is trimmed out of reach.
   */
  sessionDetailSnapshot(sessionId: string): OrchestrationSessionDetailSnapshot {
    const row = this.database
      .select()
      .from(projectionSessions)
      .where(eq(projectionSessions.sessionId, sessionId))
      .get()
    if (!row) throw orchestrationErrors.SESSION_NOT_FOUND({ sessionId })

    return v.parse(orchestrationSessionDetailSnapshotSchema, {
      checkpoints: this.sessionCheckpointRows(sessionId).map(checkpointFromRow),
      proposedPlans: this.sessionProposedPlans(sessionId).map(proposedPlanFromRow),
      snapshotSequence: this.currentSequence(),
      session: {
        ...sessionFromRow(
          row,
          this.messagesBefore(sessionId, null, ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE).rows,
          this.activitiesBefore(sessionId, null, ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE).rows,
          this.sessionRuntime(sessionId),
        ),
        turns: Object.fromEntries(
          this.database
            .select()
            .from(projectionTurns)
            .where(eq(projectionTurns.sessionId, sessionId))
            .all()
            .map((turn) => [turn.turnId, turn]),
        ),
        pendingMessageQuestions: this.pendingMessageQuestionActivities(sessionId),
      },
    })
  }

  /**
   * One page of strictly older rows. Messages and activities are two streams
   * with their own boundaries, so each walks back independently and the page is
   * exhausted only once both have reached the start of the session.
   */
  sessionDetailPage(input: OrchestrationSessionDetailPageInput): OrchestrationSessionDetailPage {
    const query = v.parse(orchestrationSessionDetailPageInputSchema, input)
    const exists = this.database
      .select({ sessionId: projectionSessions.sessionId })
      .from(projectionSessions)
      .where(eq(projectionSessions.sessionId, query.sessionId))
      .get()
    if (!exists) throw orchestrationErrors.SESSION_NOT_FOUND({ sessionId: query.sessionId })

    const messages = this.messagesBefore(query.sessionId, query.beforeMessage, query.limit)
    const activities = this.activitiesBefore(query.sessionId, query.beforeActivity, query.limit)

    return v.parse(orchestrationSessionDetailPageSchema, {
      activities: activities.rows.map(activityFromRow),
      hasEarlier: messages.hasEarlier || activities.hasEarlier,
      messages: messages.rows.map(messageFromRow),
      snapshotSequence: this.currentSequence(),
      sessionId: query.sessionId,
    })
  }

  /**
   * Bounded live head plus the newest keyset timeline page, read in one
   * SQLite snapshot transaction so sequence, generation, head, and rows agree.
   */
  sessionHeadDetailSnapshot(sessionId: string): OrchestrationSessionHeadDetailSnapshot {
    const result = this.database.transaction(() => {
      const row = this.database
        .select()
        .from(projectionSessions)
        .where(eq(projectionSessions.sessionId, sessionId))
        .get()
      if (!row) throw orchestrationErrors.SESSION_NOT_FOUND({ sessionId })

      const snapshotSequence = this.currentSequence()
      const runtime = this.sessionRuntime(sessionId)
      const shell = {
        ...sessionShellFromRow(row, runtime),
        backgroundLiveness: this.backgroundLiveness(sessionId),
        sleepingUntil: this.sleepingUntil(sessionId),
      }
      const latestPlan = this.latestProposedPlan(sessionId)
      const actionableProposedPlan =
        latestPlan && latestPlan.implementedAt === null ? proposedPlanFromRow(latestPlan) : null
      const outstandingRequests = readOutstandingRequests(
        this.database,
        sessionId,
        shell.latestTurn,
      )
      const latestRewindOutcome = readLatestRewindOutcome(this.database, sessionId)
      const page = readTimelinePage(this.database, {
        sessionId: shell.id,
        snapshotSequence,
        historyGeneration: row.historyGeneration,
        before: null,
        limit: ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
      })

      return {
        snapshotSequence,
        historyGeneration: row.historyGeneration,
        head: {
          session: shell,
          deletedAt: row.deletedAt,
          deletion: deletionFromRow(row),
          outstandingRequests,
          actionableProposedPlan,
          pendingRewind: row.pendingRewindCommandId
            ? {
                commandId: row.pendingRewindCommandId,
                restoreFiles: row.pendingRewindRestoreFiles,
              }
            : null,
          latestRewindOutcome,
        },
        page,
      }
    })

    return v.parse(orchestrationSessionHeadDetailSnapshotSchema, result)
  }

  /**
   * One strictly-older keyset timeline page validated against the session's
   * exact `historyGeneration`. Returns `history-changed` after an import or
   * revert instead of splicing stale older rows into a rewritten session.
   */
  sessionHistoryPage(
    input: OrchestrationSessionHistoryPageInput,
  ): OrchestrationSessionHistoryPageResult {
    const query = v.parse(orchestrationSessionHistoryPageInputSchema, input)
    const result = this.database.transaction(() => {
      const historyGeneration = this.requireSessionHistoryGeneration(query.sessionId)
      const snapshotSequence = this.currentSequence()
      if (historyGeneration !== query.historyGeneration) {
        return {
          status: 'history-changed' as const,
          sessionId: query.sessionId,
          snapshotSequence,
          historyGeneration,
        }
      }

      const page = readTimelinePage(this.database, {
        sessionId: query.sessionId,
        snapshotSequence,
        historyGeneration,
        before: query.before,
        limit: query.limit,
      })
      return { status: 'ok' as const, page }
    })

    return v.parse(orchestrationSessionHistoryPageResultSchema, result)
  }

  sessionCheckpoints(
    input: OrchestrationSessionCheckpointsInput,
  ): OrchestrationSessionCheckpointsResult {
    const query = v.parse(orchestrationSessionCheckpointsInputSchema, input)
    const result = this.database.transaction(() => {
      const historyGeneration = this.requireSessionHistoryGeneration(query.sessionId)
      const page = readSessionCheckpointsPage(
        this.database,
        query.sessionId,
        query.beforeTurnCount,
        query.limit,
      )
      return {
        sessionId: query.sessionId,
        snapshotSequence: this.currentSequence(),
        historyGeneration,
        checkpoints: page.checkpoints,
        hasEarlier: page.hasEarlier,
        nextBeforeTurnCount: page.nextBeforeTurnCount,
      }
    })

    return v.parse(orchestrationSessionCheckpointsResultSchema, result)
  }

  private requireSessionHistoryGeneration(sessionId: string) {
    const row = this.database
      .select({ historyGeneration: projectionSessions.historyGeneration })
      .from(projectionSessions)
      .where(eq(projectionSessions.sessionId, sessionId))
      .get()
    if (!row) throw orchestrationErrors.SESSION_NOT_FOUND({ sessionId })
    return row.historyGeneration
  }

  rewindOutcome(input: OrchestrationRewindOutcomeInput): OrchestrationRewindOutcomeResult {
    const query = v.parse(orchestrationRewindOutcomeInputSchema, input)
    const result = this.database.transaction(() => ({
      snapshotSequence: this.currentSequence(),
      outcome: readRewindOutcome(this.database, query.sessionId, query.commandId),
    }))

    return v.parse(orchestrationRewindOutcomeResultSchema, result)
  }

  sessionTranscript(sessionId: string): OrchestrationSessionTranscript {
    const { row, messages, activities, plans, runtime } = this.database.transaction(() => {
      const row = this.database
        .select()
        .from(projectionSessions)
        .where(eq(projectionSessions.sessionId, sessionId))
        .get()
      if (!row) throw orchestrationErrors.SESSION_NOT_FOUND({ sessionId })

      const messages = this.database
        .select()
        .from(projectionSessionMessages)
        .where(eq(projectionSessionMessages.sessionId, sessionId))
        .orderBy(asc(projectionSessionMessages.createdAt), asc(projectionSessionMessages.messageId))
        .all()
      const activities = this.database
        .select()
        .from(projectionSessionActivities)
        .where(eq(projectionSessionActivities.sessionId, sessionId))
        .orderBy(
          asc(projectionSessionActivities.createdAt),
          asc(projectionSessionActivities.activityId),
        )
        .all()

      return {
        row,
        messages,
        activities,
        plans: this.sessionProposedPlans(sessionId),
        runtime: this.sessionRuntime(sessionId),
      }
    })
    return v.parse(orchestrationSessionTranscriptSchema, {
      proposedPlans: plans.map(proposedPlanFromRow),
      session: sessionFromRow(row, messages, activities, runtime),
    })
  }

  private messagesBefore(
    sessionId: string,
    before: OrchestrationSessionDetailAnchor | null,
    limit: number,
  ) {
    const rows = this.database
      .select()
      .from(projectionSessionMessages)
      .where(
        and(
          eq(projectionSessionMessages.sessionId, sessionId),
          olderThan(
            projectionSessionMessages.createdAt,
            projectionSessionMessages.messageId,
            before,
          ),
        ),
      )
      .orderBy(desc(projectionSessionMessages.createdAt), desc(projectionSessionMessages.messageId))
      .limit(limit + 1)
      .all()

    return takeBackwardsPage(rows, limit)
  }

  private activitiesBefore(
    sessionId: string,
    before: OrchestrationSessionDetailAnchor | null,
    limit: number,
  ) {
    const rows = this.database
      .select()
      .from(projectionSessionActivities)
      .where(
        and(
          eq(projectionSessionActivities.sessionId, sessionId),
          olderThan(
            projectionSessionActivities.createdAt,
            projectionSessionActivities.activityId,
            before,
          ),
        ),
      )
      .orderBy(
        desc(projectionSessionActivities.createdAt),
        desc(projectionSessionActivities.activityId),
      )
      .limit(limit + 1)
      .all()

    return takeBackwardsPage(rows, limit)
  }

  private recentSessionMessages(sessionId: string) {
    return this.messagesBefore(sessionId, null, MAX_SESSION_MESSAGES).rows
  }

  private recentSessionActivities(sessionId: string) {
    return this.activitiesBefore(sessionId, null, MAX_SESSION_ACTIVITIES).rows
  }

  private pendingMessageQuestionActivities(sessionId: string) {
    const active = readActiveSessionRequests(this.database, sessionId)
    const openingIds: string[] = []
    for (const request of active.activeUserInputs.values()) {
      if (request.dismissibleMessageQuestion && request.openingActivityId) {
        openingIds.push(request.openingActivityId)
      }
    }
    if (openingIds.length === 0) return []
    return this.database
      .select()
      .from(projectionSessionActivities)
      .where(inArray(projectionSessionActivities.activityId, openingIds))
      .orderBy(
        asc(projectionSessionActivities.createdAt),
        asc(projectionSessionActivities.activityId),
      )
      .all()
      .map(activityFromRow)
  }

  private allSessionRuntimes() {
    const map = new Map<string, ProjectionSessionRuntimeRow>()
    for (const row of this.database.select().from(projectionSessionRuntime).all()) {
      map.set(row.sessionId, row)
    }
    return map
  }

  private sessionRuntime(sessionId: string) {
    return this.database
      .select()
      .from(projectionSessionRuntime)
      .where(eq(projectionSessionRuntime.sessionId, sessionId))
      .get()
  }

  private sessionCheckpointRows(sessionId: string) {
    return this.database
      .select()
      .from(projectionSessionCheckpoints)
      .where(eq(projectionSessionCheckpoints.sessionId, sessionId))
      .orderBy(asc(projectionSessionCheckpoints.checkpointTurnCount))
      .all()
  }

  private recentSessionCheckpointRows(sessionId: string, limit: number) {
    return this.database
      .select()
      .from(projectionSessionCheckpoints)
      .where(eq(projectionSessionCheckpoints.sessionId, sessionId))
      .orderBy(desc(projectionSessionCheckpoints.checkpointTurnCount))
      .limit(limit)
      .all()
      .reverse()
  }

  private sessionProposedPlans(sessionId: string) {
    return this.database
      .select()
      .from(projectionSessionProposedPlans)
      .where(eq(projectionSessionProposedPlans.sessionId, sessionId))
      .orderBy(
        asc(projectionSessionProposedPlans.createdAt),
        asc(projectionSessionProposedPlans.planId),
      )
      .all()
  }

  private sessionCheckpointIndex(sessionId: string) {
    const entries = this.recentSessionCheckpointRows(sessionId, 500).map(
      (row) => [row.turnId, projectedCheckpointFromRow(row)] as const,
    )

    return Object.fromEntries(entries) as Record<string, OrchestrationProjectedCheckpoint>
  }

  private refreshProject(model: OrchestrationReadModel, projectId: string) {
    const row = this.database
      .select()
      .from(projectionProjects)
      .where(eq(projectionProjects.projectId, projectId))
      .get()
    if (!row) return

    model.projects.set(projectId, projectFromRow(row))
  }

  /**
   * `held` is the session the model already carries, or undefined to re-read its
   * streams from SQL as well. Passing it is what keeps a refresh O(1) in session
   * length: the retained messages, activities and checkpoints are rows this
   * model already read and nothing in this batch invalidated wholesale.
   */
  private hydrateSession(
    model: OrchestrationReadModel,
    sessionId: string,
    held: OrchestrationProjectedSession | undefined,
  ) {
    const row = this.database
      .select()
      .from(projectionSessions)
      .where(eq(projectionSessions.sessionId, sessionId))
      .get()
    if (!row) return

    const countersChanged =
      held !== undefined &&
      (held.pendingApprovalCount !== row.pendingApprovalCount ||
        held.pendingUserInputCount !== row.pendingUserInputCount ||
        held.pendingMessageQuestionCount !== row.pendingMessageQuestionCount)
    const activeRequests =
      held && !countersChanged
        ? { activeApprovals: held.activeApprovals, activeUserInputs: held.activeUserInputs }
        : readActiveSessionRequests(this.database, sessionId)

    const session = sessionFromRow(row, [], [], this.sessionRuntime(sessionId))
    model.sessions.set(sessionId, {
      ...session,
      lifecycleRevision: row.lifecycleRevision,
      latestFailureSequence: row.latestFailureSequence,
      latestInterruptionSequence: row.latestInterruptionSequence,
      runtimeSequence: row.runtimeSequence,
      activities: held?.activities ?? this.recentSessionActivities(sessionId).map(activityFromRow),
      checkpointByTurnId:
        held?.checkpointByTurnId ?? boundCheckpoints(this.sessionCheckpointIndex(sessionId)),
      hasActionableProposedPlan: row.hasActionableProposedPlan,
      latestUserMessageAt: row.latestUserMessageAt,
      messages: held?.messages ?? this.recentSessionMessages(sessionId).map(messageFromRow),
      pendingRewindCommandId: row.pendingRewindCommandId,
      pendingRewindRestoreFiles: row.pendingRewindRestoreFiles,
      activeApprovals: activeRequests.activeApprovals,
      activeUserInputs: activeRequests.activeUserInputs,
      pendingApprovalCount: row.pendingApprovalCount,
      pendingUserInputCount: row.pendingUserInputCount,
      pendingMessageQuestionCount: row.pendingMessageQuestionCount,
    })
  }

  private refreshSessionStreams(model: OrchestrationReadModel, event: OrchestrationEvent) {
    // A turn start stamps its model selection on the message that asked for it.
    if (event.type === 'session.message-sent' || event.type === 'session.turn-start-requested') {
      this.refreshMessage(model, event.payload.sessionId, event.payload.messageId)
      return
    }
    if (event.type === 'session.activity-appended') {
      this.refreshActivity(model, event.payload.sessionId, event.payload.activity.id)
      return
    }
    if (event.type === 'session.turn-diff-completed') {
      this.refreshCheckpoint(model, event.payload.sessionId, event.payload.turnId)
      return
    }
    // A revert prunes messages, activities, turns, checkpoints and plans at
    // once, so the held streams are the one thing a point read cannot repair.
    if (event.type !== 'session.reverted' && event.type !== 'session.history-imported') return

    this.hydrateSession(model, event.payload.sessionId, undefined)
  }

  private refreshMessage(model: OrchestrationReadModel, sessionId: string, messageId: string) {
    const session = model.sessions.get(sessionId)
    if (!session) return

    const row = this.database
      .select()
      .from(projectionSessionMessages)
      .where(eq(projectionSessionMessages.messageId, messageId))
      .get()
    if (!row) return

    upsertById(session.messages, messageFromRow(row), MAX_SESSION_MESSAGES)
  }

  private refreshActivity(model: OrchestrationReadModel, sessionId: string, activityId: string) {
    const session = model.sessions.get(sessionId)
    if (!session) return

    const row = this.database
      .select()
      .from(projectionSessionActivities)
      .where(eq(projectionSessionActivities.activityId, activityId))
      .get()
    if (!row) return

    const previousIndex = session.activities.findLastIndex((held) => held.id === activityId)
    const previousKind = previousIndex >= 0 ? session.activities[previousIndex]?.kind : undefined
    const activity = activityFromRow(row)
    upsertById(session.activities, activity, MAX_SESSION_ACTIVITIES)

    if (
      row.requestId !== null ||
      (previousKind !== undefined && REQUEST_TRANSITION_ACTIVITY_KINDS.includes(previousKind))
    ) {
      const activeRequests = readActiveSessionRequests(this.database, sessionId)
      session.activeApprovals = activeRequests.activeApprovals
      session.activeUserInputs = activeRequests.activeUserInputs
    }
  }

  /**
   * The row, not the event: a mid-turn placeholder that arrives after a real
   * capture is refused by the projection's upsert, so re-reading the row is how
   * that rule reaches the cache without being written down a second time.
   */
  private refreshCheckpoint(model: OrchestrationReadModel, sessionId: string, turnId: string) {
    const session = model.sessions.get(sessionId)
    if (!session) return

    const row = this.database
      .select()
      .from(projectionSessionCheckpoints)
      .where(
        and(
          eq(projectionSessionCheckpoints.sessionId, sessionId),
          eq(projectionSessionCheckpoints.turnId, turnId),
        ),
      )
      .get()
    if (!row) return

    model.sessions.set(sessionId, {
      ...session,
      checkpointByTurnId: boundCheckpoints({
        ...session.checkpointByTurnId,
        [turnId]: projectedCheckpointFromRow(row),
      }),
    })
  }

  private currentSequence() {
    return (
      this.database
        .select({ sequence: projectionState.lastAppliedSequence })
        .from(projectionState)
        .where(eq(projectionState.projector, ORCHESTRATION_PROJECTOR_NAME))
        .get()?.sequence ?? 0
    )
  }
}

/**
 * Strictly-older predicate under `(createdAt, id)` ordering. A `null` boundary
 * is "hold nothing yet", which reads the newest rows — the same slice the
 * detail snapshot's window carries.
 */
function olderThan(
  createdAtColumn: SQLiteColumn,
  idColumn: SQLiteColumn,
  before: OrchestrationSessionDetailAnchor | null,
): SQL | undefined {
  if (!before) return undefined

  return or(
    lt(createdAtColumn, before.createdAt),
    and(eq(createdAtColumn, before.createdAt), lt(idColumn, before.id)),
  )
}

/**
 * Rows arrive newest-first and one past the limit: reading the extra row is how
 * `hasEarlier` stays exact without a second count query. The page is returned
 * oldest-first so callers prepend it as-is.
 */
function takeBackwardsPage<Row>(rows: Row[], limit: number) {
  return {
    hasEarlier: rows.length > limit,
    rows: rows.slice(0, limit).reverse(),
  }
}

type ShellSnapshotTimestampSource = {
  runtime?: { updatedAt: string } | null
  updatedAt: string
}

function latestShellSnapshotUpdatedAt(
  projects: readonly ShellSnapshotTimestampSource[],
  worktrees: readonly ShellSnapshotTimestampSource[],
  sessions: readonly ShellSnapshotTimestampSource[],
) {
  let updatedAt = new Date(0).toISOString()

  for (const project of projects) {
    updatedAt = latestTimestamp(updatedAt, project.updatedAt)
  }
  for (const worktree of worktrees) {
    updatedAt = latestTimestamp(updatedAt, worktree.updatedAt)
  }
  for (const session of sessions) {
    updatedAt = latestTimestamp(updatedAt, session.updatedAt)
    updatedAt = latestTimestamp(updatedAt, session.runtime?.updatedAt)
  }

  return updatedAt
}

function latestTimestamp(current: string, candidate: string | null | undefined) {
  if (!candidate) return current
  if (candidate <= current) return current

  return candidate
}

/** The in-memory model answers "what can be reverted", so it drops the files. */
function projectedCheckpointFromRow(row: ProjectionSessionCheckpointRow) {
  return {
    assistantMessageId: row.assistantMessageId,
    checkpointRef: row.checkpointRef,
    checkpointTurnCount: row.checkpointTurnCount,
    completedAt: row.completedAt,
    status: row.status,
    turnId: row.turnId,
  } as OrchestrationProjectedCheckpoint
}

function touchedProjectIds(events: OrchestrationEvent[]) {
  const ids = new Set<string>()

  for (const event of events) {
    if (event.aggregateKind !== 'project') continue

    ids.add(event.aggregateId)
  }

  return ids
}

function touchedSessionIds(events: readonly OrchestrationEvent[]) {
  return new Set(
    events.filter((event) => event.aggregateKind === 'session').map((event) => event.aggregateId),
  )
}

/** Corrects the entry the row already has, else appends it within the cap. */
function upsertById<Row extends { id: string }>(rows: Row[], row: Row, max: number) {
  const index = rows.findLastIndex((held) => held.id === row.id)
  if (index < 0) {
    appendBounded(rows, row, max)
    return
  }

  rows[index] = row
}
