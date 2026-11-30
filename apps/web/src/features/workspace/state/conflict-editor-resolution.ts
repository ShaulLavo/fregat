import {
  captureFilesystemLocal,
  type FilesystemLocalCapture,
} from '@/lib/comparisons/snapshot-comparison'
import { retainFilesystemConflict } from '@/features/workspace/state/event-conflict-adapter'
import { supportsTextFile } from '@/lib/files/file-snapshot'
import { parentFilesystemPath } from '@/lib/documents/utils/path-formatters'
import type { TextSnapshot } from '@singapore-editor/core/document'
import { parseMergeConflicts } from '@singapore-editor/core/editor'
import { decodedAsText } from '@workspace/contracts'
import { Debouncer } from '@tanstack/react-pacer/debouncer'
import type { QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { documentKey, fileDocumentKey } from '@/lib/documents/utils/identity'
import type { DocumentKey, DocumentRef, FilesystemPath } from '@/lib/documents/utils/types'
import type {
  EditorConflictStoreApi,
  FilesystemConflict,
} from '@/features/editor/state/conflict-state'
import type {
  EditorDocumentStoreApi,
  LiveEditorDocument,
} from '@/features/editor/state/document/document-state'
import type {
  WorkspaceDocumentTargetStamp,
  WorkspaceDocumentPathReservationRequest,
} from '@/lib/editor-documents/types'
import type { WorkspaceEditRoot } from '@/lib/workspace-edits/utils/types'
import { textSnapshotEqualsText } from '@/lib/editor-documents/text-snapshot-equality'
import { observeClientOperation } from '@/lib/client-logging/client-logging'
import type { Client } from '@/lib/environments/client'
import { clientLogContext } from '@/lib/environments/log-context'
import { setFileSnapshotQueryData } from '@/lib/files/file-snapshot-query-cache'
import { createFileContent, ensureFolderPath, writeFileContent } from '@/lib/files/file-server'
import type { FileResult } from '@/lib/files/file-system-types'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import { runMutation } from '@/lib/requests/mutations/run'
import { conflictResolutionMutationOptions } from '@/features/workspace/utils/conflict-resolution-mutation'

type ConflictTarget = Extract<DocumentRef, { kind: 'conflict' }>
type ResolutionContext = {
  readonly issueWriteId: () => string
  readonly client: Client
  readonly conflictStore: EditorConflictStoreApi
  readonly documentStore: EditorDocumentStoreApi
  readonly queryClient: QueryClient
  readonly getOperationRoot: () => WorkspaceEditRoot | null
  readonly discardLiveEditorDocument: (document: DocumentRef) => { wasDirty: boolean }
  readonly renameLiveEditorDocument: (
    from: FilesystemPath,
    to: FilesystemPath,
  ) => { wasDirty: boolean }
}
type CapturedResolution = {
  readonly local: FilesystemLocalCapture
  readonly conflict: FilesystemConflict
  readonly target: ConflictTarget
  readonly root: WorkspaceEditRoot
  readonly resolution: LiveEditorDocument
  readonly snapshot: ReturnType<LiveEditorDocument['buffer']['getSnapshot']>
  readonly revision: number
  readonly text: string
  readonly destination: WorkspaceDocumentTargetStamp | null
  readonly remoteDestination: WorkspaceDocumentTargetStamp | null
  readonly paths: readonly WorkspaceDocumentPathReservationRequest[]
}
type ResolutionOutcome = 'resolved' | 'retry' | 'stale' | 'unresolved'

export class ConflictEditorResolutionCoordinator {
  private readonly pending = new Map<DocumentKey, Debouncer<() => void>>()
  private readonly resolving = new Set<DocumentKey>()
  private readonly waiting = new Map<DocumentKey, CapturedResolution>()
  private disposed = false

  constructor(private readonly context: ResolutionContext) {}

  connect(): () => void {
    this.disposed = false
    return () => this.dispose()
  }

  readonly schedule = (target: ConflictTarget, textSnapshot: TextSnapshot): void => {
    if (this.disposed) return
    const capture = this.capture(target, textSnapshot)
    if (!capture) return
    const key = documentKey(target)
    this.pending.get(key)?.cancel()
    const debouncer = new Debouncer(
      () => {
        this.pending.delete(key)
        void this.apply(capture)
      },
      { wait: 250 },
    )
    this.pending.set(key, debouncer)
    debouncer.maybeExecute()
  }

  dispose(): void {
    this.disposed = true
    for (const pending of this.pending.values()) pending.cancel()
    this.pending.clear()
    this.waiting.clear()
  }

  private capture(target: ConflictTarget, textSnapshot: TextSnapshot): CapturedResolution | null {
    const { documentStore, conflictStore } = this.context
    if (parseMergeConflicts(textSnapshot).length) return null
    const text = textSnapshot.materializeFullText()
    const conflict = conflictStore.getState().conflicts[target.conflictId]
    const resolution = documentStore.getState().getLiveEditorDocument(documentKey(target))
    const root = this.context.getOperationRoot()
    if (!conflict || !resolution || !root) return null
    if (conflict.remoteFile && !supportsTextFile(conflict.remoteFile)) return null
    if (!textSnapshotEqualsText(resolution.buffer.getTextSnapshot(), text)) return null
    return {
      local: captureFilesystemLocal(
        conflict.localPath,
        documentStore.getState().getLiveEditorDocument(fileDocumentKey(conflict.localPath))
          ?.buffer ?? null,
      ),
      conflict,
      target,
      resolution,
      text,
      root: { ...root },
      snapshot: resolution.buffer.getSnapshot(),
      revision: resolution.buffer.getRevision(),
      destination: documentStore
        .getState()
        .prepareWorkspaceDocumentTarget(fileDocumentKey(conflict.localPath)),
      remoteDestination: documentStore
        .getState()
        .prepareWorkspaceDocumentTarget(fileDocumentKey(conflict.remotePath)),
      paths: [conflict.localPath, conflict.remotePath].map((path) =>
        documentStore.getState().prepareWorkspaceDocumentPathReservation(path),
      ),
    }
  }

  private async apply(capture: CapturedResolution): Promise<void> {
    const key = documentKey(capture.target)
    if (this.disposed) return
    if (this.resolving.has(key)) {
      this.waiting.set(key, capture)
      return
    }
    this.resolving.add(key)
    const writeId = this.context.issueWriteId()
    let retry = false
    try {
      const outcome = await observeClientOperation(
        {
          ...clientLogContext(this.context.client),
          action: 'conflict.resolve',
          area: 'fs',
          conflictId: capture.conflict.id,
          path: capture.conflict.remotePath,
          toastId: capture.conflict.toastId === undefined ? null : String(capture.conflict.toastId),
          rootGeneration: capture.root.generation,
          sourceRevision: capture.revision,
          writeId,
        },
        () =>
          runMutation(
            this.context.queryClient,
            conflictResolutionMutationOptions(capture.conflict.id, () =>
              this.persist(capture, writeId),
            ),
            'editor',
          ),
        (outcome) => ({ outcome }),
      )
      retry = outcome === 'retry'
      if (outcome === 'unresolved')
        toast.warning(
          'The file changed on disk again while your version was saving. Check the comparison again.',
        )
    } catch {
    } finally {
      this.resolving.delete(key)
      const waiting = this.waiting.get(key)
      this.waiting.delete(key)
      if (retry && this.rootCurrent(capture)) this.scheduleLatest(capture.target)
      if (!retry && waiting) this.scheduleWaiting(waiting, capture)
    }
  }

  private async persist(capture: CapturedResolution, writeId: string): Promise<ResolutionOutcome> {
    if (!this.isCurrent(capture)) return 'stale'
    const { conflict, text } = capture
    const { client } = this.context
    if (conflict.eventType === 'deleted') {
      await ensureFolderPath(parentFilesystemPath(conflict.remotePath), client)
      if (!this.isCurrent(capture)) return 'stale'
    }
    const identity = { origin: 'conflict-editor-resolution', writeId }
    const receipt =
      conflict.eventType === 'deleted'
        ? await createFileContent(conflict.remotePath, text, client, identity)
        : await writeFileContent(
            conflict.remotePath,
            text,
            {
              baseVersion: conflict.remoteFile?.version ?? null,
              expectedMtimeMs: conflict.remoteFile?.mtimeMs ?? null,
              ...identity,
            },
            client,
          )
    const file: FileResult = {
      ...decodedAsText,
      path: conflict.remotePath,
      content: text,
      mtimeMs: receipt.mtimeMs,
      size: receipt.size,
      version: receipt.version,
    }
    return this.complete(capture, file)
  }

  private complete(capture: CapturedResolution, file: FileResult): ResolutionOutcome {
    if (!this.conflictCurrent(capture) || !this.destinationCurrent(capture)) return 'unresolved'
    setFileSnapshotQueryData(this.context.queryClient, file)
    if (!this.resolutionCurrent(capture)) {
      if (!this.retryCaptureCurrent(capture)) return 'unresolved'
      const candidate = retainFilesystemConflict(
        {
          ...capture.conflict,
          eventType: retryEventType(capture.conflict),
          remoteFile: file,
        },
        {
          comparisonScope: capture.conflict.latest.input.scope,
          acquireSnapshotComparison:
            this.context.documentStore.getState().acquireSnapshotComparison,
          signal: new AbortController().signal,
        },
        capture.local,
      )
      if (!this.retryCaptureCurrent(capture) || candidate.latest.lease.read().kind !== 'ready') {
        candidate.latest.lease.release()
        return 'unresolved'
      }
      this.context.conflictStore.getState().addConflict(candidate)
      const stored = this.context.conflictStore.getState().conflicts[candidate.id]
      if (stored?.latest !== candidate.latest) {
        candidate.latest.lease.release()
        return 'unresolved'
      }
      return !this.disposed && this.rootCurrent(capture) && this.destinationCurrent(capture)
        ? 'retry'
        : 'unresolved'
    }
    this.replaceDestination(capture.conflict, file)
    this.context.discardLiveEditorDocument(capture.target)
    if (capture.conflict.toastId) toast.dismiss(capture.conflict.toastId)
    this.context.conflictStore.getState().removeConflict(capture.conflict.id)
    return 'resolved'
  }

  private retryCaptureCurrent(capture: CapturedResolution): boolean {
    return (
      !this.disposed &&
      this.rootCurrent(capture) &&
      this.conflictCurrent(capture) &&
      this.destinationCurrent(capture)
    )
  }

  private isCurrent(capture: CapturedResolution): boolean {
    return (
      !this.disposed &&
      this.rootCurrent(capture) &&
      this.conflictCurrent(capture) &&
      this.destinationCurrent(capture) &&
      this.resolutionCurrent(capture)
    )
  }

  private rootCurrent(capture: CapturedResolution): boolean {
    const root = this.context.getOperationRoot()
    return root?.generation === capture.root.generation && root.path === capture.root.path
  }

  private conflictCurrent(capture: CapturedResolution): boolean {
    return this.context.conflictStore.getState().conflicts[capture.conflict.id] === capture.conflict
  }

  private resolutionCurrent(capture: CapturedResolution): boolean {
    const current = this.context.documentStore
      .getState()
      .getLiveEditorDocument(documentKey(capture.target))
    return (
      current?.buffer === capture.resolution.buffer &&
      current.buffer.getSnapshot() === capture.snapshot &&
      current.buffer.getRevision() === capture.revision
    )
  }

  private destinationCurrent(capture: CapturedResolution): boolean {
    return (
      capture.paths.every((path) => this.pathCurrent(path)) &&
      this.targetCurrent(capture.conflict.localPath, capture.destination) &&
      this.targetCurrent(capture.conflict.remotePath, capture.remoteDestination)
    )
  }

  private pathCurrent(captured: WorkspaceDocumentPathReservationRequest): boolean {
    const current = this.context.documentStore
      .getState()
      .prepareWorkspaceDocumentPathReservation(captured.canonicalPath)
    return (
      current.expectedDocumentKey === captured.expectedDocumentKey &&
      current.expectedPathOwnershipRevision === captured.expectedPathOwnershipRevision
    )
  }

  private targetCurrent(path: FilesystemPath, stamp: WorkspaceDocumentTargetStamp | null): boolean {
    const documents = this.context.documentStore.getState()
    if (stamp) return documents.isWorkspaceDocumentTargetCurrent(stamp)
    return !documents.hasLiveEditorDocument(fileDocumentKey(path))
  }

  private replaceDestination(conflict: FilesystemConflict, file: FileResult): void {
    if (conflict.localPath !== file.path) {
      this.context.renameLiveEditorDocument(conflict.localPath, file.path)
      this.context.queryClient.removeQueries({
        exact: true,
        queryKey: fileSystemKeys.fileSnapshot(conflict.localPath),
      })
    }
    this.context.documentStore.getState().forceReplaceLiveEditorDocument(file)
  }

  private scheduleLatest(target: ConflictTarget): void {
    const current = this.context.documentStore.getState().getLiveEditorDocument(documentKey(target))
    if (current) this.schedule(target, current.buffer.getTextSnapshot())
  }

  private scheduleWaiting(waiting: CapturedResolution, previous: CapturedResolution): void {
    if (!this.rootCurrent(previous)) return
    if (!this.conflictCurrent(previous) || !this.destinationCurrent(previous)) return
    if (this.isCurrent(waiting)) this.scheduleLatest(waiting.target)
  }
}

function retryEventType(conflict: FilesystemConflict): FilesystemConflict['eventType'] {
  return conflict.eventType === 'deleted' ? 'changed' : conflict.eventType
}
