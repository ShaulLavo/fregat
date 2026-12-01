import type {
  TextChangeRequest,
  TextChangeSource,
  WorkspaceEditRoot,
} from '@/lib/workspace-edits/utils/types'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type { BatchEditRequest } from '@/lib/files/file-system-types'
import type {
  WorkspaceEditAnnotation,
  WorkspaceEditOperation,
} from '@singapore-editor/lsp-plugin/workspace-edit'
import type { ApplyWorkspaceEditRequest } from '@singapore-editor/lsp-plugin'
import type {
  DocumentTextSnapshot,
  EditorTextBuffer,
  PieceTableSnapshot,
  TextEdit,
} from '@singapore-editor/core/document'
import type { EditorDocumentStoreApi } from '@/features/editor/state/document/document-state'
import type {
  WorkspaceDocumentPathStamp,
  WorkspaceDocumentTargetStamp,
} from '@/lib/editor-documents/types'
import type {
  WorkspaceEditOperationEvent,
  WorkspaceEditOperationEventOptions,
} from '@/features/editor/state/edit/workspace-edit-operation-event'
import type {
  FileSyncService,
  WorkspaceFileInspection,
  WorkspaceFileSnapshot,
} from '@/features/editor/state/document/file-sync-service'
import type { DiffFile } from '@singapore-editor/diff'
import type {
  OperationComparisonSegment,
  SnapshotComparisonRead,
} from '@/lib/comparisons/snapshot-comparison'

export type BatchPersistenceOperation = BatchEditRequest['operations'][number]

export type WorkspaceEditServicePhase =
  | 'idle'
  | 'preparing'
  | 'awaiting-confirmation'
  | 'applying'
  | 'applied'
  | 'undoing'
  | 'redoing'
  | 'cancelled'
  | 'stale'
  | 'partial'
  | 'failed'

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

export type WorkspaceEditPartialOutcome = {
  readonly appliedPaths: readonly FilesystemPath[]
  readonly failed: {
    readonly code: string
    readonly message: string
    readonly path: FilesystemPath
  }
  readonly label: string
  readonly unattemptedCount: number
}

export type WorkspaceEditServiceSnapshot = {
  readonly canCancel: boolean
  readonly canFileRedo: boolean
  readonly canFileUndo: boolean
  readonly canRedo: boolean
  readonly canUndo: boolean
  readonly code: string | null
  readonly message: string | null
  readonly partial: WorkspaceEditPartialOutcome | null
  readonly phase: WorkspaceEditServicePhase
  readonly preview: WorkspaceEditPreview | null
}

export type WorkspaceEditPathInspection = WorkspaceFileInspection

export type WorkspaceEditOperationEventPort = Pick<
  WorkspaceEditOperationEvent,
  'end' | 'setPrepared' | 'transition'
>

export type WorkspaceEditServiceOptions = {
  readonly owner: WorkspaceEditOperationEventOptions['owner']
  readonly documentStore: EditorDocumentStoreApi
  readonly fileSync: WorkspaceEditPersistencePort
  readonly getRoot: () => WorkspaceEditRoot | null
  readonly renameDocumentPath?: (from: FilesystemPath, to: FilesystemPath) => unknown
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
  | 'applyBatchEdit'
  | 'applyBatchResultToCache'
  | 'inspectWorkspacePath'
  | 'invalidateWorkspacePaths'
  | 'readWorkspaceSnapshot'
  | 'reconcileWorkspacePaths'
>

type PlanDocumentReads = Pick<
  ReturnType<EditorDocumentStoreApi['getState']>,
  | 'getLiveEditorDocument'
  | 'isWorkspaceDocumentTargetCurrent'
  | 'prepareWorkspaceDocumentPathStamp'
  | 'prepareWorkspaceDocumentTarget'
>

export type WorkspaceEditPlanPorts = {
  readonly documentStore: { readonly getState: () => PlanDocumentReads }
  readonly fileSync: Pick<WorkspaceEditPersistencePort, 'readWorkspaceSnapshot'>
  readonly getRoot: WorkspaceEditServiceOptions['getRoot']
}

type LocalDocumentActions = Pick<
  ReturnType<EditorDocumentStoreApi['getState']>,
  | 'deleteLiveEditorDocument'
  | 'getLiveEditorDocument'
  | 'renameLiveEditorDocumentPath'
  | 'runWorkspaceDocumentBatch'
>

export type WorkspaceEditLocalPorts = {
  readonly documentStore: { readonly getState: () => LocalDocumentActions }
  readonly fileSync: Pick<WorkspaceEditPersistencePort, 'applyBatchResultToCache'>
  readonly renameDocumentPath?: (from: FilesystemPath, to: FilesystemPath) => unknown
}

export type SourceEvidence = {
  readonly source: TextChangeSource
  readonly pathStamp: WorkspaceDocumentPathStamp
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

export type SimulatedTextSegment = OperationComparisonSegment & {
  readonly forwardEdit: TextEdit | null
  readonly inverseEdit: TextEdit | null
}

export type PreparedTextReplay = {
  readonly segments: readonly SimulatedTextSegment[]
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
  readonly overwroteExisting?: boolean
  readonly path: FilesystemPath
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
  readonly prepared: PreparedTextReplay | null
}

export type PreparedWorkspaceEdit = {
  readonly affectedPaths: readonly FilesystemPath[]
  readonly immediate: boolean
  readonly operationId: string
  readonly operations: readonly ResolvedOperation[]
  readonly pathStamps: readonly WorkspaceDocumentPathStamp[]
  readonly persistence: readonly BatchPersistenceOperation[]
  readonly projectionAfterContents: ReadonlyMap<FilesystemPath, string>
  readonly projectionBeforeContents: ReadonlyMap<FilesystemPath, string>
  readonly request: WorkspaceEditApplicationRequest
  readonly root: WorkspaceEditRoot
  readonly targets: readonly PreparedTarget[]
}

export type AppliedLocalTextEdit = {
  afterPath: FilesystemPath
  readonly beforePath: FilesystemPath
  readonly buffer: EditorTextBuffer
  readonly forwardEdit: TextEdit
  readonly inverseEdit: TextEdit
  readonly path: FilesystemPath
  revisionAfter: number
  revisionBefore: number
  snapshotAfter: PieceTableSnapshot
  snapshotBefore: PieceTableSnapshot
}

export type AppliedLocalRename = {
  readonly buffer?: EditorTextBuffer
  readonly from: FilesystemPath
  readonly hasLiveDocument: boolean
  readonly to: FilesystemPath
}

export type WorkspaceEditGroup = {
  readonly affectedPaths: readonly FilesystemPath[]
  readonly afterContents: ReadonlyMap<FilesystemPath, string>
  readonly beforeContents: ReadonlyMap<FilesystemPath, string>
  readonly diskForwardOps: readonly BatchPersistenceOperation[]
  readonly diskInverseOps: readonly BatchPersistenceOperation[]
  readonly label: string
  readonly localEdits: readonly AppliedLocalTextEdit[]
  readonly localRenames: readonly AppliedLocalRename[]
  readonly operationId: string
  readonly root: WorkspaceEditRoot
}
