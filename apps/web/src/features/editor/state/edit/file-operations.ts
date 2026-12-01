import type { BatchEditResult, BatchEditResultEntry } from '@workspace/contracts'
import { createClientError } from '@workspace/client-core/errors'

import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type {
  BatchPersistenceOperation,
  WorkspaceEditPersistencePort,
} from '@/features/editor/state/edit/workspace-edit-types'
import type {
  DocumentMove,
  FileOperationDocuments,
  FileOperationLeg,
  WorkspaceEditRoot,
} from '@/lib/workspace-edits/utils/types'
import {
  workspaceEditRelativePath,
  workspaceEditRequestPath,
} from '@/lib/workspace-edits/utils/paths'
import { resolveCacheEntries } from '@/features/editor/state/edit/workspace-edit-local'

export type FileOperationPorts = {
  readonly claimAppliedEvents: (
    writeId: string,
    result: BatchEditResult,
    renames: readonly DocumentMove[],
  ) => void
  readonly documents: FileOperationDocuments
  readonly fileSync: WorkspaceEditPersistencePort
  readonly root: WorkspaceEditRoot
  readonly trackInFlightWrite: (writeId: string) => () => void
}

export type FileOperationUndoGroup = {
  readonly affectedPaths: readonly FilesystemPath[]
  readonly forwardOps: readonly BatchPersistenceOperation[]
  readonly inverseOps: readonly BatchPersistenceOperation[]
  readonly label: string
  readonly legs: readonly FileOperationLeg[]
  readonly operationId: string
  readonly root: WorkspaceEditRoot
}

type LocalEffects = {
  readonly moves: readonly DocumentMove[]
  readonly restored: readonly FilesystemPath[]
  readonly vanished: readonly FilesystemPath[]
}

const NEVER_ABORTED = new AbortController().signal

async function sendFileBatchEdit(
  ports: FileOperationPorts,
  operations: readonly BatchPersistenceOperation[],
  reconcilePaths: readonly FilesystemPath[],
): Promise<{
  readonly finishInFlight: () => void
  readonly result: BatchEditResult
  readonly writeId: string
}> {
  const writeId = crypto.randomUUID()
  const finishInFlight = ports.trackInFlightWrite(writeId)
  try {
    const result = await ports.fileSync.applyBatchEdit(
      {
        operations,
        workspace: workspaceEditRequestPath(ports.root),
        writeId,
      },
      NEVER_ABORTED,
    )
    return { finishInFlight, result, writeId }
  } catch (error) {
    finishInFlight()
    void ports.fileSync.reconcileWorkspacePaths(ports.root.path, reconcilePaths)
    throw error
  }
}

export async function commitFileOperation(
  ports: FileOperationPorts,
  label: string,
  legs: readonly FileOperationLeg[],
  operationId: string,
): Promise<{
  readonly result: BatchEditResult
  readonly undoGroup: FileOperationUndoGroup | null
}> {
  const operations = legs.map((leg, index) => persistenceOperation(ports.root, leg, index))
  const { finishInFlight, result, writeId } = await sendFileBatchEdit(
    ports,
    operations,
    fileOperationAffectedPaths(legs),
  )

  try {
    const appliedIndices = new Set(result.applied.map((item) => item.index))
    const appliedLegs = legs.filter((_, index) => appliedIndices.has(index))
    const moves = applyLocalEffects(ports, appliedLegs, 'forward', result)
    ports.claimAppliedEvents(writeId, result, moves)
  } finally {
    finishInFlight()
  }

  if (result.status === 'partial') {
    void ports.fileSync.reconcileWorkspacePaths(ports.root.path, fileOperationAffectedPaths(legs))
    throw partialFileOperationError(label, result)
  }

  const undoGroup = buildFileOperationUndoGroup(
    ports.root,
    label,
    operationId,
    legs,
    operations,
    result,
  )
  return { result, undoGroup }
}

export async function executeFileOperationReversal(
  ports: FileOperationPorts,
  group: FileOperationUndoGroup,
  direction: 'redo' | 'undo',
): Promise<{
  readonly nextGroup: FileOperationUndoGroup | null
  readonly result: BatchEditResult
}> {
  const operations = direction === 'undo' ? group.inverseOps : group.forwardOps
  const { finishInFlight, result, writeId } = await sendFileBatchEdit(
    ports,
    operations,
    group.affectedPaths,
  )

  try {
    const appliedCount = result.applied.length
    const orderedLegs = direction === 'undo' ? group.legs.toReversed() : group.legs
    const appliedLegs = orderedLegs.slice(0, appliedCount)
    const moves = applyLocalEffects(
      ports,
      appliedLegs,
      direction === 'undo' ? 'reverse' : 'forward',
      result,
      true,
    )
    ports.claimAppliedEvents(writeId, result, moves)
  } finally {
    finishInFlight()
  }

  if (result.status === 'partial') {
    void ports.fileSync.reconcileWorkspacePaths(ports.root.path, group.affectedPaths)
    throw partialFileOperationError(
      `${direction === 'undo' ? 'Undo' : 'Redo'} ${group.label}`,
      result,
    )
  }

  const nextGroup = refreshFileUndoGroup(group, direction, result)
  return { nextGroup, result }
}

export function fileOperationAffectedPaths(legs: readonly FileOperationLeg[]): FilesystemPath[] {
  const paths = new Set<FilesystemPath>()
  for (const leg of legs) {
    if (leg.kind === 'rename' || leg.kind === 'copy') {
      paths.add(leg.from)
      paths.add(leg.to)
      continue
    }
    paths.add(leg.path)
  }
  return Array.from(paths)
}

function applyLocalEffects(
  ports: FileOperationPorts,
  legs: readonly FileOperationLeg[],
  direction: 'forward' | 'reverse',
  result: BatchEditResult,
  alreadyOrdered = false,
): readonly DocumentMove[] {
  const effects = localEffects(legs, direction, alreadyOrdered)
  ports.documents.move(effects.moves)
  ports.documents.restore(effects.restored)
  ports.documents.vanish(effects.vanished)
  ports.fileSync.applyBatchResultToCache({
    afterContents: new Map(),
    entries: resolveCacheEntries(ports.root.path, result.entries),
    renames: effects.moves,
    rootPath: ports.root.path,
  })
  return effects.moves
}

function buildFileOperationUndoGroup(
  root: WorkspaceEditRoot,
  label: string,
  operationId: string,
  legs: readonly FileOperationLeg[],
  forwardOps: readonly BatchPersistenceOperation[],
  result: Extract<BatchEditResult, { status: 'applied' }>,
): FileOperationUndoGroup | null {
  if (!legs.every(isReversibleFileLeg)) return null
  const entryByPath = new Map(result.entries.map((entry) => [entry.path, entry]))
  const guardedForwardOps: BatchPersistenceOperation[] = []
  for (const op of forwardOps) {
    const guarded = captureForwardSourceGuard(op, entryByPath)
    if (!guarded) return null
    guardedForwardOps.push(guarded)
  }

  const inverseOps: BatchPersistenceOperation[] = []
  for (const op of guardedForwardOps.toReversed()) {
    const built = inverseFileOp(op, inverseOps.length, entryByPath)
    if (!built) return null
    inverseOps.push(built)
  }

  return {
    affectedPaths: fileOperationAffectedPaths(legs),
    forwardOps: guardedForwardOps,
    inverseOps,
    label,
    legs,
    operationId,
    root,
  }
}

function captureForwardSourceGuard(
  op: BatchPersistenceOperation,
  entryByPath: ReadonlyMap<string, BatchEditResultEntry>,
): BatchPersistenceOperation | null {
  if (op.kind !== 'copy') return op
  const sourceEntry = entryByPath.get(op.oldPath)
  if (!sourceEntry || !sourceEntry.exists || sourceEntry.type !== 'file') return null
  return {
    ...op,
    source: { kind: 'snapshot', mtimeMs: sourceEntry.mtimeMs, version: sourceEntry.version },
  }
}

function refreshFileUndoGroup(
  group: FileOperationUndoGroup,
  direction: 'redo' | 'undo',
  result: Extract<BatchEditResult, { status: 'applied' }>,
): FileOperationUndoGroup | null {
  const entryByPath = new Map(result.entries.map((entry) => [entry.path, entry]))
  if (direction === 'undo') {
    const forwardOps: BatchPersistenceOperation[] = []
    for (const op of group.forwardOps) {
      const next = refreshOpPreconditions(op, entryByPath)
      if (!next) return null
      forwardOps.push(next)
    }
    return { ...group, forwardOps }
  }
  const inverseOps: BatchPersistenceOperation[] = []
  for (const op of group.forwardOps.toReversed()) {
    const built = inverseFileOp(op, inverseOps.length, entryByPath)
    if (!built) return null
    inverseOps.push(built)
  }
  return { ...group, inverseOps }
}

/**
 * Only non-destructive, cleanly guarded operations enter the tree undo stack:
 * rename, create file/folder, and single-file copy. Recursive folder copy and
 * permanent delete are intentionally omitted.
 */
function isReversibleFileLeg(leg: FileOperationLeg): boolean {
  if (leg.kind === 'delete') return false
  if (leg.kind === 'copy') return leg.type === 'file'
  return true
}

function inverseFileOp(
  op: BatchPersistenceOperation,
  index: number,
  entryByPath: ReadonlyMap<string, BatchEditResultEntry>,
): BatchPersistenceOperation | null {
  if (op.kind === 'rename') {
    const entry = entryByPath.get(op.newPath)
    if (!entry || !entry.exists) return null
    const source =
      entry.type === 'file'
        ? ({ kind: 'snapshot', mtimeMs: entry.mtimeMs, version: entry.version } as const)
        : ({ kind: 'present', type: 'directory' } as const)
    return {
      destination: { kind: 'missing' },
      ignoreIfExists: false,
      index,
      kind: 'rename',
      newPath: op.oldPath,
      oldPath: op.newPath,
      overwrite: false,
      source,
    }
  }
  if (op.kind === 'create') {
    if (op.folder) {
      return {
        expected: { empty: true, kind: 'present', type: 'directory' },
        ignoreIfNotExists: false,
        index,
        kind: 'delete',
        path: op.path,
        recursive: false,
      }
    }
    const entry = entryByPath.get(op.path)
    if (!entry || !entry.exists || entry.type !== 'file') return null
    return {
      expected: { kind: 'snapshot', mtimeMs: entry.mtimeMs, version: entry.version },
      ignoreIfNotExists: false,
      index,
      kind: 'delete',
      path: op.path,
      recursive: false,
    }
  }
  if (op.kind === 'copy') {
    const entry = entryByPath.get(op.newPath)
    if (!entry || !entry.exists || entry.type !== 'file') return null
    return {
      expected: { kind: 'snapshot', mtimeMs: entry.mtimeMs, version: entry.version },
      ignoreIfNotExists: false,
      index,
      kind: 'delete',
      path: op.newPath,
      recursive: false,
    }
  }
  return null
}

function refreshOpPreconditions(
  op: BatchPersistenceOperation,
  entryByPath: ReadonlyMap<string, BatchEditResultEntry>,
): BatchPersistenceOperation | null {
  if (op.kind === 'rename') {
    const entry = entryByPath.get(op.oldPath)
    if (!entry || !entry.exists) return null
    const source =
      entry.type === 'file'
        ? ({ kind: 'snapshot', mtimeMs: entry.mtimeMs, version: entry.version } as const)
        : ({ kind: 'present', type: 'directory' } as const)
    return { ...op, destination: { kind: 'missing' }, source }
  }
  if (op.kind === 'create') return { ...op, destination: { kind: 'missing' } }
  if (op.kind === 'copy') {
    const entry = entryByPath.get(op.oldPath)
    const source =
      entry && entry.exists && entry.type === 'file'
        ? ({ kind: 'snapshot', mtimeMs: entry.mtimeMs, version: entry.version } as const)
        : op.source
    return { ...op, destination: { kind: 'missing' }, source }
  }
  return null
}

function persistenceOperation(
  root: WorkspaceEditRoot,
  leg: FileOperationLeg,
  index: number,
): BatchPersistenceOperation {
  if (leg.kind === 'create') {
    return {
      destination: { kind: 'missing' },
      folder: leg.folder,
      ignoreIfExists: false,
      index,
      kind: 'create',
      overwrite: false,
      path: relativePath(root, leg.path),
    }
  }
  if (leg.kind === 'delete') {
    return {
      expected: { kind: 'present', type: leg.type },
      ignoreIfNotExists: false,
      index,
      kind: 'delete',
      path: relativePath(root, leg.path),
      recursive: leg.type === 'directory',
    }
  }
  if (leg.kind === 'copy') {
    return {
      destination: { kind: 'missing' },
      index,
      kind: 'copy',
      newPath: relativePath(root, leg.to),
      oldPath: relativePath(root, leg.from),
      recursive: leg.type === 'directory',
      source: { kind: 'present', type: leg.type },
    }
  }

  return {
    destination: { kind: 'missing' },
    ignoreIfExists: false,
    index,
    kind: 'rename',
    newPath: relativePath(root, leg.to),
    oldPath: relativePath(root, leg.from),
    overwrite: false,
    source: { kind: 'present', type: leg.type },
  }
}

function localEffects(
  legs: readonly FileOperationLeg[],
  direction: 'forward' | 'reverse',
  alreadyOrdered: boolean,
): LocalEffects {
  const ordered = direction === 'reverse' && !alreadyOrdered ? legs.toReversed() : legs
  const moves: DocumentMove[] = []
  const restored: FilesystemPath[] = []
  const vanished: FilesystemPath[] = []
  for (const leg of ordered) {
    if (leg.kind === 'rename') {
      const from = direction === 'forward' ? leg.from : leg.to
      const to = direction === 'forward' ? leg.to : leg.from
      moves.push({ from, to })
      continue
    }
    const target = leg.kind === 'copy' ? leg.to : leg.path
    const appears = (leg.kind === 'delete') === (direction === 'reverse')
    ;(appears ? restored : vanished).push(target)
  }
  return { moves, restored, vanished }
}

function relativePath(root: WorkspaceEditRoot, path: FilesystemPath): FilesystemPath {
  const relative = workspaceEditRelativePath(root.path, path)
  if (relative && relative !== '.') return filesystemPath(relative)
  throw createClientError({
    code: 'outside-workspace',
    fix: 'Refresh the file tree and try again.',
    message: `${path} is not inside the open workspace`,
    status: 400,
    why: 'The target path is outside the active workspace.',
  })
}

function partialFileOperationError(
  label: string,
  result: Extract<BatchEditResult, { status: 'partial' }>,
) {
  return createClientError({
    code: result.failed.code,
    fix: result.failed.fix ?? 'Refresh the file tree to check what changed.',
    internal: {
      appliedCount: result.applied.length,
      failedPath: result.failed.path,
      unattemptedCount: result.unattempted.length,
    },
    message: `${label} stopped at ${result.failed.path}: ${result.failed.message}`,
    status: 409,
    why: `${result.applied.length} item(s) changed before the error; ${result.unattempted.length} were left untouched.`,
  })
}
