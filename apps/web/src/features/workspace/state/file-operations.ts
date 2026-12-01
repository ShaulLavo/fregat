import type { QueryClient } from '@tanstack/react-query'
import { isSameOrInside } from '@workspace/utils/slash-paths'
import { toast } from 'sonner'

import { toClientError } from '@/lib/errors/client-error-taxonomy'
import { reportError } from '@/lib/error-feedback/client-error-feedback'
import { log } from '@/lib/client-logging/client-logging'
import { filePathsForTabs, filesystemResource } from '@/lib/documents/utils/capabilities'
import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { moveFileSnapshotQueryData } from '@/lib/files/file-snapshot-query-cache'
import { runMutation } from '@/lib/requests/mutations/run'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import type { EditorDocumentStoreApi } from '@/features/editor/state/document/document-state'
import type {
  AppliedFileOperation,
  ReversedFileOperation,
  WorkspaceFileMutations,
} from '@/lib/workspace-edits/providers/file-mutations'
import type {
  DocumentMove,
  FileOperationDocuments,
  FileOperationLeg,
} from '@/lib/workspace-edits/utils/types'
import type { EditorWorkspaceStoreApi } from '@/lib/workbench-layout/workspace-store'
import { runTreeIntent } from '@/features/workspace/state/tree-intents'
import { editorPathRenames } from '@/features/workspace/utils/editor-path-renames'
import { invalidateTreeQueries } from '@/features/workspace/utils/invalidate-queries'
import { fileHistoryScope, workspaceMutationKeys } from '@/features/workspace/utils/mutation-keys'
import type { TreePatch } from '@/features/workspace/utils/tree-patch'

/** Everything a tree change, its undo and its toast need, whether the tree is mounted or not. */
export type FileOperationRuntime = {
  readonly documents: FileOperationDocuments
  readonly queryClient: QueryClient
  readonly rootPath: FilesystemPath
  readonly workspaceEdits: Pick<
    WorkspaceFileMutations,
    'applyFileOperation' | 'reverseFileOperation'
  >
}

type DocumentOwners = {
  readonly documentStore: EditorDocumentStoreApi
  readonly queryClient: QueryClient
  readonly renameLiveEditorDocument: (from: FilesystemPath, to: FilesystemPath) => unknown
  readonly workspaceStore: EditorWorkspaceStoreApi
}

/**
 * Open tabs, editor history, recently closed tabs and live documents follow a moved path; a
 * document orphaned by a delete comes back when recreated.
 */
export function fileOperationDocuments(owners: DocumentOwners): FileOperationDocuments {
  return {
    move: (moves) => {
      for (const move of moves) moveEditorPaths(owners, move)
    },
    restore: (paths) => markEditorPaths(owners, paths, false),
    vanish: (paths) => markEditorPaths(owners, paths, true),
  }
}

export async function runFileOperation(
  runtime: FileOperationRuntime,
  {
    announce = false,
    label,
    legs,
    patch,
    rendersError,
  }: {
    /** Offer an Undo toast for reversible changes that happen away from where the user is looking. */
    readonly announce?: boolean
    readonly label: string
    readonly legs: readonly FileOperationLeg[]
    readonly patch: TreePatch
    readonly rendersError?: (error: unknown) => boolean
  },
) {
  let landed: AppliedFileOperation | null = null
  const outcome = await runTreeIntent({
    patch,
    queryClient: runtime.queryClient,
    // Scoped with undo and redo, so a Ctrl+Z pressed mid-operation queues behind it.
    perform: () =>
      runMutation(
        runtime.queryClient,
        {
          mutationKey: workspaceMutationKeys.fileOperation(runtime.rootPath),
          scope: { id: fileHistoryScope(runtime.rootPath) },
          mutationFn: async () => {
            landed = await runtime.workspaceEdits.applyFileOperation(label, legs, runtime.documents)
            return landed
          },
        },
        undefined,
      ),
    context: () => ({ label, legCount: legs.length, operationId: landed?.operationId ?? null }),
    rendersError,
  })
  if (outcome.ok && outcome.confirmedBy === 'response' && announce && outcome.result.reversible) {
    announceOperation(runtime, label, outcome.result.operationId)
  }
  return outcome
}

/**
 * Reverses the head of this window's file-tree history. With `operationId`, only that operation:
 * a toast's Undo never reaches past a newer change to an older one.
 */
export async function reverseLatestFileOperation(
  runtime: FileOperationRuntime,
  direction: 'redo' | 'undo',
  operationId?: string,
): Promise<boolean> {
  try {
    const entry = await runMutation(
      runtime.queryClient,
      {
        mutationKey: workspaceMutationKeys.fileHistory(direction, runtime.rootPath),
        scope: { id: fileHistoryScope(runtime.rootPath) },
        mutationFn: () => reverseHead(runtime, direction, operationId),
      },
      undefined,
    )
    if (!entry) return false
    announceReversal(runtime, entry, direction)
    return true
  } catch (error) {
    reportError(toClientError(error))
    return false
  }
}

async function reverseHead(
  runtime: FileOperationRuntime,
  direction: 'redo' | 'undo',
  operationId: string | undefined,
): Promise<ReversedFileOperation | null> {
  try {
    const reversed = await runtime.workspaceEdits.reverseFileOperation(
      direction,
      runtime.documents,
      operationId,
    )
    if (!reversed) return null
    log.info({
      action: 'file-operation.reverse',
      area: 'file-tree',
      direction,
      label: reversed.label,
      operationId: reversed.operationId,
    })
    return reversed
  } finally {
    invalidateTreeQueries(runtime.queryClient)
  }
}

function announceOperation(runtime: FileOperationRuntime, label: string, operationId: string) {
  toast(label, {
    action: {
      label: 'Undo',
      onClick: () => void reverseLatestFileOperation(runtime, 'undo', operationId),
    },
    id: `file-operation:${operationId}`,
  })
}

function announceReversal(
  runtime: FileOperationRuntime,
  entry: ReversedFileOperation,
  direction: 'redo' | 'undo',
) {
  const opposite = direction === 'undo' ? 'redo' : 'undo'
  toast(`${direction === 'undo' ? 'Undid' : 'Redid'} ${entry.label}`, {
    action: {
      label: direction === 'undo' ? 'Redo' : 'Undo',
      onClick: () => void reverseLatestFileOperation(runtime, opposite, entry.operationId),
    },
    id: `file-operation:${entry.operationId}`,
  })
}

function moveEditorPaths(owners: DocumentOwners, move: DocumentMove) {
  const workspace = owners.workspaceStore.getState()
  const renames = editorPathRenames(
    filePathsForTabs(
      workspace.openTabContents.concat(workspace.editorHistory, workspace.recentlyClosedTabs),
    ).concat(liveDocumentPaths(owners.documentStore)),
    move.from,
    move.to,
  )
  for (const rename of renames) {
    const from = filesystemPath(rename.from)
    const to = filesystemPath(rename.to)
    moveFileSnapshotQueryData(owners.queryClient, from, to)
    owners.renameLiveEditorDocument(from, to)
  }
}

/** Sets the orphaned mark to match the disk and refetches, so every view sees the change. */
function markEditorPaths(
  owners: DocumentOwners,
  paths: readonly FilesystemPath[],
  orphaned: boolean,
) {
  if (paths.length === 0) return
  const documents = owners.documentStore.getState()
  for (const document of Object.values(documents.liveDocumentsByKey)) {
    const resource = filesystemResource(document.target)
    if (!resource || !paths.some((path) => isSameOrInside(resource.path, path))) continue
    if (document.sync.kind === 'file' && document.sync.orphaned !== orphaned) {
      documents.setFileOrphaned(document.key, orphaned)
    }
    void owners.queryClient.invalidateQueries({
      exact: true,
      queryKey: fileSystemKeys.fileSnapshot(resource.path),
    })
  }
}

function liveDocumentPaths(documentStore: EditorDocumentStoreApi): FilesystemPath[] {
  return Object.values(documentStore.getState().liveDocumentsByKey).flatMap((document) => {
    const resource = filesystemResource(document.target)
    return resource ? [resource.path] : []
  })
}
