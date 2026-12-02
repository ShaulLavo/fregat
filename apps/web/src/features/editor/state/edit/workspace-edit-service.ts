import { createClientError } from '@workspace/client-core/errors'
import { filesystemPath } from '@/lib/documents/utils/identity'
import type { TextChangeRequest } from '@/lib/workspace-edits/utils/types'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type {
  ApplyWorkspaceEditRequest,
  ApplyWorkspaceEditResult,
} from '@singapore-editor/lsp/editor'
import type { BatchEditResult } from '@workspace/contracts'
import type { EditorDocumentStore } from '@/features/editor/state/document/document-state'
import {
  WorkspaceEditOperationEvent,
  type WorkspaceEditOperationCounts,
  type WorkspaceEditOperationEventOptions,
  type WorkspaceEditOperationSettlement,
} from '@/features/editor/state/edit/workspace-edit-operation-event'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import {
  commitFileOperation,
  executeFileOperationReversal,
  fileOperationAffectedPaths,
  type FileOperationUndoGroup,
} from '@/features/editor/state/edit/file-operations'
import { workspaceDocumentPath, workspaceEditRequestPath } from '@/lib/workspace-edits/utils/paths'
import type { SnapshotComparisonLease } from '@/lib/comparisons/snapshot-comparison'
import type {
  AppliedFileOperation,
  ReversedFileOperation,
} from '@/lib/workspace-edits/providers/file-mutations'
import type { WorkspaceWriteEventCandidate } from '@/lib/workspace-edits/providers/host-context'
import type {
  WorkspaceEditPartialOutcome,
  WorkspaceEditPreview,
  WorkspaceEditServiceSnapshot,
  WorkspaceEditOperationEventPort,
  WorkspaceEditServiceOptions,
  WorkspaceEditApplicationRequest,
  PreparedWorkspaceEdit,
  WorkspaceEditGroup,
} from '@/features/editor/state/edit/workspace-edit-types'
import type {
  DocumentMove,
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
  applyLocalWorkspaceEdit,
  resolveCacheEntries,
} from '@/features/editor/state/edit/workspace-edit-local'
import {
  applyGroupLocalReversal,
  buildNextRedoGroup,
  buildNextUndoGroup,
  buildWorkspaceEditGroup,
  changedFileDocumentPaths,
  pathSetsOverlap,
  verifyGroupLocalReady,
} from '@/features/editor/state/edit/workspace-edit-history'
import {
  workspaceEditError,
  resultForPreparationError,
  failureResult,
  failedResult,
  isStaleWorkspaceEditCode,
} from '@/features/editor/state/edit/workspace-edit-errors'

type ClaimedBatchWrite = {
  readonly deletedPaths: ReadonlySet<string>
  readonly directoryPaths: ReadonlySet<string>
  readonly renames: readonly { readonly from: string; readonly to: string }[]
  readonly versionsByPath: ReadonlyMap<string, string>
}

const MAX_WORKSPACE_EDIT_UNDO_GROUPS = 20
const MAX_OWN_WRITE_IDS = 256

type WorkspaceEditSettlement = {
  readonly resolve: (result: ApplyWorkspaceEditResult) => void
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
  canFileRedo: false,
  canFileUndo: false,
  canRedo: false,
  canUndo: false,
  code: null,
  message: null,
  partial: null,
  phase: 'idle',
  preview: null,
}

function nativeAbortSignal(
  signal:
    | AbortSignal
    | {
        readonly aborted: boolean
        readonly reason?: unknown
        addEventListener(
          type: 'abort',
          listener: () => void,
          options?: { readonly once?: boolean },
        ): void
      },
): AbortSignal {
  if (signal instanceof AbortSignal) return signal
  const controller = new AbortController()
  if (signal.aborted) {
    controller.abort(signal.reason)
    return controller.signal
  }
  signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  return controller.signal
}

export class WorkspaceEditService {
  private active: ActiveWorkspaceEdit | null = null
  private previewComparisons: readonly SnapshotComparisonLease[] = []
  private readonly createOperationEvent: (
    options: WorkspaceEditOperationEventOptions,
  ) => WorkspaceEditOperationEventPort
  private readonly createOperationId: () => string
  private externalMutationReservation: WorkspaceMutationReservation | null = null
  private internalDocumentMutationDepth = 0
  private readonly inspectPath: NonNullable<WorkspaceEditServiceOptions['inspectPath']>
  private readonly listeners = new Set<() => void>()
  private readonly claimedWrites = new Map<string, ClaimedBatchWrite>()
  private readonly inFlightWrites = new Map<string, Promise<void>>()
  private ownWriteScopeGeneration: number | null = null
  private preparingController: AbortController | null = null
  private preparingEvent: WorkspaceEditOperationEventPort | null = null
  private readonly redoStack: WorkspaceEditGroup[] = []
  private readonly undoStack: WorkspaceEditGroup[] = []
  private readonly fileUndoStack: FileOperationUndoGroup[] = []
  private readonly fileRedoStack: FileOperationUndoGroup[] = []
  private readonly releasedExternalMutationReservations =
    new WeakSet<WorkspaceMutationReservation>()
  private snapshot: WorkspaceEditServiceSnapshot = IDLE_SNAPSHOT
  private readonly unsubscribeDocumentContentRevisions: () => void

  constructor(private readonly options: WorkspaceEditServiceOptions) {
    this.createOperationId = options.createOperationId ?? (() => crypto.randomUUID())
    this.createOperationEvent =
      options.createOperationEvent ??
      ((eventOptions) =>
        new WorkspaceEditOperationEvent({
          ...eventOptions,
          ...(options.operationEventNow ? { now: options.operationEventNow } : {}),
        }))
    this.inspectPath = options.inspectPath ?? options.fileSync.inspectWorkspacePath
    this.unsubscribeDocumentContentRevisions = options.documentStore.subscribe(
      this.handleDocumentContentRevisions,
    )
  }

  private readonly handleDocumentContentRevisions = (
    current: EditorDocumentStore,
    previous: EditorDocumentStore,
  ): void => {
    if (this.internalDocumentMutationDepth > 0) return
    if (current.documentContentRevisions === previous.documentContentRevisions) return
    const affectedPaths = changedFileDocumentPaths(previous, current)
    if (affectedPaths.length === 0) return
    // In-memory buffer edits invalidate multi-file text history, not file-tree rename/create history.
    this.invalidateWorkspaceHistoryForPaths(affectedPaths)
  }

  readonly onApplyWorkspaceEdit = (
    request: ApplyWorkspaceEditRequest,
  ): Promise<ApplyWorkspaceEditResult> =>
    this.applyOperation(
      'language-server',
      request.source,
      nativeAbortSignal(request.signal),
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
    const operationId = this.createOperationId()
    const capturedRoot = this.options.getRoot()
    this.syncScopeGeneration(capturedRoot)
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
    this.publish({ phase: 'preparing', preview: null, partial: null, code: null, message: null })

    let prepared: PreparedWorkspaceEdit
    let preview: WorkspaceEditPreview
    try {
      if (!capturedRoot) throw workspaceEditError('workspace-missing', 'No workspace is open')
      const root = Object.freeze({ ...capturedRoot })
      const request = await raceWithAbort(prepare(root, controller.signal), controller.signal)
      assertCapturedRootCurrent(this.options, root, controller.signal)
      prepared = await raceWithAbort(
        prepareWorkspaceEdit(
          this.options,
          this.inspectPath,
          request,
          controller.signal,
          operationId,
          root,
        ),
        controller.signal,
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
        this.publish({
          phase: 'awaiting-confirmation',
          preview,
          partial: null,
          code: null,
          message: null,
        })
        return
      }
      void this.executePrepared(active)
    })
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readonly getSnapshot = (): WorkspaceEditServiceSnapshot => this.snapshot

  readonly canMutateWorkspace = (): boolean =>
    !this.externalMutationReservation &&
    !this.active?.commitStarted &&
    this.snapshot.phase !== 'undoing' &&
    this.snapshot.phase !== 'redoing'

  readonly isOwnEvent = (event: WorkspaceWriteEventCandidate): boolean => {
    this.syncScopeGeneration(this.options.getRoot())
    if (!event.writeId) return false
    const claimed = this.claimedWrites.get(event.writeId)
    if (!claimed) return false
    return matchesClaimedBatchWrite(claimed, event)
  }

  readonly settleInFlightWrite = async (writeId: string): Promise<void> => {
    const pending = this.inFlightWrites.get(writeId)
    if (pending) await pending
  }

  confirmPreview(operationId: string): void {
    const active = this.active
    if (!active || active.commitStarted || active.prepared.operationId !== operationId) return
    void this.executePrepared(active)
  }

  cancelPreview(operationId: string): void {
    const active = this.active
    if (!active || active.commitStarted || active.prepared.operationId !== operationId) return
    this.clearActive()
    active.event.end({ outcome: 'cancelled' })
    this.publish({ phase: 'cancelled', preview: null, partial: null, code: null, message: null })
    active.settlement.resolve({ status: 'cancelled' })
  }

  dismissResult(): void {
    if (
      this.snapshot.phase !== 'stale' &&
      this.snapshot.phase !== 'partial' &&
      this.snapshot.phase !== 'failed' &&
      this.snapshot.phase !== 'applied' &&
      this.snapshot.phase !== 'cancelled'
    ) {
      return
    }
    this.releasePreviewComparisons()
    this.publish({ phase: 'idle', preview: null, partial: null, code: null, message: null })
  }

  async undo(): Promise<boolean> {
    return this.reverseWorkspaceEdit('undo')
  }

  async redo(): Promise<boolean> {
    return this.reverseWorkspaceEdit('redo')
  }

  readonly applyFileOperation = async (
    label: string,
    legs: readonly FileOperationLeg[],
    documents: FileOperationDocuments,
  ): Promise<AppliedFileOperation> => {
    const root = this.requireMutableRoot()
    this.syncScopeGeneration(root)
    const reservation = this.acquireReservation()
    const operationId = this.createOperationId()
    try {
      const { result, undoGroup } = await commitFileOperation(
        {
          claimAppliedEvents: (writeId, batchResult, moves) =>
            this.claimAppliedEvents(writeId, root, batchResult, moves),
          documents,
          fileSync: this.options.fileSync,
          root,
          trackInFlightWrite: (writeId) => this.trackInFlightWrite(writeId),
        },
        label,
        legs,
        operationId,
      )
      const affected = fileOperationAffectedPaths(legs)
      this.invalidateWorkspaceHistoryForPaths(affected)
      this.fileRedoStack.length = 0
      if (undoGroup) {
        this.fileUndoStack.push(undoGroup)
        trimStack(this.fileUndoStack)
      }
      this.publish()
      this.options.onHistorySettled?.(root.path)
      return { label, operationId, result, reversible: undoGroup !== null }
    } finally {
      this.releaseReservation(reservation)
    }
  }

  readonly reverseFileOperation = async (
    direction: 'redo' | 'undo',
    documents: FileOperationDocuments,
    operationId?: string,
  ): Promise<ReversedFileOperation | null> => {
    const root = this.requireMutableRoot()
    this.syncScopeGeneration(root)
    const [source, destination] =
      direction === 'undo'
        ? [this.fileUndoStack, this.fileRedoStack]
        : [this.fileRedoStack, this.fileUndoStack]
    const head = source.at(-1)
    if (operationId && head?.operationId !== operationId) {
      if (destination.some((candidate) => candidate.operationId === operationId)) return null
      throw staleFileToastError(source, operationId, direction)
    }
    if (!head) return null
    if (head.root.generation !== root.generation || head.root.path !== root.path) {
      this.clearFileHistory()
      return null
    }

    const reservation = this.acquireReservation()
    try {
      source.pop()
      const { nextGroup, result } = await executeFileOperationReversal(
        {
          claimAppliedEvents: (writeId, batchResult, moves) =>
            this.claimAppliedEvents(writeId, root, batchResult, moves),
          documents,
          fileSync: this.options.fileSync,
          root,
          trackInFlightWrite: (writeId) => this.trackInFlightWrite(writeId),
        },
        head,
        direction,
      )
      this.invalidateWorkspaceHistoryForPaths(head.affectedPaths)
      if (nextGroup) {
        destination.push(nextGroup)
        trimStack(destination)
      }
      this.publish()
      this.options.onHistorySettled?.(root.path)
      return { label: head.label, operationId: head.operationId, result }
    } catch (error) {
      this.publish()
      throw error
    } finally {
      this.releaseReservation(reservation)
    }
  }

  readonly runWorkspaceMutation = async <T>(
    affectedPaths: WorkspaceMutationAffectedPaths | 'reported',
    operation: (report: WorkspaceMutationReporter) => Promise<T>,
  ): Promise<T> => {
    if (!this.canMutateWorkspace()) {
      throw workspaceEditError('workspace-edit-busy', 'Another workspace mutation is in progress')
    }
    const reservation = this.acquireReservation()
    const reported: FilesystemPath[] = []
    let invalidateAll = affectedPaths === 'all'
    const report: WorkspaceMutationReporter = (paths) => {
      if (paths === 'all') {
        invalidateAll = true
        return
      }
      reported.push(...paths)
    }
    try {
      return await operation(report)
    } finally {
      this.releaseReservation(reservation)
      this.settleWorkspaceMutationHistory(invalidateAll, affectedPaths, reported)
    }
  }

  private settleWorkspaceMutationHistory(
    invalidateAll: boolean,
    affectedPaths: readonly FilesystemPath[] | 'all' | 'reported',
    reported: readonly FilesystemPath[],
  ): void {
    if (invalidateAll) {
      this.clearAllHistory()
      return
    }
    const paths = affectedPaths === 'reported' ? reported : affectedPaths
    if (paths === 'all' || paths.length === 0) return
    const hadRedo = this.redoStack.length > 0 || this.fileRedoStack.length > 0
    this.redoStack.length = 0
    this.fileRedoStack.length = 0
    this.invalidateHistoryForForward(paths)
    if (hadRedo) this.publish()
  }

  readonly acquireRootSwitchReservation = (): WorkspaceEditRootSwitchReservation | null => {
    if (!this.canMutateWorkspace()) return null
    return this.acquireReservation()
  }

  readonly releaseRootSwitchReservation = (
    reservation: WorkspaceEditRootSwitchReservation,
  ): boolean => this.releaseReservation(reservation)

  resetForRoot(): void {
    this.preparingController?.abort()
    this.preparingController = null
    this.preparingEvent?.end({ outcome: 'cancelled' })
    this.preparingEvent = null
    this.cancelPreCommitActive()
    this.releasePreviewComparisons()
    this.claimedWrites.clear()
    this.ownWriteScopeGeneration = this.options.getRoot()?.generation ?? null
    this.undoStack.length = 0
    this.redoStack.length = 0
    this.fileUndoStack.length = 0
    this.fileRedoStack.length = 0
    this.publish({ phase: 'idle', preview: null, partial: null, code: null, message: null })
  }

  dispose(): void {
    this.unsubscribeDocumentContentRevisions()
    this.preparingController?.abort()
    this.preparingController = null
    this.preparingEvent?.end({ outcome: 'cancelled' })
    this.preparingEvent = null
    this.cancelPreCommitActive()
    this.releasePreviewComparisons()
    this.claimedWrites.clear()
    this.undoStack.length = 0
    this.redoStack.length = 0
    this.fileUndoStack.length = 0
    this.fileRedoStack.length = 0
    this.listeners.clear()
  }

  private async executePrepared(active: ActiveWorkspaceEdit): Promise<void> {
    const { prepared, event } = active
    active.commitStarted = true
    event.transition('applying')
    this.publish({
      phase: 'applying',
      preview: active.preview,
      partial: null,
      code: null,
      message: null,
    })

    let serverResult: BatchEditResult | null = null
    let diskWriteId: string | null = null
    let finishInFlight: (() => void) | null = null
    try {
      assertPreparedRequestCurrent(this.options, prepared)
      if (prepared.persistence.length > 0) {
        diskWriteId = crypto.randomUUID()
        finishInFlight = this.trackInFlightWrite(diskWriteId)
        serverResult = await this.sendDiskBatch(prepared, diskWriteId, active.controller.signal)
      }
    } catch (error) {
      finishInFlight?.()
      const result = resultForPreparationError(error, active.controller.signal)
      const keepPreview = result.status === 'failed' && isStaleWorkspaceEditCode(result.code)
      if (keepPreview) {
        this.active = null
      } else {
        this.clearActive()
      }
      event.end(workspaceOperationSettlement(result))
      this.publishResult(result, keepPreview ? active.preview : null)
      active.settlement.resolve(result)
      return
    }

    let local: ReturnType<typeof applyLocalWorkspaceEdit>
    try {
      local = this.runInternalDocumentMutation(() =>
        applyLocalWorkspaceEdit(this.options, prepared, serverResult),
      )
      if (diskWriteId && serverResult) {
        this.claimAppliedEvents(diskWriteId, prepared.root, serverResult, local.localRenames)
      }
    } finally {
      finishInFlight?.()
    }

    if (serverResult?.status === 'partial') {
      const partial = partialOutcomeFromDisk(prepared, serverResult, local.appliedPaths)
      void this.options.fileSync.reconcileWorkspacePaths(prepared.root.path, prepared.affectedPaths)
      this.invalidateHistoryForForward(prepared.affectedPaths)
      this.clearActive()
      const failed = failedResult(serverResult.failed.code, serverResult.failed.message)
      event.end(workspaceOperationSettlement(failed))
      this.publish({
        phase: 'partial',
        preview: null,
        partial,
        code: serverResult.failed.code,
        message: serverResult.failed.message,
      })
      active.settlement.resolve(failed)
      return
    }

    if (local.staleLocalFailure) {
      const partial: WorkspaceEditPartialOutcome = {
        appliedPaths: local.appliedPaths,
        failed: {
          code: local.staleLocalFailure.code,
          message: local.staleLocalFailure.message,
          path: local.staleLocalFailure.path,
        },
        label: prepared.request.label,
        unattemptedCount: local.staleLocalFailure.unattemptedCount,
      }
      this.invalidateHistoryForForward(prepared.affectedPaths)
      this.clearActive()
      const failed = failedResult(local.staleLocalFailure.code, local.staleLocalFailure.message)
      event.end(workspaceOperationSettlement(failed))
      this.publish({
        phase: 'partial',
        preview: null,
        partial,
        code: local.staleLocalFailure.code,
        message: local.staleLocalFailure.message,
      })
      active.settlement.resolve(failed)
      return
    }

    if (!prepared.immediate) {
      const group = buildWorkspaceEditGroup(
        prepared,
        serverResult,
        local.localEdits,
        local.localRenames,
      )
      this.redoStack.length = 0
      if (group) {
        this.undoStack.push(group)
        trimStack(this.undoStack)
      }
      this.invalidateFileHistoryForPaths(prepared.affectedPaths)
    }

    this.clearActive()
    const applied: ApplyWorkspaceEditResult = { status: 'applied' }
    event.end(workspaceOperationSettlement(applied))
    this.publish({ phase: 'applied', preview: null, partial: null, code: null, message: null })
    active.settlement.resolve(applied)
  }

  private async sendDiskBatch(
    prepared: PreparedWorkspaceEdit,
    writeId: string,
    signal: AbortSignal,
  ): Promise<BatchEditResult> {
    try {
      return await this.options.fileSync.applyBatchEdit(
        {
          operations: prepared.persistence,
          workspace: workspaceEditRequestPath(prepared.root),
          writeId,
        },
        signal,
      )
    } catch (error) {
      if (!isClientUpfrontRejection(error)) {
        void this.options.fileSync.reconcileWorkspacePaths(
          prepared.root.path,
          prepared.affectedPaths,
        )
      }
      throw error
    }
  }

  private async reverseWorkspaceEdit(direction: 'redo' | 'undo'): Promise<boolean> {
    if (!this.canMutateWorkspace()) return false
    const [source, destination] =
      direction === 'undo' ? [this.undoStack, this.redoStack] : [this.redoStack, this.undoStack]
    const group = source.at(-1)
    if (!group) return false

    const phase = direction === 'undo' ? 'undoing' : 'redoing'
    this.publish({ phase, preview: null, partial: null, code: null, message: null })

    let finishInFlight: (() => void) | null = null
    try {
      verifyGroupLocalReady(this.options.documentStore.getState(), group, direction)
      const diskOps = direction === 'undo' ? group.diskInverseOps : group.diskForwardOps
      let serverResult: BatchEditResult | null = null
      let diskWriteId: string | null = null
      if (diskOps.length > 0) {
        diskWriteId = crypto.randomUUID()
        finishInFlight = this.trackInFlightWrite(diskWriteId)
        serverResult = await this.options.fileSync.applyBatchEdit(
          {
            operations: diskOps,
            workspace: workspaceEditRequestPath(group.root),
            writeId: diskWriteId,
          },
          new AbortController().signal,
        )
      }

      if (serverResult?.status === 'partial') {
        if (diskWriteId) this.claimAppliedEvents(diskWriteId, group.root, serverResult, [])
        finishInFlight?.()
        finishInFlight = null
        removeGroupByIdentity(source, group)
        void this.options.fileSync.reconcileWorkspacePaths(group.root.path, group.affectedPaths)
        const appliedPaths = appliedResultPaths(group.root.path, serverResult)
        const failedPath =
          workspaceDocumentPath(group.root.path, serverResult.failed.path) ??
          filesystemPath(serverResult.failed.path)
        this.publish({
          phase: 'partial',
          preview: null,
          partial: {
            appliedPaths,
            failed: {
              code: serverResult.failed.code,
              message: serverResult.failed.message,
              path: failedPath,
            },
            label: `${direction === 'undo' ? 'Undo' : 'Redo'} ${group.label}`,
            unattemptedCount: serverResult.unattempted.length,
          },
          code: serverResult.failed.code,
          message: serverResult.failed.message,
        })
        return false
      }

      const renames =
        direction === 'undo'
          ? group.localRenames.toReversed().map(({ from, to }) => ({ from: to, to: from }))
          : group.localRenames
      if (serverResult) {
        this.options.fileSync.applyBatchResultToCache({
          afterContents: direction === 'undo' ? group.beforeContents : group.afterContents,
          entries: resolveCacheEntries(group.root.path, serverResult.entries),
          renames,
          rootPath: group.root.path,
        })
      }

      const localReversal = this.runInternalDocumentMutation(() =>
        applyGroupLocalReversal(this.options, group, direction),
      )
      if (diskWriteId && serverResult) {
        this.claimAppliedEvents(
          diskWriteId,
          group.root,
          serverResult,
          localReversal.staleLocalFailure ? [] : renames,
        )
      }
      finishInFlight?.()
      finishInFlight = null

      if (localReversal.staleLocalFailure) {
        removeGroupByIdentity(source, group)
        const appliedPaths = serverResult ? appliedResultPaths(group.root.path, serverResult) : []
        this.publish({
          phase: 'partial',
          preview: null,
          partial: {
            appliedPaths,
            failed: {
              code: localReversal.staleLocalFailure.code,
              message: localReversal.staleLocalFailure.message,
              path: localReversal.staleLocalFailure.path,
            },
            label: `${direction === 'undo' ? 'Undo' : 'Redo'} ${group.label}`,
            unattemptedCount: localReversal.staleLocalFailure.unattemptedCount,
          },
          code: localReversal.staleLocalFailure.code,
          message: localReversal.staleLocalFailure.message,
        })
        return false
      }

      removeGroupByIdentity(source, group)
      const nextGroup =
        direction === 'undo'
          ? buildNextRedoGroup(group, serverResult)
          : buildNextUndoGroup(group, serverResult)
      if (nextGroup) {
        destination.push(nextGroup)
        trimStack(destination)
      }
      notifyHistorySettled(this.options.onHistorySettled, group.root.path)
      this.publish({ phase: 'applied', preview: null, partial: null, code: null, message: null })
      return true
    } catch (error) {
      finishInFlight?.()
      if (!isClientUpfrontRejection(error)) {
        void this.options.fileSync.reconcileWorkspacePaths(group.root.path, group.affectedPaths)
      }
      const result = failureResult(error)
      if (result.status === 'failed' && isStaleWorkspaceEditCode(result.code)) {
        removeGroupByIdentity(source, group)
      }
      this.publishResult(result)
      return false
    }
  }

  private retainPreviewComparisons(prepared: PreparedWorkspaceEdit): WorkspaceEditPreview {
    this.releasePreviewComparisons()
    const base = workspaceEditPreview(
      prepared.operationId,
      prepared.request,
      prepared.operations,
      prepared.immediate ? 'editor' : 'workspace',
    )
    const environmentId = this.options.documentStore.getState().environmentId
    if (!environmentId) return base
    const leases: SnapshotComparisonLease[] = []
    const rows = prepared.operations.map((resolved, rowIndex) => {
      const row = base.rows[rowIndex]!
      if (resolved.kind !== 'text') return row
      const input = operationComparisonInput(prepared, resolved, environmentId)
      if (!input) return row
      const lease = this.options.documentStore.getState().acquireSnapshotComparison({
        input,
        signal: nativeAbortSignal(prepared.request.signal),
      })
      leases.push(lease)
      return Object.freeze({ ...row, comparison: lease.read(), file: input.display })
    })
    this.previewComparisons = leases
    return Object.freeze({ ...base, rows: Object.freeze(rows) })
  }

  private releasePreviewComparisons(): void {
    const leases = this.previewComparisons
    this.previewComparisons = []
    for (const lease of leases) lease.release()
  }

  private cancelPreCommitActive(): void {
    if (this.preparingController) {
      const controller = this.preparingController
      const event = this.preparingEvent
      this.preparingController = null
      this.preparingEvent = null
      controller.abort()
      event?.end({ outcome: 'cancelled' })
    }
    const active = this.active
    if (!active || active.commitStarted) return
    this.clearActive()
    active.event.end({ outcome: 'cancelled' })
    active.settlement.resolve({ status: 'cancelled' })
  }

  private clearActive(): void {
    this.active = null
    this.releasePreviewComparisons()
  }

  private runInternalDocumentMutation<T>(run: () => T): T {
    this.internalDocumentMutationDepth += 1
    try {
      return run()
    } finally {
      this.internalDocumentMutationDepth -= 1
    }
  }

  private requireMutableRoot(): WorkspaceEditRoot {
    if (!this.canMutateWorkspace()) {
      throw workspaceEditError('workspace-edit-busy', 'Another file change is still running')
    }
    const root = this.options.getRoot()
    if (!root) throw workspaceEditError('workspace-missing', 'No workspace is open')
    return Object.freeze({ ...root })
  }

  private acquireReservation(): WorkspaceMutationReservation {
    if (this.externalMutationReservation) {
      throw createClientInvariantError('Workspace mutation reservation is already held')
    }
    const reservation = Object.freeze({}) as WorkspaceMutationReservation
    this.externalMutationReservation = reservation
    this.publish()
    return reservation
  }

  private releaseReservation(reservation: WorkspaceMutationReservation): boolean {
    if (this.externalMutationReservation !== reservation) {
      return this.releasedExternalMutationReservations.has(reservation)
    }
    this.externalMutationReservation = null
    this.releasedExternalMutationReservations.add(reservation)
    this.publish()
    return true
  }

  private trackInFlightWrite(writeId: string): () => void {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.inFlightWrites.set(writeId, promise)
    let settled = false
    return () => {
      if (settled) return
      settled = true
      this.inFlightWrites.delete(writeId)
      resolve()
    }
  }

  private claimAppliedEvents(
    writeId: string,
    root: WorkspaceEditRoot,
    result: BatchEditResult,
    localRenames: readonly DocumentMove[],
  ): void {
    this.syncScopeGeneration(root)
    const claimed = buildClaimedBatchWrite(root.path, result, localRenames)
    if (!claimed) return
    this.claimedWrites.set(writeId, claimed)
    if (this.claimedWrites.size > MAX_OWN_WRITE_IDS) {
      const oldest = this.claimedWrites.keys().next().value
      if (oldest) this.claimedWrites.delete(oldest)
    }
  }

  private syncScopeGeneration(root: WorkspaceEditRoot | null): void {
    const generation = root?.generation ?? null
    if (this.ownWriteScopeGeneration === generation) return
    this.ownWriteScopeGeneration = generation
    this.claimedWrites.clear()
    this.clearAllHistory()
  }

  private invalidateHistoryForForward(paths: readonly FilesystemPath[]): void {
    this.invalidateWorkspaceHistoryForPaths(paths)
    this.invalidateFileHistoryForPaths(paths)
  }

  private invalidateWorkspaceHistoryForPaths(paths: readonly FilesystemPath[]): void {
    if (paths.length === 0) return
    const changed = new Set<string>(paths)
    const before = this.undoStack.length + this.redoStack.length
    pruneOverlappingGroups(this.undoStack, changed)
    pruneOverlappingGroups(this.redoStack, changed)
    if (this.undoStack.length + this.redoStack.length !== before) this.publish()
  }

  private invalidateFileHistoryForPaths(paths: readonly FilesystemPath[]): void {
    if (paths.length === 0) return
    const changed = new Set<string>(paths)
    const before = this.fileUndoStack.length + this.fileRedoStack.length
    pruneOverlappingGroups(this.fileUndoStack, changed)
    pruneOverlappingGroups(this.fileRedoStack, changed)
    if (this.fileUndoStack.length + this.fileRedoStack.length !== before) this.publish()
  }

  private clearFileHistory(): void {
    if (this.fileUndoStack.length === 0 && this.fileRedoStack.length === 0) return
    this.fileUndoStack.length = 0
    this.fileRedoStack.length = 0
    this.publish()
  }

  private clearAllHistory(): void {
    this.undoStack.length = 0
    this.redoStack.length = 0
    this.fileUndoStack.length = 0
    this.fileRedoStack.length = 0
    this.publish()
  }

  private publishResult(
    result: ApplyWorkspaceEditResult,
    stalePreview: WorkspaceEditPreview | null = null,
  ): void {
    if (result.status === 'cancelled') {
      this.publish({ phase: 'cancelled', preview: null, partial: null, code: null, message: null })
      return
    }
    if (result.status === 'applied') {
      this.publish({ phase: 'applied', preview: null, partial: null, code: null, message: null })
      return
    }
    const phase = isStaleWorkspaceEditCode(result.code) ? 'stale' : 'failed'
    this.publish({
      phase,
      preview: phase === 'stale' ? stalePreview : null,
      partial: null,
      code: result.code,
      message: result.message,
    })
  }

  private publish(
    patch: Partial<
      Pick<WorkspaceEditServiceSnapshot, 'code' | 'message' | 'partial' | 'phase' | 'preview'>
    > = {},
  ): void {
    const nextPhase = patch.phase ?? this.snapshot.phase
    const canMutate =
      !this.externalMutationReservation &&
      !this.active?.commitStarted &&
      nextPhase !== 'undoing' &&
      nextPhase !== 'redoing'
    const next: WorkspaceEditServiceSnapshot = {
      ...this.snapshot,
      ...patch,
      canCancel: this.active !== null && !this.active.commitStarted,
      canFileRedo: this.fileRedoStack.length > 0 && canMutate,
      canFileUndo: this.fileUndoStack.length > 0 && canMutate,
      canRedo: this.redoStack.length > 0 && canMutate,
      canUndo: this.undoStack.length > 0 && canMutate,
    }
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }
}

function partialOutcomeFromDisk(
  prepared: PreparedWorkspaceEdit,
  result: Extract<BatchEditResult, { status: 'partial' }>,
  appliedPaths: readonly FilesystemPath[],
): WorkspaceEditPartialOutcome {
  const failedPath =
    workspaceDocumentPath(prepared.root.path, result.failed.path) ??
    filesystemPath(result.failed.path)
  return {
    appliedPaths,
    failed: {
      code: result.failed.code,
      message: result.failed.message,
      path: failedPath,
    },
    label: prepared.request.label,
    unattemptedCount: result.unattempted.length,
  }
}

function workspaceOperationCounts(prepared: PreparedWorkspaceEdit): WorkspaceEditOperationCounts {
  let dirtyTargetCount = 0
  let openTargetCount = 0
  let unopenedTargetCount = 0
  for (const target of prepared.targets) {
    if (target.kind === 'dirty') dirtyTargetCount += 1
    else if (target.kind === 'open') openTargetCount += 1
    else unopenedTargetCount += 1
  }
  return {
    affectedPathCount: prepared.affectedPaths.length,
    dirtyTargetCount,
    openTargetCount,
    operationCount: prepared.operations.length,
    unopenedTargetCount,
  }
}

function workspaceOperationSettlement(
  result: ApplyWorkspaceEditResult,
): WorkspaceEditOperationSettlement {
  if (result.status === 'applied') return { outcome: 'applied' }
  if (result.status === 'cancelled') return { outcome: 'cancelled' }
  return { outcome: isStaleWorkspaceEditCode(result.code) ? 'stale' : 'failed' }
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

function isClientUpfrontRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const status = 'status' in error && typeof error.status === 'number' ? error.status : null
  return status !== null && status >= 400 && status < 500
}

function trimStack<T>(stack: T[]): void {
  if (stack.length > MAX_WORKSPACE_EDIT_UNDO_GROUPS) {
    stack.splice(0, stack.length - MAX_WORKSPACE_EDIT_UNDO_GROUPS)
  }
}

function pruneOverlappingGroups<T extends { readonly affectedPaths: readonly string[] }>(
  stack: T[],
  changed: ReadonlySet<string>,
): void {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (pathSetsOverlap(stack[i]!.affectedPaths, changed)) {
      stack.splice(i, 1)
    }
  }
}

function staleFileToastError(
  source: readonly FileOperationUndoGroup[],
  operationId: string,
  direction: 'redo' | 'undo',
) {
  const head = source.at(-1)
  const queued = source.some((candidate) => candidate.operationId === operationId)
  if (head && queued) {
    return createClientError({
      code: 'file-operation-not-head',
      fix: `Press ${direction === 'undo' ? 'Ctrl+Z' : 'Ctrl+Shift+Z'} in the file tree to ${direction} "${head.label}" first.`,
      internal: { headOperationId: head.operationId },
      message: `"${head.label}" is newer and has to be ${direction === 'undo' ? 'undone' : 'redone'} first`,
      status: 409,
      why: 'File changes are undone and redone newest first.',
    })
  }
  return createClientError({
    code: 'file-operation-unavailable',
    fix: 'The files stay as they are.',
    internal: { direction, operationId },
    message: `This file change can no longer be ${direction === 'undo' ? 'undone' : 'redone'}`,
    status: 409,
    why: 'A later change touched the same files, or the undo history cleared.',
  })
}

function notifyHistorySettled(
  callback: ((rootPath: FilesystemPath) => void) | undefined,
  rootPath: FilesystemPath,
): void {
  if (!callback) return
  try {
    callback(rootPath)
  } catch {
    // History settlement hooks notify observers like Search; their failure never rolls back settled edits.
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    throw new DOMException('Operation aborted', 'AbortError')
  }
  const aborted = Promise.withResolvers<never>()
  const onAbort = () => aborted.reject(new DOMException('Operation aborted', 'AbortError'))
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
    void promise.catch(() => undefined)
  }
}

function removeGroupByIdentity(stack: WorkspaceEditGroup[], target: WorkspaceEditGroup): void {
  const index = stack.lastIndexOf(target)
  if (index >= 0) stack.splice(index, 1)
}

function appliedResultPaths(rootPath: FilesystemPath, result: BatchEditResult): FilesystemPath[] {
  return result.applied.flatMap((item) => {
    if (item.ignored) return []
    const docPath = workspaceDocumentPath(rootPath, item.path)
    return docPath ? [docPath] : []
  })
}

function buildClaimedBatchWrite(
  rootPath: FilesystemPath,
  result: BatchEditResult,
  localRenames: readonly DocumentMove[],
): ClaimedBatchWrite | null {
  const deletedPaths = new Set<string>()
  const directoryPaths = new Set<string>()
  const versionsByPath = new Map<string, string>()
  const renames: { readonly from: string; readonly to: string }[] = Array.from(
    localRenames,
    (move) => ({ from: move.from, to: move.to }),
  )

  for (const item of result.applied) {
    if (item.ignored) continue
    if (item.kind === 'rename' && !hasMatchingLocalRename(rootPath, item, renames)) continue
    recordClaimedEntries(rootPath, item.entries, deletedPaths, directoryPaths, versionsByPath)
  }

  if (
    deletedPaths.size === 0 &&
    directoryPaths.size === 0 &&
    versionsByPath.size === 0 &&
    renames.length === 0
  ) {
    return null
  }
  return { deletedPaths, directoryPaths, renames, versionsByPath }
}

function hasMatchingLocalRename(
  rootPath: FilesystemPath,
  item: BatchEditResult['applied'][number],
  renames: readonly { readonly from: string; readonly to: string }[],
): boolean {
  if (!item.oldPath || !item.newPath) return false
  const from = workspaceDocumentPath(rootPath, item.oldPath)
  const to = workspaceDocumentPath(rootPath, item.newPath)
  if (!from || !to) return false
  return renames.some((rename) => rename.from === from && rename.to === to)
}

function recordClaimedEntries(
  rootPath: FilesystemPath,
  entries: BatchEditResult['applied'][number]['entries'],
  deletedPaths: Set<string>,
  directoryPaths: Set<string>,
  versionsByPath: Map<string, string>,
): void {
  for (const entry of entries) {
    const fullPath = workspaceDocumentPath(rootPath, entry.path)
    if (!fullPath) continue
    if (!entry.exists) {
      deletedPaths.add(fullPath)
      continue
    }
    if (entry.type === 'directory') {
      directoryPaths.add(fullPath)
      continue
    }
    versionsByPath.set(fullPath, entry.version)
  }
}

function matchesClaimedBatchWrite(
  claimed: ClaimedBatchWrite,
  event: WorkspaceWriteEventCandidate,
): boolean {
  if (event.type === 'deleted') return claimed.deletedPaths.has(event.path)
  if (event.type === 'renamed') {
    const matched = claimed.renames.some(
      (rename) => rename.from === event.oldPath && rename.to === event.path,
    )
    if (!matched) return false
    const expectedVersion = claimed.versionsByPath.get(event.path)
    return !expectedVersion || !event.version || expectedVersion === event.version
  }
  const expectedVersion = claimed.versionsByPath.get(event.path)
  if (expectedVersion !== undefined) {
    return !event.version || event.version === expectedVersion
  }
  return claimed.directoryPaths.has(event.path)
}
