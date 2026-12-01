import { editorBufferIncarnation } from '@/lib/editor-documents/buffer-incarnation'
import { materializeFileSnapshotText, type FileSnapshot } from '@/lib/files/file-snapshot'
import { createBinaryFileError, createClientInvariantError } from '@/lib/errors/structured-errors'
import {
  decodedAsText,
  type BatchEditResult,
  type BatchEditResultEntry,
} from '@workspace/contracts'
import { pieceTableDocumentText } from '@singapore-editor/core/document'

import type {
  LiveEditorDocument,
  EditorDocumentStoreApi,
} from '@/features/editor/state/document/document-state'
import { setFileSnapshotQueryData } from '@/lib/files/file-snapshot-query-cache'
import {
  projectWorkspaceEditTree,
  type WorkspaceEditTreeRename,
} from '@/features/editor/utils/document/workspace-edit-tree-projection'
import type { WriteFileContentOptions } from '@/lib/files/file-server'
import { clientForQueryClient, originForQueryClient } from '@/lib/environments/state/query-clients'
import { assertEnvironmentWritable } from '@/lib/environments/state/availability'
import { createFileSyncPorts } from '@/features/editor/utils/document/file-sync-ports'
import {
  fileResultFromResponse,
  type BatchEditRequest,
  type FileResult,
  type StatResult,
} from '@/lib/files/file-system-types'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { fileSystemKeys, gitKeys } from '@/lib/requests/query-keys'
import type { TreeModel } from '@/lib/files/tree-model'
import { toClientError } from '@/lib/errors/client-error-taxonomy'
import { notifyManager, type QueryClient, type QueryKey } from '@tanstack/react-query'

export type FileSyncWriteFileContent = (
  path: FilesystemPath,
  content: string,
  options?: WriteFileContentOptions,
) => Promise<StatResult>

export type WorkspaceFileSnapshot = {
  readonly byteLength: number
  readonly mtimeMs: number
  readonly path: FilesystemPath
  readonly text: string
  readonly version: string
}

export type WorkspaceFileInspection =
  | { readonly exists: false; readonly path: FilesystemPath }
  | {
      readonly canonicalPath: FilesystemPath
      readonly exists: true
      readonly mtimeMs: number
      readonly path: FilesystemPath
      readonly type: StatResult['type']
      readonly version: string
    }

export type FileSyncPorts = {
  readonly applyBatchEdit?: (
    request: BatchEditRequest,
    signal: AbortSignal,
  ) => Promise<BatchEditResult>
  readonly assertWritable?: () => void
  readonly inspectPath?: (path: FilesystemPath, signal: AbortSignal) => Promise<StatResult>
  readonly readFileContent: (path: FilesystemPath, signal: AbortSignal) => Promise<FileResult>
  readonly recreateFileContent: (
    path: FilesystemPath,
    content: string,
    identity: { origin: string; writeId: string },
  ) => Promise<StatResult>
  readonly writeFileContent: FileSyncWriteFileContent
}

export type BatchCacheUpdateRequest = {
  readonly afterContents: ReadonlyMap<string, string>
  readonly entries: readonly BatchEditResultEntry[]
  readonly renames: readonly WorkspaceEditTreeRename[]
  readonly rootPath: FilesystemPath
}

export class FileSyncService {
  private readonly writeIdPrefix = `${createWriteId()}:`
  private issuedWriteCount = 0

  constructor(
    private readonly documentStore: EditorDocumentStoreApi,
    private readonly queryClient: QueryClient,
    private readonly ports: FileSyncPorts = ownedFileSyncPorts(queryClient),
  ) {}

  readonly issueWriteId = (): string => `${this.writeIdPrefix}${++this.issuedWriteCount}`

  readonly isOwnWriteEvent = (writeId: string): boolean => {
    if (!writeId.startsWith(this.writeIdPrefix)) return false
    const sequence = Number(writeId.slice(this.writeIdPrefix.length))
    return (
      Number.isSafeInteger(sequence) &&
      sequence > 0 &&
      sequence <= this.issuedWriteCount &&
      writeId === `${this.writeIdPrefix}${sequence}`
    )
  }

  readonly inspectWorkspacePath = async (
    path: FilesystemPath,
    signal: AbortSignal,
  ): Promise<WorkspaceFileInspection> => {
    const inspect = this.ports.inspectPath
    if (!inspect) {
      throw createClientInvariantError('Workspace path inspection is unavailable')
    }

    try {
      const entry = await inspect(path, signal)
      return {
        canonicalPath: entry.canonicalPath ?? entry.path,
        exists: true,
        mtimeMs: entry.mtimeMs,
        path: entry.path,
        type: entry.type,
        version: entry.version,
      }
    } catch (error) {
      if (toClientError(error).category === 'not_found') return { exists: false, path }
      throw error
    }
  }

  async readWorkspaceSnapshot(
    path: FilesystemPath,
    signal: AbortSignal,
  ): Promise<WorkspaceFileSnapshot> {
    signal.throwIfAborted()
    const file = await this.ports.readFileContent(path, signal)
    if (file.seemsBinary) throw createBinaryFileError(file.size)
    signal.throwIfAborted()
    return {
      byteLength: file.size,
      mtimeMs: file.mtimeMs,
      path: file.path,
      text: file.content,
      version: file.version,
    }
  }

  async save(document: LiveEditorDocument): Promise<void> {
    if (document.sync.kind !== 'file' || document.target.kind !== 'file') {
      throw createClientInvariantError(`Cannot save unsynced editor document ${document.key}`)
    }

    this.ports.assertWritable?.()

    const sync = document.sync
    const path = document.target.resource.path
    const textSnapshot = document.buffer.getTextSnapshot()
    const savedBufferIncarnation = editorBufferIncarnation(document.buffer)
    const savedBufferRevision = document.buffer.getRevision()
    const text = textSnapshot.materializeFullText()
    const diskText = pieceTableDocumentText(document.buffer.getSnapshot())
    const savedContentRevision = document.contentRevision
    // Issued, not random, so the watcher echo of this write classifies as ours.
    const writeId = this.issueWriteId()
    const identity = { origin: 'editor', writeId }
    const entry = sync.orphaned
      ? await this.ports.recreateFileContent(path, diskText, identity)
      : await this.ports.writeFileContent(path, diskText, {
          baseVersion: sync.fileVersion,
          expectedMtimeMs: sync.mtimeMs,
          ...identity,
        })
    const file: FileSnapshot = {
      ...decodedAsText,
      path,
      textSnapshot,
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      version: entry.version,
    }
    const currentLive = this.documentStore.getState().getLiveEditorDocument(document.key)
    if (currentLive && editorBufferIncarnation(currentLive.buffer) !== savedBufferIncarnation) {
      return
    }
    await this.queryClient.cancelQueries({
      exact: true,
      queryKey: fileSystemKeys.fileSnapshot(path),
    })

    const liveAfterCancel = this.documentStore.getState().getLiveEditorDocument(document.key)
    if (
      liveAfterCancel &&
      editorBufferIncarnation(liveAfterCancel.buffer) !== savedBufferIncarnation
    ) {
      return
    }

    this.documentStore.getState().markLiveEditorDocumentSaved({
      documentKey: document.key,
      fileVersion: entry.version,
      mtimeMs: entry.mtimeMs,
      savedBufferIncarnation,
      savedBufferRevision,
      savedContentRevision,
      savedText: text,
    })
    setFileSnapshotQueryData(this.queryClient, file)
  }

  async applyBatchEdit(request: BatchEditRequest, signal: AbortSignal): Promise<BatchEditResult> {
    this.ports.assertWritable?.()
    const apply = this.ports.applyBatchEdit
    if (!apply) {
      throw createClientInvariantError('Batch file edits are unavailable')
    }
    signal.throwIfAborted()
    return apply(request, signal)
  }

  applyBatchResultToCache(request: BatchCacheUpdateRequest): void {
    const candidates = this.fileCandidates(request)
    notifyManager.batch(() => {
      for (const entry of request.entries) {
        const queryKey = fileSystemKeys.fileSnapshot(entry.path)
        const existing = this.queryClient.getQueryData<FileSnapshot>(queryKey)
        const candidate = entry.exists ? candidates.get(entry.path) : undefined
        if (!existing && candidate === undefined) continue
        this.installFileEntry(queryKey, entry, candidate)
      }
      const treeKey = fileSystemKeys.tree(request.rootPath)
      const currentTree = this.queryClient.getQueryData<TreeModel>(treeKey)
      if (currentTree) {
        this.queryClient.setQueryData(
          treeKey,
          projectWorkspaceEditTree(currentTree, request.rootPath, request.entries, request.renames),
        )
      }
    })
    void this.queryClient.invalidateQueries({ queryKey: gitKeys.all, refetchType: 'none' })
  }

  invalidateWorkspacePaths(rootPath: FilesystemPath, paths: readonly FilesystemPath[]): void {
    for (const path of new Set(paths)) {
      void this.queryClient.invalidateQueries({
        exact: true,
        queryKey: fileSystemKeys.fileSnapshot(path),
      })
    }
    void this.queryClient.invalidateQueries({ queryKey: fileSystemKeys.tree(rootPath) })
    void this.queryClient.invalidateQueries({ queryKey: gitKeys.all })
  }

  async reconcileWorkspacePaths(
    rootPath: FilesystemPath,
    paths: readonly FilesystemPath[],
  ): Promise<void> {
    this.invalidateWorkspacePaths(rootPath, paths)
    const signal = new AbortController().signal
    for (const path of new Set(paths)) {
      await this.reconcileWorkspaceFile(path, signal)
    }
    await this.refetchOrRemoveQueries(fileSystemKeys.tree(rootPath))
    await this.refetchOrRemoveQueries(gitKeys.all)
  }

  private async reconcileWorkspaceFile(path: FilesystemPath, signal: AbortSignal): Promise<void> {
    try {
      const file = await this.ports.readFileContent(path, signal)
      setFileSnapshotQueryData(this.queryClient, file)
    } catch {
      this.queryClient.removeQueries({ exact: true, queryKey: fileSystemKeys.fileSnapshot(path) })
    }
  }

  private async refetchOrRemoveQueries(queryKey: QueryKey): Promise<void> {
    const queries = this.queryClient.getQueryCache().findAll({ queryKey })
    for (const query of queries) {
      if (typeof query.options.queryFn !== 'function') {
        this.queryClient.removeQueries({ exact: true, queryKey: query.queryKey })
        continue
      }
      await this.queryClient.refetchQueries({
        exact: true,
        queryKey: query.queryKey,
        type: 'all',
      })
    }
  }

  private fileCandidates(request: BatchCacheUpdateRequest): Map<string, string> {
    const candidates = new Map(request.afterContents)
    for (const rename of request.renames) {
      const cached = this.queryClient.getQueryData<FileSnapshot>(
        fileSystemKeys.fileSnapshot(rename.from),
      )
      if (cached && !cached.seemsBinary && !candidates.has(rename.to)) {
        candidates.set(rename.to, materializeFileSnapshotText(cached))
      }
      candidates.delete(rename.from)
    }
    return candidates
  }

  private installFileEntry(
    queryKey: QueryKey,
    entry: BatchEditResultEntry,
    content: string | undefined,
  ): void {
    if (!entry.exists || entry.type !== 'file' || content === undefined) {
      this.queryClient.removeQueries({ exact: true, queryKey })
      return
    }
    this.queryClient.setQueryData<FileResult>(
      queryKey,
      fileResultFromResponse({
        ...decodedAsText,
        content,
        mtimeMs: entry.mtimeMs,
        path: entry.path,
        size: entry.size,
        version: entry.version,
      }),
    )
  }
}

function ownedFileSyncPorts(queryClient: QueryClient): FileSyncPorts {
  const ports = () => createFileSyncPorts(clientForQueryClient(queryClient))
  return {
    applyBatchEdit: (request, signal) => ports().applyBatchEdit!(request, signal),
    assertWritable: () => assertEnvironmentWritable(originForQueryClient(queryClient)),
    inspectPath: (path, signal) => ports().inspectPath!(path, signal),
    readFileContent: (path, signal) => ports().readFileContent(path, signal),
    recreateFileContent: (path, content, identity) =>
      ports().recreateFileContent(path, content, identity),
    writeFileContent: (path, content, options) => ports().writeFileContent(path, content, options),
  }
}

function createWriteId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `editor:${crypto.randomUUID()}`
  }

  return `editor:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
