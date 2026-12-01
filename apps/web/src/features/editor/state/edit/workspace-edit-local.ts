import { fileDocumentKey, filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { createSelectionSet, type PieceTableAnchor } from '@singapore-editor/core/document'
import type { BatchEditResult, BatchEditResultEntry } from '@workspace/contracts'
import type {
  AppliedLocalRename,
  AppliedLocalTextEdit,
  PreparedTarget,
  PreparedWorkspaceEdit,
  ResolvedOperation,
  ResolvedResourceOperation,
  ResolvedTextOperation,
  WorkspaceEditLocalPorts,
} from '@/features/editor/state/edit/workspace-edit-types'
import { preparedSegment, requiredPath } from '@/features/editor/state/edit/workspace-edit-plan'
import { workspaceDocumentPath } from '@/lib/workspace-edits/utils/paths'

export type LocalApplicationResult = {
  readonly appliedPaths: readonly FilesystemPath[]
  readonly localEdits: readonly AppliedLocalTextEdit[]
  readonly localRenames: readonly AppliedLocalRename[]
  readonly staleLocalFailure: {
    readonly code: string
    readonly message: string
    readonly path: FilesystemPath
    readonly unattemptedCount: number
  } | null
}

export function applyLocalWorkspaceEdit(
  options: WorkspaceEditLocalPorts,
  prepared: PreparedWorkspaceEdit,
  serverResult: BatchEditResult | null,
): LocalApplicationResult {
  const appliedDiskIndices = new Set(serverResult?.applied.map((item) => item.index) ?? [])
  const diskSucceeded = serverResult === null || serverResult.status === 'applied'
  const localEdits: AppliedLocalTextEdit[] = []
  const localRenames: AppliedLocalRename[] = []
  const appliedPaths = new Set<FilesystemPath>()
  const currentTargetPath = new Map<PreparedTarget, FilesystemPath>()
  let staleLocalFailure: LocalApplicationResult['staleLocalFailure'] = null

  if (serverResult) {
    for (const item of serverResult.applied) {
      if (item.ignored) continue
      const docPath = workspaceDocumentPath(prepared.root.path, item.path)
      if (docPath) appliedPaths.add(docPath)
    }
    applyBatchCacheUpdate(options, prepared, serverResult)
  }

  options.documentStore.getState().runWorkspaceDocumentBatch(() => {
    const breakRuns = !prepared.immediate
    const liveTargets = new Map<
      PreparedTarget,
      { expectedRevision: number; expectedSnapshot: unknown }
    >()
    for (const target of prepared.targets) {
      if (!target.liveStamp) continue
      currentTargetPath.set(target, target.initialPath)
      liveTargets.set(target, {
        expectedRevision: target.liveStamp.bufferRevision,
        expectedSnapshot: target.liveStamp.snapshot,
      })
    }

    for (let position = 0; position < prepared.operations.length; position += 1) {
      const resolved = prepared.operations[position]!
      if (resolved.kind === 'resource') {
        if (resolved.ignored) continue
        if (serverResult && !appliedDiskIndices.has(resolved.index)) continue
        applyLocalResourceOp(options, resolved, currentTargetPath, localRenames, appliedPaths)
        continue
      }

      if (!diskSucceeded) continue
      if (!resolved.target.liveStamp) continue
      if (staleLocalFailure) continue
      const failure = applyLocalTextOp(
        options.documentStore.getState(),
        resolved,
        liveTargets,
        currentTargetPath,
        breakRuns,
        localEdits,
        appliedPaths,
      )
      if (failure) {
        const remaining = countRemainingLocalTextOps(prepared.operations, position + 1)
        staleLocalFailure = { ...failure, unattemptedCount: remaining }
      }
    }
    for (const edit of localEdits) {
      edit.afterPath = resolvePathAcrossRenames(edit.beforePath, localRenames)
    }
  })

  return {
    appliedPaths: Array.from(appliedPaths),
    localEdits,
    localRenames,
    staleLocalFailure,
  }
}

function applyLocalTextOp(
  store: Pick<
    ReturnType<WorkspaceEditLocalPorts['documentStore']['getState']>,
    'getLiveEditorDocument'
  >,
  resolved: ResolvedTextOperation,
  liveTargets: Map<PreparedTarget, { expectedRevision: number; expectedSnapshot: unknown }>,
  currentTargetPath: ReadonlyMap<PreparedTarget, FilesystemPath>,
  breakRuns: boolean,
  localEdits: AppliedLocalTextEdit[],
  appliedPaths: Set<FilesystemPath>,
): { readonly code: string; readonly message: string; readonly path: FilesystemPath } | null {
  const segment = preparedSegment(resolved)
  if (!segment?.forwardEdit || !segment.inverseEdit) return null
  const guard = liveTargets.get(resolved.target)
  if (!guard) return null

  const buffer = resolved.target.buffer
  const path = currentTargetPath.get(resolved.target) ?? resolved.path
  const live = store.getLiveEditorDocument(fileDocumentKey(path))
  if (
    !live ||
    live.buffer !== buffer ||
    buffer.getRevision() !== guard.expectedRevision ||
    buffer.getSnapshot() !== guard.expectedSnapshot
  ) {
    return {
      code: 'snapshot-drift',
      message: `${path} changed in the editor while the edit was running`,
      path,
    }
  }

  const revisionBefore = buffer.getRevision()
  const snapshotBefore = buffer.getSnapshot()
  if (breakRuns) buffer.breakTypingRun()
  const selections = createSelectionSet<PieceTableAnchor>([])
  buffer.applyEdits(selections, [segment.forwardEdit], { history: 'record', origin: 'local' })
  if (breakRuns) buffer.breakTypingRun()
  const revisionAfter = buffer.getRevision()
  const snapshotAfter = buffer.getSnapshot()

  liveTargets.set(resolved.target, {
    expectedRevision: revisionAfter,
    expectedSnapshot: snapshotAfter,
  })
  localEdits.push({
    afterPath: path,
    beforePath: resolved.target.initialPath,
    buffer,
    forwardEdit: segment.forwardEdit,
    inverseEdit: segment.inverseEdit,
    path,
    revisionAfter,
    revisionBefore,
    snapshotAfter,
    snapshotBefore,
  })
  appliedPaths.add(path)
  return null
}

function applyLocalResourceOp(
  options: WorkspaceEditLocalPorts,
  resolved: ResolvedResourceOperation,
  currentTargetPath: Map<PreparedTarget, FilesystemPath>,
  localRenames: AppliedLocalRename[],
  appliedPaths: Set<FilesystemPath>,
): void {
  const store = options.documentStore.getState()
  if (resolved.operation.kind === 'rename') {
    const from = requiredPath(resolved.fromPath)
    const to = requiredPath(resolved.toPath)
    if (options.renameDocumentPath) {
      options.renameDocumentPath(from, to)
    } else {
      store.renameLiveEditorDocumentPath(from, to)
    }
    remapTrackedPaths(currentTargetPath, from, to)
    if (resolved.target) currentTargetPath.set(resolved.target, to)
    const hasLiveDocument = Boolean(resolved.target?.liveStamp)
    localRenames.push({
      buffer: hasLiveDocument ? resolved.target?.buffer : undefined,
      from,
      hasLiveDocument,
      to,
    })
    appliedPaths.add(to)
    return
  }
  if (!resolved.target?.liveStamp) return
  if (resolved.operation.kind === 'delete') {
    const live = store.getLiveEditorDocument(fileDocumentKey(resolved.path))
    if (live && !live.buffer.isDirty()) {
      store.deleteLiveEditorDocument(live.key)
    }
    appliedPaths.add(resolved.path)
  }
}

function remapTrackedPaths(
  currentTargetPath: Map<PreparedTarget, FilesystemPath>,
  from: FilesystemPath,
  to: FilesystemPath,
): void {
  for (const [target, current] of currentTargetPath) {
    const next = remapRenamedPath(current, from, to)
    if (next !== current) currentTargetPath.set(target, next)
  }
}

function resolvePathAcrossRenames(
  initialPath: FilesystemPath,
  renames: readonly AppliedLocalRename[],
): FilesystemPath {
  let current = initialPath
  for (const rename of renames) {
    current = remapRenamedPath(current, rename.from, rename.to)
  }
  return current
}

function remapRenamedPath(
  candidate: FilesystemPath,
  from: FilesystemPath,
  to: FilesystemPath,
): FilesystemPath {
  if (candidate === from) return to
  const prefix = `${from}/`
  if (!candidate.startsWith(prefix)) return candidate
  return filesystemPath(`${to}${candidate.slice(from.length)}`)
}

function countRemainingLocalTextOps(
  operations: readonly ResolvedOperation[],
  fromIndex: number,
): number {
  let count = 0
  for (let i = fromIndex; i < operations.length; i += 1) {
    const op = operations[i]!
    if (op.kind === 'text' && op.target.liveStamp) count += 1
  }
  return count
}

function applyBatchCacheUpdate(
  options: WorkspaceEditLocalPorts,
  prepared: PreparedWorkspaceEdit,
  serverResult: BatchEditResult,
): void {
  const appliedIndices = new Set(serverResult.applied.map((item) => item.index))
  const entries = resolveCacheEntries(prepared.root.path, serverResult.entries)
  const renames: { readonly from: string; readonly to: string }[] = []
  for (const resolved of prepared.operations) {
    if (resolved.kind !== 'resource' || resolved.ignored) continue
    if (resolved.operation.kind !== 'rename') continue
    if (!appliedIndices.has(resolved.index)) continue
    renames.push({
      from: requiredPath(resolved.fromPath),
      to: requiredPath(resolved.toPath),
    })
  }
  options.fileSync.applyBatchResultToCache({
    afterContents: prepared.projectionAfterContents,
    entries,
    renames,
    rootPath: prepared.root.path,
  })
}

export function resolveCacheEntries(
  rootPath: FilesystemPath,
  entries: readonly BatchEditResultEntry[],
): readonly BatchEditResultEntry[] {
  return entries.flatMap((entry) => {
    const fullPath = workspaceDocumentPath(rootPath, entry.path)
    if (!fullPath) return []
    return [{ ...entry, path: filesystemPath(fullPath) }]
  })
}
