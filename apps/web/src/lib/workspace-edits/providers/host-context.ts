import { requireContext } from '@/lib/errors/require-context'
import type { WorkspaceEditRoot } from '@/lib/workspace-edits/utils/types'
import { LanguageServerDocumentSyncController } from '@singapore-editor/lsp-plugin/document-sync-controller'
import type { ApplyWorkspaceEditResult, OnApplyWorkspaceEdit } from '@singapore-editor/lsp-plugin'
import { createContext, use } from 'react'

const unsupportedWorkspaceEditResult: ApplyWorkspaceEditResult = {
  code: 'workspace-edit-host-unavailable',
  message: 'Workspace edits are unavailable outside the workspace coordinator',
  status: 'failed',
}

const rejectWorkspaceEdit: OnApplyWorkspaceEdit = async () => unsupportedWorkspaceEditResult

type WorkspaceFileOperationOwner = {
  readonly getRoot: () => WorkspaceEditRoot | null
  readonly issueWriteId: () => string
}

export type WorkspaceEditHost = {
  readonly fileOperationOwner?: WorkspaceFileOperationOwner
  readonly documentSyncController: LanguageServerDocumentSyncController
  readonly isOwnEvent: (writeId: string) => boolean
  readonly onApplyWorkspaceEdit: OnApplyWorkspaceEdit
}

const defaultWorkspaceEditHost: WorkspaceEditHost = {
  documentSyncController: new LanguageServerDocumentSyncController(),
  isOwnEvent: () => false,
  onApplyWorkspaceEdit: rejectWorkspaceEdit,
}

export const WorkspaceEditHostContext = createContext<WorkspaceEditHost>(defaultWorkspaceEditHost)

export function useWorkspaceEditHost(): OnApplyWorkspaceEdit {
  return use(WorkspaceEditHostContext).onApplyWorkspaceEdit
}

export function useWorkspaceEditEventClassifier(): WorkspaceEditHost['isOwnEvent'] {
  return use(WorkspaceEditHostContext).isOwnEvent
}

export function useWorkspaceDocumentSyncController(): LanguageServerDocumentSyncController {
  return use(WorkspaceEditHostContext).documentSyncController
}

export function useWorkspaceFileOperationOwner(): WorkspaceFileOperationOwner {
  const owner = use(WorkspaceEditHostContext).fileOperationOwner
  requireContext(owner, 'Workspace file operations need a document owner.')
  return owner
}
