import { fileDocumentKey, filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import {
  createSelectionSet,
  type EditorTextBuffer,
  type PieceTableAnchor,
} from '@singapore-editor/core/document'
import type { BatchEditResult, BatchEditResultEntry } from '@workspace/contracts'
import type {
  EditorDocumentStore,
  EditorDocumentStoreApi,
} from '@/features/editor/state/document/document-state'
import type {
  AppliedLocalRename,
  AppliedLocalTextEdit,
  BatchPersistenceOperation,
  PreparedWorkspaceEdit,
  WorkspaceEditGroup,
  WorkspaceEditLocalPorts,
} from '@/features/editor/state/edit/workspace-edit-types'
import { workspaceEditError } from '@/features/editor/state/edit/workspace-edit-errors'
import { workspaceDocumentPath } from '@/lib/workspace-edits/utils/paths'

export function buildWorkspaceEditGroup(
  prepared: PreparedWorkspaceEdit,
  serverResult: BatchEditResult | null,
  localEdits: readonly AppliedLocalTextEdit[],
  localRenames: readonly AppliedLocalRename[],
): WorkspaceEditGroup | null {
  if (serverResult && serverResult.status !== 'applied') return null
  if (
    prepared.operations.some(
      (op) => op.kind === 'resource' && !op.ignored && op.overwroteExisting === true,
    )
  ) {
    return null
  }
  const diskInverseOps = serverResult ? buildDiskInverseOperations(prepared, serverResult) : []
  if (diskInverseOps === null) return null

  return {
    affectedPaths: prepared.affectedPaths,
    afterContents: prepared.projectionAfterContents,
    beforeContents: prepared.projectionBeforeContents,
    diskForwardOps: prepared.persistence,
    diskInverseOps,
    label: prepared.request.label,
    localEdits,
    localRenames,
    operationId: prepared.operationId,
    root: prepared.root,
  }
}

export function buildNextRedoGroup(
  group: WorkspaceEditGroup,
  undoServerResult: BatchEditResult | null,
): WorkspaceEditGroup | null {
  if (undoServerResult && undoServerResult.status !== 'applied') return null
  const refreshedForward = undoServerResult
    ? refreshOpsAfterResult(group.diskForwardOps, undoServerResult)
    : group.diskForwardOps
  if (refreshedForward === null) return null
  return { ...group, diskForwardOps: refreshedForward }
}

export function buildNextUndoGroup(
  group: WorkspaceEditGroup,
  redoServerResult: BatchEditResult | null,
): WorkspaceEditGroup | null {
  if (redoServerResult && redoServerResult.status !== 'applied') return null
  const refreshedInverse = redoServerResult
    ? refreshOpsAfterResult(group.diskInverseOps, redoServerResult)
    : group.diskInverseOps
  if (refreshedInverse === null) return null
  return { ...group, diskInverseOps: refreshedInverse }
}

export type LocalReversalResult = {
  readonly staleLocalFailure: {
    readonly code: string
    readonly message: string
    readonly path: FilesystemPath
    readonly unattemptedCount: number
  } | null
}

export function verifyGroupLocalReady(
  state: ReturnType<EditorDocumentStoreApi['getState']>,
  group: WorkspaceEditGroup,
  direction: 'redo' | 'undo',
): void {
  const drift = findLocalReversalDrift(state, group, direction)
  if (drift) throw workspaceEditError('workspace-edit-stale', drift.message)
}

export function applyGroupLocalReversal(
  options: WorkspaceEditLocalPorts,
  group: WorkspaceEditGroup,
  direction: 'redo' | 'undo',
): LocalReversalResult {
  let staleLocalFailure: LocalReversalResult['staleLocalFailure'] = null
  options.documentStore.getState().runWorkspaceDocumentBatch(() => {
    const store = options.documentStore.getState()
    const drift = findLocalReversalDrift(store, group, direction)
    if (drift) {
      staleLocalFailure = drift
      return
    }
    const renames = direction === 'undo' ? group.localRenames.toReversed() : group.localRenames
    for (const rename of renames) {
      const from = direction === 'undo' ? rename.to : rename.from
      const to = direction === 'undo' ? rename.from : rename.to
      if (options.renameDocumentPath) {
        options.renameDocumentPath(from, to)
      } else {
        store.renameLiveEditorDocumentPath(from, to)
      }
    }

    const edits = direction === 'undo' ? group.localEdits.toReversed() : group.localEdits
    for (const edit of edits) {
      edit.buffer.breakTypingRun()
      const patch = direction === 'undo' ? edit.inverseEdit : edit.forwardEdit
      edit.buffer.applyEdits(createSelectionSet<PieceTableAnchor>([]), [patch], {
        history: 'record',
        origin: 'local',
      })
      edit.buffer.breakTypingRun()
      if (direction === 'undo') {
        edit.revisionBefore = edit.buffer.getRevision()
        edit.snapshotBefore = edit.buffer.getSnapshot()
      } else {
        edit.revisionAfter = edit.buffer.getRevision()
        edit.snapshotAfter = edit.buffer.getSnapshot()
      }
    }
  })
  return { staleLocalFailure }
}

function findLocalReversalDrift(
  state: Pick<ReturnType<EditorDocumentStoreApi['getState']>, 'getLiveEditorDocument'>,
  group: WorkspaceEditGroup,
  direction: 'redo' | 'undo',
): LocalReversalResult['staleLocalFailure'] {
  const totalLocal = group.localRenames.length + group.localEdits.length
  const virtualBuffers = new Map<FilesystemPath, EditorTextBuffer | null>()
  const liveBufferAt = (targetPath: FilesystemPath): EditorTextBuffer | null => {
    if (virtualBuffers.has(targetPath)) return virtualBuffers.get(targetPath)!
    return state.getLiveEditorDocument(fileDocumentKey(targetPath))?.buffer ?? null
  }

  for (const edit of group.localEdits) {
    const startPath = direction === 'undo' ? edit.afterPath : edit.beforePath
    if (!virtualBuffers.has(startPath)) {
      virtualBuffers.set(
        startPath,
        state.getLiveEditorDocument(fileDocumentKey(startPath))?.buffer ?? null,
      )
    }
  }

  const renames = direction === 'undo' ? group.localRenames.toReversed() : group.localRenames
  for (const rename of renames) {
    const from = direction === 'undo' ? rename.to : rename.from
    const to = direction === 'undo' ? rename.from : rename.to
    const sourceBuffer = liveBufferAt(from)
    if (
      rename.hasLiveDocument &&
      (!sourceBuffer || (rename.buffer && sourceBuffer !== rename.buffer))
    ) {
      return {
        code: 'snapshot-drift',
        message: 'Workspace history document moved or closed',
        path: from,
        unattemptedCount: totalLocal,
      }
    }
    if (from !== to && liveBufferAt(to) !== null) {
      return {
        code: 'snapshot-drift',
        message: `${to} is open in the editor and cannot be overwritten`,
        path: to,
        unattemptedCount: totalLocal,
      }
    }
    const childConflict = findMovedChildConflict(virtualBuffers, liveBufferAt, from, to)
    if (childConflict) {
      return {
        code: 'snapshot-drift',
        message: `${childConflict} is open in the editor and cannot be overwritten`,
        path: childConflict,
        unattemptedCount: totalLocal,
      }
    }
    applyVirtualRename(virtualBuffers, from, to, sourceBuffer)
  }

  for (const edit of group.localEdits) {
    const expectedPath = direction === 'undo' ? edit.beforePath : edit.afterPath
    const expectedRev = direction === 'undo' ? edit.revisionAfter : edit.revisionBefore
    const expectedSnap = direction === 'undo' ? edit.snapshotAfter : edit.snapshotBefore
    if (
      liveBufferAt(expectedPath) !== edit.buffer ||
      edit.buffer.getRevision() !== expectedRev ||
      edit.buffer.getSnapshot() !== expectedSnap
    ) {
      return {
        code: 'snapshot-drift',
        message: `${expectedPath} changed in the editor while the edit was running`,
        path: expectedPath,
        unattemptedCount: totalLocal,
      }
    }
  }
  return null
}

function findMovedChildConflict(
  virtualBuffers: ReadonlyMap<FilesystemPath, EditorTextBuffer | null>,
  liveBufferAt: (targetPath: FilesystemPath) => EditorTextBuffer | null,
  from: FilesystemPath,
  to: FilesystemPath,
): FilesystemPath | null {
  if (from === to) return null
  const prefix = `${from}/`
  for (const [candidate, buffer] of virtualBuffers) {
    if (!buffer || !candidate.startsWith(prefix)) continue
    const mapped = filesystemPath(`${to}${candidate.slice(from.length)}`)
    if (liveBufferAt(mapped) !== null) return mapped
  }
  return null
}

function applyVirtualRename(
  virtualBuffers: Map<FilesystemPath, EditorTextBuffer | null>,
  from: FilesystemPath,
  to: FilesystemPath,
  sourceBuffer: EditorTextBuffer | null,
): void {
  if (from === to) return
  const prefix = `${from}/`
  const movedChildren: Array<readonly [FilesystemPath, EditorTextBuffer]> = []
  for (const [candidate, buffer] of virtualBuffers) {
    if (!buffer || !candidate.startsWith(prefix)) continue
    movedChildren.push([filesystemPath(`${to}${candidate.slice(from.length)}`), buffer])
    virtualBuffers.set(candidate, null)
  }
  virtualBuffers.set(from, null)
  if (sourceBuffer !== null) virtualBuffers.set(to, sourceBuffer)
  for (const [mapped, buffer] of movedChildren) virtualBuffers.set(mapped, buffer)
}

function buildDiskInverseOperations(
  prepared: PreparedWorkspaceEdit,
  serverResult: Extract<BatchEditResult, { status: 'applied' }>,
): readonly BatchPersistenceOperation[] | null {
  const postEntryByPath = new Map<string, BatchEditResultEntry>()
  for (const entry of serverResult.entries) postEntryByPath.set(entry.path, entry)

  const inverse: BatchPersistenceOperation[] = []
  const createdPaths = new Set(
    prepared.persistence.flatMap((op) => (op.kind === 'create' ? [op.path] : [])),
  )
  const reversed = prepared.persistence.toReversed()
  const priorOpByPath = new Map<string, number>()

  for (const op of reversed) {
    if (op.kind === 'write' && createdPaths.has(op.path)) continue
    const index = inverse.length
    const built = inverseDiskOp(op, index, prepared, postEntryByPath, priorOpByPath)
    if (!built) return null
    inverse.push(built)
    recordPriorPath(built, priorOpByPath)
  }
  return inverse
}

function inverseDiskOp(
  op: BatchPersistenceOperation,
  index: number,
  prepared: PreparedWorkspaceEdit,
  postEntryByPath: ReadonlyMap<string, BatchEditResultEntry>,
  priorOpByPath: ReadonlyMap<string, number>,
): BatchPersistenceOperation | null {
  if (op.kind === 'write') {
    const fullPath = workspaceDocumentPath(prepared.root.path, op.path)
    if (!fullPath) return null
    const beforeText = prepared.projectionBeforeContents.get(fullPath)
    if (beforeText === undefined) return null
    const expected = guardForExistingFile(op.path, postEntryByPath, priorOpByPath)
    if (!expected) return null
    return { expected, index, kind: 'write', path: op.path, text: beforeText }
  }
  if (op.kind === 'create') {
    if (op.destination.kind !== 'missing') return null
    const expected = guardForCreatedPath(
      op.path,
      op.folder ?? false,
      postEntryByPath,
      priorOpByPath,
    )
    if (!expected) return null
    return {
      expected,
      ignoreIfNotExists: false,
      index,
      kind: 'delete',
      path: op.path,
      recursive: false,
    }
  }
  if (op.kind === 'rename') {
    if (op.destination.kind === 'snapshot' || op.destination.kind === 'present') return null
    const source = guardForExistingPath(op.newPath, postEntryByPath, priorOpByPath)
    if (!source) return null
    const priorDest = priorOpByPath.get(op.oldPath)
    return {
      destination:
        priorDest === undefined
          ? { kind: 'missing' }
          : { kind: 'prior', operationIndex: priorDest },
      ignoreIfExists: false,
      index,
      kind: 'rename',
      newPath: op.oldPath,
      oldPath: op.newPath,
      overwrite: false,
      source,
    }
  }
  if (op.kind === 'delete') {
    const fullPath = workspaceDocumentPath(prepared.root.path, op.path)
    if (!fullPath) return null
    const beforeText = prepared.projectionBeforeContents.get(fullPath)
    if (beforeText === undefined) return null
    const priorDest = priorOpByPath.get(op.path)
    return {
      content: beforeText,
      destination:
        priorDest === undefined
          ? { kind: 'missing' }
          : { kind: 'prior', operationIndex: priorDest },
      ignoreIfExists: false,
      index,
      kind: 'create',
      overwrite: false,
      path: op.path,
    }
  }
  return null
}

function refreshOpsAfterResult(
  ops: readonly BatchPersistenceOperation[],
  result: Extract<BatchEditResult, { status: 'applied' }>,
): readonly BatchPersistenceOperation[] | null {
  const postEntryByPath = new Map<string, BatchEditResultEntry>()
  for (const entry of result.entries) postEntryByPath.set(entry.path, entry)
  const priorOpByPath = new Map<string, number>()
  const refreshed: BatchPersistenceOperation[] = []

  for (const op of ops) {
    const next = refreshSingleOp(op, postEntryByPath, priorOpByPath)
    if (!next) return null
    refreshed.push(next)
    recordPriorPath(next, priorOpByPath)
  }
  return refreshed
}

function refreshSingleOp(
  op: BatchPersistenceOperation,
  postEntryByPath: ReadonlyMap<string, BatchEditResultEntry>,
  priorOpByPath: ReadonlyMap<string, number>,
): BatchPersistenceOperation | null {
  if (op.kind === 'write') {
    const expected = guardForExistingFile(op.path, postEntryByPath, priorOpByPath)
    return expected ? { ...op, expected } : null
  }
  if (op.kind === 'create') {
    const prior = priorOpByPath.get(op.path)
    return {
      ...op,
      destination:
        prior === undefined ? { kind: 'missing' } : { kind: 'prior', operationIndex: prior },
    }
  }
  if (op.kind === 'rename') {
    const source = guardForExistingPath(op.oldPath, postEntryByPath, priorOpByPath)
    if (!source) return null
    const priorDest = priorOpByPath.get(op.newPath)
    return {
      ...op,
      destination:
        priorDest === undefined
          ? { kind: 'missing' }
          : { kind: 'prior', operationIndex: priorDest },
      source,
    }
  }
  if (op.kind === 'delete') {
    const expected = guardForExistingPath(op.path, postEntryByPath, priorOpByPath)
    return expected ? { ...op, expected } : null
  }
  return null
}

function guardForExistingFile(
  path: FilesystemPath,
  postEntryByPath: ReadonlyMap<string, BatchEditResultEntry>,
  priorOpByPath: ReadonlyMap<string, number>,
): Extract<BatchPersistenceOperation, { kind: 'write' }>['expected'] | null {
  const prior = priorOpByPath.get(path)
  if (prior !== undefined) return { kind: 'prior', operationIndex: prior }
  const entry = postEntryByPath.get(path)
  if (!entry || !entry.exists || entry.type !== 'file') return null
  return { kind: 'snapshot', mtimeMs: entry.mtimeMs, version: entry.version }
}

function guardForCreatedPath(
  path: FilesystemPath,
  folder: boolean,
  postEntryByPath: ReadonlyMap<string, BatchEditResultEntry>,
  priorOpByPath: ReadonlyMap<string, number>,
) {
  const prior = priorOpByPath.get(path)
  if (prior !== undefined) return { kind: 'prior' as const, operationIndex: prior }
  if (folder) return { empty: true, kind: 'present' as const, type: 'directory' as const }
  const entry = postEntryByPath.get(path)
  if (!entry || !entry.exists || entry.type !== 'file') return null
  return { kind: 'snapshot' as const, mtimeMs: entry.mtimeMs, version: entry.version }
}

function guardForExistingPath(
  path: FilesystemPath,
  postEntryByPath: ReadonlyMap<string, BatchEditResultEntry>,
  priorOpByPath: ReadonlyMap<string, number>,
) {
  const prior = priorOpByPath.get(path)
  if (prior !== undefined) return { kind: 'prior' as const, operationIndex: prior }
  const entry = postEntryByPath.get(path)
  if (!entry || !entry.exists) return null
  if (entry.type === 'file') {
    return { kind: 'snapshot' as const, mtimeMs: entry.mtimeMs, version: entry.version }
  }
  return { kind: 'present' as const, type: 'directory' as const }
}

function recordPriorPath(op: BatchPersistenceOperation, priorOpByPath: Map<string, number>): void {
  if (op.kind === 'rename' || op.kind === 'copy') {
    priorOpByPath.set(op.oldPath, op.index)
    priorOpByPath.set(op.newPath, op.index)
    return
  }
  priorOpByPath.set(op.path, op.index)
}

/** Whether any path equals, contains or lies inside one of `right`: a moved folder touches its files. */
export function pathSetsOverlap(left: readonly string[], right: ReadonlySet<string>): boolean {
  return left.some((value) => {
    if (right.has(value)) return true
    for (const other of right) {
      if (value.startsWith(`${other}/`) || other.startsWith(`${value}/`)) return true
    }
    return false
  })
}

export function changedFileDocumentPaths(
  previous: EditorDocumentStore,
  current: EditorDocumentStore,
): FilesystemPath[] {
  const paths = new Set<FilesystemPath>()
  const documents = Object.values(previous.liveDocumentsByKey).concat(
    Object.values(current.liveDocumentsByKey),
  )
  for (const document of documents) {
    if (document.target.kind !== 'file') continue
    if (
      previous.documentContentRevisions[document.key] ===
      current.documentContentRevisions[document.key]
    ) {
      continue
    }
    paths.add(filesystemPath(document.target.resource.path))
  }
  return Array.from(paths)
}
