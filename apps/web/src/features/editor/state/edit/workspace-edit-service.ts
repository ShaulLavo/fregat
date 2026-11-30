import { fileDocumentKey } from '@/lib/documents/utils/identity'
import type { TextChangeRequest } from '@/lib/workspace-edits/utils/types'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type {
  ApplyWorkspaceEditRequest,
  ApplyWorkspaceEditResult,
} from '@singapore-editor/lsp-plugin'
import {
  releaseDocumentTransactionReceipt,
  type EditorTextBuffer,
} from '@singapore-editor/core/document'
import type { WorkspaceEditHistoryEntry, WorkspaceEditResult } from '@workspace/contracts'
import type {
  EditorDocumentStore,
  EditorDocumentStoreApi,
} from '@/features/editor/state/document/document-state'
import type { WorkspaceDocumentRecoveryLeaseTransfer } from '@/lib/editor-documents/types'
import {
  WorkspaceEditOperationEvent,
  type WorkspaceEditOperationCounts,
  type WorkspaceEditOperationEventOptions,
  type WorkspaceEditOperationSettlement,
} from '@/features/editor/state/edit/workspace-edit-operation-event'
import type { WorkspaceMutationProjectionReceipt } from '@/features/editor/state/document/file-sync-service'
import { thrownErrorMessage } from '@/lib/errors/client-error-taxonomy'
import { isProvisionalWorkspaceEditState } from '@workspace/contracts'
import { log } from '@/lib/client-logging/client-logging'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import { secureOperationId } from '@/features/editor/utils/document/workspace-edit-request'
import {
  commitFileOperation,
  fileOperationDocumentPaths,
  fileOperationHistoryLegs,
  reverseFileOperation,
} from '@/features/editor/state/edit/file-operations'
import { workspaceDocumentPath, workspaceEditRequestPath } from '@/lib/workspace-edits/utils/paths'
import type { SnapshotComparisonLease } from '@/lib/comparisons/snapshot-comparison'
import type {
  WorkspaceEditServicePhase,
  WorkspaceEditPreview,
  HistoryBarrierGroup,
  WorkspaceEditServiceSnapshot,
  WorkspaceEditOperationEventPort,
  WorkspaceEditServiceOptions,
  WorkspaceEditApplicationRequest,
  PreparedWorkspaceEdit,
  LocalCommit,
  WorkspaceEditGroup,
  HeldWorkspaceLocks,
} from '@/features/editor/state/edit/workspace-edit-types'
import type {
  WorkspaceEditRoot,
  FileOperationLeg,
  FileOperationDocuments,
  WorkspaceMutationReservation,
  WorkspaceMutationAffectedPaths,
  WorkspaceMutationReporter,
  WorkspaceEditRootSwitchReservation,
} from '@/lib/workspace-edits/utils/types'
import {
  prepareWorkspaceEdit,
  prepareTextChangeRequest,
  assertCapturedRootCurrent,
  assertPreparedRequestCurrent,
} from '@/features/editor/state/edit/workspace-edit-plan'
import {
  operationComparisonInput,
  workspaceEditPreview,
} from '@/features/editor/state/edit/workspace-edit-preview'
import {
  commitLocalWorkspaceEdit,
  reverseLocalCommit,
  sealLocalReceipts,
  releaseLocalReceipts,
} from '@/features/editor/state/edit/workspace-edit-local'
import {
  groupHoldsBarrier,
  groupLiveTargetStamps,
  reverseGroupLocal,
  pathSetsOverlap,
  changedFileDocumentPaths,
} from '@/features/editor/state/edit/workspace-edit-history'
import {
  recoveryDocumentPaths,
  workspaceEditPrepareRequest,
  commitServer,
  workspaceProjectionEntries,
  finalizeServer,
  assertWorkspaceServerState,
  statusResult,
  settleFailedServerMutation,
  isStableRecoverySettlement,
  workspaceMutationMayHaveChangedDisk,
  sameStringSet,
} from '@/features/editor/state/edit/workspace-edit-persistence'
import {
  workspaceEditError,
  recoveryResult,
  resultForPreparationError,
  failureResult,
  failedResult,
  isStaleWorkspaceEditCode,
} from '@/features/editor/state/edit/workspace-edit-errors'

const MAX_WORKSPACE_EDIT_UNDO_GROUPS = 20

type WorkspaceEditSettlement = {
  readonly resolve: (result: ApplyWorkspaceEditResult) => void
}

type PreparedRecoveryConflictTransfer = {
  readonly transfer: WorkspaceDocumentRecoveryLeaseTransfer | null
}

type ActiveWorkspaceEdit = {
  readonly controller: AbortController
  readonly event: WorkspaceEditOperationEventPort
  readonly prepared: PreparedWorkspaceEdit
  readonly preview: WorkspaceEditPreview
  readonly settlement: WorkspaceEditSettlement
  commitStarted: boolean
}

const IDLE_SNAPSHOT: WorkspaceEditServiceSnapshot = {
  canCancel: false,
  canRedo: false,
  canUndo: false,
  code: null,
  message: null,
  phase: 'idle',
  preview: null,
  recovery: null,
}

export class WorkspaceEditService {
  private active: ActiveWorkspaceEdit | null = null
  private previewComparisons: readonly SnapshotComparisonLease[] = []
  private readonly cleanupPending = new Map<string, WorkspaceEditResult>()
  private readonly createOperationEvent: (
    options: WorkspaceEditOperationEventOptions,
  ) => WorkspaceEditOperationEventPort
  private readonly createOperationId: () => string
  private externalMutationReservation: WorkspaceMutationReservation | null = null
  private externalMutationReservationKind: 'ordinary' | 'root-switch' | null = null
  private internalDocumentMutationDepth = 0
  private readonly inspectPath: NonNullable<WorkspaceEditServiceOptions['inspectPath']>
  private readonly listeners = new Set<() => void>()
  private readonly ownOperationIds = new Set<string>()
  private preparingController: AbortController | null = null
  private preparingEvent: WorkspaceEditOperationEventPort | null = null
  private recoveryGroup: WorkspaceEditGroup | null = null
  private recoveryServer: WorkspaceEditResult | null = null
  private recoveryLocks: HeldWorkspaceLocks | null = null
  private readonly redoStack: WorkspaceEditGroup[] = []
  private readonly releasedExternalMutationReservations =
    new WeakSet<WorkspaceMutationReservation>()
  private snapshot: WorkspaceEditServiceSnapshot = IDLE_SNAPSHOT
  private readonly undoStack: WorkspaceEditGroup[] = []
  private readonly barrierGroups = new WeakMap<EditorTextBuffer, HistoryBarrierGroup>()
  private serverEpoch: string | null
  private readonly unsubscribeDocumentContentRevisions: () => void
  private readonly unsubscribeServerEpoch: () => void

  constructor(private readonly options: WorkspaceEditServiceOptions) {
    this.createOperationId = options.createOperationId ?? secureOperationId
    this.createOperationEvent =
      options.createOperationEvent ??
      ((eventOptions) =>
        new WorkspaceEditOperationEvent({
          ...eventOptions,
          ...(options.operationEventNow ? { now: options.operationEventNow } : {}),
        }))
    this.inspectPath = options.inspectPath ?? options.fileSync.inspectWorkspacePath
    this.serverEpoch = options.fileSync.getWorkspaceMutationServerEpoch()
    this.unsubscribeServerEpoch = options.fileSync.subscribeWorkspaceMutationServerEpoch(
      this.handleServerEpoch,
    )
    this.unsubscribeDocumentContentRevisions = options.documentStore.subscribe(
      this.handleDocumentContentRevisions,
    )
  }

  private readonly handleServerEpoch = (serverEpoch: string): void => {
    const previous = this.serverEpoch
    this.serverEpoch = serverEpoch
    if (!previous) {
      if (this.undoStack.length > 0 || this.redoStack.length > 0) this.clearHistory()
      return
    }
    if (previous === serverEpoch) return
    for (const operationId of this.cleanupPending.keys()) this.ownOperationIds.delete(operationId)
    this.cleanupPending.clear()
    this.clearHistory()
  }

  private readonly handleDocumentContentRevisions = (
    current: EditorDocumentStore,
    previous: EditorDocumentStore,
  ): void => {
    if (this.internalDocumentMutationDepth > 0) return
    if (current.documentContentRevisions === previous.documentContentRevisions) return
    const affectedPaths = changedFileDocumentPaths(previous, current)
    if (affectedPaths.length === 0) return
    void this.invalidateHistoryForForward(affectedPaths)
  }

  readonly onApplyWorkspaceEdit = (
    request: ApplyWorkspaceEditRequest,
  ): Promise<ApplyWorkspaceEditResult> =>
    this.applyOperation(
      'language-server',
      request.source,
      request.signal,
      async (_root, signal) => ({
        ...request,
        kind: 'language-server',
        plan: structuredClone(request.plan),
        signal,
      }),
    )

  readonly applyTextChange = (request: TextChangeRequest): Promise<ApplyWorkspaceEditResult> =>
    this.applyOperation('computed-text', request.source, request.signal, (root, signal) =>
      prepareTextChangeRequest(this.options, root, signal, request),
    )

  private async applyOperation(
    sourceKind: WorkspaceEditApplicationRequest['kind'],
    source: WorkspaceEditApplicationRequest['source'],
    signal: AbortSignal,
    prepare: (
      root: WorkspaceEditRoot,
      signal: AbortSignal,
    ) => Promise<WorkspaceEditApplicationRequest>,
  ): Promise<ApplyWorkspaceEditResult> {
    void this.flushPendingWorkspaceMutationCleanup()
    const operationId = this.createOperationId()
    const capturedRoot = this.options.getRoot()
    const event = this.createOperationEvent({
      operationId,
      source,
      owner: this.options.owner,
      rootGeneration: capturedRoot?.generation ?? null,
      sourceKind,
    })
    if (this.externalMutationReservation) {
      const result = failedResult('workspace-edit-busy', 'Another file change is still running')
      event.end(workspaceOperationSettlement(result))
      return result
    }
    if (
      this.active?.commitStarted ||
      this.snapshot.phase === 'undoing' ||
      this.snapshot.phase === 'redoing'
    ) {
      const result = failedResult('workspace-edit-busy', 'Another multi-file edit is still running')
      event.end(workspaceOperationSettlement(result))
      return result
    }
    this.cancelPreCommitActive()

    const controller = linkedAbortController(signal)
    this.preparingController = controller
    this.preparingEvent = event
    this.publish({ phase: 'preparing', preview: null, code: null, message: null })
    let prepared: PreparedWorkspaceEdit
    let preview: WorkspaceEditPreview
    try {
      const currentRoot = capturedRoot
      if (!currentRoot) throw workspaceEditError('workspace-missing', 'No workspace is open')
      const root = Object.freeze({ ...currentRoot })
      const request = await prepare(root, controller.signal)
      assertCapturedRootCurrent(this.options, root, controller.signal)
      prepared = await prepareWorkspaceEdit(
        this.options,
        this.inspectPath,
        request,
        controller.signal,
        operationId,
        root,
      )
      assertPreparedRequestCurrent(this.options, prepared)
      preview = this.retainPreviewComparisons(prepared)
    } catch (error) {
      const isCurrent = this.preparingController === controller
      if (isCurrent) {
        this.preparingController = null
        this.preparingEvent = null
      }
      const result = resultForPreparationError(error, controller.signal)
      if (isCurrent) {
        event.end(workspaceOperationSettlement(result))
        this.publishResult(result)
      }
      return result
    }
    if (this.preparingController !== controller) return { status: 'cancelled' }
    this.preparingController = null
    this.preparingEvent = null
    event.setPrepared(workspaceOperationCounts(prepared))

    return new Promise<ApplyWorkspaceEditResult>((resolve) => {
      const cancel = () => this.cancelPreview(prepared.operationId)
      const active: ActiveWorkspaceEdit = {
        commitStarted: false,
        controller,
        event,
        prepared,
        preview,
        settlement: {
          resolve: (result) => {
            controller.signal.removeEventListener('abort', cancel)
            resolve(result)
          },
        },
      }
      this.active = active
      controller.signal.addEventListener('abort', cancel, { once: true })
      if (!prepared.immediate) {
        event.transition('preview')
        this.publish({ phase: 'awaiting-confirmation', preview })
        return
      }
      void this.commitActive(active)
    })
  }

  readonly getSnapshot = (): WorkspaceEditServiceSnapshot => this.snapshot

  readonly canMutateWorkspace = (): boolean => {
    if (this.externalMutationReservation) return false
    if (this.active || this.preparingController) return false
    if (this.snapshot.recovery) return false
    return !isBusyWorkspaceEditPhase(this.snapshot.phase)
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  isOwnEvent(writeId: string): boolean {
    return this.ownOperationIds.has(writeId)
  }

  canSwitchRoot(): boolean {
    if (this.externalMutationReservation) {
      return this.externalMutationReservationKind === 'root-switch'
    }
    if (this.active?.commitStarted || this.snapshot.recovery) return false
    return this.snapshot.phase !== 'undoing' && this.snapshot.phase !== 'redoing'
  }

  acquireWorkspaceMutationReservation(): WorkspaceMutationReservation | null {
    if (this.externalMutationReservation) return null
    if (this.active || this.preparingController || this.snapshot.recovery) return null
    if (isBusyWorkspaceEditPhase(this.snapshot.phase)) return null
    const reservation = Object.freeze({}) as WorkspaceMutationReservation
    this.externalMutationReservation = reservation
    this.externalMutationReservationKind = 'ordinary'
    this.publish({})
    return reservation
  }

  releaseWorkspaceMutationReservation(reservation: WorkspaceMutationReservation): boolean {
    if (this.releasedExternalMutationReservations.has(reservation)) return true
    if (this.externalMutationReservation !== reservation) return false
    this.externalMutationReservation = null
    this.externalMutationReservationKind = null
    this.releasedExternalMutationReservations.add(reservation)
    this.publish({})
    return true
  }

  async runWorkspaceMutation<T>(
    affectedPaths: WorkspaceMutationAffectedPaths | 'reported',
    operation: (reportAffectedPaths: WorkspaceMutationReporter) => Promise<T>,
  ): Promise<T> {
    void this.flushPendingWorkspaceMutationCleanup()
    const reservation = this.acquireWorkspaceMutationReservation()
    if (!reservation) {
      throw workspaceEditError('workspace-edit-busy', 'Another file change is still running')
    }

    const reportedPaths = new Set<FilesystemPath>()
    let reportedAll = false
    let hasReport = false
    const reportAffectedPaths: WorkspaceMutationReporter = (paths) => {
      if (paths !== 'all' && paths.length === 0) return
      hasReport = true
      if (paths === 'all') {
        reportedAll = true
        reportedPaths.clear()
        return
      }
      if (reportedAll) return
      for (const path of paths) reportedPaths.add(path)
    }

    try {
      let result: T
      try {
        result = await operation(reportAffectedPaths)
      } catch (error) {
        if (hasReport) {
          await this.invalidateHistoryForForward(reportedAll ? 'all' : [...reportedPaths])
        }
        throw error
      }

      if (hasReport) {
        await this.invalidateHistoryForForward(reportedAll ? 'all' : Array.from(reportedPaths))
      } else if (affectedPaths !== 'reported') {
        await this.invalidateHistoryForForward(affectedPaths)
      }
      return result
    } finally {
      this.releaseWorkspaceMutationReservation(reservation)
    }
  }

  acquireRootSwitchReservation(): WorkspaceEditRootSwitchReservation | null {
    if (this.externalMutationReservationKind === 'ordinary') return null
    if (this.active?.commitStarted || this.snapshot.recovery) return null
    if (this.snapshot.phase === 'undoing' || this.snapshot.phase === 'redoing') return null
    const hadPreCommit = Boolean(this.active || this.preparingController)
    this.cancelPreCommitActive()
    if (hadPreCommit) {
      this.publish({ code: null, message: null, phase: 'cancelled', preview: null })
    }
    const previous = this.externalMutationReservation
    if (previous) this.releasedExternalMutationReservations.add(previous)
    const reservation = Object.freeze({}) as WorkspaceEditRootSwitchReservation
    this.externalMutationReservation = reservation
    this.externalMutationReservationKind = 'root-switch'
    this.publish({})
    return reservation
  }

  releaseRootSwitchReservation(reservation: WorkspaceEditRootSwitchReservation): boolean {
    return this.releaseWorkspaceMutationReservation(reservation)
  }

  /** Runs a journaled tree change as one undoable group in the file-operation history. */
  applyFileOperation(
    label: string,
    legs: readonly FileOperationLeg[],
    documents: FileOperationDocuments,
  ): Promise<WorkspaceEditResult> {
    const root = this.requireRoot()
    const paths = fileOperationDocumentPaths(root, fileOperationHistoryLegs(root, legs))
    return this.runWorkspaceMutation(paths, () =>
      commitFileOperation(this.fileOperationPorts(root, documents), label, legs),
    )
  }

  /** Undoes or redoes the head of the server's file-operation history. */
  reverseFileOperation(
    entry: WorkspaceEditHistoryEntry,
    direction: 'redo' | 'undo',
    documents: FileOperationDocuments,
  ): Promise<WorkspaceEditResult> {
    const root = this.requireRoot()
    return this.runWorkspaceMutation(fileOperationDocumentPaths(root, entry.legs), () =>
      reverseFileOperation(this.fileOperationPorts(root, documents), entry, direction),
    )
  }

  private fileOperationPorts(root: WorkspaceEditRoot, documents: FileOperationDocuments) {
    return {
      claimEvents: (writeId: string) => this.ownOperationIds.add(writeId),
      documents,
      fileSync: this.options.fileSync,
      root,
    }
  }

  private requireRoot(): WorkspaceEditRoot {
    const root = this.options.getRoot()
    if (root) return root
    throw workspaceEditError('workspace-missing', 'No workspace is open')
  }

  canUndoWorkspaceEdit(): boolean {
    return this.undoStack.length > 0 && this.historyCommandsAvailable()
  }

  canRedoWorkspaceEdit(): boolean {
    return this.redoStack.length > 0 && this.historyCommandsAvailable()
  }

  /** Whether an undoable workspace group still holds this buffer's earlier editor history. */
  hasHistoryBarrier(buffer: EditorTextBuffer): boolean {
    return this.undoStack.some((group) => groupHoldsBarrier(group, buffer))
  }

  // Memoized per buffer so a store snapshot read returns the same object while nothing moved.
  historyBarrierGroup(buffer: EditorTextBuffer): HistoryBarrierGroup | null {
    const index = this.undoStack.findLastIndex((group) => groupHoldsBarrier(group, buffer))
    if (index === -1) {
      this.barrierGroups.delete(buffer)
      return null
    }
    const group = this.undoStack[index]!
    const laterGroupCount = this.undoStack.length - 1 - index
    const undoable = laterGroupCount === 0 && this.historyCommandsAvailable()
    const cached = this.barrierGroups.get(buffer)
    if (
      cached &&
      cached.operationId === group.operationId &&
      cached.laterGroupCount === laterGroupCount &&
      cached.undoable === undoable
    ) {
      return cached
    }
    const next: HistoryBarrierGroup = {
      affectedPaths: group.affectedPaths,
      laterGroupCount,
      operationId: group.operationId,
      undoable,
    }
    this.barrierGroups.set(buffer, next)
    return next
  }

  resetForRoot(): void {
    if (this.active?.commitStarted) return
    this.cancelPreCommitActive()
    this.clearHistory()
    this.releaseRecoveryLocks()
    this.recoveryGroup = null
    this.serverEpoch = this.options.fileSync.getWorkspaceMutationServerEpoch()
    this.recoveryServer = null
    this.publish({
      code: null,
      message: null,
      phase: 'idle',
      preview: null,
      recovery: null,
    })
  }

  async discoverRecovery(): Promise<void> {
    void this.flushPendingWorkspaceMutationCleanup()
    if (this.externalMutationReservation) return
    const root = this.options.getRoot()
    if (!root) return
    const discovered = await this.options.fileSync.discoverWorkspaceRecovery(
      workspaceEditRequestPath(root),
    )
    const first = discovered.operations[0]
    if (!first) return
    const current = await statusResult(this.options.fileSync, first.operationId)
    if (!current) return
    if (!this.acquireRecoveryLocks(current)) {
      throw workspaceEditError('workspace-edit-busy', 'Recovery paths cannot be locked')
    }
    this.recoveryServer = current
    this.ownOperationIds.add(current.operationId)
    await this.reconcileRecoveryProjection(current)
    this.publish({
      code: 'workspace-edit-recovery-required',
      message: 'A multi-file edit stopped partway and some files need to be put back.',
      phase: 'recovery-required',
      preview: null,
      recovery: recoveryResult(current, current.affectedPaths, current),
    })
  }

  async retryRecovery(): Promise<boolean> {
    void this.flushPendingWorkspaceMutationCleanup()
    if (this.externalMutationReservation) return false
    const current = await this.currentRecoveryResult()
    if (!current) return false
    this.publish({ phase: 'recovering' })
    try {
      const recovered = await this.advanceRecovery(current)
      if (recovered.state === 'partial') {
        await this.retainPublishedRecovery(recovered)
        return false
      }
      return await this.completeStableRecovery(recovered)
    } catch {
      return this.settleRecoveryFailure(current)
    }
  }

  async discardRecoveryData(unrecoveredPaths: readonly FilesystemPath[]): Promise<boolean> {
    void this.flushPendingWorkspaceMutationCleanup()
    if (this.externalMutationReservation) return false
    const current = await this.currentRecoveryResult()
    if (!current || current.state !== 'partial') return false
    if (!sameStringSet(unrecoveredPaths, current.unrecoveredPaths)) return false
    const root = this.options.getRoot()
    if (!root) return false
    const affectedPaths = current.affectedPaths.flatMap((path) => {
      const documentPath = workspaceDocumentPath(root.path, path)
      return documentPath ? [documentPath] : []
    })
    if (affectedPaths.length !== current.affectedPaths.length) return false
    const transfer = this.prepareRecoveryConflictTransfer(affectedPaths, current.operationId)
    if (!transfer) return false

    this.publish({ phase: 'releasing-recovery' })
    try {
      await this.reconcileRecoveryProjection(current)
      const released = await this.options.fileSync.releaseWorkspaceMutation(current, {
        generation: current.generation,
        unrecoveredPaths,
      })
      if (released.state !== 'released') {
        throw workspaceEditError('workspace-edit-state', 'Recovery journal was not released')
      }
      await this.reconcileRecoveryProjection(current)
      this.commitRecoveryConflictTransfer(transfer)
      this.completeRecoveryDiscard(current)
      return true
    } catch {
      return this.settleDiscardFailure(current, transfer)
    }
  }

  confirmPreview(operationId: string): void {
    const active = this.active
    if (!active || active.commitStarted || active.prepared.operationId !== operationId) return
    if (this.snapshot.phase !== 'awaiting-confirmation') return
    void this.commitActive(active)
  }

  cancelPreview(operationId: string): void {
    const active = this.active
    if (!active || active.commitStarted || active.prepared.operationId !== operationId) return
    this.active = null
    active.controller.abort()
    const result: ApplyWorkspaceEditResult = { status: 'cancelled' }
    active.event.end(workspaceOperationSettlement(result))
    this.publishResult(result)
    active.settlement.resolve(result)
  }

  dismissResult(): void {
    if (this.active || this.snapshot.phase === 'recovery-required') return
    this.publish({ code: null, message: null, phase: 'idle', preview: null, recovery: null })
  }

  async undo(): Promise<boolean> {
    void this.flushPendingWorkspaceMutationCleanup()
    const group = this.undoStack.at(-1)
    if (!group || !this.historyCommandsAvailable()) return false
    return this.reverseGroup(group, 'undo')
  }

  async redo(): Promise<boolean> {
    void this.flushPendingWorkspaceMutationCleanup()
    const group = this.redoStack.at(-1)
    if (!group || !this.historyCommandsAvailable()) return false
    return this.reverseGroup(group, 'redo')
  }

  dispose(): void {
    this.cancelPreCommitActive()
    this.releasePreviewComparisons()
    this.publish({ preview: null })
    this.clearHistory()
    this.releaseRecoveryLocks()
    this.recoveryGroup = null
    if (this.externalMutationReservation) {
      this.releasedExternalMutationReservations.add(this.externalMutationReservation)
      this.externalMutationReservation = null
      this.externalMutationReservationKind = null
    }
    this.unsubscribeServerEpoch()
    this.unsubscribeDocumentContentRevisions()
    this.listeners.clear()
    void this.flushPendingWorkspaceMutationCleanup()
  }

  async flushPendingWorkspaceMutationCleanup(): Promise<void> {
    for (const result of Array.from(this.cleanupPending.values())) {
      await this.releaseStableWorkspaceMutation(result)
    }
  }

  private clearHistory(): void {
    const groups = this.undoStack.splice(0).concat(this.redoStack.splice(0))
    this.publish({})
    void Promise.all(groups.map((group) => this.releaseGroup(group))).then(() =>
      this.flushPendingWorkspaceMutationCleanup(),
    )
  }

  private async currentRecoveryResult(): Promise<WorkspaceEditResult | null> {
    if (this.recoveryServer) return this.recoveryServer
    const operationId = this.snapshot.recovery?.operationId
    if (!operationId) return null
    const current = await statusResult(this.options.fileSync, operationId)
    this.recoveryServer = current
    return current
  }

  private async advanceRecovery(current: WorkspaceEditResult): Promise<WorkspaceEditResult> {
    if (current.state !== 'partial') {
      if (isStableRecoverySettlement(current.state)) return current
      throw workspaceEditError('workspace-edit-state', 'Recovery is not in a recoverable state')
    }
    if (!current.recoveryTarget) {
      throw workspaceEditError('workspace-edit-state', 'Recovery target is missing')
    }
    return this.options.fileSync.recoverWorkspaceMutation(current)
  }

  private async settleRecoveryFailure(current: WorkspaceEditResult): Promise<boolean> {
    let status: WorkspaceEditResult | null = null
    try {
      status = await statusResult(this.options.fileSync, current.operationId)
    } catch {
      if (current.state === 'partial') await this.retainPublishedRecovery(current)
      return false
    }
    if (status?.state === 'partial') {
      await this.retainPublishedRecovery(status)
      return false
    }
    if (status && isStableRecoverySettlement(status.state)) {
      try {
        return await this.completeStableRecovery(status)
      } catch {
        this.publishRecoveryCleanupFailure(status)
        return false
      }
    }
    if (current.state === 'partial') await this.retainPublishedRecovery(current)
    return false
  }

  private async completeStableRecovery(recovered: WorkspaceEditResult): Promise<boolean> {
    if (!isStableRecoverySettlement(recovered.state)) {
      throw workspaceEditError('workspace-edit-state', 'Recovery did not reach a stable state')
    }
    this.recoveryServer = recovered
    if (this.recoveryGroup) this.recoveryGroup.server = recovered
    await this.reconcileRecoveryProjection(recovered)
    if (recovered.state !== 'released') {
      const released = await this.options.fileSync.releaseWorkspaceMutation(recovered)
      if (released.state !== 'released') {
        throw workspaceEditError('workspace-edit-state', 'Recovery journal was not released')
      }
    }

    this.options.documentStore
      .getState()
      .clearWorkspaceDocumentRecoveryConflict(recovered.operationId)
    this.releaseRecoveryHistoryGroup()
    this.releaseRecoveryLocks()
    this.recoveryServer = null
    this.ownOperationIds.delete(recovered.operationId)
    this.publish({
      code: null,
      message: null,
      phase: 'recovered',
      preview: null,
      recovery: null,
    })
    return true
  }

  private publishRecoveryCleanupFailure(result: WorkspaceEditResult): void {
    this.recoveryServer = result
    this.publish({
      code: 'workspace-edit-cleanup-failed',
      message: 'The files were put back, but cleanup did not finish.',
      phase: 'failed',
      preview: null,
    })
  }

  private async retainPublishedRecovery(result: WorkspaceEditResult): Promise<void> {
    if (this.recoveryGroup) this.recoveryGroup.server = result
    await this.publishRecoveryResult(result)
  }

  private async publishRecoveryResult(result: WorkspaceEditResult): Promise<void> {
    this.recoveryServer = result
    await this.reconcileRecoveryProjection(result)
    const recovery = recoveryResult(result, result.affectedPaths, result)
    this.publish({
      code: 'workspace-edit-recovery-required',
      message: 'Some files still need to be put back.',
      phase: 'recovery-required',
      preview: null,
      recovery,
    })
  }

  private prepareRecoveryConflictTransfer(
    affectedPaths: readonly FilesystemPath[],
    operationId: string,
  ): PreparedRecoveryConflictTransfer | null {
    const locks = this.recoveryLocks
    if (!locks) return null
    if (!locks.leases) return { transfer: null }
    const prepared = this.options.documentStore
      .getState()
      .prepareWorkspaceDocumentRecoveryConflictTransfer(locks.leases, affectedPaths, operationId)
    if (prepared.status !== 'prepared') return null
    return { transfer: prepared.transfer }
  }

  private commitRecoveryConflictTransfer(prepared: PreparedRecoveryConflictTransfer): void {
    const locks = this.recoveryLocks
    if (!locks) {
      throw createClientInvariantError('Recovery locks disappeared after discard preflight')
    }
    if (prepared.transfer) {
      this.options.documentStore
        .getState()
        .commitWorkspaceDocumentRecoveryConflictTransfer(prepared.transfer)
      locks.leases = null
    }
    this.options.documentStore.getState().releaseWorkspaceDocumentPaths(locks.reservation)
    this.recoveryLocks = null
  }

  private async settleDiscardFailure(
    current: WorkspaceEditResult,
    transfer: PreparedRecoveryConflictTransfer,
  ): Promise<boolean> {
    let status: WorkspaceEditResult | null = null
    try {
      status = await statusResult(this.options.fileSync, current.operationId)
    } catch {
      await this.retainPublishedRecovery(current)
      return false
    }
    if (status?.state === 'released') {
      await this.reconcileRecoveryProjection(current)
      this.commitRecoveryConflictTransfer(transfer)
      this.completeRecoveryDiscard(current)
      return true
    }
    if (status?.state === 'partial') {
      await this.retainPublishedRecovery(status)
      return false
    }
    await this.retainPublishedRecovery(current)
    return false
  }

  private completeRecoveryDiscard(current: WorkspaceEditResult): void {
    this.releaseRecoveryHistoryGroup()
    this.recoveryServer = null
    this.ownOperationIds.delete(current.operationId)
    this.publish({
      code: null,
      message: 'The saved copies were deleted. Open files the edit touched may not match the disk.',
      phase: 'released',
      preview: null,
      recovery: recoveryResult(current, current.affectedPaths, current),
    })
  }

  private releaseRecoveryHistoryGroup(): void {
    const group = this.recoveryGroup
    if (!group) return
    this.removeGroupFromHistory(group)
    this.releaseGroupReceipts(group)
    group.server = null
    this.recoveryGroup = null
  }

  private acquireRecoveryLocks(result: WorkspaceEditResult): boolean {
    if (this.recoveryLocks) return this.recoveryServer?.operationId === result.operationId
    const root = this.options.getRoot()
    if (!root) return false
    const paths = recoveryDocumentPaths(root, result.affectedPaths)
    if (paths.length !== result.affectedPaths.length) return false
    const state = this.options.documentStore.getState()
    const requests = paths.map(state.prepareWorkspaceDocumentPathReservation)
    const reserved = state.reserveWorkspaceDocumentPaths(requests, result.operationId)
    if (reserved.status !== 'acquired') return false
    const stamps = paths.flatMap((path) => {
      const stamp = state.prepareWorkspaceDocumentTarget(fileDocumentKey(path))
      return stamp ? [stamp] : []
    })
    if (stamps.length === 0) {
      this.recoveryLocks = { leases: null, reservation: reserved.reservation }
      return true
    }
    const acquired = state.acquireWorkspaceDocumentMutationLeases(stamps, result.operationId)
    if (acquired.status === 'acquired') {
      this.recoveryLocks = {
        leases: acquired.leaseSet,
        reservation: reserved.reservation,
      }
      return true
    }
    state.releaseWorkspaceDocumentPaths(reserved.reservation)
    return false
  }

  private retainRecoveryLocks(
    locks: HeldWorkspaceLocks,
    affectedPaths: readonly FilesystemPath[],
    operationId: string,
  ): void {
    this.releaseRecoveryLocks()
    const state = this.options.documentStore.getState()
    if (locks.leases) {
      locks.leases = state.retainWorkspaceDocumentMutationLeasesForPaths(
        locks.leases,
        affectedPaths,
      )
    }
    const requests = affectedPaths.map(state.prepareWorkspaceDocumentPathReservation)
    state.releaseWorkspaceDocumentPaths(locks.reservation)
    const reserved = state.reserveWorkspaceDocumentPaths(requests, operationId)
    if (reserved.status !== 'acquired') {
      if (locks.leases) state.releaseWorkspaceDocumentMutationLeases(locks.leases)
      throw workspaceEditError('workspace-edit-stale', 'Recovery paths could not remain reserved')
    }
    locks.reservation = reserved.reservation
    this.recoveryLocks = locks
  }

  private releaseRecoveryLocks(): void {
    const locks = this.recoveryLocks
    if (!locks) return
    this.recoveryLocks = null
    releaseWorkspaceLocks(this.options.documentStore, locks)
  }

  private async reconcileRecoveryProjection(result: WorkspaceEditResult): Promise<void> {
    const root = this.options.getRoot()
    if (!root) return
    const paths = recoveryDocumentPaths(root, result.affectedPaths)
    await this.reconcileProjectionSafely(root.path, paths)
  }

  private async reconcileProjectionSafely(
    rootPath: FilesystemPath,
    paths: readonly FilesystemPath[],
  ): Promise<void> {
    try {
      await this.options.fileSync.reconcileWorkspaceMutationProjection(rootPath, paths)
    } catch {
      this.options.fileSync.invalidateWorkspaceMutationProjection(rootPath, paths)
    }
  }

  private async commitActive(active: ActiveWorkspaceEdit): Promise<void> {
    if (this.active !== active) return
    active.commitStarted = true
    active.event.transition('committing')
    this.publish({ phase: 'committing', preview: active.preview })
    let result: ApplyWorkspaceEditResult
    try {
      result = await this.commitPrepared(active)
    } catch (error) {
      result = failureResult(error)
    }
    if (this.active === active) this.active = null
    active.event.end(workspaceOperationSettlement(result))
    this.publishResult(result)
    active.settlement.resolve(result)
  }

  private async commitPrepared(active: ActiveWorkspaceEdit): Promise<ApplyWorkspaceEditResult> {
    const { prepared, event, preview } = active
    let server: WorkspaceEditResult | null = null
    let locks: HeldWorkspaceLocks | null = null
    let local: LocalCommit | null = null
    try {
      assertPreparedRequestCurrent(this.options, prepared)
      server = await this.prepareServer(prepared)
      assertWorkspaceServerState(server, ['prepared'])
      locks = acquireWorkspaceLocks(this.options.documentStore, prepared)
      assertPreparedRequestCurrent(this.options, prepared)
      server = await commitServer(this.options.fileSync, server)
      assertWorkspaceServerState(server, ['committed'])
      if (!server) assertPreparedRequestCurrent(this.options, prepared)
      local = this.runInternalDocumentMutation(() =>
        commitLocalWorkspaceEdit(this.options, prepared, locks!, server),
      )
      event.transition('finalizing')
      this.publish({ phase: 'finalizing', preview })
      server = await finalizeServer(this.options.fileSync, server)
      assertWorkspaceServerState(server, ['finalized'])
      if (
        local.projection &&
        server &&
        !this.options.fileSync.sealWorkspaceMutationProjection(local.projection, server)
      ) {
        // The server has finalized; a refetch merely superseded the projection. Reconcile, keep going.
        local.projection = null
        await this.reconcileProjectionSafely(prepared.root.path, prepared.affectedPaths)
      }
      sealLocalReceipts(local, locks)
      await this.recordHistory(prepared, local, server)
      return { status: 'applied' }
    } catch (error) {
      event.transition('rolling-back')
      const result = await this.compensateFailure(active, server, local, locks, error)
      if (result.status === 'recovery-required' && locks) {
        const affectedPaths = result.affectedPaths
          ? recoveryDocumentPaths(prepared.root, result.affectedPaths)
          : prepared.affectedPaths
        this.retainRecoveryLocks(locks, affectedPaths, prepared.operationId)
        locks = null
      }
      return result
    } finally {
      if (locks) releaseWorkspaceLocks(this.options.documentStore, locks)
    }
  }

  private async prepareServer(
    prepared: PreparedWorkspaceEdit,
  ): Promise<WorkspaceEditResult | null> {
    if (prepared.persistence.length === 0) return null
    const request = await workspaceEditPrepareRequest(prepared)
    this.ownOperationIds.add(request.operationId)
    try {
      return await this.options.fileSync.prepareWorkspaceMutation(
        request,
        this.active!.controller.signal,
      )
    } catch (error) {
      if (!this.active?.controller.signal.aborted) throw error
      await this.options.fileSync.abortWorkspaceMutation(request.operationId, 0)
      throw error
    }
  }

  private async compensateFailure(
    active: ActiveWorkspaceEdit,
    server: WorkspaceEditResult | null,
    local: LocalCommit | null,
    locks: HeldWorkspaceLocks | null,
    error: unknown,
  ): Promise<ApplyWorkspaceEditResult> {
    const { prepared, preview } = active
    if (!server && !local) return resultForPreparationError(error, prepared.request.signal)
    if (server?.state === 'aborted' && !local) {
      this.ownOperationIds.delete(prepared.operationId)
      return { status: 'cancelled' }
    }
    this.publish({ phase: 'rolling-back', preview })

    let localRestored = true
    if (local && locks) {
      localRestored = this.runInternalDocumentMutation(() =>
        reverseLocalCommit(this.options, local, locks!),
      )
    }
    const settled = await settleFailedServerMutation(this.options.fileSync, server)
    if (server && workspaceMutationMayHaveChangedDisk(server)) {
      await this.reconcileProjectionSafely(prepared.root.path, prepared.affectedPaths)
    }
    if (server?.state === 'prepared' && localRestored && settled?.state === 'aborted') {
      await this.releaseStableWorkspaceMutation(settled)
      return failureResult(error)
    }
    if (localRestored && (!settled || settled.state === 'rolled-back')) {
      if (settled) await this.releaseStableWorkspaceMutation(settled)
      if (!settled) this.ownOperationIds.delete(prepared.operationId)
      return {
        code: 'workspace-edit-rolled-back',
        message: thrownErrorMessage(error),
        status: 'rolled-back',
      }
    }

    this.recoveryServer = settled
    const recovery = recoveryResult(settled, prepared.affectedPaths, error)
    this.publish({ phase: 'recovery-required', preview: null, recovery })
    return {
      affectedPaths: recovery.affectedPaths,
      code: 'workspace-edit-recovery-required',
      message: thrownErrorMessage(error),
      status: 'recovery-required',
    }
  }

  private async recordHistory(
    prepared: PreparedWorkspaceEdit,
    local: LocalCommit,
    server: WorkspaceEditResult | null,
  ): Promise<void> {
    await this.invalidateHistoryForForward(prepared.affectedPaths)
    if (prepared.immediate) {
      releaseLocalReceipts(local)
      return
    }
    const group: WorkspaceEditGroup = {
      affectedPaths: prepared.affectedPaths,
      legs: local.legs,
      paths: local.paths,
      operationId: prepared.operationId,
      projection: local.projection,
      receipts: local.receipts,
      root: prepared.root,
      server,
    }
    this.undoStack.push(group)
    if (this.undoStack.length <= MAX_WORKSPACE_EDIT_UNDO_GROUPS) return
    const oldest = this.undoStack.shift()
    if (oldest) await this.releaseGroup(oldest)
  }

  private async invalidateHistoryForForward(
    paths: readonly FilesystemPath[] | 'all',
  ): Promise<void> {
    const discarded = this.redoStack.splice(0)
    const retained: WorkspaceEditGroup[] = []
    const invalidatedPaths = paths === 'all' ? null : new Set(paths)
    for (const group of this.undoStack.splice(0)) {
      if (!invalidatedPaths || pathSetsOverlap(group.affectedPaths, invalidatedPaths)) {
        discarded.push(group)
        for (const path of group.affectedPaths) invalidatedPaths?.add(path)
        continue
      }
      retained.push(group)
    }
    this.undoStack.push(...retained)
    this.publish({})
    if (discarded.length > 0) {
      log.info({
        action: 'workspace_edit.history_evicted',
        area: 'workspace-edit',
        discardedOperationIds: discarded.map((group) => group.operationId),
        invalidatedPaths: paths === 'all' ? 'all' : paths,
        retainedCount: retained.length,
      })
    }
    await Promise.all(discarded.map((group) => this.releaseGroup(group)))
  }

  private async reverseGroup(
    group: WorkspaceEditGroup,
    direction: 'redo' | 'undo',
  ): Promise<boolean> {
    const source = direction === 'undo' ? this.undoStack : this.redoStack
    if (source.at(-1) !== group) return false
    this.publish({ phase: direction === 'undo' ? 'undoing' : 'redoing' })

    let locks: HeldWorkspaceLocks | null = null
    let provisional = group.server
    let localReversed = false
    let projection: WorkspaceMutationProjectionReceipt | null = null
    const rootPath = group.root.path
    try {
      // A refetch since the edit landed replaced the projected cache entries with disk truth. That
      // supersedes the projection, it does not conflict with it: the server's version guards
      // decide conflicts. Reconcile from disk afterwards instead of reversing the projection.
      if (
        group.projection &&
        !this.options.fileSync.isWorkspaceMutationProjectionCurrent(group.projection)
      ) {
        group.projection = null
      }
      locks = acquireGroupLocks(this.options.documentStore, group)
      if (provisional) {
        provisional =
          direction === 'undo'
            ? await this.options.fileSync.undoWorkspaceMutation(provisional)
            : await this.options.fileSync.redoWorkspaceMutation(provisional)
        assertWorkspaceServerState(provisional, [
          direction === 'undo' ? 'undo-committed' : 'redo-committed',
        ])
        if (source.at(-1) !== group) {
          throw workspaceEditError('workspace-edit-stale', 'Workspace server epoch changed')
        }
      }
      const reversed = this.runInternalDocumentMutation(() =>
        reverseGroupLocal(this.options, group, locks!, direction),
      )
      if (!reversed) throw workspaceEditError('workspace-edit-stale', 'Workspace history is stale')
      group.receipts = reversed
      localReversed = true
      if (provisional && group.projection) {
        projection = this.options.fileSync.reverseWorkspaceMutationProjection(
          group.projection,
          provisional,
          workspaceProjectionEntries(group.projection.rootPath, provisional),
        )
        if (!projection) group.projection = null
      }
      if (provisional) {
        provisional = await this.options.fileSync.finalizeWorkspaceMutation(provisional)
        assertWorkspaceServerState(provisional, [direction === 'undo' ? 'undone' : 'redone'])
        if (
          projection &&
          !this.options.fileSync.sealWorkspaceMutationProjection(projection, provisional)
        ) {
          projection = null
          group.projection = null
        }
      }
      group.server = provisional
      group.projection = projection ?? group.projection
      // A persisted group with no projection left, discarded now or on an earlier transition,
      // settles the cache from disk: nothing else will.
      if (provisional && !group.projection) {
        await this.reconcileProjectionSafely(rootPath, group.affectedPaths)
      }
      source.pop()
      const destination = direction === 'undo' ? this.redoStack : this.undoStack
      destination.push(group)
      const settlementFailure = this.notifyHistorySettled(rootPath)
      this.publish({ phase: direction === 'undo' ? 'applied' : 'applied' })
      log[settlementFailure ? 'warn' : 'info']({
        action: 'workspace_edit.reverse',
        area: 'workspace-edit',
        direction,
        historySettlement: settlementFailure ? 'failed' : 'settled',
        historySettlementError: settlementFailure?.error,
        operationId: group.operationId,
        outcome: 'applied',
      })
      return true
    } catch (error) {
      log.warn({
        action: 'workspace_edit.reverse',
        area: 'workspace-edit',
        direction,
        error,
        localReversed,
        operationId: group.operationId,
        outcome: 'stale',
        serverState: provisional?.state ?? null,
      })
      if (projection) this.options.fileSync.rollbackWorkspaceMutationProjection(projection)
      if (localReversed && locks) {
        const opposite = direction === 'undo' ? 'redo' : 'undo'
        const restored = this.runInternalDocumentMutation(() =>
          reverseGroupLocal(this.options, group, locks!, opposite),
        )
        if (restored) group.receipts = restored
      }
      if (provisional && isProvisionalWorkspaceEditState(provisional.state)) {
        try {
          provisional = await this.options.fileSync.rollbackWorkspaceMutation(provisional)
        } catch {
          provisional = await statusResult(this.options.fileSync, provisional.operationId)
        }
        group.server = provisional
      }
      if (provisional?.state === 'partial' && locks) {
        await this.retainHistoryRecovery(group, provisional, locks)
        locks = null
        return false
      }
      if (group.projection || provisional) {
        await this.reconcileProjectionSafely(rootPath, group.affectedPaths)
      }
      await this.invalidateHistoryDependencyChain(source, group.affectedPaths)
      this.publish({
        code: 'workspace-edit-stale',
        message: 'Workspace history is stale',
        phase: 'stale',
      })
      return false
    } finally {
      if (locks) releaseWorkspaceLocks(this.options.documentStore, locks)
    }
  }

  private notifyHistorySettled(rootPath: FilesystemPath): { readonly error: unknown } | null {
    try {
      this.options.onHistorySettled?.(rootPath)
      return null
    } catch (error) {
      // Read invalidation cannot compensate a completed history transaction.
      return { error }
    }
  }

  private async retainHistoryRecovery(
    group: WorkspaceEditGroup,
    result: WorkspaceEditResult,
    locks: HeldWorkspaceLocks,
  ): Promise<void> {
    const root = this.options.getRoot()
    if (!root) throw workspaceEditError('workspace-root-changed', 'Workspace root changed')
    const affectedPaths = recoveryDocumentPaths(root, result.affectedPaths)
    if (affectedPaths.length !== result.affectedPaths.length) {
      throw workspaceEditError('outside-workspace', 'Recovery path is outside the workspace')
    }
    this.retainRecoveryLocks(locks, affectedPaths, result.operationId)
    group.server = result
    this.recoveryGroup = group
    this.recoveryServer = result
    await this.publishRecoveryResult(result)
  }

  private async releaseGroup(group: WorkspaceEditGroup): Promise<void> {
    this.releaseGroupReceipts(group)
    if (group.server && group.server.state !== 'partial' && group.server.state !== 'released') {
      await this.releaseStableWorkspaceMutation(group.server)
      return
    }
    this.ownOperationIds.delete(group.operationId)
  }

  private runInternalDocumentMutation<T>(run: () => T): T {
    this.internalDocumentMutationDepth += 1
    try {
      return run()
    } finally {
      this.internalDocumentMutationDepth -= 1
    }
  }

  private async releaseStableWorkspaceMutation(result: WorkspaceEditResult): Promise<boolean> {
    try {
      const released = await this.options.fileSync.releaseWorkspaceMutation(result)
      if (released.state !== 'released') {
        this.cleanupPending.set(result.operationId, result)
        return false
      }
    } catch {
      this.cleanupPending.set(result.operationId, result)
      return false
    }
    this.cleanupPending.delete(result.operationId)
    this.ownOperationIds.delete(result.operationId)
    return true
  }

  private async invalidateHistoryDependencyChain(
    source: WorkspaceEditGroup[],
    seedPaths: readonly FilesystemPath[],
  ): Promise<void> {
    const invalidatedPaths = new Set(seedPaths)
    const discarded: WorkspaceEditGroup[] = []
    const retained: WorkspaceEditGroup[] = []
    for (let index = source.length - 1; index >= 0; index -= 1) {
      const candidate = source[index]!
      if (!pathSetsOverlap(candidate.affectedPaths, invalidatedPaths)) {
        retained.push(candidate)
        continue
      }
      discarded.push(candidate)
      for (const path of candidate.affectedPaths) invalidatedPaths.add(path)
    }
    source.splice(0, source.length, ...retained.reverse())
    this.publish({})
    await Promise.all(discarded.map((candidate) => this.releaseGroup(candidate)))
  }

  private removeGroupFromHistory(group: WorkspaceEditGroup): void {
    const undoIndex = this.undoStack.indexOf(group)
    if (undoIndex >= 0) this.undoStack.splice(undoIndex, 1)
    const redoIndex = this.redoStack.indexOf(group)
    if (redoIndex >= 0) this.redoStack.splice(redoIndex, 1)
  }

  private releaseGroupReceipts(group: WorkspaceEditGroup): void {
    for (const [target, receipt] of group.receipts) {
      releaseDocumentTransactionReceipt({ buffer: target.buffer, sourceView: null }, receipt)
    }
    group.receipts.clear()
  }

  private cancelPreCommitActive(): void {
    this.preparingController?.abort()
    this.preparingController = null
    this.preparingEvent?.end({ outcome: 'cancelled' })
    this.preparingEvent = null
    const active = this.active
    if (!active || active.commitStarted) return
    this.active = null
    active.controller.abort()
    active.event.end({ outcome: 'cancelled' })
    active.settlement.resolve({ status: 'cancelled' })
  }

  private retainPreviewComparisons(prepared: PreparedWorkspaceEdit): WorkspaceEditPreview {
    const preview = workspaceEditPreview(
      prepared.operationId,
      prepared.request,
      prepared.operations,
      prepared.immediate ? 'editor' : 'workspace',
    )
    if (!prepared.operations.some((operation) => operation.kind === 'text')) return preview
    const state = this.options.documentStore.getState()
    const environmentId = state.environmentId
    if (!environmentId)
      throw createClientInvariantError('Operation preview requires a captured document owner', {
        ownerPresent: false,
      })
    const leases: SnapshotComparisonLease[] = []
    try {
      const rows = preview.rows.map((row, index) => {
        const resolved = prepared.operations[index]
        if (!resolved || resolved.kind !== 'text') return row
        const input = operationComparisonInput(prepared, resolved, environmentId)
        if (!input) return row
        const lease = state.acquireSnapshotComparison({
          input,
          signal: new AbortController().signal,
        })
        leases.push(lease)
        const comparison = lease.read()
        if (comparison.kind === 'released')
          throw createClientInvariantError('Operation comparison owner has ended', {
            reason: comparison.reason,
          })
        return Object.freeze({ ...row, comparison, file: input.display })
      })
      this.previewComparisons = leases
      return Object.freeze({ ...preview, rows: Object.freeze(rows) })
    } catch (error) {
      for (const lease of leases) lease.release()
      throw error
    }
  }

  private releasePreviewComparisons(): void {
    for (const lease of this.previewComparisons) lease.release()
    this.previewComparisons = []
  }

  private publish(next: Partial<WorkspaceEditServiceSnapshot>): void {
    if (
      this.snapshot.preview &&
      next.preview !== undefined &&
      next.preview !== this.snapshot.preview
    )
      this.releasePreviewComparisons()
    const phase = next.phase ?? this.snapshot.phase
    const historyAvailable =
      !this.active &&
      !this.preparingController &&
      !this.externalMutationReservation &&
      !isBusyWorkspaceEditPhase(phase)
    this.snapshot = {
      ...this.snapshot,
      ...next,
      canCancel: next.phase === 'awaiting-confirmation',
      canRedo: historyAvailable && this.redoStack.length > 0,
      canUndo: historyAvailable && this.undoStack.length > 0,
    }
    for (const listener of this.listeners) listener()
  }

  private historyCommandsAvailable(): boolean {
    if (this.externalMutationReservation) return false
    if (this.active || this.preparingController) return false
    if (this.snapshot.recovery) return false
    return !isBusyWorkspaceEditPhase(this.snapshot.phase)
  }

  private publishResult(result: ApplyWorkspaceEditResult): void {
    if (result.status === 'applied') {
      this.publish({ code: null, message: null, phase: 'applied', preview: null })
      return
    }
    if (result.status === 'cancelled') {
      this.publish({ code: null, message: null, phase: 'cancelled', preview: null })
      return
    }
    if (result.status === 'failed' && isStaleWorkspaceEditCode(result.code)) {
      this.publish({ code: result.code, message: result.message, phase: 'stale' })
      return
    }
    this.publish({
      code: result.code,
      message: result.message,
      phase: result.status,
      preview: null,
    })
  }
}

function linkedAbortController(signal: AbortSignal): AbortController {
  const controller = new AbortController()
  if (signal.aborted) {
    controller.abort(signal.reason)
    return controller
  }
  signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  return controller
}

function acquireWorkspaceLocks(
  documentStore: EditorDocumentStoreApi,
  prepared: PreparedWorkspaceEdit,
): HeldWorkspaceLocks {
  const state = documentStore.getState()
  const reserved = state.reserveWorkspaceDocumentPaths(prepared.pathRequests, prepared.operationId)
  if (reserved.status !== 'acquired') {
    throw workspaceEditError(
      `workspace-path-${reserved.status}`,
      'Workspace paths cannot be locked',
    )
  }

  const stamps = prepared.targets.flatMap((target) => (target.liveStamp ? [target.liveStamp] : []))
  if (stamps.length === 0) return { leases: null, reservation: reserved.reservation }
  const acquired = state.acquireWorkspaceDocumentMutationLeases(stamps, prepared.operationId)
  if (acquired.status === 'acquired') {
    return { leases: acquired.leaseSet, reservation: reserved.reservation }
  }
  state.releaseWorkspaceDocumentPaths(reserved.reservation)
  throw workspaceEditError(
    `workspace-buffer-${acquired.status}`,
    'Workspace buffers cannot be locked',
  )
}

function releaseWorkspaceLocks(
  documentStore: EditorDocumentStoreApi,
  locks: HeldWorkspaceLocks,
): void {
  const state = documentStore.getState()
  if (locks.leases) state.releaseWorkspaceDocumentMutationLeases(locks.leases)
  state.releaseWorkspaceDocumentPaths(locks.reservation)
}

function acquireGroupLocks(
  documentStore: EditorDocumentStoreApi,
  group: WorkspaceEditGroup,
): HeldWorkspaceLocks {
  const state = documentStore.getState()
  const requests = group.affectedPaths.map((path) =>
    state.prepareWorkspaceDocumentPathReservation(path),
  )
  const ownerId = `${group.operationId}:history`
  const reserved = state.reserveWorkspaceDocumentPaths(requests, ownerId)
  if (reserved.status !== 'acquired') {
    throw workspaceEditError('workspace-edit-stale', 'Workspace history paths changed')
  }

  try {
    const stamps = groupLiveTargetStamps(state, group)
    if (stamps.length === 0) return { leases: null, reservation: reserved.reservation }
    const acquired = state.acquireWorkspaceDocumentMutationLeases(stamps, ownerId)
    if (acquired.status !== 'acquired') {
      throw workspaceEditError('workspace-edit-stale', 'Workspace history buffers changed')
    }
    return { leases: acquired.leaseSet, reservation: reserved.reservation }
  } catch (error) {
    state.releaseWorkspaceDocumentPaths(reserved.reservation)
    throw error
  }
}

function workspaceOperationCounts(prepared: PreparedWorkspaceEdit): WorkspaceEditOperationCounts {
  let dirtyTargetCount = 0
  let openTargetCount = 0
  let unopenedTargetCount = 0
  for (const target of prepared.targets) {
    if (target.kind === 'dirty') dirtyTargetCount += 1
    if (target.kind === 'open') openTargetCount += 1
    if (target.kind === 'unopened') unopenedTargetCount += 1
  }
  return {
    affectedPathCount: new Set(prepared.affectedPaths).size,
    dirtyTargetCount,
    openTargetCount,
    operationCount: prepared.operations.length,
    unopenedTargetCount,
  }
}

function workspaceOperationSettlement(
  result: ApplyWorkspaceEditResult,
): WorkspaceEditOperationSettlement {
  if (result.status === 'failed') return { outcome: result.code }
  if (result.status === 'recovery-required') {
    return {
      outcome: result.status,
      recoveryPaths: result.affectedPaths,
      rollbackOutcome: 'partial',
    }
  }
  if (result.status === 'rolled-back') {
    return { outcome: result.status, rollbackOutcome: 'rolled-back' }
  }
  return { outcome: result.status }
}

function isBusyWorkspaceEditPhase(phase: WorkspaceEditServicePhase): boolean {
  return (
    phase === 'preparing' ||
    phase === 'awaiting-confirmation' ||
    phase === 'committing' ||
    phase === 'finalizing' ||
    phase === 'undoing' ||
    phase === 'redoing' ||
    phase === 'rolling-back' ||
    phase === 'recovery-required' ||
    phase === 'recovering' ||
    phase === 'releasing-recovery'
  )
}
