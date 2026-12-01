import { and, desc, eq, sql } from 'drizzle-orm'
import * as v from 'valibot'
import {
  orchestrationRewindOutcomeSchema,
  type OrchestrationRewindOutcome,
} from '@workspace/contracts'
import { projectionRewindOutcomes, type ProjectionRewindOutcomeRow } from '../db/schema'
import type { OrchestrationDatabase } from './event-store'

export function upsertRewindOutcome(
  database: OrchestrationDatabase,
  row: typeof projectionRewindOutcomes.$inferInsert,
) {
  database
    .insert(projectionRewindOutcomes)
    .values(row)
    .onConflictDoUpdate({
      target: [projectionRewindOutcomes.sessionId, projectionRewindOutcomes.commandId],
      set: {
        status: row.status,
        turnCount: row.turnCount,
        restoreFiles: sql`CASE WHEN ${row.status} = 'pending' THEN ${row.restoreFiles} ELSE ${projectionRewindOutcomes.restoreFiles} END`,
        error: row.error,
        updatedAt: row.updatedAt,
        sequence: row.sequence,
      },
    })
    .run()
}

export function readRewindOutcome(
  database: OrchestrationDatabase,
  sessionId: string,
  commandId: string,
): OrchestrationRewindOutcome | null {
  const row = database
    .select()
    .from(projectionRewindOutcomes)
    .where(
      and(
        eq(projectionRewindOutcomes.sessionId, sessionId),
        eq(projectionRewindOutcomes.commandId, commandId),
      ),
    )
    .get()
  return row ? rewindOutcomeFromRow(row) : null
}

export function readLatestRewindOutcome(
  database: OrchestrationDatabase,
  sessionId: string,
): OrchestrationRewindOutcome | null {
  const row = database
    .select()
    .from(projectionRewindOutcomes)
    .where(eq(projectionRewindOutcomes.sessionId, sessionId))
    .orderBy(desc(projectionRewindOutcomes.sequence), desc(projectionRewindOutcomes.commandId))
    .limit(1)
    .get()
  return row ? rewindOutcomeFromRow(row) : null
}

function rewindOutcomeFromRow(row: ProjectionRewindOutcomeRow): OrchestrationRewindOutcome {
  return v.parse(orchestrationRewindOutcomeSchema, row)
}
