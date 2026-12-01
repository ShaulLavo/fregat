import * as v from 'valibot'
import {
  orchestrationProjectSchema,
  orchestrationProjectShellSchema,
  orchestrationWorktreeSchema,
  orchestrationWorktreeShellSchema,
  worktreePullRequestOriginSchema,
  orchestrationSessionShellSchema,
  orchestrationSessionSchema,
  orchestrationLatestTurnSchema,
  orchestrationCheckpointSummarySchema,
  orchestrationProposedPlanSchema,
  sessionRuntimeStateSchema,
  sessionDeletionStateSchema,
  orchestrationMessageSchema,
  orchestrationSessionActivitySchema,
  type OrchestrationCheckpointFile,
} from '@workspace/contracts'
import type {
  ProjectionProjectRow,
  ProjectionWorktreeRow,
  ProjectionSessionRow,
  ProjectionSessionRuntimeRow,
  ProjectionTurnRow,
  ProjectionSessionCheckpointRow,
  ProjectionSessionProposedPlanRow,
  OrchestrationSessionMessageRow,
  OrchestrationSessionActivityRow,
} from '../../db/schema'

export function projectFromRow(row: ProjectionProjectRow) {
  return v.parse(orchestrationProjectSchema, {
    ...row,
    id: row.projectId,
    repositoryIdentity: parseJson(row.repositoryIdentityJson),
    defaultModelSelection: parseJson(row.defaultModelSelectionJson),
    scripts: parseJson(row.scriptsJson, []),
  })
}

export function projectShellFromRow(row: ProjectionProjectRow) {
  return v.parse(orchestrationProjectShellSchema, projectFromRow(row))
}

function worktreeFromRow(row: ProjectionWorktreeRow) {
  return v.parse(orchestrationWorktreeSchema, {
    ...row,
    id: row.worktreeId,
    checkout:
      row.checkoutJson === null
        ? checkoutWithoutEvidence(row.ownership)
        : JSON.parse(row.checkoutJson),
    lifecycle: parseJson(row.lifecycleJson),
    worktreeCreationCapability: parseJson(row.creationCapabilityJson),
    cleanupEligibility: parseJson(row.cleanupEligibilityJson),
    pullRequest: parseJson(row.pullRequestJson),
    setup: parseJson(row.setupJson),
  })
}

function checkoutWithoutEvidence(ownership: ProjectionWorktreeRow['ownership']) {
  if (ownership === 'platform' || ownership === 'unclaimed')
    return { kind: 'managed', evidence: null }
  return { kind: 'external' }
}

export function worktreeShellFromRow(row: ProjectionWorktreeRow) {
  return v.parse(orchestrationWorktreeShellSchema, worktreeFromRow(row))
}

export function projectedWorktreeFromRow(row: ProjectionWorktreeRow) {
  return {
    ...worktreeFromRow(row),
    retirementSequence: row.retirementSequence,
    pullRequestOrigin:
      row.pullRequestOriginJson === null
        ? undefined
        : v.parse(worktreePullRequestOriginSchema, JSON.parse(row.pullRequestOriginJson)),
  }
}

export function sessionShellFromRow(
  row: ProjectionSessionRow,
  runtime?: ProjectionSessionRuntimeRow,
) {
  return v.parse(orchestrationSessionShellSchema, {
    ...row,
    id: row.sessionId,
    modelSelection: parseJson(row.modelSelectionJson),
    titleState: parseJson(row.titleStateJson),
    titleRegeneration: parseJson(row.titleRegenerationJson),
    latestTurn: parseJson(row.latestTurnJson),
    planProgress: parseJson(row.planProgressJson),
    forkedFrom: parseJson(row.forkedFromJson),
    runtime: runtime ? runtimeFromRow(runtime) : null,
  })
}

export function sessionFromRow(
  row: ProjectionSessionRow,
  messages: readonly OrchestrationSessionMessageRow[],
  activities: readonly OrchestrationSessionActivityRow[],
  runtime?: ProjectionSessionRuntimeRow,
) {
  return v.parse(orchestrationSessionSchema, {
    ...sessionShellFromRow(row, runtime),
    deletedAt: row.deletedAt,
    deletion: deletionFromRow(row),
    messages: messages.map(messageFromRow),
    activities: activities.map(activityFromRow),
  })
}

export function messageFromRow(row: OrchestrationSessionMessageRow) {
  return v.parse(orchestrationMessageSchema, {
    ...row,
    id: row.messageId,
    attachments: parseJson(row.attachmentsJson, []),
    modelSelection: parseJson(row.modelSelectionJson) ?? undefined,
  })
}

export function activityFromRow(row: OrchestrationSessionActivityRow) {
  return v.parse(orchestrationSessionActivitySchema, {
    ...row,
    id: row.activityId,
    payload: parseJson(row.payloadJson),
    sequence: row.sequence ?? undefined,
  })
}

export function turnFromRow(row: ProjectionTurnRow) {
  return v.parse(orchestrationLatestTurnSchema, {
    assistantMessageId: row.assistantMessageId,
    completedAt: row.completedAt,
    endReason: row.endReason,
    requestedAt: row.requestedAt,
    sourceProposedPlan: parseJson(row.sourceProposedPlanJson) ?? undefined,
    startedAt: row.startedAt,
    state: row.state,
    providerStartState: row.providerStartState,
    providerStartGeneration: row.providerStartGeneration,
    providerStartSequence: row.providerStartSequence,
    runtimeEpoch: row.runtimeEpoch,
    turnId: row.turnId,
  })
}

export function checkpointFromRow(row: ProjectionSessionCheckpointRow) {
  return v.parse(orchestrationCheckpointSummarySchema, {
    assistantMessageId: row.assistantMessageId,
    checkpointRef: row.checkpointRef,
    checkpointTurnCount: row.checkpointTurnCount,
    completedAt: row.completedAt,
    files: parseJson(row.filesJson, []) as OrchestrationCheckpointFile[],
    status: row.status,
    turnId: row.turnId,
  })
}

export function proposedPlanFromRow(row: ProjectionSessionProposedPlanRow) {
  return v.parse(orchestrationProposedPlanSchema, {
    createdAt: row.createdAt,
    id: row.planId,
    implementationSessionId: row.implementationSessionId,
    implementedAt: row.implementedAt,
    planMarkdown: row.planMarkdown,
    sessionId: row.sessionId,
    turnId: row.turnId,
    updatedAt: row.updatedAt,
  })
}

function runtimeFromRow(row: ProjectionSessionRuntimeRow) {
  return v.parse(sessionRuntimeStateSchema, row)
}

export function deletionFromRow(row: ProjectionSessionRow) {
  if (row.deletionSequence === null) return null
  return v.parse(sessionDeletionStateSchema, {
    deletionSequence: row.deletionSequence,
    providerStop: row.providerStopState,
    blobCleanup: row.blobCleanupState,
    providerStopError: row.providerStopError,
    blobCleanupError: row.blobCleanupError,
    updatedAt: row.deletionUpdatedAt,
  })
}

function parseJson(value: string | null, fallback: unknown = null): unknown {
  if (value === null) return fallback
  return JSON.parse(value)
}
