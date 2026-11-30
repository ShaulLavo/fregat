import type { FilesystemPath } from '@/lib/documents/utils/types'
import type { WorkspaceEditPrepareRequest } from '@/lib/files/file-system-types'
import type { WorkspaceEditResult, WorkspaceEditResultEntry } from '@workspace/contracts'
import type { WorkspaceEditPersistencePort } from '@/features/editor/state/edit/workspace-edit-types'
import { isProvisionalWorkspaceEditState } from '@workspace/contracts'
import { workspaceEditPrepareBody } from '@/features/editor/utils/document/workspace-edit-request'
import { workspaceDocumentPath, workspaceEditRequestPath } from '@/lib/workspace-edits/utils/paths'
import type { PreparedWorkspaceEdit } from '@/features/editor/state/edit/workspace-edit-types'
import type { WorkspaceEditRoot } from '@/lib/workspace-edits/utils/types'
import { requiredPath } from '@/features/editor/state/edit/workspace-edit-plan'
import { workspaceEditError } from '@/features/editor/state/edit/workspace-edit-errors'

export function recoveryDocumentPaths(
  root: WorkspaceEditRoot,
  relativePaths: readonly string[],
): readonly FilesystemPath[] {
  return relativePaths.flatMap((path) => {
    const documentPath = workspaceDocumentPath(root.path, path)
    return documentPath ? [documentPath] : []
  })
}

export function workspaceEditPrepareRequest(
  prepared: PreparedWorkspaceEdit,
): Promise<WorkspaceEditPrepareRequest> {
  return workspaceEditPrepareBody({
    category: 'workspace-edit',
    label: prepared.request.label || 'Multi-file edit',
    operationId: prepared.operationId,
    operations: prepared.persistence,
    origin: 'workspace-edit',
    workspace: workspaceEditRequestPath(prepared.root),
  })
}

export async function commitServer(
  fileSync: WorkspaceEditPersistencePort,
  server: WorkspaceEditResult | null,
): Promise<WorkspaceEditResult | null> {
  if (!server) return null
  return fileSync.commitWorkspaceMutation(server)
}

export function workspaceProjectionRequest(
  prepared: PreparedWorkspaceEdit,
  server: WorkspaceEditResult,
) {
  return {
    afterContents: prepared.projectionAfterContents,
    beforeContents: prepared.projectionBeforeContents,
    entries: workspaceProjectionEntries(prepared.root.path, server),
    renames: prepared.operations.flatMap((resolved) => {
      if (resolved.kind !== 'resource') return []
      if (resolved.ignored || resolved.operation.kind !== 'rename') return []
      return [{ from: requiredPath(resolved.fromPath), to: requiredPath(resolved.toPath) }]
    }),
    rootPath: prepared.root.path,
  }
}

export function workspaceProjectionEntries(
  rootPath: FilesystemPath,
  result: WorkspaceEditResult,
): readonly WorkspaceEditResultEntry[] {
  return result.entries.map((entry) => {
    const path = workspaceDocumentPath(rootPath, entry.path)
    if (!path) {
      throw workspaceEditError('outside-workspace', 'Workspace result path is outside the root')
    }
    return { ...entry, path }
  })
}

export async function finalizeServer(
  fileSync: WorkspaceEditPersistencePort,
  server: WorkspaceEditResult | null,
): Promise<WorkspaceEditResult | null> {
  if (!server) return null
  return fileSync.finalizeWorkspaceMutation(server)
}

export function assertWorkspaceServerState(
  server: WorkspaceEditResult | null,
  expected: readonly WorkspaceEditResult['state'][],
): void {
  if (!server || expected.includes(server.state)) return
  if (server.state === 'partial') {
    throw workspaceEditError('workspace-edit-partial', 'Some files need to be put back')
  }
  throw workspaceEditError(
    'workspace-edit-state',
    `Filesystem transaction settled as ${server.state}`,
  )
}

export async function statusResult(
  fileSync: WorkspaceEditPersistencePort,
  operationId: string,
): Promise<WorkspaceEditResult | null> {
  const status = await fileSync.statusWorkspaceMutation(operationId)
  return status.found ? status.result : null
}

export async function settleFailedServerMutation(
  fileSync: WorkspaceEditPersistencePort,
  server: WorkspaceEditResult | null,
): Promise<WorkspaceEditResult | null> {
  if (!server) return null
  if (isTerminalFailureState(server.state)) return server
  try {
    if (server.state === 'prepared' || server.state === 'preparing') {
      return fileSync.abortWorkspaceMutation(server.operationId, server.generation)
    }
    if (isProvisionalWorkspaceEditState(server.state)) {
      return fileSync.rollbackWorkspaceMutation(server)
    }
    return server
  } catch {
    return statusResult(fileSync, server.operationId)
  }
}

function isTerminalFailureState(state: WorkspaceEditResult['state']): boolean {
  return state === 'aborted' || state === 'partial' || state === 'rolled-back'
}

export function isStableRecoverySettlement(state: WorkspaceEditResult['state']): boolean {
  return (
    state === 'finalized' ||
    state === 'redone' ||
    state === 'released' ||
    state === 'rolled-back' ||
    state === 'undone'
  )
}

export function workspaceMutationMayHaveChangedDisk(result: WorkspaceEditResult): boolean {
  return result.state !== 'preparing' && result.state !== 'prepared' && result.state !== 'aborted'
}

export function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const expected = new Set(right)
  return left.every((value) => expected.has(value))
}
