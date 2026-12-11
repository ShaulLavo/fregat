import { and, desc, eq, inArray, lt, lte, sql, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import {
  TIMELINE_ROW_KIND_RANK,
  type OrchestrationCheckpointSummary,
  type OrchestrationSessionTimelinePage,
  type OrchestrationTimelineCursor,
  type OrchestrationTimelineRow,
  type OrchestrationTimelineRowKind,
  type SessionId,
} from '@workspace/contracts'
import {
  projectionSessionActivities,
  projectionSessionCheckpoints,
  projectionSessionMessages,
  projectionSessionProposedPlans,
  projectionTurns,
  type OrchestrationSessionActivityRow,
  type OrchestrationSessionMessageRow,
  type ProjectionSessionCheckpointRow,
  type ProjectionSessionProposedPlanRow,
  type ProjectionTurnRow,
} from '../../db/schema'
import type { OrchestrationDatabase } from '../event-store'
import {
  activityFromRow,
  checkpointFromRow,
  messageFromRow,
  proposedPlanFromRow,
  turnFromRow,
} from '../utils/projection-rows'

type TimelinePageParams = {
  readonly sessionId: SessionId
  readonly snapshotSequence: number
  readonly historyGeneration: number
  readonly before: OrchestrationTimelineCursor | null
  readonly limit: number
}

function turnTimelineRow(row: ProjectionTurnRow): OrchestrationTimelineRow {
  const turn = turnFromRow(row)
  return {
    kind: 'turn',
    rowTime: row.requestedAt,
    rowId: turn.turnId,
    changeSequence: row.lastChangeSequence,
    turn,
  }
}

function messageTimelineRow(row: OrchestrationSessionMessageRow): OrchestrationTimelineRow {
  const message = messageFromRow(row)
  return {
    kind: 'message',
    rowTime: row.createdAt,
    rowId: message.id,
    changeSequence: row.lastChangeSequence,
    message,
  }
}

function activityTimelineRow(row: OrchestrationSessionActivityRow): OrchestrationTimelineRow {
  const activity = activityFromRow(row)
  return {
    kind: 'activity',
    rowTime: row.createdAt,
    rowId: activity.id,
    changeSequence: row.lastChangeSequence,
    activity,
  }
}

function proposedPlanTimelineRow(row: ProjectionSessionProposedPlanRow): OrchestrationTimelineRow {
  const proposedPlan = proposedPlanFromRow(row)
  return {
    kind: 'proposed-plan',
    rowTime: row.createdAt,
    rowId: proposedPlan.id,
    changeSequence: row.lastChangeSequence,
    proposedPlan,
  }
}

function checkpointTimelineRow(row: ProjectionSessionCheckpointRow): OrchestrationTimelineRow {
  const checkpoint = checkpointFromRow(row)
  return {
    kind: 'checkpoint',
    rowTime: row.rowTime || row.completedAt,
    rowId: checkpoint.turnId,
    changeSequence: row.lastChangeSequence,
    checkpoint,
  }
}

export function readTimelineRowsByIdentity(
  database: OrchestrationDatabase,
  sessionId: string,
  identities: Iterable<{ readonly kind: OrchestrationTimelineRowKind; readonly rowId: string }>,
): OrchestrationTimelineRow[] {
  const turnIds: string[] = []
  const messageIds: string[] = []
  const activityIds: string[] = []
  const planIds: string[] = []
  const checkpointTurnIds: string[] = []

  for (const identity of identities) {
    switch (identity.kind) {
      case 'turn':
        turnIds.push(identity.rowId)
        break
      case 'message':
        messageIds.push(identity.rowId)
        break
      case 'activity':
        activityIds.push(identity.rowId)
        break
      case 'proposed-plan':
        planIds.push(identity.rowId)
        break
      case 'checkpoint':
        checkpointTurnIds.push(identity.rowId)
        break
    }
  }

  const rows: OrchestrationTimelineRow[] = []
  if (turnIds.length > 0) {
    const found = database
      .select()
      .from(projectionTurns)
      .where(
        and(eq(projectionTurns.sessionId, sessionId), inArray(projectionTurns.turnId, turnIds)),
      )
      .all()
    for (const row of found) rows.push(turnTimelineRow(row))
  }
  if (messageIds.length > 0) {
    const found = database
      .select()
      .from(projectionSessionMessages)
      .where(
        and(
          eq(projectionSessionMessages.sessionId, sessionId),
          inArray(projectionSessionMessages.messageId, messageIds),
        ),
      )
      .all()
    for (const row of found) rows.push(messageTimelineRow(row))
  }
  if (activityIds.length > 0) {
    const found = database
      .select()
      .from(projectionSessionActivities)
      .where(
        and(
          eq(projectionSessionActivities.sessionId, sessionId),
          inArray(projectionSessionActivities.activityId, activityIds),
        ),
      )
      .all()
    for (const row of found) rows.push(activityTimelineRow(row))
  }
  if (planIds.length > 0) {
    const found = database
      .select()
      .from(projectionSessionProposedPlans)
      .where(
        and(
          eq(projectionSessionProposedPlans.sessionId, sessionId),
          inArray(projectionSessionProposedPlans.planId, planIds),
        ),
      )
      .all()
    for (const row of found) rows.push(proposedPlanTimelineRow(row))
  }
  if (checkpointTurnIds.length > 0) {
    const found = database
      .select()
      .from(projectionSessionCheckpoints)
      .where(
        and(
          eq(projectionSessionCheckpoints.sessionId, sessionId),
          inArray(projectionSessionCheckpoints.turnId, checkpointTurnIds),
        ),
      )
      .all()
    for (const row of found) rows.push(checkpointTimelineRow(row))
  }

  rows.sort(compareRowAscending)
  return rows
}

/**
 * Five-way indexed keyset merge over turns, messages, activities, proposed plans,
 * and checkpoints. Each source reads at most `limit + 1` rows DESC via its
 * composite index with zero temp sorting, merges into one stable total order,
 * and hydrates missing companion turns and checkpoints via bounded `IN` reads.
 */
export function readTimelinePage(
  database: OrchestrationDatabase,
  params: TimelinePageParams,
): OrchestrationSessionTimelinePage {
  const { sessionId, snapshotSequence, historyGeneration, before, limit } = params
  const fetchLimit = limit + 1

  const sources: readonly (readonly OrchestrationTimelineRow[])[] = [
    queryTurns(database, sessionId, before, fetchLimit),
    queryMessages(database, sessionId, before, fetchLimit),
    queryActivities(database, sessionId, before, fetchLimit),
    queryProposedPlans(database, sessionId, before, fetchLimit),
    queryCheckpoints(database, sessionId, before, fetchLimit),
  ]

  const mergedDesc = mergeDescending(sources, fetchLimit)
  const hasEarlier = mergedDesc.length > limit
  const rows = mergedDesc.slice(0, limit).toReversed()
  const oldest = rows[0]
  const nextCursor: OrchestrationTimelineCursor | null =
    hasEarlier && oldest
      ? { rowTime: oldest.rowTime, kind: oldest.kind, rowId: oldest.rowId }
      : null

  const companions = readCompanions(database, sessionId, rows)

  return {
    sessionId,
    snapshotSequence,
    historyGeneration,
    rows,
    companions,
    hasEarlier,
    nextCursor,
  }
}

export function readSessionCheckpointsPage(
  database: OrchestrationDatabase,
  sessionId: string,
  beforeTurnCount: number | null,
  limit: number,
): {
  readonly checkpoints: OrchestrationCheckpointSummary[]
  readonly hasEarlier: boolean
  readonly nextBeforeTurnCount: number | null
} {
  const condition =
    beforeTurnCount === null
      ? eq(projectionSessionCheckpoints.sessionId, sessionId)
      : and(
          eq(projectionSessionCheckpoints.sessionId, sessionId),
          lt(projectionSessionCheckpoints.checkpointTurnCount, beforeTurnCount),
        )
  const rows = database
    .select()
    .from(projectionSessionCheckpoints)
    .where(condition)
    .orderBy(desc(projectionSessionCheckpoints.checkpointTurnCount))
    .limit(limit + 1)
    .all()

  const hasEarlier = rows.length > limit
  const checkpoints = rows.slice(0, limit).toReversed().map(checkpointFromRow)
  const oldest = checkpoints[0]
  const nextBeforeTurnCount = hasEarlier && oldest ? oldest.checkpointTurnCount : null

  return { checkpoints, hasEarlier, nextBeforeTurnCount }
}

function queryTurns(
  database: OrchestrationDatabase,
  sessionId: string,
  before: OrchestrationTimelineCursor | null,
  limit: number,
): OrchestrationTimelineRow[] {
  return database
    .select()
    .from(projectionTurns)
    .where(
      and(
        eq(projectionTurns.sessionId, sessionId),
        olderKeysetPredicate('turn', projectionTurns.requestedAt, projectionTurns.turnId, before),
      ),
    )
    .orderBy(desc(projectionTurns.requestedAt), desc(projectionTurns.turnId))
    .limit(limit)
    .all()
    .map(turnTimelineRow)
}

function queryMessages(
  database: OrchestrationDatabase,
  sessionId: string,
  before: OrchestrationTimelineCursor | null,
  limit: number,
): OrchestrationTimelineRow[] {
  return database
    .select()
    .from(projectionSessionMessages)
    .where(
      and(
        eq(projectionSessionMessages.sessionId, sessionId),
        olderKeysetPredicate(
          'message',
          projectionSessionMessages.createdAt,
          projectionSessionMessages.messageId,
          before,
        ),
      ),
    )
    .orderBy(desc(projectionSessionMessages.createdAt), desc(projectionSessionMessages.messageId))
    .limit(limit)
    .all()
    .map(messageTimelineRow)
}

function queryActivities(
  database: OrchestrationDatabase,
  sessionId: string,
  before: OrchestrationTimelineCursor | null,
  limit: number,
): OrchestrationTimelineRow[] {
  return database
    .select()
    .from(projectionSessionActivities)
    .where(
      and(
        eq(projectionSessionActivities.sessionId, sessionId),
        olderKeysetPredicate(
          'activity',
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
    .limit(limit)
    .all()
    .map(activityTimelineRow)
}

function queryProposedPlans(
  database: OrchestrationDatabase,
  sessionId: string,
  before: OrchestrationTimelineCursor | null,
  limit: number,
): OrchestrationTimelineRow[] {
  return database
    .select()
    .from(projectionSessionProposedPlans)
    .where(
      and(
        eq(projectionSessionProposedPlans.sessionId, sessionId),
        olderKeysetPredicate(
          'proposed-plan',
          projectionSessionProposedPlans.createdAt,
          projectionSessionProposedPlans.planId,
          before,
        ),
      ),
    )
    .orderBy(
      desc(projectionSessionProposedPlans.createdAt),
      desc(projectionSessionProposedPlans.planId),
    )
    .limit(limit)
    .all()
    .map(proposedPlanTimelineRow)
}

function queryCheckpoints(
  database: OrchestrationDatabase,
  sessionId: string,
  before: OrchestrationTimelineCursor | null,
  limit: number,
): OrchestrationTimelineRow[] {
  return database
    .select()
    .from(projectionSessionCheckpoints)
    .where(
      and(
        eq(projectionSessionCheckpoints.sessionId, sessionId),
        olderKeysetPredicate(
          'checkpoint',
          projectionSessionCheckpoints.rowTime,
          projectionSessionCheckpoints.turnId,
          before,
        ),
      ),
    )
    .orderBy(desc(projectionSessionCheckpoints.rowTime), desc(projectionSessionCheckpoints.turnId))
    .limit(limit)
    .all()
    .map(checkpointTimelineRow)
}

/**
 * Strictly-older predicate under ascending `(rowTime, kindRank, rowId)`.
 * Same-kind cursors use SQLite row-value comparison so the backward composite
 * index scan needs no OR-branching and no temp B-tree.
 */
function olderKeysetPredicate(
  kind: OrchestrationTimelineRowKind,
  timeColumn: SQLiteColumn,
  idColumn: SQLiteColumn,
  before: OrchestrationTimelineCursor | null,
): SQL | undefined {
  if (!before) return undefined
  const rank = TIMELINE_ROW_KIND_RANK[kind]
  const cursorRank = TIMELINE_ROW_KIND_RANK[before.kind]
  if (rank < cursorRank) return lte(timeColumn, before.rowTime)
  if (rank > cursorRank) return lt(timeColumn, before.rowTime)
  return sql`(${timeColumn}, ${idColumn}) < (${before.rowTime}, ${before.rowId})`
}

function mergeDescending(
  sources: readonly (readonly OrchestrationTimelineRow[])[],
  limit: number,
): OrchestrationTimelineRow[] {
  const cursors = sources.map(() => 0)
  const merged: OrchestrationTimelineRow[] = []

  while (merged.length < limit) {
    let bestSource = -1
    let bestRow: OrchestrationTimelineRow | null = null

    for (let index = 0; index < sources.length; index += 1) {
      const candidate = sources[index]?.[cursors[index] ?? 0]
      if (!candidate) continue
      if (!bestRow || compareRowAscending(candidate, bestRow) > 0) {
        bestRow = candidate
        bestSource = index
      }
    }

    if (bestSource === -1 || !bestRow) break
    merged.push(bestRow)
    cursors[bestSource] = (cursors[bestSource] ?? 0) + 1
  }

  return merged
}

function compareRowAscending(left: OrchestrationTimelineRow, right: OrchestrationTimelineRow) {
  if (left.rowTime !== right.rowTime) return left.rowTime < right.rowTime ? -1 : 1
  const leftRank = TIMELINE_ROW_KIND_RANK[left.kind]
  const rightRank = TIMELINE_ROW_KIND_RANK[right.kind]
  if (leftRank !== rightRank) return leftRank - rightRank
  if (left.rowId === right.rowId) return 0
  return left.rowId < right.rowId ? -1 : 1
}

function readCompanions(
  database: OrchestrationDatabase,
  sessionId: string,
  rows: readonly OrchestrationTimelineRow[],
): OrchestrationTimelineRow[] {
  const presentTurns = new Set<string>()
  const presentCheckpoints = new Set<string>()
  const referencedTurns = new Set<string>()

  for (const row of rows) {
    if (row.kind === 'turn') {
      presentTurns.add(row.turn.turnId)
      referencedTurns.add(row.turn.turnId)
      continue
    }
    if (row.kind === 'checkpoint') {
      presentCheckpoints.add(row.checkpoint.turnId)
      referencedTurns.add(row.checkpoint.turnId)
      continue
    }
    const turnId = companionTurnId(row)
    if (turnId) referencedTurns.add(turnId)
  }

  const missingTurnIds = Array.from(referencedTurns).filter((id) => !presentTurns.has(id))
  const missingCheckpointIds = Array.from(referencedTurns).filter(
    (id) => !presentCheckpoints.has(id),
  )
  const companions: OrchestrationTimelineRow[] = []

  if (missingTurnIds.length > 0) {
    const turnRows = database
      .select()
      .from(projectionTurns)
      .where(
        and(
          eq(projectionTurns.sessionId, sessionId),
          inArray(projectionTurns.turnId, missingTurnIds),
        ),
      )
      .all()
    for (const row of turnRows) companions.push(turnTimelineRow(row))
  }

  if (missingCheckpointIds.length > 0) {
    const checkpointRows = database
      .select()
      .from(projectionSessionCheckpoints)
      .where(
        and(
          eq(projectionSessionCheckpoints.sessionId, sessionId),
          inArray(projectionSessionCheckpoints.turnId, missingCheckpointIds),
        ),
      )
      .all()
    for (const row of checkpointRows) companions.push(checkpointTimelineRow(row))
  }

  return companions
}

function companionTurnId(row: OrchestrationTimelineRow): string | null {
  if (row.kind === 'message') return row.message.turnId
  if (row.kind === 'activity') return row.activity.turnId
  if (row.kind === 'proposed-plan') return row.proposedPlan.turnId
  return null
}
