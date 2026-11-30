import type { PresentFilesystemConflict } from '@/features/workspace/state/conflict-notification-context'
import {
  captureFilesystemLocal,
  filesystemIncomingText,
  filesystemComparisonInput,
  type FilesystemIncomingCapture,
  type FilesystemLocalCapture,
  type SnapshotComparisonRequest,
  type SnapshotComparisonLease,
} from '@/lib/comparisons/snapshot-comparison'
import type { SnapshotComparisonScope } from '@/lib/documents/utils/snapshot-comparison'
import { isPdfFile } from '@/lib/content/pdf-format'
import { log } from '@/lib/client-logging/client-logging'
import { displayPath, parentFilesystemPath } from '@/lib/documents/utils/path-formatters'
import { clientErrors } from '@/lib/errors/structured-errors'
import { supportsTextFile } from '@/lib/files/file-snapshot'
import {
  conflictId,
  documentKey,
  fileDocument,
  fileDocumentKey,
  fileResource,
  filesystemPath,
} from '@/lib/documents/utils/identity'
import { documentTab } from '@/lib/documents/utils/tabs'
import type {
  DocumentKey,
  DocumentRef,
  FilesystemPath,
  TabContent,
} from '@/lib/documents/utils/types'
import type {
  EditorConflictStoreApi,
  FilesystemConflict,
} from '@/features/editor/state/conflict-state'
import type {
  LiveEditorDocument,
  UnsyncedLiveEditorDocumentInput,
} from '@/features/editor/state/document/document-state'
import { conflictResolutionMutationOptions } from '@/features/workspace/utils/conflict-resolution-mutation'
import { runMutation } from '@/lib/requests/mutations/run'
import {
  moveFileSnapshotQueryData,
  setFileSnapshotQueryData,
} from '@/lib/files/file-snapshot-query-cache'
import { createFileContent, ensureFolderPath, writeFileContent } from '@/lib/files/file-server'
import type { FileResult } from '@/lib/files/file-system-types'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import type { Client } from '@/lib/environments/client'
import { createMergeConflictDocumentText } from '@singapore-editor/core/editor'
import type { QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

export type WorkspaceConflictContext = {
  comparisonScope: SnapshotComparisonScope
  acquireSnapshotComparison: (request: SnapshotComparisonRequest) => SnapshotComparisonLease
  signal: AbortSignal
  localCaptures?: ReadonlyMap<FilesystemPath, FilesystemLocalCapture>
  client: Client
  conflictStore: EditorConflictStoreApi
  discardLiveEditorDocument: (document: DocumentRef) => { wasDirty: boolean }
  ensureUnsyncedEditorDocument: (input: UnsyncedLiveEditorDocumentInput) => void
  fetchFile: (path: FilesystemPath, signal: AbortSignal) => Promise<FileResult>
  forceReplaceLiveEditorDocument: (file: FileResult) => { wasDirty: boolean }
  getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null
  queryClient: QueryClient
  presentConflict?: PresentFilesystemConflict
  renameLiveEditorDocument: (from: FilesystemPath, to: FilesystemPath) => { wasDirty: boolean }
  setFileOrphaned: (key: DocumentKey, orphaned: boolean) => boolean
  selectContent: (content: TabContent) => void
}

let nextConflictId = 0

export function notifyChangedFilesystemConflict(
  path: FilesystemPath,
  remoteFile: FileResult,
  context: WorkspaceConflictContext,
) {
  notifyFilesystemConflict(changedConflict(path, remoteFile), context)
}

export function markDeletedFilesystemDocument(
  path: FilesystemPath,
  context: WorkspaceConflictContext,
) {
  context.setFileOrphaned(fileDocumentKey(path), true)
  const conflict = Object.values(context.conflictStore.getState().conflicts).find(
    (entry) => entry.remotePath === path,
  )
  if (!conflict) return
  notifyFilesystemConflict(
    {
      ...conflict,
      eventType: 'deleted',
      remoteFile: null,
    },
    context,
  )
}

export async function notifyRenamedFilesystemConflict(
  localPath: FilesystemPath,
  remotePath: FilesystemPath,
  context: WorkspaceConflictContext,
) {
  if (context.signal.aborted) return
  const capturedContext = { ...context, comparisonScope: { ...context.comparisonScope } }
  const local = conflictLocalCapture(localPath, capturedContext)
  const remoteFile = await capturedContext.fetchFile(remotePath, capturedContext.signal)
  if (context.signal.aborted) return
  notifyFilesystemConflict(
    {
      eventType: 'renamed',
      id: createConflictId(),
      localPath,
      remoteFile,
      remotePath,
    },
    capturedContext,
    local,
  )
}

export function dismissFilesystemConflicts(conflictStore: EditorConflictStoreApi) {
  for (const conflict of Object.values(conflictStore.getState().conflicts)) {
    if (conflict.toastId) toast.dismiss(conflict.toastId)
  }

  conflictStore.getState().clearConflicts()
}

function changedConflict(
  path: FilesystemPath,
  remoteFile: FileResult,
): Omit<FilesystemConflict, 'latest' | 'seed'> {
  return {
    eventType: 'changed',
    id: createConflictId(),
    localPath: path,
    remoteFile,
    remotePath: path,
  }
}

function notifyFilesystemConflict(
  conflict: Omit<FilesystemConflict, 'latest' | 'seed'>,
  context: WorkspaceConflictContext,
  local = conflictLocalCapture(conflict.localPath, context),
) {
  if (context.signal.aborted) return
  const current = matchingConflict(conflict, context)
  const adopted = retainFilesystemConflict(
    current ? { ...conflict, id: current.id } : conflict,
    context,
    local,
  )
  if (
    context.signal.aborted ||
    matchingConflict(conflict, context) !== current ||
    adopted.latest.lease.read().kind !== 'ready'
  ) {
    adopted.latest.lease.release()
    return
  }
  const next = current ? refreshedConflict(current, adopted) : adopted
  context.conflictStore.getState().addConflict(next)
  const stored = context.conflictStore.getState().conflicts[next.id]
  if (
    context.signal.aborted ||
    stored?.latest !== next.latest ||
    next.latest.lease.read().kind !== 'ready'
  ) {
    if (stored?.latest === next.latest) context.conflictStore.getState().removeConflict(next.id)
    next.latest.lease.release()
    return
  }

  const toastId = context.presentConflict?.({
    conflict: next,
    onOpenDiff: () => openConflictDiff(next.id, context),
    onOverrideLocal: () => void resolveConflict(next.id, 'local', context),
    onOverrideRemote: () => void resolveConflict(next.id, 'remote', context),
    queryClient: context.queryClient,
  })
  if (toastId !== undefined) context.conflictStore.getState().updateConflict(next.id, { toastId })
  log.info({
    action: 'conflict.notify',
    area: 'fs',
    conflictId: next.id,
    eventType: next.eventType,
    path: next.remotePath,
    refreshed: current !== undefined,
    toastId: toastId === undefined ? undefined : String(toastId),
  })
}

function matchingConflict(
  conflict: Pick<FilesystemConflict, 'localPath' | 'remotePath'>,
  context: WorkspaceConflictContext,
) {
  const conflicts = Object.values(context.conflictStore.getState().conflicts)
  return conflicts.find(
    (current) =>
      current.localPath === conflict.localPath && current.remotePath === conflict.remotePath,
  )
}

function refreshedConflict(
  current: FilesystemConflict,
  next: FilesystemConflict,
): FilesystemConflict {
  return {
    ...next,
    seed: current.seed,
    diffDocumentKey: current.diffDocumentKey,
    id: current.id,
    toastId: current.toastId,
  }
}

function openConflictDiff(id: string, context: WorkspaceConflictContext) {
  const conflict = context.conflictStore.getState().conflicts[id]
  if (!conflict) return
  if (conflict.remoteFile && !supportsTextFile(conflict.remoteFile)) {
    setFileSnapshotQueryData(context.queryClient, conflict.remoteFile)
    context.selectContent(documentTab(fileDocument(fileResource(conflict.remotePath))))
    return
  }

  const target = {
    kind: 'conflict',
    conflictId: conflictId(id),
    path: conflict.remotePath,
  } as const
  const key = documentKey(target)
  ensureConflictEditorDocument(target, conflict, context)
  context.conflictStore.getState().updateConflict(id, { diffDocumentKey: key })
  context.selectContent(documentTab(target))
}

function ensureConflictEditorDocument(
  target: Extract<DocumentRef, { kind: 'conflict' }>,
  conflict: FilesystemConflict,
  context: WorkspaceConflictContext,
) {
  if (context.getLiveEditorDocument(documentKey(target))) return
  const capture = conflict.latest.input.capture
  const content = createMergeConflictDocumentText({
    localPath: conflict.localPath,
    remotePath: conflict.remotePath,
    localText: capture.local.kind === 'text' ? capture.local.snapshot.materializeFullText() : '',
    remoteText:
      capture.incoming.kind === 'text' ? capture.incoming.reader.materializeFullText() : null,
  })
  context.ensureUnsyncedEditorDocument({ content, target })
  const document = context.getLiveEditorDocument(documentKey(target))
  if (!document) return
  const incumbent = context.conflictStore.getState().conflicts[conflict.id]
  if (
    context.signal.aborted ||
    incumbent?.latest !== conflict.latest ||
    incumbent.seed !== conflict.seed
  )
    return
  const lease = context.acquireSnapshotComparison({
    input: conflict.latest.input,
    signal: context.signal,
  })
  const current = context.conflictStore.getState().conflicts[conflict.id]
  const key = documentKey(target)
  if (
    context.signal.aborted ||
    current?.latest !== conflict.latest ||
    current.seed !== conflict.seed ||
    context.getLiveEditorDocument(key)?.buffer !== document.buffer ||
    lease.read().kind !== 'ready'
  ) {
    lease.release()
    return
  }
  const seed = {
    resolutionKey: key,
    buffer: document.buffer,
    comparison: { input: conflict.latest.input, lease },
  }
  context.conflictStore.getState().updateConflict(conflict.id, { seed })
  const stored = context.conflictStore.getState().conflicts[conflict.id]
  if (
    context.signal.aborted ||
    stored?.seed !== seed ||
    context.getLiveEditorDocument(key)?.buffer !== document.buffer ||
    lease.read().kind !== 'ready'
  ) {
    if (stored?.seed === seed)
      context.conflictStore.getState().updateConflict(conflict.id, { seed: undefined })
    lease.release()
  }
}

function resolveConflict(
  id: string,
  resolution: 'local' | 'remote',
  context: WorkspaceConflictContext,
): Promise<void> {
  return runMutation(
    context.queryClient,
    conflictResolutionMutationOptions(id, () => applyResolvedConflict(id, resolution, context)),
    resolution,
  ).catch(() => undefined)
}

async function applyResolvedConflict(
  id: string,
  resolution: 'local' | 'remote',
  context: WorkspaceConflictContext,
) {
  const conflict = context.conflictStore.getState().conflicts[id]
  if (!conflict) return

  const isCurrent = captureConflictCompletion(conflict, context)
  const isResolutionCurrent = conflict.diffDocumentKey
    ? captureLiveDocument(conflict.diffDocumentKey, context)
    : () => true
  const file =
    resolution === 'local' ? await applyLocalConflict(conflict, context) : conflict.remoteFile
  const canComplete =
    isCurrent() && (!file || adoptFilesystemSnapshot(conflict.localPath, file, context))
  if (!canComplete) {
    await context.queryClient.invalidateQueries({
      exact: true,
      queryKey: fileSystemKeys.fileSnapshot(conflict.remotePath),
    })
    return
  }
  if (!file) discardResolvedEditorFile(conflict.localPath, context)
  finishConflict(conflict, isResolutionCurrent, context)
}

function captureConflictCompletion(
  conflict: FilesystemConflict,
  context: WorkspaceConflictContext,
) {
  const keys = [fileDocumentKey(conflict.localPath), fileDocumentKey(conflict.remotePath)]
  if (conflict.diffDocumentKey) keys.push(conflict.diffDocumentKey)
  const documentsCurrent = keys.map((key) => captureLiveDocument(key, context))
  return () =>
    context.conflictStore.getState().conflicts[conflict.id] === conflict &&
    documentsCurrent.every((isCurrent) => isCurrent())
}

function captureLiveDocument(key: DocumentKey, context: WorkspaceConflictContext) {
  const document = context.getLiveEditorDocument(key)
  const snapshot = document?.buffer.getSnapshot()
  const revision = document?.buffer.getRevision()
  const dirty = document?.buffer.isDirty()
  return () => {
    const current = context.getLiveEditorDocument(key)
    return (
      current === document &&
      current?.buffer.getSnapshot() === snapshot &&
      current?.buffer.getRevision() === revision &&
      current?.buffer.isDirty() === dirty
    )
  }
}

async function applyLocalConflict(conflict: FilesystemConflict, context: WorkspaceConflictContext) {
  const text = liveLocalText(conflict, context)
  if (conflict.eventType === 'deleted') {
    await restoreDeletedLocalConflict(conflict.remotePath, text, context.client)
  } else {
    await writeFileContent(
      conflict.remotePath,
      text,
      {
        baseVersion: conflict.remoteFile?.version ?? null,
        expectedMtimeMs: conflict.remoteFile?.mtimeMs ?? null,
        origin: 'conflict-resolution',
      },
      context.client,
    )
  }

  return context.fetchFile(conflict.remotePath, new AbortController().signal)
}

async function restoreDeletedLocalConflict(path: FilesystemPath, text: string, client: Client) {
  await ensureFolderPath(parentFilesystemPath(path, filesystemPath('')), client)
  await createFileContent(path, text, client)
}

export function adoptFilesystemSnapshot(
  localPath: FilesystemPath,
  file: FileResult,
  context: WorkspaceConflictContext,
) {
  if (!supportsTextFile(file)) {
    context.discardLiveEditorDocument(fileDocument(fileResource(localPath)))
    if (localPath !== file.path) {
      context.queryClient.removeQueries({
        exact: true,
        queryKey: fileSystemKeys.fileSnapshot(localPath),
      })
    }
    setFileSnapshotQueryData(context.queryClient, file)
    context.selectContent(documentTab(fileDocument(fileResource(file.path))))
    return true
  }
  if (localPath !== file.path) {
    context.renameLiveEditorDocument(localPath, file.path)
  }

  const isDestinationCurrent = captureLiveDocument(fileDocumentKey(file.path), context)
  if (localPath !== file.path) moveFileSnapshotQueryData(context.queryClient, localPath, file.path)
  setFileSnapshotQueryData(context.queryClient, file)
  if (!isDestinationCurrent()) return false
  context.forceReplaceLiveEditorDocument(file)
  return true
}

function discardResolvedEditorFile(path: FilesystemPath, context: WorkspaceConflictContext) {
  context.discardLiveEditorDocument(fileDocument(fileResource(path)))
  context.queryClient.removeQueries({
    exact: true,
    queryKey: fileSystemKeys.fileSnapshot(path),
  })
}

function finishConflict(
  conflict: FilesystemConflict,
  isResolutionCurrent: () => boolean,
  context: WorkspaceConflictContext,
) {
  if (context.conflictStore.getState().conflicts[conflict.id] !== conflict) return
  if (!isResolutionCurrent()) return
  if (conflict.diffDocumentKey) {
    context.discardLiveEditorDocument({
      kind: 'conflict',
      conflictId: conflictId(conflict.id),
      path: conflict.remotePath,
    })
  }
  if (context.conflictStore.getState().conflicts[conflict.id] !== conflict) return
  if (conflict.toastId) toast.dismiss(conflict.toastId)

  context.conflictStore.getState().removeConflict(conflict.id)
}

// Keeping my changes saves the live buffer as it is now; the event capture only feeds the comparison.
function liveLocalText(conflict: FilesystemConflict, context: WorkspaceConflictContext) {
  const document = context.getLiveEditorDocument(fileDocumentKey(conflict.localPath))
  if (document) return document.buffer.materializeFullText()
  throw clientErrors.CONFLICT_LOCAL_CLOSED({
    path: displayPath(conflict.localPath),
    internal: { conflictId: conflict.id, eventType: conflict.eventType },
  })
}

function createConflictId() {
  nextConflictId += 1
  return `${Date.now().toString(36)}-${nextConflictId.toString(36)}`
}

function conflictLocalCapture(
  path: FilesystemPath,
  context: Pick<WorkspaceConflictContext, 'getLiveEditorDocument' | 'localCaptures'>,
): FilesystemLocalCapture {
  return (
    context.localCaptures?.get(path) ??
    captureFilesystemLocal(
      path,
      context.getLiveEditorDocument(fileDocumentKey(path))?.buffer ?? null,
    )
  )
}
export function retainFilesystemConflict(
  conflict: Omit<FilesystemConflict, 'latest' | 'seed'>,
  context: Pick<
    WorkspaceConflictContext,
    'comparisonScope' | 'acquireSnapshotComparison' | 'signal'
  >,
  local: FilesystemLocalCapture,
): FilesystemConflict {
  const incoming = incomingFilesystemCapture(conflict.remoteFile, conflict.remotePath)
  const capture = {
    scope: context.comparisonScope,
    conflictId: conflict.id,
    eventType: conflict.eventType,
    local,
    incoming,
  }
  const input = filesystemComparisonInput(capture)
  const lease = context.acquireSnapshotComparison({ input, signal: context.signal })
  return { ...conflict, latest: { input, lease } }
}

function incomingFilesystemCapture(
  file: FileResult | null,
  path: FilesystemPath,
): FilesystemIncomingCapture {
  if (!file) return { kind: 'deleted', path }
  if (file.seemsBinary) return { kind: 'binary', file }
  if (isPdfFile(file.path)) return { kind: 'unsupported', file }
  return filesystemIncomingText(file)
}
