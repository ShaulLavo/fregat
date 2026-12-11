import type {
  OrchestrationCheckpointSummary,
  OrchestrationMessage,
  OrchestrationProposedPlan,
  OrchestrationSessionActivity,
  OrchestrationSessionDetailSnapshot,
  OrchestrationTimelineRow,
} from '@workspace/contracts'

type TimelineTurn = Extract<OrchestrationTimelineRow, { kind: 'turn' }>['turn']

function allTimelineRows(detail: OrchestrationSessionDetailSnapshot): OrchestrationTimelineRow[] {
  return detail.page.rows.concat(detail.page.companions)
}

export function sessionDetailMessages(
  detail: OrchestrationSessionDetailSnapshot,
): OrchestrationMessage[] {
  const result: OrchestrationMessage[] = []
  for (const row of detail.page.rows) {
    if (row.kind === 'message') result.push(row.message)
  }
  return result
}

function sessionDetailActivities(
  detail: OrchestrationSessionDetailSnapshot,
): OrchestrationSessionActivity[] {
  const result: OrchestrationSessionActivity[] = []
  for (const row of detail.page.rows) {
    if (row.kind === 'activity') result.push(row.activity)
  }
  return result
}

function sessionDetailProposedPlans(
  detail: OrchestrationSessionDetailSnapshot,
): OrchestrationProposedPlan[] {
  const result: OrchestrationProposedPlan[] = []
  for (const row of detail.page.rows) {
    if (row.kind === 'proposed-plan') result.push(row.proposedPlan)
  }
  return result
}

function sessionDetailCheckpoints(
  detail: OrchestrationSessionDetailSnapshot,
): OrchestrationCheckpointSummary[] {
  const byTurnId = new Map<string, OrchestrationCheckpointSummary>()
  for (const row of allTimelineRows(detail)) {
    if (row.kind === 'checkpoint') byTurnId.set(row.checkpoint.turnId, row.checkpoint)
  }
  const ordered = Array.from(byTurnId.values())
  ordered.sort((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
  return ordered
}

function sessionDetailTurns(detail: OrchestrationSessionDetailSnapshot): TimelineTurn[] {
  const byTurnId = new Map<string, TimelineTurn>()
  for (const row of allTimelineRows(detail)) {
    if (row.kind === 'turn') byTurnId.set(row.turn.turnId, row.turn)
  }
  return Array.from(byTurnId.values())
}

export function unpackSessionDetail(detail: OrchestrationSessionDetailSnapshot) {
  const turns = sessionDetailTurns(detail)
  return {
    snapshotSequence: detail.snapshotSequence,
    historyGeneration: detail.historyGeneration,
    head: detail.head,
    page: detail.page,
    session: {
      ...detail.head.session,
      deletedAt: detail.head.deletedAt,
      deletion: detail.head.deletion,
      messages: sessionDetailMessages(detail),
      activities: sessionDetailActivities(detail),
      turns: Object.fromEntries(turns.map((turn) => [turn.turnId, turn])),
    },
    proposedPlans: sessionDetailProposedPlans(detail),
    checkpoints: sessionDetailCheckpoints(detail),
    turns,
  }
}
