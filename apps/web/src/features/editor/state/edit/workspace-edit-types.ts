import type { TextChangeRequest, TextChangeSource } from '@/lib/workspace-edits/utils/types'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type { WorkspaceEditPrepareRequest } from '@/lib/files/file-system-types'
import type {
  WorkspaceEditAnnotation,
  WorkspaceEditOperation,
} from '@singapore-editor/lsp-plugin/workspace-edit'
import type { prepareWorkspaceTextReplay } from '@singapore-editor/lsp-plugin/workspace-edit'
import type { LanguageServerDocumentSyncController } from '@singapore-editor/lsp-plugin/document-sync-controller'
import type { ApplyWorkspaceEditRequest } from '@singapore-editor/lsp-plugin'
import type {
  DocumentTextSnapshot,
  DocumentTransactionReceipt,
  EditorTextBuffer,
} from '@singapore-editor/core/document'
import type { WorkspaceEditResult } from '@workspace/contracts'
import type { EditorDocumentStoreApi } from '@/features/editor/state/document/document-state'
import type {
  WorkspaceDocumentMutationLeaseSet,
  WorkspaceDocumentPathReservation,
  WorkspaceDocumentPathReservationRequest,
  WorkspaceDocumentProjection,
  WorkspaceDocumentTargetStamp,
} from '@/lib/editor-documents/types'
import type {
  WorkspaceEditOperationEvent,
  WorkspaceEditOperationEventOptions,
} from '@/features/editor/state/edit/workspace-edit-operation-event'
import {
  type FileSyncService,
  type WorkspaceFileInspection,
  type WorkspaceFileSnapshot,
  type WorkspaceMutationProjectionReceipt,
} from '@/features/editor/state/document/file-sync-service'
import type { DiffFile } from '@singapore-editor/diff'
import type { SnapshotComparisonRead } from '@/lib/comparisons/snapshot-comparison'

export type WorkspacePersistenceOperation = WorkspaceEditPrepareRequest['operations'][number]

export type WorkspaceEditServicePhase =
  | 'idle'
  | 'preparing'
  | 'awaiting-confirmation'
  | 'committing'
  | 'finalizing'
  | 'applied'
  | 'undoing'
  | 'redoing'
  | 'rolling-back'
  | 'rolled-back'
  | 'cancelled'
  | 'stale'
  | 'failed'
  | 'recovery-required'
  | 'recovering'
  | 'recovered'
  | 'releasing-recovery'
  | 'released'

type WorkspaceEditPreviewTargetKind = 'dirty' | 'open' | 'unopened'

export type WorkspaceEditPreviewRow = {
  readonly comparison: SnapshotComparisonRead | null
  readonly file: DiffFile | null
  readonly annotationIds: readonly string[]
  readonly fromPath?: FilesystemPath
  readonly ignored: boolean
  readonly index: number
  readonly kind: WorkspaceEditOperation['kind']
  readonly path: FilesystemPath
  readonly targetKind?: WorkspaceEditPreviewTargetKind
  readonly toPath?: FilesystemPath
}

export type WorkspaceEditPreview = {
  readonly annotations: readonly (WorkspaceEditAnnotation & { readonly id: string })[]
  readonly label: string
  readonly operationCount: number
  readonly operationId: string
  readonly rows: readonly WorkspaceEditPreviewRow[]
  readonly undoCategory: 'editor' | 'workspace'
}

export type WorkspaceEditRecovery = {
  readonly affectedPaths: readonly FilesystemPath[]
  readonly generation: number
  readonly operationId: string
  readonly unrecoveredPaths: readonly FilesystemPath[]
}

/** The newest undoable workspace group that still holds a buffer's earlier editor history. */
export type HistoryBarrierGroup = {
  readonly operationId: string
  readonly affectedPaths: readonly FilesystemPath[]
  /** Only the newest group can be undone; later groups must go first. */
  readonly laterGroupCount: number
  readonly undoable: boolean
}

export type WorkspaceEditServiceSnapshot = {
  readonly canCancel: boolean
  readonly canRedo: boolean
  readonly canUndo: boolean
  readonly code: string | null
  readonly message: string | null
  readonly phase: WorkspaceEditServicePhase
  readonly preview: WorkspaceEditPreview | null
  readonly recovery: WorkspaceEditRecovery | null
}

export type WorkspaceEditPathInspection = WorkspaceFileInspection

export type WorkspaceEditOperationEventPort = Pick<
  WorkspaceEditOperationEvent,
  'end' | 'setPrepared' | 'transition'
>

export type WorkspaceEditServiceOptions = {
  readonly owner: WorkspaceEditOperationEventOptions['owner']
  readonly documentSyncController?: Pick<
    LanguageServerDocumentSyncController,
    'transitionDocumentUri'
  >
  readonly documentStore: EditorDocumentStoreApi
  readonly fileSync: WorkspaceEditPersistencePort
  readonly getRoot: () => WorkspaceEditRoot | null
  readonly onHistorySettled?: (rootPath: FilesystemPath) => void
  readonly inspectPath?: (
    path: FilesystemPath,
    signal: AbortSignal,
  ) => Promise<WorkspaceEditPathInspection>
  readonly createOperationId?: () => string
  readonly createOperationEvent?: (
    options: WorkspaceEditOperationEventOptions,
  ) => WorkspaceEditOperationEventPort
  readonly operationEventNow?: () => number
}

export type WorkspaceEditPersistencePort = Pick<
  FileSyncService,
  | 'abortWorkspaceMutation'
  | 'commitWorkspaceMutation'
  | 'discoverWorkspaceRecovery'
  | 'finalizeWorkspaceMutation'
  | 'getWorkspaceMutationServerEpoch'
  | 'inspectWorkspacePath'
  | 'invalidateWorkspaceMutationProjection'
  | 'isWorkspaceMutationProjectionCurrent'
  | 'prepareWorkspaceMutation'
  | 'projectWorkspaceMutation'
  | 'readWorkspaceSnapshot'
  | 'reconcileWorkspaceMutationProjection'
  | 'recoverWorkspaceMutation'
  | 'redoWorkspaceMutation'
  | 'releaseWorkspaceMutation'
  | 'reverseWorkspaceMutationProjection'
  | 'rollbackWorkspaceMutation'
  | 'rollbackWorkspaceMutationProjection'
  | 'sealWorkspaceMutationProjection'
  | 'statusWorkspaceMutation'
  | 'subscribeWorkspaceMutationServerEpoch'
  | 'undoWorkspaceMutation'
>

type PlanDocumentReads = Pick<
  ReturnType<EditorDocumentStoreApi['getState']>,
  | 'getLiveEditorDocument'
  | 'isWorkspaceDocumentTargetCurrent'
  | 'prepareWorkspaceDocumentPathReservation'
  | 'prepareWorkspaceDocumentTarget'
>

export type WorkspaceEditPlanPorts = {
  readonly documentStore: { readonly getState: () => PlanDocumentReads }
  readonly fileSync: Pick<WorkspaceEditPersistencePort, 'readWorkspaceSnapshot'>
  readonly getRoot: WorkspaceEditServiceOptions['getRoot']
}

type LocalDocumentActions = Pick<
  ReturnType<EditorDocumentStoreApi['getState']>,
  | 'commitWorkspaceDocumentProjection'
  | 'prepareWorkspaceDocumentDelete'
  | 'prepareWorkspaceDocumentRename'
  | 'rollbackWorkspaceDocumentProjection'
  | 'runWorkspaceDocumentBatch'
>

export type WorkspaceEditLocalPorts = {
  readonly documentStore: { readonly getState: () => LocalDocumentActions }
  readonly documentSyncController?: WorkspaceEditServiceOptions['documentSyncController']
  readonly fileSync: Pick<
    WorkspaceEditPersistencePort,
    'projectWorkspaceMutation' | 'rollbackWorkspaceMutationProjection'
  >
}

export type SourceEvidence = {
  readonly source: TextChangeSource
  readonly pathRequest: WorkspaceDocumentPathReservationRequest
  readonly buffer: EditorTextBuffer
} & (
  | { readonly kind: 'live'; readonly stamp: WorkspaceDocumentTargetStamp }
  | { readonly kind: 'disk'; readonly snapshot: WorkspaceFileSnapshot }
)

export type WorkspaceEditApplicationRequest =
  | (ApplyWorkspaceEditRequest & { readonly kind: 'language-server' })
  | {
      readonly kind: 'computed-text'
      readonly source: TextChangeRequest['source']
      readonly label: string
      readonly signal: AbortSignal
      readonly logicalRevisionScope: ApplyWorkspaceEditRequest['logicalRevisionScope']
      readonly plan: ApplyWorkspaceEditRequest['plan']
      readonly requireConfirmation: boolean
      readonly sources: ReadonlyMap<FilesystemPath, SourceEvidence>
    }

export type ResolvedTextOperation = {
  readonly index: number
  readonly kind: 'text'
  readonly operation: Extract<WorkspaceEditOperation, { readonly kind: 'text-document' }>
  readonly path: FilesystemPath
  readonly segmentIndex: number
  readonly target: PreparedTarget
}

export type ResolvedResourceOperation = {
  readonly fromPath?: FilesystemPath
  readonly ignored: boolean
  readonly index: number
  readonly kind: 'resource'
  readonly operation: Exclude<WorkspaceEditOperation, { readonly kind: 'text-document' }>
  readonly path: FilesystemPath
  readonly projection: WorkspaceDocumentProjection | null
  readonly target: PreparedTarget | null
  readonly toPath?: FilesystemPath
}

export type ResolvedOperation = ResolvedResourceOperation | ResolvedTextOperation

export type PreparedTarget = {
  readonly buffer: EditorTextBuffer
  readonly dirtyInitially: boolean
  readonly initialPath: FilesystemPath
  readonly initialSnapshot: DocumentTextSnapshot
  readonly initialSyncPoint: ReturnType<EditorTextBuffer['getDocumentSyncPoint']>
  readonly kind: WorkspaceEditPreviewTargetKind
  readonly liveStamp: WorkspaceDocumentTargetStamp | null
  readonly prepared: Extract<
    ReturnType<typeof prepareWorkspaceTextReplay>,
    { readonly ok: true }
  > | null
}

export type PreparedWorkspaceEdit = {
  readonly affectedPaths: readonly FilesystemPath[]
  readonly immediate: boolean
  readonly operationId: string
  readonly operations: readonly ResolvedOperation[]
  readonly pathRequests: readonly WorkspaceDocumentPathReservationRequest[]
  readonly persistence: readonly WorkspacePersistenceOperation[]
  readonly projectionAfterContents: ReadonlyMap<FilesystemPath, string>
  readonly projectionBeforeContents: ReadonlyMap<FilesystemPath, string>
  readonly request: WorkspaceEditApplicationRequest
  readonly root: WorkspaceEditRoot
  readonly targets: readonly PreparedTarget[]
}

export type LocalLeg =
  | {
      readonly kind: 'projection'
      projection: WorkspaceDocumentProjection
      readonly resolved: ResolvedResourceOperation
    }
  | {
      readonly kind: 'text'
      readonly sequenceSegmentIndex: number
      readonly target: PreparedTarget
    }

export type LocalCommit = {
  readonly legs: LocalLeg[]
  readonly paths: Map<PreparedTarget, FilesystemPath>
  projection: WorkspaceMutationProjectionReceipt | null
  readonly receipts: Map<PreparedTarget, DocumentTransactionReceipt>
}

export type WorkspaceEditGroup = {
  readonly affectedPaths: readonly FilesystemPath[]
  readonly legs: LocalLeg[]
  readonly paths: Map<PreparedTarget, FilesystemPath>
  readonly operationId: string
  readonly root: WorkspaceEditRoot
  projection: WorkspaceMutationProjectionReceipt | null
  receipts: Map<PreparedTarget, DocumentTransactionReceipt>
  server: WorkspaceEditResult | null
}

export type HeldWorkspaceLocks = {
  leases: WorkspaceDocumentMutationLeaseSet | null
  reservation: WorkspaceDocumentPathReservation
}

import type { WorkspaceEditRoot } from '@/lib/workspace-edits/utils/types'
