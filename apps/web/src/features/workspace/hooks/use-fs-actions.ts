import type { FileTreeModel } from '@shaulavo/workbench/tree/model'
import type { FileTreeViewHandle } from '@shaulavo/workbench/tree'
import { hashKey, useIsMutating, useQueryClient } from '@tanstack/react-query'
import { useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { isConnectivityError } from '@workspace/client-core/transport/connectivity-error'
import { DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS } from '@workspace/client-core/optimistic/run'

import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import { useWorkspaceMutationAllowed } from '@/features/editor/hooks/use-workspace-mutation-allowed'
import { useOptionalWorkspaceEditService } from '@/features/editor/providers/workspace-edit-context'
import { useEditorDocumentStoreApi } from '@/features/editor/state/document-state'
import type {
  FileOperationLeg,
  WorkspaceMutationReporter,
} from '@/features/editor/state/workspace-edit-service'
import { useEditorWorkspaceStoreApi } from '@/features/editor/state/workspace-state'
import {
  fileOperationDocuments,
  runFileOperation,
  type FileOperationRuntime,
} from '@/features/workspace/state/file-operations'
import { runTreeIntent } from '@/features/workspace/state/tree-intents'
import {
  containerContentsLoaded,
  duplicateTreePath,
  workspacePathForTreePath,
} from '@/features/workspace/utils/entry-paths'
import {
  createLabel,
  deleteLabel,
  duplicateLabel,
  moveLabel,
} from '@/features/workspace/utils/file-operation-labels'
import { workspaceMutationKeys } from '@/features/workspace/utils/mutation-keys'
import { expandTreeDirectory } from '@/features/workspace/utils/tree-pane-state'
import { clientErrorMessage, toClientError } from '@/lib/client-error-taxonomy'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { useUnavailableEnvironment } from '@/lib/environments/hooks/use-unavailable-environment'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import type { Client } from '@/lib/client'
import { deletePath, fetchTree, statPath } from '@/lib/file-server'
import { isDirectoryEntry } from '@/lib/file-system-types'
import {
  canonicalTreePath,
  parentFilesystemPath,
  pathLeaf,
  toTreePath,
} from '@/lib/path-formatters'
import { fileSystemKeys } from '@/lib/query-keys'
import type { TreeModel, TreePathMove } from '@/lib/tree-model'

export type DeleteTarget = {
  readonly isDirectory: boolean
  readonly name: string
  /** Server path. Already resolved, so the dialog can show what will be removed. */
  readonly path: FilesystemPath
}

/**
 * The domain actions the row menu invokes. Everything is expressed in tree
 * paths because that is what the menu has; the server path is derived here.
 */
export type TreeFsActions = {
  readonly mutationsEnabled: boolean
  readonly createEntry: (containerPath: string, isFolder: boolean) => void
  readonly duplicateEntry: (treePath: string, isDirectory: boolean) => void
  readonly moveEntries: (moves: readonly TreePathMove[]) => void
  readonly renameEntry: (rowPath: string) => void
  readonly requestDelete: (target: DeleteTarget) => void
  readonly requestDeleteMany: (targets: readonly DeleteTarget[]) => void
}

type DeferredCreate = { containerPath: string; isFolder: boolean }

/**
 * Owns every filesystem mutation the file tree can start, plus the delete
 * confirmation the menu cannot host itself — the menu unmounts the moment it
 * closes, so the dialog has to outlive it here.
 *
 * Each mutation is one journaled operation: the projected tree shows it at once, open
 * documents follow it, and Ctrl+Z in the tree reverses it.
 */
export function useFsActions({
  modelRef,
  rootPath,
  treeHandleRef,
  treeRef,
}: {
  modelRef: RefObject<TreeModel>
  rootPath: FilesystemPath
  treeHandleRef?: RefObject<FileTreeViewHandle | null>
  treeRef: RefObject<FileTreeModel | null>
}) {
  const queryClient = useQueryClient()
  const unavailable = useUnavailableEnvironment()
  const workspaceMutationAllowed = useWorkspaceMutationAllowed()
  const workspaceEdits = useOptionalWorkspaceEditService()
  const treeKey = fileSystemKeys.tree(rootPath)
  const treeHash = hashKey(treeKey)
  // Query observers retain their last result when removeQueries removes their query.
  const treeConfirmed = useSyncExternalStore(
    (notify) =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === treeHash) notify()
      }),
    () => queryClient.getQueryData(treeKey) !== undefined,
  )
  const mutationsEnabled =
    !unavailable && workspaceMutationAllowed && workspaceEdits !== null && treeConfirmed
  const documentStore = useEditorDocumentStoreApi()
  const workspaceStore = useEditorWorkspaceStoreApi()
  const { renameLiveEditorDocument } = useEditorCommands()
  const [deleteTargets, setDeleteTargets] = useState<readonly DeleteTarget[]>([])
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // Set once the journal has refused to keep this delete for undo.
  const [deletePermanently, setDeletePermanently] = useState(false)
  const deleting =
    useIsMutating({ mutationKey: workspaceMutationKeys.tree('delete', rootPath) }) > 0
  // Set while a create is waiting on its target directory to finish loading.
  const deferredCreateRef = useRef<DeferredCreate | null>(null)

  function fileOperations(): FileOperationRuntime | null {
    if (!workspaceEdits) return null
    return {
      documents: fileOperationDocuments({
        documentStore,
        queryClient,
        renameLiveEditorDocument,
        workspaceStore,
      }),
      queryClient,
      rootPath,
      workspaceEdits,
    }
  }

  function createEntry(containerPath: string, isFolder: boolean) {
    if (!mutationsEnabled) return
    const tree = treeRef.current
    if (!tree) return
    const normalizedContainer = canonicalTreePath(containerPath)
    if (containerContentsLoaded(modelRef.current.loadedDirectoryPaths, normalizedContainer)) {
      startInlineCreate(tree, normalizedContainer, isFolder)
      return
    }

    // Right-clicking a collapsed directory is the common way in, and its
    // children are still on the wire. Expand to kick the load off and let
    // `resumeDeferredCreate` start the edit once they have landed.
    deferredCreateRef.current = { containerPath: normalizedContainer, isFolder }
    expandTreeDirectory(tree, normalizedContainer)
  }

  /** Called by the pane after each model sync, once per settled tree. */
  function resumeDeferredCreate() {
    const request = deferredCreateRef.current
    const tree = treeRef.current
    if (!request || !tree) return
    if (!containerContentsLoaded(modelRef.current.loadedDirectoryPaths, request.containerPath)) {
      return
    }

    deferredCreateRef.current = null
    startInlineCreate(tree, request.containerPath, request.isFolder)
  }

  function startInlineCreate(tree: FileTreeModel, containerPath: string, isFolder: boolean) {
    const kind = isFolder ? 'directory' : 'file'
    if (treeHandleRef?.current) {
      treeHandleRef.current.startCreate(containerPath, kind)
      return
    }
    if (containerPath) tree.setExpanded(containerPath, true)
    tree.setDraft({ kind, mode: 'create', parent: containerPath })
  }

  function createOnDisk(treePath: string, isFolder: boolean) {
    const runtime = fileOperations()
    if (!runtime) return
    const path = workspacePathForTreePath(rootPath, treePath)
    void runFileOperation(runtime, {
      label: createLabel(path, isFolder),
      legs: [{ folder: isFolder, kind: 'create', path }],
      patch: { kind: 'create', rootPath, treePath, isFolder },
    })
  }

  function moveEntries(moves: readonly TreePathMove[], announce = true) {
    const runtime = fileOperations()
    if (!runtime || moves.length === 0) return
    const legs = moves.map((move) => moveLeg(move, modelRef.current, rootPath))
    void runFileOperation(runtime, {
      announce,
      label: moveLabel(
        legs.map((leg) => ({ from: leg.from, to: leg.to })),
        rootPath,
      ),
      legs,
      patch: { kind: 'move', rootPath, moves },
    })
  }

  function commitCreate(parent: string, kind: 'file' | 'directory', name: string) {
    if (!mutationsEnabled) return
    const normalizedParent = canonicalTreePath(parent)
    const treePath = normalizedParent ? `${normalizedParent}/${name}` : name
    createOnDisk(treePath, kind === 'directory')
  }

  function commitRename(fromPath: string, toPath: string) {
    if (!mutationsEnabled) return
    // An inline rename happens where the user is looking; only a drag needs the toast.
    moveEntries(
      [{ fromTreePath: canonicalTreePath(fromPath), toTreePath: canonicalTreePath(toPath) }],
      false,
    )
  }

  function duplicateEntry(treePath: string, isDirectory: boolean) {
    const runtime = fileOperations()
    if (!mutationsEnabled || !runtime) return
    const from = canonicalTreePath(treePath)
    const to = duplicateTreePath({
      existingPaths: modelRef.current.entriesByTreePath,
      isDirectory,
      treePath,
    })
    const fromPath = workspacePathForTreePath(rootPath, from)
    void runFileOperation(runtime, {
      label: duplicateLabel(fromPath),
      legs: [
        {
          from: fromPath,
          kind: 'copy',
          to: workspacePathForTreePath(rootPath, to),
          type: isDirectory ? 'directory' : 'file',
        },
      ],
      patch: { kind: 'duplicate', rootPath, from, to, isFolder: isDirectory },
    })
  }

  function closeDeleteDialog() {
    setDeleteError(null)
    setDeletePermanently(false)
    setDeleteTargets([])
  }

  async function deleteJournaled(targets: readonly DeleteTarget[], runtime: FileOperationRuntime) {
    const outcome = await runFileOperation(runtime, {
      announce: true,
      label: deleteLabel(targets.map((target) => target.path)),
      legs: targets.map((target) => ({
        kind: 'delete' as const,
        path: target.path,
        type: target.isDirectory ? ('directory' as const) : ('file' as const),
      })),
      patch: {
        kind: 'delete',
        rootPath,
        treePaths: targets.map((target) => toTreePath(target.path, rootPath)),
      },
      rendersError: isQuotaError,
    })
    if (outcome.ok || outcome.reason !== 'transport') {
      closeDeleteDialog()
      return
    }
    if (isQuotaError(outcome.error)) {
      setDeletePermanently(true)
      return
    }
    setDeleteError(clientErrorMessage(outcome.error))
  }

  /** Only after the dialog has said so: the journal cannot hold this delete. */
  async function deleteForever(targets: readonly DeleteTarget[]) {
    let completedCount = 0
    const run = (report?: WorkspaceMutationReporter) =>
      runTreeIntent({
        patch: {
          kind: 'delete',
          rootPath,
          treePaths: targets.map((target) => toTreePath(target.path, rootPath)),
        },
        queryClient,
        perform: async (signal) => {
          const client = clientForQueryClient(queryClient)
          for (const target of targets) {
            await deletePermanentTarget(target, client, signal)
            report?.([target.path])
            completedCount += 1
          }
        },
      })

    let outcome: Awaited<ReturnType<typeof run>>
    try {
      outcome = workspaceEdits
        ? await workspaceEdits.runWorkspaceMutation('reported', run)
        : await run()
    } catch (error) {
      setDeleteError(clientErrorMessage(error))
      return
    }
    if (outcome.ok || outcome.reason !== 'transport') {
      closeDeleteDialog()
      return
    }
    if (completedCount > 0) {
      setDeleteTargets(targets.slice(completedCount))
    }
    setDeleteError(clientErrorMessage(outcome.error))
  }

  function confirmDelete() {
    const targets = deleteTargets
    const runtime = fileOperations()
    if (targets.length === 0 || !mutationsEnabled || !runtime) return

    if (deletePermanently) {
      void deleteForever(targets)
      return
    }
    void deleteJournaled(targets, runtime)
  }

  const actions: TreeFsActions = {
    createEntry,
    duplicateEntry,
    moveEntries: (moves) => {
      if (mutationsEnabled) moveEntries(moves)
    },
    mutationsEnabled,
    renameEntry: (rowPath) => {
      if (!mutationsEnabled) return
      const canonical = canonicalTreePath(rowPath)
      if (treeHandleRef?.current) {
        treeHandleRef.current.startRename(canonical)
        return
      }
      treeRef.current?.setDraft({ mode: 'rename', path: canonical })
    },
    requestDelete: (target) => {
      if (!mutationsEnabled) return
      setDeleteError(null)
      setDeletePermanently(false)
      setDeleteTargets([target])
    },
    requestDeleteMany: (targets) => {
      if (!mutationsEnabled || targets.length === 0) return
      setDeleteError(null)
      setDeletePermanently(false)
      setDeleteTargets(targets)
    },
  }

  return {
    actions,
    commitCreate,
    commitRename,
    resumeDeferredCreate,
    deleteDialog: {
      deleting,
      mutationsEnabled,
      error: deleteError,
      onCancel: closeDeleteDialog,
      onConfirm: confirmDelete,
      permanent: deletePermanently,
      targets: deleteTargets,
    },
  }
}

async function deletePermanentTarget(target: DeleteTarget, client: Client, signal: AbortSignal) {
  signal.throwIfAborted()
  const response = AbortSignal.any([
    signal,
    AbortSignal.timeout(DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS),
  ])
  try {
    await deletePath(target.path, target.isDirectory, client, response)
  } catch (error) {
    signal.throwIfAborted()
    if (toClientError(error).category === 'not_found') return
    if (!response.aborted && !isConnectivityError(error)) throw error
    if (await confirmPermanentDelete(target.path, client, signal)) return
    throw error
  }
}

function confirmPermanentDelete(path: FilesystemPath, client: Client, owner: AbortSignal) {
  if (owner.aborted) return Promise.resolve(false)
  const reads = new AbortController()
  const signal = AbortSignal.any([
    owner,
    reads.signal,
    AbortSignal.timeout(DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS),
  ])
  return new Promise<boolean>((resolve) => {
    let pending = 2
    function finish(confirmed: boolean) {
      signal.removeEventListener('abort', abort)
      reads.abort()
      resolve(confirmed)
    }
    function abort() {
      finish(false)
    }
    function report(missing: boolean) {
      if (signal.aborted) return
      pending -= 1
      if (missing || pending === 0) finish(missing)
    }

    signal.addEventListener('abort', abort, { once: true })
    const absentFromStat = statPath(path, signal, client).then(
      () => false,
      (error: unknown) => toClientError(error).category === 'not_found',
    )
    void absentFromStat.then(report, () => report(false))
    void absentFromParent(path, signal, client).then(report, () => report(false))
  })
}

async function absentFromParent(path: FilesystemPath, signal: AbortSignal, client: Client) {
  const listing = await fetchTree(parentFilesystemPath(path), signal, client)
  return !listing.entries.some((entry) => entry.name === pathLeaf(path))
}

function moveLeg(
  move: TreePathMove,
  model: TreeModel,
  rootPath: FilesystemPath,
): Extract<FileOperationLeg, { kind: 'rename' }> {
  const entry = model.entriesByTreePath.get(canonicalTreePath(move.fromTreePath))
  return {
    from: workspacePathForTreePath(rootPath, move.fromTreePath),
    kind: 'rename',
    to: workspacePathForTreePath(rootPath, move.toTreePath),
    type: entry && isDirectoryEntry(entry) ? 'directory' : 'file',
  }
}

function isQuotaError(error: unknown) {
  return toClientError(error).code === 'WORKSPACE_EDIT_QUOTA'
}
