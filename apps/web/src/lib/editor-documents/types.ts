import type { FileOpenIntentPreparedLease } from '@/lib/file-open-intent/state/service'
import type {
  DocumentKey,
  DocumentRef,
  FilesystemPath,
  TabId,
  UnsyncedDocumentRef,
} from '@/lib/documents/utils/types'

import type {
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
      cleanPointMatchesDisk?: boolean
      fileVersion: string
      kind: 'file'
      orphaned: boolean
      mtimeMs: number
      savedBufferRevision?: number
      state: LiveDocumentSyncState
    }
  | SettingsDocumentSync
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

export type WorkspaceDocumentPathStamp = {
  readonly canonicalPath: FilesystemPath
  readonly expectedDocumentKey: DocumentKey | null
  readonly expectedPathOwnershipRevision: number
}

export type UnsyncedLiveEditorDocumentInput = {
  readonly content: string
  readonly target: UnsyncedDocumentRef
}
