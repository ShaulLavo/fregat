import type { SearchReplaceSourceProvenance } from '@workspace/client-core/files/search-replace'
import type { WorkspaceResourceType } from '@workspace/contracts'
import type { DocumentTextSnapshot, TextEdit } from '@singapore-editor/core/document'
import type { ApplyWorkspaceEditResult } from '@singapore-editor/lsp-plugin'
import type { FilesystemPath } from '@/lib/documents/utils/types'

declare const textChangeSourceBrand: unique symbol

export type TextChangeSourceProvenance = SearchReplaceSourceProvenance

export interface TextChangeSource {
  readonly [textChangeSourceBrand]: true
  readonly path: FilesystemPath
  readonly provenance: TextChangeSourceProvenance
  readonly textSnapshot: DocumentTextSnapshot
}

export interface TextChangePreparation {
  readText(path: FilesystemPath): Promise<TextChangeSource>
}

export interface TextChangeTarget {
  readonly source: TextChangeSource
  readonly edits: readonly TextEdit[]
}

export interface TextChangeRequest {
  readonly source: 'search-replace'
  readonly signal: AbortSignal
  readonly prepare: (operation: TextChangePreparation) => Promise<{
    readonly label: string
    readonly requireConfirmation: boolean
    readonly targets: readonly TextChangeTarget[]
  }>
}

export interface WorkspaceTextChanges {
  readonly applyTextChange: (request: TextChangeRequest) => Promise<ApplyWorkspaceEditResult>
}

export type WorkspaceEditRoot = {
  readonly generation: number
  /** Document-store and ordinary filesystem client namespace. */
  readonly path: FilesystemPath
  /** Slash-prefixed LSP URI namespace. Defaults to `path` for injected callers. */
  readonly uriPath?: FilesystemPath
  /** Server workspace-edit request namespace. Defaults to `path` for injected callers. */
  readonly workspacePath?: FilesystemPath
}

/** One tree change, in document paths. Every leg of an operation lands or reverses together. */
export type FileOperationLeg =
  | {
      readonly from: FilesystemPath
      readonly kind: 'copy'
      readonly to: FilesystemPath
      readonly type: WorkspaceResourceType
    }
  | { readonly folder: boolean; readonly kind: 'create'; readonly path: FilesystemPath }
  | { readonly kind: 'delete'; readonly path: FilesystemPath; readonly type: WorkspaceResourceType }
  | {
      readonly from: FilesystemPath
      readonly kind: 'rename'
      readonly to: FilesystemPath
      readonly type: WorkspaceResourceType
    }

export type DocumentMove = { readonly from: FilesystemPath; readonly to: FilesystemPath }

/** What a file operation does to open documents, which only the window running it can do. */
export type FileOperationDocuments = {
  /** Re-keys open documents, tabs and history under each moved path. */
  readonly move: (moves: readonly DocumentMove[]) => void
  /** Clears the orphaned mark on open documents a restore brought back. */
  readonly restore: (paths: readonly FilesystemPath[]) => void
  /** Marks open documents under removed paths orphaned: this window skips its own events. */
  readonly vanish: (paths: readonly FilesystemPath[]) => void
}

declare const workspaceMutationReservationBrand: unique symbol

export type WorkspaceMutationReservation = {
  readonly [workspaceMutationReservationBrand]: true
}

export type WorkspaceMutationAffectedPaths = readonly FilesystemPath[] | 'all'

export type WorkspaceMutationReporter = (affectedPaths: WorkspaceMutationAffectedPaths) => void

export type WorkspaceEditRootSwitchReservation = WorkspaceMutationReservation
