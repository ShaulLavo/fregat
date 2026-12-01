import { shouldRetainAfterRevert, type OrchestrationEvent } from '@workspace/contracts'
import { and, asc, desc, eq, gt, inArray } from 'drizzle-orm'

import { parseActivityPayload, recomputeSessionRequestKeys } from '../../db/request-projection'
import {
  projectionSessionActivities,
  projectionSessionCheckpoints,
  projectionSessionMessages,
  projectionSessionProposedPlans,
  projectionSessions,
  projectionTurns,
} from '../../db/schema'
import type { OrchestrationDatabase } from '../event-store'
import {
  PLAN_PROGRESS_ACTIVITY_KIND,
  sessionPlanProgress,
  type SessionPlanProgress,
} from '../read-model'
import { markSessionHistoryReplaced, type ProjectionCommitDelta } from './commit-delta'
import {
  compactPatch,
  latestProjectionTurn,
  latestTurnJson,
  latestUserMessageAt,
  turnInsertRow,
} from './rows'

export function replaceImportedSessionHistory(
  database: OrchestrationDatabase,
  event: Extract<OrchestrationEvent, { type: 'session.history-imported' }>,
  activeDelta: ProjectionCommitDelta | null,
) {
  const { sessionId, messages, sourceUpdatedAt } = event.payload
  database
    .delete(projectionSessionMessages)
    .where(eq(projectionSessionMessages.sessionId, sessionId))
    .run()
  for (const message of messages) {
    database
      .insert(projectionSessionMessages)
      .values({
        messageId: message.id,
        sessionId,
        role: message.role,
        text: message.text,
        createdAt: message.createdAt,
        updatedAt: message.createdAt,
        attachmentsJson: JSON.stringify(message.attachments),
        streaming: false,
        turnId: message.turnId,
        lastChangeSequence: event.sequence,
        modelSelectionJson: message.modelSelection ? JSON.stringify(message.modelSelection) : null,
      })
      .run()
  }
  updateSessionRow(database, sessionId, {
    historyGeneration: event.sequence,
    updatedAt: sourceUpdatedAt,
    latestUserMessageAt: messages.findLast((message) => message.role === 'user')?.createdAt ?? null,
  })
  if (activeDelta) markSessionHistoryReplaced(activeDelta, sessionId, event.sequence)
}

export function refreshSessionActionableProposedPlan(
  database: OrchestrationDatabase,
  sessionId: string,
) {
  const latest = database
    .select()
    .from(projectionSessionProposedPlans)
    .where(eq(projectionSessionProposedPlans.sessionId, sessionId))
    .orderBy(
      desc(projectionSessionProposedPlans.updatedAt),
      desc(projectionSessionProposedPlans.planId),
    )
    .limit(1)
    .get()

  updateSessionRow(database, sessionId, {
    hasActionableProposedPlan: latest !== undefined && latest.implementedAt === null,
  })
}

export function refreshSessionPlanProgress(database: OrchestrationDatabase, sessionId: string) {
  const rows = database
    .select({
      kind: projectionSessionActivities.kind,
      payloadJson: projectionSessionActivities.payloadJson,
      turnId: projectionSessionActivities.turnId,
    })
    .from(projectionSessionActivities)
    .where(
      and(
        eq(projectionSessionActivities.sessionId, sessionId),
        eq(projectionSessionActivities.kind, PLAN_PROGRESS_ACTIVITY_KIND),
      ),
    )
    .orderBy(
      asc(projectionSessionActivities.sequence),
      asc(projectionSessionActivities.createdAt),
      asc(projectionSessionActivities.activityId),
    )
    .all()

  const progress = sessionPlanProgress(
    rows.map((row) => ({
      kind: row.kind,
      payload: parseActivityPayload(row.payloadJson),
      turnId: row.turnId as SessionPlanProgress['turnId'],
    })),
  )

  updateSessionRow(database, sessionId, {
    planProgressJson: progress === null ? null : JSON.stringify(progress),
  })
}

export function pruneSessionProjectionAfterRevert(
  database: OrchestrationDatabase,
  event: Extract<OrchestrationEvent, { type: 'session.reverted' }>,
  activeDelta: ProjectionCommitDelta | null,
) {
  const sessionId = event.payload.sessionId
  const retainedTurnIds = new Set(
    dropCheckpointsAfterRevert(database, sessionId, event.payload.turnCount).map(
      (row) => row.turnId,
    ),
  )
  const messages = database
    .select()
    .from(projectionSessionMessages)
    .where(eq(projectionSessionMessages.sessionId, sessionId))
    .all()
    .filter((message) => shouldRetainAfterRevert(message.turnId, retainedTurnIds))
  const allActivities = database
    .select()
    .from(projectionSessionActivities)
    .where(eq(projectionSessionActivities.sessionId, sessionId))
    .all()
  const activities: typeof allActivities = []
  const affectedRequestIds = new Set<string>()
  for (const activity of allActivities) {
    if (shouldRetainAfterRevert(activity.turnId, retainedTurnIds)) {
      activities.push(activity)
      continue
    }
    if (activity.requestId !== null) affectedRequestIds.add(activity.requestId)
  }
  const turns = database
    .select()
    .from(projectionTurns)
    .where(eq(projectionTurns.sessionId, sessionId))
    .all()
    .filter((turn) => retainedTurnIds.has(turn.turnId))
  const latestTurn = latestProjectionTurn(turns)

  replaceSessionMessages(database, sessionId, messages)
  replaceSessionActivities(database, sessionId, activities)
  database.delete(projectionTurns).where(eq(projectionTurns.sessionId, sessionId)).run()
  if (turns.length > 0) {
    database.insert(projectionTurns).values(turns.map(turnInsertRow)).run()
  }

  updateSessionRow(database, sessionId, {
    historyGeneration: event.sequence,
    latestTurnId: latestTurn?.turnId ?? null,
    latestTurnJson: latestTurn ? JSON.stringify(latestTurnJson(latestTurn)) : null,
    latestUserMessageAt: latestUserMessageAt(messages),
    updatedAt: event.payload.revertedAt,
  })
  // Requests pruned with their turns must not keep the counters flagged, and
  // resolutions pruned with later turns reopen earlier requests cleanly.
  recomputeSessionRequestKeys(database, sessionId, affectedRequestIds)
  refreshSessionPlanProgress(database, sessionId)
  dropProposedPlansAfterRevert(database, sessionId, retainedTurnIds)
  refreshSessionActionableProposedPlan(database, sessionId)
  if (activeDelta) markSessionHistoryReplaced(activeDelta, sessionId, event.sequence)
}

function dropCheckpointsAfterRevert(
  database: OrchestrationDatabase,
  sessionId: string,
  turnCount: number,
) {
  database
    .delete(projectionSessionCheckpoints)
    .where(
      and(
        eq(projectionSessionCheckpoints.sessionId, sessionId),
        gt(projectionSessionCheckpoints.checkpointTurnCount, turnCount),
      ),
    )
    .run()

  return database
    .select()
    .from(projectionSessionCheckpoints)
    .where(eq(projectionSessionCheckpoints.sessionId, sessionId))
    .all()
}

function dropProposedPlansAfterRevert(
  database: OrchestrationDatabase,
  sessionId: string,
  retainedTurnIds: Set<string>,
) {
  const droppedIds = database
    .select({
      planId: projectionSessionProposedPlans.planId,
      turnId: projectionSessionProposedPlans.turnId,
    })
    .from(projectionSessionProposedPlans)
    .where(eq(projectionSessionProposedPlans.sessionId, sessionId))
    .all()
    .filter((plan) => !shouldRetainAfterRevert(plan.turnId, retainedTurnIds))
    .map((plan) => plan.planId)
  if (droppedIds.length === 0) return

  database
    .delete(projectionSessionProposedPlans)
    .where(inArray(projectionSessionProposedPlans.planId, droppedIds))
    .run()
}

function replaceSessionMessages(
  database: OrchestrationDatabase,
  sessionId: string,
  rows: Array<typeof projectionSessionMessages.$inferSelect>,
) {
  database
    .delete(projectionSessionMessages)
    .where(eq(projectionSessionMessages.sessionId, sessionId))
    .run()
  if (rows.length === 0) return

  database.insert(projectionSessionMessages).values(rows).run()
}

function replaceSessionActivities(
  database: OrchestrationDatabase,
  sessionId: string,
  rows: Array<typeof projectionSessionActivities.$inferSelect>,
) {
  database
    .delete(projectionSessionActivities)
    .where(eq(projectionSessionActivities.sessionId, sessionId))
    .run()
  if (rows.length === 0) return

  database.insert(projectionSessionActivities).values(rows).run()
}

function updateSessionRow(
  database: OrchestrationDatabase,
  sessionId: string,
  patch: Partial<typeof projectionSessions.$inferInsert>,
) {
  database
    .update(projectionSessions)
    .set(compactPatch(patch))
    .where(eq(projectionSessions.sessionId, sessionId))
    .run()
}
