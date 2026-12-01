import * as v from 'valibot'
import {
  commandIdSchema,
  type OrchestrationCommand,
  type OrchestrationCommandReceipt,
  type OrchestrationEvent,
  type SessionId,
} from '@workspace/contracts'
import { createAttachmentOwnership } from '../attachments/ownership'
import type { ProviderHistoryMessage } from '../provider/types'
import { commandUploadClaim } from './command-attachments'
import { OrchestrationCommandReceipts } from './command-receipts'
import {
  OrchestrationEventStore,
  type OrchestrationDatabase,
  type PendingOrchestrationEvent,
} from './event-store'
import { lifecycleResult } from './lifecycle-restore'
import { OrchestrationProjectionPipeline } from './projection-pipeline'
import {
  createProjectionCommitDelta,
  resolveCommitDelta,
  type ProjectedCommitRecord,
} from './projection/commit-delta'
import { createShellRowReader } from './projection/shell-row-reader'
import type { OrchestrationProjectedSession, OrchestrationReadModel } from './read-model'
import { registrationResult } from './session-lifecycle/registration-decider'
import { OrchestrationSnapshotQuery } from './snapshot-query'
import type {
  OrchestrationDomainEventBus,
  OrchestrationDomainPublishResult,
  OrchestrationStreams,
} from './streams'
import { historyRevision, importedHistoryMessages } from './utils/import-history'
import { internalCommandKey } from './utils/repository-ids'

/**
 * Trampolines nested commits triggered during subscriber fan-out so every
 * stream and domain-event subscriber observes batches in SQLite commit order,
 * and attributes each batch's real fan-out result to its own callback.
 */
export class CommittedPublicationQueue {
  private readonly pending: Array<{
    events: OrchestrationEvent[]
    onPublished?: (result: OrchestrationDomainPublishResult) => void
    record?: ProjectedCommitRecord
  }> = []
  private publishing = false
  private readonly streams: OrchestrationStreams
  private readonly domainEvents: OrchestrationDomainEventBus

  constructor(streams: OrchestrationStreams, domainEvents: OrchestrationDomainEventBus) {
    this.streams = streams
    this.domainEvents = domainEvents
  }

  publish(
    events: OrchestrationEvent[],
    record?: ProjectedCommitRecord,
    onPublished?: (result: OrchestrationDomainPublishResult) => void,
  ): OrchestrationDomainPublishResult {
    this.pending.push({ events, onPublished, record })
    if (this.publishing) return { failures: [], reactorCount: 0 }

    this.publishing = true
    let firstResult: OrchestrationDomainPublishResult | null = null
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift()!
        const result = this.publishBatch(next.events, next.record)
        next.onPublished?.(result)
        firstResult ??= result
      }
    } finally {
      this.publishing = false
    }
    return firstResult ?? { failures: [], reactorCount: 0 }
  }

  private publishBatch(events: OrchestrationEvent[], record?: ProjectedCommitRecord) {
    if (record) this.streams.publishRecord(record)
    else this.streams.publish(events)

    return this.domainEvents.publish(events)
  }
}

type CommitTransactionContext = {
  eventStore: OrchestrationEventStore
  snapshots: OrchestrationSnapshotQuery
}

export type CommitTransactionGuard = (context: CommitTransactionContext) => boolean

type CommitTransactionOutcome =
  | { kind: 'deduped'; receipt: OrchestrationCommandReceipt }
  | { kind: 'skipped' }
  | {
      kind: 'committed'
      events: OrchestrationEvent[]
      receipt: OrchestrationCommandReceipt
      record: ProjectedCommitRecord
      sequence: number
    }

type StagedHistoryImport = {
  command: Extract<OrchestrationCommand, { type: 'session.history.import' }>
  observedEpoch: string | null
  observedLifecycleRevision: number
  observedSource: ReturnType<OrchestrationEventStore['discoverySourceState']>
  previousImport: ReturnType<OrchestrationEventStore['historyImportState']>
  sessionId: SessionId
}

function isSourceRevisionSuperseded(
  source: ReturnType<OrchestrationEventStore['discoverySourceState']>,
  sourceUpdatedAt: string,
) {
  if (source.eventType !== 'session.discovery-metadata-updated' || source.sourceUpdatedAt === null)
    return false
  const observedMs = Date.parse(source.sourceUpdatedAt)
  const candidateMs = Date.parse(sourceUpdatedAt)
  if (!Number.isNaN(observedMs) && !Number.isNaN(candidateMs)) return observedMs > candidateMs
  return source.sourceUpdatedAt > sourceUpdatedAt
}

export function stageSessionHistoryImport(
  readModel: OrchestrationReadModel,
  eventStore: OrchestrationEventStore,
  sessionId: SessionId,
  history: readonly ProviderHistoryMessage[],
  sourceUpdatedAt: string,
): StagedHistoryImport | null {
  const session = readModel.sessions.get(sessionId)
  if (!session || session.deletedAt || session.origin !== 'discovered') return null
  if (session.latestTurn || session.runtime || eventStore.hasPlatformTurn(sessionId)) return null
  const previousImport = eventStore.historyImportState(sessionId)
  const observedSource = eventStore.discoverySourceState(sessionId)
  if (isSourceRevisionSuperseded(observedSource, sourceUpdatedAt)) return null
  const messages = importedHistoryMessages(sessionId, session.createdAt, history)
  const revision = historyRevision(JSON.stringify({ messages, sourceUpdatedAt }))
  if (previousImport.revision === revision) return null
  return {
    command: {
      type: 'session.history.import',
      commandId: v.parse(
        commandIdSchema,
        internalCommandKey('session.history.import', sessionId, revision, previousImport.sequence),
      ),
      sessionId,
      revision,
      messages,
      sourceUpdatedAt,
    },
    observedEpoch: sessionRuntimeEpoch(session),
    observedLifecycleRevision: session.lifecycleRevision,
    observedSource,
    previousImport,
    sessionId,
  }
}

export function isStagedHistoryImportCurrent(
  readModel: OrchestrationReadModel,
  staged: StagedHistoryImport,
  eventStore: OrchestrationEventStore,
) {
  const session = readModel.sessions.get(staged.sessionId)
  if (!session || session.deletedAt || session.origin !== 'discovered') return false
  if (session.latestTurn || session.runtime || eventStore.hasPlatformTurn(staged.sessionId))
    return false
  if (sessionRuntimeEpoch(session) !== staged.observedEpoch) return false
  if (session.lifecycleRevision !== staged.observedLifecycleRevision) return false
  const currentImport = eventStore.historyImportState(staged.sessionId)
  const currentSource = eventStore.discoverySourceState(staged.sessionId)
  if (isSourceRevisionSuperseded(currentSource, staged.command.sourceUpdatedAt)) return false
  return (
    currentImport.sequence === staged.previousImport.sequence &&
    currentImport.revision === staged.previousImport.revision &&
    currentImport.sourceUpdatedAt === staged.previousImport.sourceUpdatedAt &&
    currentSource.sequence === staged.observedSource.sequence &&
    currentSource.eventType === staged.observedSource.eventType &&
    currentSource.sourceUpdatedAt === staged.observedSource.sourceUpdatedAt
  )
}

export function executeCommandTransaction(input: {
  database: OrchestrationDatabase
  snapshotQuery: OrchestrationSnapshotQuery
  readModel: OrchestrationReadModel
  command: OrchestrationCommand
  fingerprint: string
  guard?: CommitTransactionGuard
  decide: (context: {
    eventStore: OrchestrationEventStore
    receipts: OrchestrationCommandReceipts
    snapshots: OrchestrationSnapshotQuery
  }) => PendingOrchestrationEvent[]
}): CommitTransactionOutcome {
  return input.database.transaction((transaction) => {
    const database = transaction as unknown as OrchestrationDatabase
    const eventStore = new OrchestrationEventStore(database)
    const receipts = new OrchestrationCommandReceipts(database)
    const existing = receipts.find(input.command.commandId)
    if (existing) return { kind: 'deduped', receipt: existing }

    const txSnapshots = new OrchestrationSnapshotQuery(
      database,
      input.snapshotQuery.backgroundLiveness,
      input.snapshotQuery.sleepingUntil,
    )
    if (input.guard && !input.guard({ eventStore, snapshots: txSnapshots }))
      return { kind: 'skipped' }

    const pendingEvents = input.decide({ eventStore, receipts, snapshots: txSnapshots })
    const projectionPipeline = new OrchestrationProjectionPipeline(database, eventStore)
    const ownership = createAttachmentOwnership(database)
    const claim = commandUploadClaim(input.command)
    for (const attachment of claim?.attachments ?? []) ownership.claim(attachment, claim!.sessionId)
    const events = eventStore.append(pendingEvents)
    const commitDelta = createProjectionCommitDelta()
    projectionPipeline.applyEvents(events, commitDelta)
    const record = resolveCommitDelta(
      database,
      createShellRowReader(txSnapshots, database),
      (sessionId) => txSnapshots.readSessionHead(sessionId),
      commitDelta,
    )
    const result =
      input.command.type === 'project.create' || input.command.type === 'project.revive'
        ? registrationResult(input.command, input.readModel)
        : lifecycleResult(input.command, input.readModel)
    const receipt = receipts.recordAccepted(
      input.command,
      eventStore.currentSequence(),
      result,
      input.fingerprint,
    )

    return {
      kind: 'committed',
      events,
      receipt,
      record,
      sequence: events.at(-1)?.sequence ?? eventStore.currentSequence(),
    }
  })
}

function sessionRuntimeEpoch(session: OrchestrationProjectedSession): string | null {
  return session.latestTurn?.runtimeEpoch ?? session.runtime?.runtimeEpoch ?? null
}
