import type { FileOpenIntentPreparedLease } from '@/lib/file-open-intent/state/service'
import type {
  DocumentKey,
  DocumentRef,
  FilesystemPath,
  TabId,
  UnsyncedDocumentRef,
} from '@/lib/documents/utils/types'

import type {
  DocumentMutationLease,
  EditorTextBuffer,
  EditorViewSession,
  PieceTableSnapshot,
} from '@singapore-editor/core/document'
import type {
  EditorDocumentAnalysis,
  EditorScrollPosition,
  EditorPreparedDocument,
} from '@singapore-editor/core/editor'

type LiveDocumentSyncState = 'idle' | 'saving' | 'conflict'

type SettingsDocumentSync =
  | {
      kind: 'settings'
      revision: string
      state: Exclude<LiveDocumentSyncState, 'conflict'>
    }
  | {
      confirmedText: string | null
      kind: 'settings'
      revision: string | null
      state: 'conflict'
    }

export type LiveDocumentSync =
  | {
      fileVersion: string
      kind: 'file'
      orphaned: boolean
      mtimeMs: number
      state: LiveDocumentSyncState
    }
  | SettingsDocumentSync
  | {
      affectedPaths: readonly FilesystemPath[]
      kind: 'recovery-conflict'
      operationId: string
    }
  | {
      kind: 'none'
    }

export type LiveEditorDocument = {
  readonly analysis: EditorDocumentAnalysis
  readonly buffer: EditorTextBuffer
  readonly contentRevision: string
  readonly key: DocumentKey
  readonly localRevision: number
  readonly target: DocumentRef
  readonly sync: LiveDocumentSync
}

export type EditorDocumentView = {
  readonly reopenScrollPosition?: EditorScrollPosition
  readonly documentKey: DocumentKey
  /** This view's hold on the preparation it joined; released with the view. */
  readonly prepared: FileOpenIntentPreparedLease | null
  readonly scrollPosition?: EditorScrollPosition
  readonly tabId: TabId
  readonly view: EditorViewSession
}

export type LiveEditorViewDocument = LiveEditorDocument & {
  readonly preparedDocument: EditorPreparedDocument | null
  readonly scrollPosition?: EditorScrollPosition
  readonly tabId: TabId
  readonly view: EditorViewSession
}

export type WorkspaceDocumentTargetStamp = {
  readonly buffer: EditorTextBuffer
  readonly bufferRevision: number
  readonly contentRevision: string
  readonly dirty: boolean
  readonly documentKey: DocumentKey
  readonly localRevision: number
  readonly path: FilesystemPath
  readonly snapshot: PieceTableSnapshot
  readonly sync: LiveEditorDocument['sync']
}

export type WorkspaceDocumentRenameProjection = {
  readonly from: FilesystemPath
  readonly kind: 'rename'
  readonly reservation: WorkspaceDocumentPathReservation | null
  readonly source: WorkspaceDocumentTargetStamp | null
  readonly to: FilesystemPath
}

export type WorkspaceDocumentDeleteProjection = {
  readonly contentRevision: string | undefined
  readonly dirty: boolean
  readonly document: LiveEditorDocument
  readonly kind: 'delete'
  readonly reservation: WorkspaceDocumentPathReservation | null
  readonly stamp: WorkspaceDocumentTargetStamp
  readonly views: readonly EditorDocumentView[]
}

export type WorkspaceDocumentProjection =
  | WorkspaceDocumentDeleteProjection
  | WorkspaceDocumentRenameProjection

declare const workspaceDocumentPathReservationBrand: unique symbol

export type WorkspaceDocumentPathReservation = {
  readonly [workspaceDocumentPathReservationBrand]: true
  readonly ownerId: string
}

export type WorkspaceDocumentPathReservationRequest = {
  readonly canonicalPath: FilesystemPath
  readonly expectedDocumentKey: DocumentKey | null
  readonly expectedPathOwnershipRevision: number
}

export type WorkspaceDocumentPathReservationResult =
  | { readonly reservation: WorkspaceDocumentPathReservation; readonly status: 'acquired' }
  | { readonly status: 'busy' | 'stale' }

export type ReleaseWorkspaceDocumentPathReservationResult = {
  readonly status: 'already-released' | 'released'
}

export type WorkspaceDocumentMutationLeaseEntry = {
  readonly buffer: EditorTextBuffer
  readonly lease: DocumentMutationLease
  readonly path: FilesystemPath
}

export type WorkspaceDocumentMutationLeaseSet = {
  readonly entries: readonly WorkspaceDocumentMutationLeaseEntry[]
  readonly ownerId: string
}

export type WorkspaceDocumentMutationLeaseResult =
  | { readonly leaseSet: WorkspaceDocumentMutationLeaseSet; readonly status: 'acquired' }
  | { readonly path: FilesystemPath; readonly status: 'busy' | 'stale' }

export type WorkspaceDocumentRecoveryConflictResult =
  | { readonly conflictedPaths: readonly FilesystemPath[]; readonly status: 'acquired' }
  | { readonly path: FilesystemPath; readonly status: 'busy' | 'stale' }

export type WorkspaceDocumentRecoveryLeaseTransfer = {
  readonly operationId: string
}

export type WorkspaceDocumentRecoveryLeaseTransferPreparationResult =
  | {
      readonly status: 'prepared'
      readonly transfer: WorkspaceDocumentRecoveryLeaseTransfer
    }
  | { readonly path: FilesystemPath; readonly status: 'busy' | 'stale' }

export type WorkspaceDocumentRecoveryConflictEntry = {
  readonly lease: DocumentMutationLease
  readonly operationId: string
  readonly previousSync: LiveDocumentSync
}

export type WorkspaceDocumentRecoveryLeaseTransferData = {
  readonly affectedPaths: readonly FilesystemPath[]
  readonly leaseSet: WorkspaceDocumentMutationLeaseSet
  readonly operationId: string
  readonly retained: readonly {
    readonly document: LiveEditorDocument
    readonly entry: WorkspaceDocumentMutationLeaseEntry
    readonly path: FilesystemPath
  }[]
}

export type UnsyncedLiveEditorDocumentInput = {
  readonly content: string
  readonly target: UnsyncedDocumentRef
}
