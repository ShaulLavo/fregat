import { recordRequestContext, runDetached } from '../observability'
import { FsError } from './errors'
import { statOptionalVia } from './mutation-target'
import { toPosix, type WorkspacePaths } from './path'
import type { FileChangeHub } from './watch/service'
import {
  MAX_WORKSPACE_EDIT_JOURNAL_BYTES,
  MAX_WORKSPACE_EDIT_OPERATION_BYTES,
  nodeWorkspaceEditFileSystemDriver,
  WORKSPACE_EDIT_STABLE_STATES,
  WORKSPACE_EDIT_STABLE_TTL_MS,
  type WorkspaceEditFileSystemDriver,
  type WorkspaceEditJournal,
  type WorkspaceEditJournalGuard,
  type WorkspaceEditJournalManifest,
  type WorkspaceEditPreparedLeg,
  type WorkspaceEditProgramStep,
  type WorkspaceEditRecoveryStep,
} from './workspace-edit-journal'
import { WorkspaceEditJournals } from './workspace-edit-journals'
import {
  WorkspaceEditPlanner,
  assertDisjointResourcePaths,
  type PreparedPlan,
  type StagedBlob,
} from './workspace-edit-planner'
import {
  WorkspaceEditProgram,
  invertRecoveryStep,
  type ProgramExecution,
  recoveryPaths,
} from './workspace-edit-program'
import { WorkspaceEditPublication, semanticOperationPaths } from './workspace-edit-publication'
import { WorkspaceEditResources, pathsOverlap } from './workspace-edit-resources'
import {
  isProvisionalWorkspaceEditState,
  type WorkspaceEditCategory,
  type WorkspaceEditHistoryEntry,
  type WorkspaceEditHistoryLeg,
  type WorkspaceEditHistoryResult,
  type WorkspaceEditPrepareRequest,
  type WorkspaceEditRecoverRequest,
  type WorkspaceEditRecoveryListResult,
  type WorkspaceEditRecoveryTarget,
  type WorkspaceEditReleaseRequest,
  type WorkspaceEditResult,
  type WorkspaceEditState,
  type WorkspaceEditStatusResult,
  type WorkspaceEditTransitionRequest,
} from '@workspace/contracts'
import { sameItems as sameStrings } from '@workspace/utils/collections'
import { slashPathsOverlap } from '@workspace/utils/slash-paths'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

export const WORKSPACE_EDIT_LEASE_MS = 60_000

const JOURNAL_ALLOCATION_MUTEX_KEY = 'journal-allocation'

type WorkspaceEditClock = () => number

export type WorkspaceEditControllerOptions = {
  readonly changes: FileChangeHub
  readonly clock?: WorkspaceEditClock
  /** A journal at the top of each drive, falling back to `journalRoot`. */
  readonly driveJournals?: boolean
  readonly driver?: WorkspaceEditFileSystemDriver
  /** The home journal: the fallback for drives whose top is not writable. */
  readonly journalRoot: string
  readonly mountTop?: (absolutePath: string, device: number) => Promise<string>
  readonly paths: WorkspacePaths
}

type OperationSlot = {
  cancelled: boolean
  digest?: string
  manifest?: WorkspaceEditJournalManifest
  prepare?: Promise<WorkspaceEditResult>
  requestFingerprint?: string
  tombstone?: WorkspaceEditResult
}

type WorkspaceLease = {
  expiresAt: number
  operationId: string
  root: string
  running: boolean
  timer?: ReturnType<typeof setTimeout>
}

type TransitionAction = (
  manifest: WorkspaceEditJournalManifest,
  transitionId: string,
) => Promise<WorkspaceEditJournalManifest>

type TransitionOptions = {
  readonly auditDetails?: (manifest: WorkspaceEditJournalManifest) => Record<string, unknown>
  readonly clearStagingAfter?: boolean
  readonly removeAfter?: boolean
}

type WorkspaceEditTransitionKind =
  | 'abort'
  | 'commit'
  | 'finalize'
  | 'recover'
  | 'redo'
  | 'release'
  | 'rollback'
  | 'undo'

export class WorkspaceEditController {
  readonly serverEpoch = randomUUID()
  private readonly resources: WorkspaceEditResources
  private readonly planner: WorkspaceEditPlanner
  private readonly program: WorkspaceEditProgram
  private readonly publication: WorkspaceEditPublication
  private readonly changes
  private readonly clock
  private readonly driver
  private readonly journals
  private readonly journalByOperation = new Map<string, WorkspaceEditJournal>()
  private readonly loadedJournals = new Map<WorkspaceEditJournal, Promise<void>>()
  private readonly leases = new Map<string, WorkspaceLease>()
  private readonly legacyMutations = new Set<string>()
  private readonly paths
  private readonly slots = new Map<string, OperationSlot>()
  private readonly transitionMutex = new AsyncKeyedMutex()
  private historySequence = 0
  private initializePromise?: Promise<void>

  constructor(options: WorkspaceEditControllerOptions) {
    this.paths = options.paths
    this.changes = options.changes
    this.clock = options.clock ?? Date.now
    this.driver = options.driver ?? nodeWorkspaceEditFileSystemDriver
    this.journals = new WorkspaceEditJournals({
      driveJournals: options.driveJournals ?? false,
      driver: this.driver,
      homeRoot: options.journalRoot,
      mountTop: options.mountTop,
      uid: process.getuid?.() ?? 0,
    })
    this.resources = new WorkspaceEditResources(this.paths, this.driver, this.journals)
    this.planner = new WorkspaceEditPlanner(this.resources)
    this.program = new WorkspaceEditProgram(
      this.driver,
      this.resources,
      (id) => this.journalOf(id),
      this.changes,
    )
    this.publication = new WorkspaceEditPublication(
      this.driver,
      this.resources,
      this.changes,
      this.serverEpoch,
    )
  }

  /** Path segment names the tree, search and watchers must never show. */
  get internalNames() {
    return this.journals.internalNames
  }

  ready() {
    return this.ensureInitialized()
  }

  prepare(body: WorkspaceEditPrepareRequest): Promise<WorkspaceEditResult> {
    recordWorkspaceEditRequest('prepare', body.operationId, {
      operationCount: body.operations.length,
    })
    const fingerprint = prepareFingerprint(body)
    const existing = this.slots.get(body.operationId)
    if (existing) return this.reusePrepare(existing, body, fingerprint)

    const slot: OperationSlot = {
      cancelled: false,
      digest: body.bodyDigest,
      requestFingerprint: fingerprint,
    }
    this.slots.set(body.operationId, slot)
    const prepare = this.prepareRegistered(slot, body)
    slot.prepare = prepare
    return prepare
  }

  async commit(body: WorkspaceEditTransitionRequest) {
    return this.runTransition('commit', body, ['prepared'], (manifest, transitionId) =>
      this.commitPrepared(manifest, transitionId),
    )
  }

  async finalize(body: WorkspaceEditTransitionRequest) {
    const result = await this.runTransition(
      'finalize',
      body,
      ['committed', 'undo-committed', 'redo-committed'],
      (manifest) => this.finalizeProvisional(manifest),
    )
    if (result.state === 'finalized') await this.afterForwardLanded(body.operationId)

    return result
  }

  abort(body: WorkspaceEditTransitionRequest): Promise<WorkspaceEditResult> {
    recordWorkspaceEditRequest('abort', body.operationId, {
      expectedGeneration: body.expectedGeneration,
      transitionId: body.transitionId,
    })
    const existing = this.slots.get(body.operationId)
    if (!existing) return this.installAbortTombstone(body)

    existing.cancelled = true
    if (existing.prepare) return this.abortPreparing(existing, body)
    if (existing.tombstone) return Promise.resolve(existing.tombstone)

    return this.runTransition(
      'abort',
      body,
      ['prepared'],
      (manifest) => this.abortPrepared(manifest),
      { clearStagingAfter: true },
    )
  }

  async rollback(body: WorkspaceEditTransitionRequest) {
    return this.runTransition(
      'rollback',
      body,
      ['committed', 'undo-committed', 'redo-committed'],
      (manifest, transitionId) => this.rollbackProvisional(manifest, transitionId),
    )
  }

  async undo(body: WorkspaceEditTransitionRequest) {
    return this.runTransition('undo', body, ['finalized', 'redone'], (manifest, transitionId) =>
      this.undoStable(manifest, transitionId),
    )
  }

  async redo(body: WorkspaceEditTransitionRequest) {
    return this.runTransition('redo', body, ['undone'], (manifest, transitionId) =>
      this.redoUndone(manifest, transitionId),
    )
  }

  async recover(body: WorkspaceEditRecoverRequest) {
    return this.runTransition('recover', body, ['partial'], (manifest, transitionId) =>
      this.recoverPartial(manifest, transitionId, body.recoveryTarget),
    )
  }

  async release(body: WorkspaceEditReleaseRequest) {
    return this.runTransition(
      'release',
      body,
      ['finalized', 'undone', 'redone', 'rolled-back', 'aborted', 'partial'],
      (manifest) => this.releaseOperation(manifest, body),
      { auditDetails: (manifest) => releaseAuditDetails(manifest, body), removeAfter: true },
    )
  }

  async status(operationId: string): Promise<WorkspaceEditStatusResult> {
    recordWorkspaceEditRequest('status', operationId)
    await this.ensureInitialized()
    const slot = this.slots.get(operationId)
    if (!slot) return { found: false, operationId, serverEpoch: this.serverEpoch }
    if (slot.tombstone) return { found: true, result: slot.tombstone }
    if (slot.manifest) return { found: true, result: await this.publication.result(slot.manifest) }

    return { found: true, result: preparingResult(operationId, this.serverEpoch) }
  }

  async recovery(workspace: string): Promise<WorkspaceEditRecoveryListResult> {
    recordWorkspaceEditRequest('recovery', undefined, { workspace })
    await this.ensureInitialized()
    const canonical = await this.resources.resolveWorkspace(workspace)
    await this.ensureJournalLoaded((await this.journals.forPath(canonical)).journal)
    const relativeWorkspace = toPosix(path.relative(this.paths.workspaceRootReal, canonical))
    const operations = this.manifests().filter((manifest) => manifest.state === 'partial')
    const summaries = []
    for (const manifest of operations) {
      if (manifest.workspace !== relativeWorkspace) continue
      summaries.push({
        generation: manifest.generation,
        operationId: manifest.operationId,
        recoveryTarget: manifest.recoveryTarget!,
        unrecoveredPaths: manifest.unrecoveredPaths,
        workspace: manifest.workspace,
      })
    }
    const sorted = summaries.sort((left, right) =>
      left.operationId.localeCompare(right.operationId),
    )

    return { operations: sorted, serverEpoch: this.serverEpoch }
  }

  /** The ordered undo and redo lists every window of this workspace reads. */
  async history(
    workspace: string,
    category: WorkspaceEditCategory,
  ): Promise<WorkspaceEditHistoryResult> {
    recordWorkspaceEditRequest('history', undefined, { category, workspace })
    await this.ensureInitialized()
    const canonical = await this.resources.resolveWorkspace(workspace)
    await this.ensureJournalLoaded((await this.journals.forPath(canonical)).journal)
    await this.reapExpired()
    const lists = await this.historyLists(canonical, category)
    recordRequestContext({
      workspaceEdit: { redoCount: lists.redo.length, undoCount: lists.undo.length },
    })

    return {
      redo: lists.redo.map(historyEntry),
      serverEpoch: this.serverEpoch,
      undo: lists.undo.map(historyEntry),
    }
  }

  async withLegacyMutation<T>(absolutePaths: readonly string[], mutation: () => Promise<T>) {
    await this.ensureInitialized()
    await this.reapExpired()
    const canonicalPaths = absolutePaths.map((input) => this.resources.canonicalMutationPath(input))
    this.assertLegacyMutationAvailable(canonicalPaths)
    for (const target of canonicalPaths) this.legacyMutations.add(target)

    try {
      return await mutation()
    } finally {
      for (const target of canonicalPaths) this.legacyMutations.delete(target)
    }
  }

  async close() {
    for (const lease of this.leases.values()) clearTimeout(lease.timer)
    this.leases.clear()
    await this.initializePromise
  }

  private reusePrepare(
    slot: OperationSlot,
    body: WorkspaceEditPrepareRequest,
    fingerprint: string,
  ) {
    if (slot.tombstone) return Promise.resolve(slot.tombstone)
    if (slot.digest !== body.bodyDigest || slot.requestFingerprint !== fingerprint) {
      return Promise.reject(new FsError('WORKSPACE_EDIT_INVALID'))
    }
    if (slot.prepare) return slot.prepare
    if (!slot.manifest) return Promise.reject(new FsError('WORKSPACE_EDIT_NOT_FOUND'))

    return this.publication.result(slot.manifest)
  }

  private async prepareRegistered(slot: OperationSlot, body: WorkspaceEditPrepareRequest) {
    try {
      await this.ensureInitialized()
      await this.reapExpired()
      this.assertNotCancelled(slot)
      const workspaceAbsolute = await this.resources.resolveWorkspace(body.workspace)
      assertDisjointResourcePaths(body.operations)
      const placement = await this.journals.forPath(workspaceAbsolute)
      await this.ensureJournalLoaded(placement.journal)
      this.journalByOperation.set(body.operationId, placement.journal)
      const plan = await this.planner.preparePlan(body, workspaceAbsolute, placement)
      this.assertNotCancelled(slot)
      this.acquireLease(body.operationId, plan.workspaceAbsolute)
      this.assertNotCancelled(slot)
      const manifest = await this.allocatePreparedJournal(slot, body, plan)
      this.assertNotCancelled(slot)
      slot.manifest = manifest
      this.renewLease(manifest.operationId)
      const result = await this.publication.result(manifest)
      this.assertNotCancelled(slot)
      slot.prepare = undefined
      recordWorkspaceEditOutcome('prepare', result)
      return result
    } catch (error) {
      if (slot.cancelled) return this.finishCancelledPrepare(slot, body.operationId)
      await this.cleanupFailedPrepare(body.operationId)
      this.slots.delete(body.operationId)
      throw normalizeWorkspaceEditError(error)
    }
  }

  private async allocatePreparedJournal(
    slot: OperationSlot,
    body: WorkspaceEditPrepareRequest,
    plan: PreparedPlan,
  ) {
    const release = await this.transitionMutex.acquire(JOURNAL_ALLOCATION_MUTEX_KEY)
    try {
      this.assertQuota(plan)
      await plan.placement.journal.createOperation(body.operationId)
      this.assertNotCancelled(slot)
      await this.persistStages(body.operationId, plan.blobs, slot)
      const manifest = preparedManifest(body, plan, this.clock())
      await plan.placement.journal.persist(manifest)
      return manifest
    } finally {
      release()
    }
  }

  private async persistStages(
    operationId: string,
    blobs: readonly StagedBlob[],
    slot: OperationSlot,
  ) {
    for (const blob of blobs) {
      await this.journalOf(operationId).writeStage(operationId, blob.name, blob.bytes)
      this.assertNotCancelled(slot)
    }
  }

  private async finishCancelledPrepare(slot: OperationSlot, operationId: string) {
    await this.journalByOperation.get(operationId)?.remove(operationId)
    this.releaseLease(operationId)
    const result = abortedResult(operationId, this.serverEpoch, 1)
    slot.prepare = undefined
    slot.tombstone = result
    recordWorkspaceEditOutcome('prepare', result)
    return result
  }

  private async cleanupFailedPrepare(operationId: string) {
    await this.journalByOperation
      .get(operationId)
      ?.remove(operationId)
      .catch(() => undefined)
    this.journalByOperation.delete(operationId)
    this.releaseLease(operationId)
  }

  private assertNotCancelled(slot: OperationSlot) {
    if (slot.cancelled) throw new FsError('WORKSPACE_EDIT_STALE')
  }

  private installAbortTombstone(body: WorkspaceEditTransitionRequest) {
    if (body.expectedGeneration !== 0) {
      return Promise.reject(new FsError('WORKSPACE_EDIT_STALE'))
    }

    const result = abortedResult(body.operationId, this.serverEpoch, 0)
    this.slots.set(body.operationId, { cancelled: true, tombstone: result })
    recordWorkspaceEditOutcome('abort', result)
    return Promise.resolve(result)
  }

  private async abortPreparing(slot: OperationSlot, body: WorkspaceEditTransitionRequest) {
    if (body.expectedGeneration !== 0) throw new FsError('WORKSPACE_EDIT_STALE')
    const result = await slot.prepare!
    if (result.state !== 'aborted') throw new FsError('WORKSPACE_EDIT_STALE')

    recordWorkspaceEditOutcome('abort', result)
    return result
  }

  private async runTransition(
    kind: WorkspaceEditTransitionKind,
    body: WorkspaceEditTransitionRequest,
    allowedStates: readonly WorkspaceEditState[],
    action: TransitionAction,
    options: TransitionOptions = {},
  ) {
    recordWorkspaceEditRequest(kind, body.operationId, {
      expectedGeneration: body.expectedGeneration,
      transitionId: body.transitionId,
    })
    await this.ensureInitialized()
    await this.reapExpired()
    const release = await this.transitionMutex.acquire(body.operationId)
    try {
      return await this.runTransitionLocked(kind, body, allowedStates, action, options)
    } finally {
      release()
    }
  }

  private async runTransitionLocked(
    kind: WorkspaceEditTransitionKind,
    body: WorkspaceEditTransitionRequest,
    allowedStates: readonly WorkspaceEditState[],
    action: TransitionAction,
    options: TransitionOptions,
  ) {
    const slot = this.slots.get(body.operationId)
    if (!slot?.manifest) throw new FsError('WORKSPACE_EDIT_NOT_FOUND')
    const cached = cachedTransition(slot.manifest, kind, body)
    if (cached) {
      if (options.clearStagingAfter || shouldClearTerminalStaging(cached.state)) {
        await this.journalOf(body.operationId).clearStaging(body.operationId)
      }
      if (options.removeAfter && cached.state === 'released') {
        await this.journalOf(body.operationId).remove(body.operationId)
      }
      recordWorkspaceEditOutcome(kind, cached)
      return cached
    }
    if (slot.manifest.generation !== body.expectedGeneration) {
      throw new FsError('WORKSPACE_EDIT_STALE')
    }
    if (!allowedStates.includes(slot.manifest.state)) throw new FsError('WORKSPACE_EDIT_STALE')

    this.assertTransitionIdUnused(slot.manifest, kind, body)
    await this.enterTransitionLease(slot.manifest)
    try {
      const previousManifest = slot.manifest
      const next = await action(previousManifest, body.transitionId)
      const result = await this.publication.result(next)
      const cachedManifest = cacheTransition(next, kind, body, result, this.clock())
      await this.journalOf(cachedManifest.operationId).persist(cachedManifest)
      slot.manifest = cachedManifest
      await this.publication.publishTransitionOutcome(cachedManifest)
      this.finishTransitionLease(cachedManifest)
      if (options.clearStagingAfter || shouldClearTerminalStaging(cachedManifest.state)) {
        await this.journalOf(cachedManifest.operationId).clearStaging(cachedManifest.operationId)
      }
      if (options.removeAfter && cachedManifest.state === 'released') {
        await this.journalOf(cachedManifest.operationId).remove(cachedManifest.operationId)
      }

      recordWorkspaceEditOutcome(kind, result, options.auditDetails?.(previousManifest))
      return result
    } catch (error) {
      this.finishTransitionLease(slot.manifest)
      throw error
    }
  }

  private assertTransitionIdUnused(
    manifest: WorkspaceEditJournalManifest,
    kind: WorkspaceEditTransitionKind,
    body: WorkspaceEditTransitionRequest,
  ) {
    const existing = manifest.transitionResults[body.transitionId]
    if (!existing) return
    if (existing.fingerprint === transitionFingerprint(kind, body)) return

    throw new FsError('WORKSPACE_EDIT_INVALID')
  }

  private async enterTransitionLease(manifest: WorkspaceEditJournalManifest) {
    const workspace = this.resources.workspaceAbsolute(manifest)
    const lease = this.leases.get(manifest.operationId)
    if (!lease) this.acquireLease(manifest.operationId, workspace)
    const active = this.leases.get(manifest.operationId)!
    active.running = true
    clearTimeout(active.timer)
    active.timer = undefined
  }

  private finishTransitionLease(manifest: WorkspaceEditJournalManifest) {
    const lease = this.leases.get(manifest.operationId)
    if (lease) lease.running = false
    if (isLeaseHoldingState(manifest.state)) {
      this.renewLease(manifest.operationId)
      return
    }

    this.releaseLease(manifest.operationId)
  }

  private async commitPrepared(
    manifest: WorkspaceEditJournalManifest,
    transitionId: string,
  ): Promise<WorkspaceEditJournalManifest> {
    await this.resources.revalidateGuards(manifest)
    this.publication.beginBarrier(manifest)
    const active = withActiveTransition(manifest, 'forward', transitionId)
    await this.journalOf(active.operationId).persist(active)
    const execution = await this.program.executeProgram(
      active,
      await this.program.forwardProgram(active),
      'forward',
      transitionId,
    )
    if (!execution.ok) return this.compensateFailure(active, execution, 'rolled-back', transitionId)

    try {
      return advanceManifest(active, 'committed', this.clock(), {
        activeTransition: undefined,
        eventPublication: 'pending',
        forwardGuards: await this.resources.snapshotCurrentGuards(active),
      })
    } catch (error) {
      return this.compensateFailure(
        active,
        { error, ok: false, remaining: [], steps: execution.steps },
        'rolled-back',
        transitionId,
      )
    }
  }

  private async finalizeProvisional(manifest: WorkspaceEditJournalManifest) {
    const state = finalizedState(manifest.state)
    this.historySequence += 1
    const next = advanceManifest(manifest, state, this.clock(), {
      eventPublication: 'published',
      historySequence: this.historySequence,
      provisionalFrom: undefined,
    })
    return next
  }

  /**
   * A new operation empties its history's redo list. One that moves, creates or deletes
   * resources also evicts every file operation it touches, and whatever those depended on:
   * their inverses no longer describe the disk.
   */
  private async afterForwardLanded(operationId: string) {
    const manifest = this.slots.get(operationId)?.manifest
    if (!manifest) return
    const older = this.manifests()
      .filter((candidate) => candidate.workspace === manifest.workspace)
      .filter((candidate) => candidate.historySequence < manifest.historySequence)
      .filter((candidate) => WORKSPACE_EDIT_STABLE_STATES.has(candidate.state))
      .sort((left, right) => right.historySequence - left.historySequence)
    const cleared = older
      .filter((candidate) => candidate.category === manifest.category)
      .filter((candidate) => candidate.state === 'undone')
    const evicted =
      manifest.category === 'file-operation' ? [] : dependentFileOperations(manifest, older)
    for (const candidate of cleared.concat(evicted)) await this.releaseStable(candidate.operationId)
    if (cleared.length === 0 && evicted.length === 0) return

    recordRequestContext({
      workspaceEdit: {
        clearedRedoOperationIds: cleared.map((candidate) => candidate.operationId),
        evictedOperationIds: evicted.map((candidate) => candidate.operationId),
      },
    })
  }

  private async releaseStable(operationId: string) {
    const release = await this.transitionMutex.acquire(operationId)
    try {
      const slot = this.slots.get(operationId)
      const manifest = slot?.manifest
      if (!slot || !manifest || !WORKSPACE_EDIT_STABLE_STATES.has(manifest.state)) return

      await this.journalOf(operationId).remove(operationId)
      this.changes.forgetTransactionResults(operationId)
      slot.manifest = advanceManifest(manifest, 'released', this.clock(), {
        eventPublication: 'suppressed',
      })
    } finally {
      release()
    }
  }

  private manifests() {
    return Array.from(this.slots.values())
      .map((slot) => slot.manifest)
      .filter((manifest): manifest is WorkspaceEditJournalManifest => Boolean(manifest))
  }

  private async historyLists(canonicalWorkspace: string, category: WorkspaceEditCategory) {
    const workspace = toPosix(path.relative(this.paths.workspaceRootReal, canonicalWorkspace))
    const entries = this.manifests()
      .filter((manifest) => manifest.category === category && manifest.workspace === workspace)
      .sort((left, right) => right.historySequence - left.historySequence)

    return {
      redo: entries.filter((manifest) => manifest.state === 'undone'),
      undo: entries.filter(
        (manifest) => manifest.state === 'finalized' || manifest.state === 'redone',
      ),
    }
  }

  /** Two windows read one list; reversing anything but its head would reorder history under them. */
  private async assertHistoryHead(
    manifest: WorkspaceEditJournalManifest,
    direction: 'redo' | 'undo',
  ) {
    if (manifest.category !== 'file-operation') return
    const lists = await this.historyLists(
      this.resources.workspaceAbsolute(manifest),
      manifest.category,
    )
    const head = lists[direction][0]
    if (head?.operationId === manifest.operationId) return

    throw new FsError('WORKSPACE_EDIT_NOT_HEAD', undefined, undefined, {
      fix: `Reload the file history and ${direction} the newest operation first.`,
      internal: { direction, headOperationId: head?.operationId ?? null },
      why: `Another window has ${direction === 'undo' ? 'done' : 'undone'} a newer file operation since this one.`,
    })
  }

  private async abortPrepared(manifest: WorkspaceEditJournalManifest) {
    const next = advanceManifest(manifest, 'aborted', this.clock(), {
      eventPublication: 'suppressed',
    })
    return next
  }

  private async rollbackProvisional(manifest: WorkspaceEditJournalManifest, transitionId: string) {
    if (manifest.state === 'committed') {
      return this.runProgramTransition(manifest, transitionId, 'reverse', 'rolled-back')
    }
    if (manifest.state === 'redo-committed') {
      return this.runProgramTransition(manifest, transitionId, 'reverse', 'undone')
    }

    return this.runProgramTransition(
      manifest,
      transitionId,
      'forward',
      manifest.provisionalFrom ?? 'finalized',
    )
  }

  private async undoStable(
    manifest: WorkspaceEditJournalManifest,
    transitionId: string,
  ): Promise<WorkspaceEditJournalManifest> {
    await this.assertHistoryHead(manifest, 'undo')
    await this.revalidateDirectionState(manifest, 'forward')
    await this.assertTransitionQuota(manifest, await this.program.reverseProgram(manifest))
    this.publication.beginBarrier(manifest)
    const next = await this.runProgramTransition(
      manifest,
      transitionId,
      'reverse',
      'undo-committed',
    )
    if (next.state !== 'undo-committed') return next

    return {
      ...next,
      provisionalFrom: manifest.state === 'redone' ? 'redone' : 'finalized',
    }
  }

  private async redoUndone(manifest: WorkspaceEditJournalManifest, transitionId: string) {
    await this.assertHistoryHead(manifest, 'redo')
    await this.revalidateDirectionState(manifest, 'reverse')
    await this.assertTransitionQuota(manifest, await this.program.forwardProgram(manifest))
    this.publication.beginBarrier(manifest)
    return this.runProgramTransition(manifest, transitionId, 'forward', 'redo-committed')
  }

  private async runProgramTransition(
    manifest: WorkspaceEditJournalManifest,
    transitionId: string,
    direction: 'forward' | 'reverse',
    successState: WorkspaceEditState,
  ) {
    const active = withActiveTransition(manifest, direction, transitionId)
    await this.journalOf(active.operationId).persist(active)
    const steps =
      direction === 'forward'
        ? await this.program.forwardProgram(active)
        : await this.program.reverseProgram(active)
    const execution = await this.program.executeProgram(active, steps, direction, transitionId)
    if (!execution.ok) {
      const recoveryTarget = compensationTarget(manifest, direction)
      return this.compensateFailure(active, execution, recoveryTarget, transitionId)
    }

    try {
      return advanceManifest(active, successState, this.clock(), {
        activeTransition: undefined,
        eventPublication: 'pending',
        stagedBytes: await this.journalHeldBytes(active),
        ...directionGuardChange(direction, await this.resources.snapshotCurrentGuards(active)),
      })
    } catch (error) {
      return this.compensateFailure(
        active,
        { error, ok: false, remaining: [], steps: execution.steps },
        compensationTarget(manifest, direction),
        transitionId,
      )
    }
  }

  private async compensateFailure(
    manifest: WorkspaceEditJournalManifest,
    execution: Extract<ProgramExecution, { ok: false }>,
    recoveryTarget: WorkspaceEditRecoveryTarget,
    transitionId: string,
  ) {
    const compensation = await this.program.compensate(manifest, execution.steps, transitionId)
    if (!compensation.ok) {
      const partial = advanceManifest(manifest, 'partial', this.clock(), {
        activeTransition: undefined,
        eventPublication: 'published',
        recoveryProgram: compensation.remaining,
        recoveryGuards: await this.resources.snapshotRecoveryGuards(manifest),
        recoveryTarget,
        unrecoveredPaths: recoveryPaths(compensation.remaining),
      })
      this.releaseLease(manifest.operationId)
      return partial
    }

    const restored = advanceManifest(manifest, recoveryTarget, this.clock(), {
      activeTransition: undefined,
      eventPublication: 'suppressed',
      recoveryProgram: undefined,
      recoveryGuards: undefined,
      recoveryTarget: undefined,
      rolledBackPaths: manifest.affectedPaths,
      unrecoveredPaths: [],
    })
    return restored
  }

  private async recoverPartial(
    manifest: WorkspaceEditJournalManifest,
    transitionId: string,
    recoveryTarget: WorkspaceEditRecoveryTarget,
  ) {
    if (manifest.recoveryTarget !== recoveryTarget) throw new FsError('WORKSPACE_EDIT_STALE')
    const program = manifest.recoveryProgram ?? []
    const recoveryGuards = manifest.recoveryGuards ?? []
    if (program.length > 0 && recoveryGuards.length === 0) {
      throw new FsError('WORKSPACE_EDIT_STALE')
    }
    await this.resources.revalidateRecordedGuards(manifest, recoveryGuards)
    await this.program.preflightRecovery(manifest, program)
    this.publication.beginBarrier(manifest)
    const execution = await this.program.executeRecoveryProgram(manifest, program, transitionId)
    if (!execution.ok) {
      const partial = advanceManifest(manifest, 'partial', this.clock(), {
        eventPublication: 'published',
        recoveryProgram: execution.remaining,
        recoveryGuards: await this.resources.snapshotRecoveryGuards(manifest),
        unrecoveredPaths: recoveryPaths(execution.remaining),
      })
      return partial
    }

    const recovered = advanceManifest(manifest, recoveryTarget, this.clock(), {
      eventPublication: recoveryTarget === 'rolled-back' ? 'suppressed' : 'published',
      recoveryProgram: undefined,
      recoveryGuards: undefined,
      recoveryTarget: undefined,
      rolledBackPaths: manifest.affectedPaths,
      unrecoveredPaths: [],
    })
    return recovered
  }

  private async releaseOperation(
    manifest: WorkspaceEditJournalManifest,
    body: WorkspaceEditReleaseRequest,
  ) {
    if (manifest.state === 'partial') this.assertPartialAcknowledgement(manifest, body)

    return advanceManifest(manifest, 'released', this.clock(), {
      eventPublication: 'suppressed',
      recoveryGuards: undefined,
      recoveryProgram: undefined,
      recoveryTarget: undefined,
      unrecoveredPaths: [],
    })
  }

  private assertPartialAcknowledgement(
    manifest: WorkspaceEditJournalManifest,
    body: WorkspaceEditReleaseRequest,
  ) {
    const acknowledgement = body.acknowledgePartial
    if (!acknowledgement) throw new FsError('WORKSPACE_EDIT_PARTIAL')
    if (acknowledgement.generation !== manifest.generation) {
      throw new FsError('WORKSPACE_EDIT_STALE')
    }
    if (!sameStrings(acknowledgement.unrecoveredPaths, manifest.unrecoveredPaths)) {
      throw new FsError('WORKSPACE_EDIT_STALE')
    }
  }

  /**
   * An undo parks what a create or copy made, a redo re-stages what a delete took, and either
   * may have grown since the operation ran; measure it at the moment it moves.
   */
  private async assertTransitionQuota(
    manifest: WorkspaceEditJournalManifest,
    steps: readonly WorkspaceEditProgramStep[],
  ) {
    let incoming = 0
    for (const step of steps) {
      if (step.kind !== 'move' || !step.to.startsWith('journal:')) continue
      if (!step.from.startsWith('workspace:')) continue
      const source = this.program.resolvePathReference(manifest, step.from)
      const stats = await statOptionalVia(this.driver.lstat, source)
      if (!stats) continue
      const remaining = MAX_WORKSPACE_EDIT_OPERATION_BYTES - incoming
      incoming += stats.isDirectory()
        ? await this.resources.measureTree(source, remaining)
        : stats.size
    }
    if (incoming === 0) return
    if (incoming > MAX_WORKSPACE_EDIT_OPERATION_BYTES) {
      throw quotaError('transition', incoming, MAX_WORKSPACE_EDIT_OPERATION_BYTES, 0)
    }
    const held = this.heldBytes(this.journalOf(manifest.operationId), manifest.operationId)
    if (held + incoming <= MAX_WORKSPACE_EDIT_JOURNAL_BYTES) return

    throw quotaError('transition', incoming, MAX_WORKSPACE_EDIT_JOURNAL_BYTES, held)
  }

  private heldBytes(journal: WorkspaceEditJournal, exceptOperationId?: string) {
    return this.manifests()
      .filter((manifest) => manifest.operationId !== exceptOperationId)
      .filter((manifest) => this.journalByOperation.get(manifest.operationId) === journal)
      .filter((manifest) => holdsStaging(manifest.state))
      .reduce((total, manifest) => total + manifest.stagedBytes, 0)
  }

  /** What this operation's journal holds right now: staged writes and parked resources. */
  private async journalHeldBytes(manifest: WorkspaceEditJournalManifest) {
    const journal = this.journalOf(manifest.operationId)
    const stage = journal.storedPath(manifest.operationId, 'stage')
    if (!(await statOptionalVia(this.driver.lstat, stage))) return 0

    return this.resources.measureTree(stage, Number.POSITIVE_INFINITY)
  }

  private assertQuota(plan: PreparedPlan) {
    if (plan.stagedBytes > MAX_WORKSPACE_EDIT_OPERATION_BYTES) {
      throw quotaError('operation', plan.stagedBytes, MAX_WORKSPACE_EDIT_OPERATION_BYTES, 0)
    }
    const held = this.heldBytes(plan.placement.journal)
    if (held + plan.stagedBytes <= MAX_WORKSPACE_EDIT_JOURNAL_BYTES) return

    throw quotaError('journal', plan.stagedBytes, MAX_WORKSPACE_EDIT_JOURNAL_BYTES, held)
  }

  private async revalidateDirectionState(
    manifest: WorkspaceEditJournalManifest,
    currentDirection: 'forward' | 'reverse',
  ) {
    const guards = currentDirection === 'forward' ? manifest.forwardGuards : manifest.reverseGuards
    if (!guards) throw new FsError('WORKSPACE_EDIT_STALE')
    await this.resources.revalidateRecordedGuards(manifest, guards)
    const steps =
      currentDirection === 'forward'
        ? await this.program.reverseProgram(manifest)
        : await this.program.forwardProgram(manifest)
    await this.program.preflightProgram(
      manifest,
      steps.map((step) => ({ direction: currentDirection, step })),
    )
  }

  private acquireLease(operationId: string, root: string) {
    this.assertWorkspaceLeaseAvailable(operationId, root)
    const lease: WorkspaceLease = {
      expiresAt: this.clock() + WORKSPACE_EDIT_LEASE_MS,
      operationId,
      root,
      running: false,
    }
    this.leases.set(operationId, lease)
    this.scheduleLease(lease)
  }

  private assertWorkspaceLeaseAvailable(operationId: string, root: string) {
    for (const lease of this.leases.values()) {
      if (lease.operationId === operationId) continue
      if (pathsOverlap(lease.root, root)) throw new FsError('WORKSPACE_EDIT_BUSY')
    }
    for (const mutation of this.legacyMutations) {
      if (pathsOverlap(mutation, root)) throw new FsError('WORKSPACE_EDIT_BUSY')
    }
  }

  private assertLegacyMutationAvailable(targets: readonly string[]) {
    for (const lease of this.leases.values()) {
      if (targets.some((target) => pathsOverlap(target, lease.root))) {
        throw new FsError('WORKSPACE_EDIT_BUSY')
      }
    }
    for (const mutation of this.legacyMutations) {
      if (targets.some((target) => pathsOverlap(target, mutation))) {
        throw new FsError('WORKSPACE_EDIT_BUSY')
      }
    }
  }

  private renewLease(operationId: string) {
    const lease = this.leases.get(operationId)
    if (!lease) return

    clearTimeout(lease.timer)
    lease.expiresAt = this.clock() + WORKSPACE_EDIT_LEASE_MS
    this.scheduleLease(lease)
  }

  private scheduleLease(lease: WorkspaceLease) {
    const delay = Math.max(0, lease.expiresAt - this.clock())
    lease.timer = setTimeout(() => {
      runDetached(() => this.expireLease(lease.operationId), {
        area: 'fs',
        operation: 'workspace_edit_expire_lease',
        operationId: lease.operationId,
      })
    }, delay)
    lease.timer.unref?.()
  }

  private releaseLease(operationId: string) {
    const lease = this.leases.get(operationId)
    if (!lease) return
    clearTimeout(lease.timer)
    this.leases.delete(operationId)
  }

  private async reapExpired() {
    const expired = Array.from(this.leases.values()).filter(
      (lease) => !lease.running && lease.expiresAt <= this.clock(),
    )
    for (const lease of expired) await this.expireLease(lease.operationId)
    await this.reapExpiredStableJournals()
  }

  private async reapExpiredStableJournals() {
    const expired = Array.from(this.slots.values())
      .map((slot) => slot.manifest)
      .filter((manifest): manifest is WorkspaceEditJournalManifest => Boolean(manifest))
      .filter((manifest) => WORKSPACE_EDIT_STABLE_STATES.has(manifest.state))
      .filter((manifest) => manifest.touchedAt + WORKSPACE_EDIT_STABLE_TTL_MS <= this.clock())

    for (const manifest of expired) {
      await this.journalOf(manifest.operationId).remove(manifest.operationId)
      this.changes.forgetTransactionResults(manifest.operationId)
      const slot = this.slots.get(manifest.operationId)
      if (!slot) continue
      slot.manifest = advanceManifest(manifest, 'released', this.clock())
    }
  }

  private async expireLease(operationId: string) {
    const release = await this.transitionMutex.acquire(operationId)
    try {
      await this.expireLeaseLocked(operationId)
    } finally {
      release()
    }
  }

  private async expireLeaseLocked(operationId: string) {
    const lease = this.leases.get(operationId)
    if (!lease || lease.running || lease.expiresAt > this.clock()) return
    const slot = this.slots.get(operationId)
    if (!slot?.manifest) {
      this.releaseLease(operationId)
      return
    }
    if (slot.manifest.state === 'prepared') {
      const next = advanceManifest(slot.manifest, 'aborted', this.clock(), {
        eventPublication: 'suppressed',
      })
      await this.journalOf(next.operationId).persist(next)
      slot.manifest = next
      this.releaseLease(operationId)
      await this.journalOf(operationId).clearStaging(operationId)
      return
    }
    if (!isProvisionalWorkspaceEditState(slot.manifest.state)) return

    const transitionId = randomUUID()
    const next = await this.rollbackProvisional(slot.manifest, transitionId)
    await this.journalOf(next.operationId).persist(next)
    slot.manifest = next
    await this.publication.publishTransitionOutcome(next)
    if (shouldClearTerminalStaging(next.state)) {
      await this.journalOf(operationId).clearStaging(operationId)
    }
    this.finishTransitionLease(next)
  }

  private async ensureInitialized() {
    this.initializePromise ??= this.initialize()
    return this.initializePromise
  }

  private async initialize() {
    await this.ensureJournalLoaded((await this.journals.homeJournal()).journal)
  }

  /** Replays a journal's crash recovery the first time any operation needs it. */
  private ensureJournalLoaded(journal: WorkspaceEditJournal) {
    let loaded = this.loadedJournals.get(journal)
    if (!loaded) {
      loaded = this.loadJournal(journal)
      this.loadedJournals.set(journal, loaded)
    }

    return loaded
  }

  private async loadJournal(journal: WorkspaceEditJournal) {
    await journal.initialize()
    const manifests = await journal.list()
    for (const manifest of manifests) {
      this.journalByOperation.set(manifest.operationId, journal)
      this.historySequence = Math.max(this.historySequence, manifest.historySequence)
    }
    for (const manifest of manifests) await this.recoverStartupManifest(manifest)
  }

  private journalOf(operationId: string) {
    const journal = this.journalByOperation.get(operationId)
    if (!journal) throw new FsError('WORKSPACE_EDIT_NOT_FOUND')

    return journal
  }

  private async recoverStartupManifest(manifest: WorkspaceEditJournalManifest) {
    if (manifest.activeTransition) {
      const previousState = manifest.activeTransition.previousState
      if (await this.recoverActiveTransition(manifest)) return

      const restored = {
        ...manifest,
        activeTransition: undefined,
        state: previousState,
      }
      await this.journalOf(restored.operationId).persist(restored)
      await this.recoverStartupManifest(restored)
      return
    }
    if (manifest.state === 'partial') {
      this.slots.set(manifest.operationId, { cancelled: false, manifest })
      return
    }
    if (WORKSPACE_EDIT_STABLE_STATES.has(manifest.state)) {
      // The file history outlives a restart; every window reads it from here.
      const retained = manifest.touchedAt + WORKSPACE_EDIT_STABLE_TTL_MS > this.clock()
      if (manifest.category === 'file-operation' && retained) {
        this.slots.set(manifest.operationId, { cancelled: false, manifest })
        return
      }
      await this.journalOf(manifest.operationId).remove(manifest.operationId)
      return
    }
    if (manifest.state === 'prepared' || manifest.state === 'preparing') {
      await this.journalOf(manifest.operationId).remove(manifest.operationId)
      return
    }
    if (manifest.state === 'committed') {
      await this.recoverStartupDirection(manifest, 'reverse', 'rolled-back')
      return
    }
    if (manifest.state === 'redo-committed') {
      await this.recoverStartupDirection(manifest, 'reverse', 'undone')
      return
    }
    if (manifest.state === 'undo-committed') {
      await this.recoverStartupDirection(
        manifest,
        'forward',
        manifest.provisionalFrom ?? 'finalized',
      )
      return
    }

    await this.journalOf(manifest.operationId).remove(manifest.operationId)
  }

  private async recoverActiveTransition(manifest: WorkspaceEditJournalManifest) {
    if (!manifest.activeTransition) return false
    const records = await this.journalOf(manifest.operationId).records(manifest.operationId)
    const compensatedSteps = new Set(
      records
        .filter((record) => record.type === 'compensated')
        .filter((record) => record.transitionId === manifest.activeTransition!.transitionId)
        .map((record) => record.stepIndex),
    )
    const intents = records
      .filter((record) => record.type === 'intent')
      .filter((record) => record.transitionId === manifest.activeTransition!.transitionId)
      .filter((record) => !compensatedSteps.has(record.stepIndex))
    const executed: WorkspaceEditRecoveryStep[] = []
    let ambiguous = false
    for (const intent of intents) {
      if (await this.program.intentGuardsCurrentlyMatch(manifest, intent.after)) {
        executed.push({ direction: intent.direction, step: intent.step })
        continue
      }
      if (await this.program.intentGuardsCurrentlyMatch(manifest, intent.before)) continue

      ambiguous = true
      executed.push({ direction: intent.direction, step: intent.step })
    }
    if (ambiguous) {
      await this.persistStartupPartial(manifest, executed)
      return true
    }
    const compensation = await this.program.compensate(
      manifest,
      executed,
      manifest.activeTransition.transitionId,
    )
    if (compensation.ok) return false

    const partial = advanceManifest(manifest, 'partial', this.clock(), {
      activeTransition: undefined,
      recoveryGuards: await this.resources.snapshotRecoveryGuards(manifest),
      recoveryProgram: compensation.remaining,
      recoveryTarget: compensationTarget(manifest, manifest.activeTransition.direction),
      unrecoveredPaths: recoveryPaths(compensation.remaining),
    })
    await this.journalOf(partial.operationId).persist(partial)
    this.slots.set(partial.operationId, { cancelled: false, manifest: partial })
    return true
  }

  private async persistStartupPartial(
    manifest: WorkspaceEditJournalManifest,
    executed: readonly WorkspaceEditRecoveryStep[],
  ) {
    const recoveryProgram = executed.map(invertRecoveryStep).reverse()
    const partial = advanceManifest(manifest, 'partial', this.clock(), {
      activeTransition: undefined,
      recoveryGuards: await this.resources.snapshotRecoveryGuards(manifest),
      recoveryProgram,
      recoveryTarget: compensationTarget(manifest, manifest.activeTransition!.direction),
      unrecoveredPaths: recoveryPaths(recoveryProgram),
    })
    await this.journalOf(partial.operationId).persist(partial)
    this.slots.set(partial.operationId, { cancelled: false, manifest: partial })
  }

  private async recoverStartupDirection(
    manifest: WorkspaceEditJournalManifest,
    direction: 'forward' | 'reverse',
    target: WorkspaceEditState,
  ) {
    const steps =
      direction === 'forward'
        ? await this.program.forwardProgram(manifest)
        : await this.program.reverseProgram(manifest)
    const guards = direction === 'forward' ? manifest.reverseGuards : manifest.forwardGuards
    if (!guards || !(await this.recordedGuardsCurrentlyMatch(manifest, guards))) {
      await this.persistStartupRecoveryPartial(manifest, direction, steps, target)
      return
    }
    const execution = await this.program.executeProgram(manifest, steps, direction, randomUUID())
    if (!execution.ok) {
      await this.persistStartupRecoveryPartial(manifest, direction, execution.remaining, target)
      return
    }
    if (manifest.category === 'file-operation' && WORKSPACE_EDIT_STABLE_STATES.has(target)) {
      await this.persistStartupHistoryState(manifest, direction, target)
      return
    }

    await this.journalOf(manifest.operationId).remove(manifest.operationId)
  }

  /**
   * An interrupted undo or redo of a file operation lands back where it started, still in the
   * history: its journal holds whatever the undo parked, and removing it would delete that.
   */
  private async persistStartupHistoryState(
    manifest: WorkspaceEditJournalManifest,
    direction: 'forward' | 'reverse',
    target: WorkspaceEditState,
  ) {
    const recovered = advanceManifest(manifest, target, this.clock(), {
      activeTransition: undefined,
      eventPublication: 'published',
      provisionalFrom: undefined,
      stagedBytes: await this.journalHeldBytes(manifest),
      ...directionGuardChange(direction, await this.resources.snapshotCurrentGuards(manifest)),
    })
    await this.journalOf(recovered.operationId).persist(recovered)
    this.slots.set(recovered.operationId, { cancelled: false, manifest: recovered })
  }

  private async recordedGuardsCurrentlyMatch(
    manifest: WorkspaceEditJournalManifest,
    guards: readonly WorkspaceEditJournalGuard[],
  ) {
    try {
      await this.resources.revalidateRecordedGuards(manifest, guards)
      return true
    } catch {
      return false
    }
  }

  private async persistStartupRecoveryPartial(
    manifest: WorkspaceEditJournalManifest,
    direction: 'forward' | 'reverse',
    steps: readonly WorkspaceEditProgramStep[],
    target: WorkspaceEditState,
  ) {
    const recoveryProgram = steps.map((step) => ({ direction, step }))
    const partial = advanceManifest(manifest, 'partial', this.clock(), {
      recoveryGuards: await this.resources.snapshotRecoveryGuards(manifest),
      recoveryProgram,
      recoveryTarget: target as WorkspaceEditRecoveryTarget,
      unrecoveredPaths: recoveryPaths(recoveryProgram),
    })
    await this.journalOf(partial.operationId).persist(partial)
    this.slots.set(partial.operationId, { cancelled: false, manifest: partial })
  }
}

function preparedManifest(
  body: WorkspaceEditPrepareRequest,
  plan: PreparedPlan,
  now: number,
): WorkspaceEditJournalManifest {
  return {
    affectedPaths: plan.affectedPaths,
    bodyDigest: body.bodyDigest,
    category: body.category,
    createdAt: now,
    eventPublication: 'pending',
    generation: 1,
    guards: plan.guards,
    historySequence: 0,
    label: body.label,
    legs: plan.legs,
    operationId: body.operationId,
    rolledBackPaths: [],
    stagedBytes: plan.stagedBytes,
    state: 'prepared',
    touchedAt: now,
    transitionResults: {},
    unrecoveredPaths: [],
    version: 1,
    workspace: body.workspace,
  }
}

function advanceManifest(
  manifest: WorkspaceEditJournalManifest,
  state: WorkspaceEditState,
  now: number,
  changes: Partial<WorkspaceEditJournalManifest> = {},
): WorkspaceEditJournalManifest {
  return {
    ...manifest,
    ...changes,
    generation: manifest.generation + 1,
    state,
    touchedAt: now,
  }
}

function withActiveTransition(
  manifest: WorkspaceEditJournalManifest,
  direction: 'forward' | 'reverse',
  transitionId: string,
): WorkspaceEditJournalManifest {
  return {
    ...manifest,
    activeTransition: { direction, previousState: manifest.state, transitionId },
  }
}

function cacheTransition(
  manifest: WorkspaceEditJournalManifest,
  kind: WorkspaceEditTransitionKind,
  body: WorkspaceEditTransitionRequest,
  result: WorkspaceEditResult,
  now: number,
): WorkspaceEditJournalManifest {
  return {
    ...manifest,
    touchedAt: now,
    transitionResults: {
      ...manifest.transitionResults,
      [body.transitionId]: {
        fingerprint: transitionFingerprint(kind, body),
        result,
      },
    },
  }
}

function cachedTransition(
  manifest: WorkspaceEditJournalManifest,
  kind: WorkspaceEditTransitionKind,
  body: WorkspaceEditTransitionRequest,
) {
  const cached = manifest.transitionResults[body.transitionId]
  if (!cached) return undefined
  if (cached.fingerprint !== transitionFingerprint(kind, body)) {
    throw new FsError('WORKSPACE_EDIT_INVALID')
  }

  return cached.result
}

function transitionFingerprint(
  kind: WorkspaceEditTransitionKind,
  body: WorkspaceEditTransitionRequest,
) {
  return canonicalJson({ body, kind })
}

function prepareFingerprint(body: WorkspaceEditPrepareRequest) {
  return canonicalJson({
    bodyDigest: body.bodyDigest,
    category: body.category,
    label: body.label,
    operationId: body.operationId,
    operations: body.operations,
    origin: body.origin,
    workspace: body.workspace,
  })
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`

  const record = value as Record<string, unknown>
  const fields = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
  return `{${fields.join(',')}}`
}

function finalizedState(state: WorkspaceEditState): WorkspaceEditState {
  if (state === 'committed') return 'finalized'
  if (state === 'undo-committed') return 'undone'
  if (state === 'redo-committed') return 'redone'

  throw new FsError('WORKSPACE_EDIT_STALE')
}

function compensationTarget(
  manifest: WorkspaceEditJournalManifest,
  direction: 'forward' | 'reverse',
): WorkspaceEditRecoveryTarget {
  if (manifest.state === 'prepared') return 'rolled-back'
  if (direction === 'forward' && manifest.state === 'undone') return 'undone'
  if (direction === 'reverse' && manifest.state === 'redo-committed') return 'redone'
  if (direction === 'reverse') return manifest.state === 'redone' ? 'redone' : 'finalized'
  if (manifest.provisionalFrom) return manifest.provisionalFrom

  return 'rolled-back'
}

function isLeaseHoldingState(state: WorkspaceEditState) {
  return state === 'preparing' || state === 'prepared' || state.endsWith('-committed')
}

function shouldClearTerminalStaging(state: WorkspaceEditState) {
  return state === 'aborted' || state === 'rolled-back'
}

function directionGuardChange(
  direction: 'forward' | 'reverse',
  guards: readonly WorkspaceEditJournalGuard[],
): Partial<WorkspaceEditJournalManifest> {
  if (direction === 'forward') return { forwardGuards: guards }

  return { reverseGuards: guards }
}

function preparingResult(operationId: string, serverEpoch: string): WorkspaceEditResult {
  return {
    affectedPaths: [],
    entries: [],
    eventPublication: 'pending',
    generation: 0,
    operationId,
    rolledBackPaths: [],
    serverEpoch,
    state: 'preparing',
    unrecoveredPaths: [],
  }
}

function recordWorkspaceEditRequest(
  action: string,
  operationId?: string,
  details: Record<string, unknown> = {},
) {
  recordRequestContext({
    area: 'fs',
    operation: 'workspace_edit',
    workspaceEdit: { action, operationId, ...details },
  })
}

function recordWorkspaceEditOutcome(
  action: string,
  result: WorkspaceEditResult,
  details: Record<string, unknown> = {},
) {
  recordRequestContext({
    workspaceEdit: {
      action,
      affectedPathCount: result.affectedPaths.length,
      eventPublication: result.eventPublication,
      generation: result.generation,
      operationId: result.operationId,
      rolledBackPathCount: result.rolledBackPaths.length,
      rolledBackPaths: result.rolledBackPaths,
      state: result.state,
      unrecoveredPathCount: result.unrecoveredPaths.length,
      unrecoveredPaths: result.unrecoveredPaths,
      ...details,
    },
  })
}

function releaseAuditDetails(
  manifest: WorkspaceEditJournalManifest,
  body: WorkspaceEditReleaseRequest,
): Record<string, unknown> {
  if (manifest.state !== 'partial') return {}
  const acknowledgement = body.acknowledgePartial
  if (!acknowledgement) return {}

  return {
    destructiveAcknowledgement: {
      action: 'discard-partial-recovery',
      generation: acknowledgement.generation,
      unrecoveredPaths: acknowledgement.unrecoveredPaths,
    },
  }
}

function abortedResult(
  operationId: string,
  serverEpoch: string,
  generation: number,
): WorkspaceEditResult {
  return {
    affectedPaths: [],
    entries: [],
    eventPublication: 'suppressed',
    generation,
    operationId,
    rolledBackPaths: [],
    serverEpoch,
    state: 'aborted',
    unrecoveredPaths: [],
  }
}

function normalizeWorkspaceEditError(error: unknown) {
  if (error instanceof FsError) return error

  return new FsError('WORKSPACE_EDIT_INVALID', undefined, error)
}

function holdsStaging(state: WorkspaceEditState) {
  return state !== 'released' && state !== 'aborted' && state !== 'rolled-back'
}

function quotaError(
  scope: 'journal' | 'operation' | 'transition',
  measuredBytes: number,
  limitBytes: number,
  heldBytes: number,
) {
  const guidance =
    scope === 'transition'
      ? {
          fix: 'Move or delete those files yourself; the operation stays in the history.',
          why: 'It would move more into the undo journal than the journal allows.',
        }
      : {
          fix: 'Delete it permanently, or wait for older undo history to expire.',
          why: 'Keeping it for undo would hold more disk space than the undo journal allows.',
        }
  return new FsError('WORKSPACE_EDIT_QUOTA', undefined, undefined, {
    ...guidance,
    internal: { heldBytes, limitBytes, measuredBytes, scope },
  })
}

function resourceLegPaths(manifest: WorkspaceEditJournalManifest) {
  return semanticOperationPaths(manifest.legs.filter((leg) => leg.kind !== 'write'))
}

/**
 * The file operations a landed operation invalidates, newest first. An evicted operation's paths
 * join the seed: an older operation touching them could only be undone through it.
 */
function dependentFileOperations(
  manifest: WorkspaceEditJournalManifest,
  newestFirst: readonly WorkspaceEditJournalManifest[],
) {
  const seed = resourceLegPaths(manifest)
  if (seed.length === 0) return []
  const evicted: WorkspaceEditJournalManifest[] = []
  for (const candidate of newestFirst) {
    if (candidate.category !== 'file-operation') continue
    const touches = candidate.affectedPaths.some((candidatePath) =>
      seed.some((seedPath) => slashPathsOverlap(candidatePath, seedPath)),
    )
    if (!touches) continue
    evicted.push(candidate)
    seed.push(...candidate.affectedPaths)
  }

  return evicted
}

function historyEntry(manifest: WorkspaceEditJournalManifest): WorkspaceEditHistoryEntry {
  return {
    category: manifest.category,
    generation: manifest.generation,
    label: manifest.label,
    legs: manifest.legs.flatMap(historyLeg),
    operationId: manifest.operationId,
    state: manifest.state,
  }
}

function historyLeg(leg: WorkspaceEditPreparedLeg): WorkspaceEditHistoryLeg[] {
  if (leg.kind === 'write') return [{ kind: 'write', path: leg.path }]
  if (leg.kind === 'copy') return [{ kind: 'copy', newPath: leg.newPath, oldPath: leg.oldPath }]
  if (leg.noOp) return []
  if (leg.kind === 'create') return [{ folder: leg.folder, kind: 'create', path: leg.path }]
  if (leg.kind === 'rename') {
    return [{ kind: 'rename', newPath: leg.newPath, oldPath: leg.oldPath }]
  }

  return [{ kind: 'delete', path: leg.path }]
}

class AsyncKeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  async acquire(key: string) {
    const previous = this.tails.get(key) ?? Promise.resolve()
    let releaseHold: () => void = noop
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve
    })
    const tail = previous.then(() => hold)
    this.tails.set(key, tail)
    await previous

    return () => {
      releaseHold()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}

function noop() {}
