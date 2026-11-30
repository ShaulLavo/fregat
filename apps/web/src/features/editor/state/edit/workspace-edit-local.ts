import type { FilesystemPath } from '@/lib/documents/utils/types'
import {
  beginReverseDocumentTransactionSequence,
  commitPreparedDocumentTransactionSequenceSegment,
  completePreparedDocumentTransactionSequence,
  completeReverseDocumentTransactionSequence,
  releaseDocumentTransactionReceipt,
  reverseDocumentTransaction,
  reverseNextDocumentTransactionSequenceSegment,
  rotateDocumentSyncSegment,
  sealDocumentTransactionReceipt,
  type DocumentMutationLease,
  type DocumentTransactionSequenceReverseCursor,
  type EditorTextBuffer,
} from '@singapore-editor/core/document'
import type { WorkspaceEditResult } from '@workspace/contracts'
import type {
  WorkspaceDocumentMutationLeaseSet,
  WorkspaceDocumentPathReservation,
  WorkspaceDocumentProjection,
} from '@/lib/editor-documents/types'
import { fileUriForPath } from '@workspace/contracts'
import type {
  WorkspaceEditLocalPorts,
  ResolvedTextOperation,
  ResolvedResourceOperation,
  PreparedTarget,
  PreparedWorkspaceEdit,
  LocalLeg,
  LocalCommit,
  HeldWorkspaceLocks,
} from '@/features/editor/state/edit/workspace-edit-types'
import { preparedSegment, requiredPath } from '@/features/editor/state/edit/workspace-edit-plan'
import { workspaceProjectionRequest } from '@/features/editor/state/edit/workspace-edit-persistence'
import { workspaceEditError } from '@/features/editor/state/edit/workspace-edit-errors'

export function commitLocalWorkspaceEdit(
  options: WorkspaceEditLocalPorts,
  prepared: PreparedWorkspaceEdit,
  locks: HeldWorkspaceLocks,
  server: WorkspaceEditResult | null,
): LocalCommit {
  const local: LocalCommit = { legs: [], paths: new Map(), projection: null, receipts: new Map() }
  try {
    options.documentStore.getState().runWorkspaceDocumentBatch(() => {
      for (const resolved of prepared.operations) {
        if (resolved.kind === 'text') {
          commitLocalTextLeg(prepared, locks, local, resolved)
          continue
        }
        commitLocalResourceLeg(options, locks, local, resolved)
      }
      completeLocalTextSequences(locks, local, prepared.targets)
      if (server) {
        local.projection = options.fileSync.projectWorkspaceMutation(
          server,
          workspaceProjectionRequest(prepared, server),
        )
      }
    })
    return local
  } catch (error) {
    reverseLocalCommit(options, local, locks)
    throw error
  }
}

function commitLocalTextLeg(
  prepared: PreparedWorkspaceEdit,
  locks: HeldWorkspaceLocks,
  local: LocalCommit,
  resolved: ResolvedTextOperation,
): void {
  const replay = resolved.target.prepared
  const segment = preparedSegment(resolved)
  if (!replay?.sequence || segment?.sequenceSegmentIndex === null || !segment) return
  const target = documentCommitTarget(resolved.target, locks)
  const result = commitPreparedDocumentTransactionSequenceSegment(
    target,
    replay.sequence,
    segment.sequenceSegmentIndex,
    {
      history: prepared.immediate
        ? { kind: 'record' }
        : { groupId: prepared.operationId, kind: 'external-barrier' },
    },
  )
  if (result.status !== 'committed' && result.status !== 'logical-only') {
    throw workspaceEditError('snapshot-drift', 'Prepared Editor transaction became stale')
  }
  if (result.receipt) local.receipts.set(resolved.target, result.receipt)
  local.legs.push({
    kind: 'text',
    sequenceSegmentIndex: segment.sequenceSegmentIndex,
    target: resolved.target,
  })
}

function completeLocalTextSequences(
  locks: HeldWorkspaceLocks,
  local: LocalCommit,
  targets: readonly PreparedTarget[],
): void {
  for (const target of targets) {
    const sequence = target.prepared?.sequence
    if (!sequence) continue
    const completed = completePreparedDocumentTransactionSequence(
      documentCommitTarget(target, locks),
      sequence,
    )
    if (completed.status !== 'completed') {
      throw workspaceEditError('snapshot-drift', 'Editor transaction sequence did not complete')
    }
    if (completed.receipt) local.receipts.set(target, completed.receipt)
  }
}

function commitLocalResourceLeg(
  options: WorkspaceEditLocalPorts,
  locks: HeldWorkspaceLocks,
  local: LocalCommit,
  resolved: ResolvedResourceOperation,
): void {
  if (resolved.ignored || !resolved.target?.liveStamp) return
  const projection = prepareLocalProjection(options.documentStore, locks.reservation, resolved)
  if (!projection) {
    throw workspaceEditError('snapshot-drift', 'Live resource projection became stale')
  }
  if (!options.documentStore.getState().commitWorkspaceDocumentProjection(projection)) {
    throw workspaceEditError('snapshot-drift', 'Live resource projection could not commit')
  }
  local.legs.push({ kind: 'projection', projection, resolved })
  if (resolved.operation.kind !== 'rename' || !resolved.toPath || !resolved.fromPath) return
  local.paths.set(resolved.target, resolved.toPath)
  transitionDocumentUri(options, locks, resolved.target, resolved.fromPath, resolved.toPath)
}

function prepareLocalProjection(
  documentStore: WorkspaceEditLocalPorts['documentStore'],
  reservation: WorkspaceDocumentPathReservation,
  resolved: ResolvedResourceOperation,
): WorkspaceDocumentProjection | null {
  const state = documentStore.getState()
  if (resolved.operation.kind === 'rename') {
    return state.prepareWorkspaceDocumentRename(
      requiredPath(resolved.fromPath),
      requiredPath(resolved.toPath),
      reservation,
    )
  }
  if (resolved.operation.kind === 'delete') {
    return state.prepareWorkspaceDocumentDelete(resolved.path, reservation)
  }
  return null
}

export function documentCommitTarget(target: PreparedTarget, locks: HeldWorkspaceLocks) {
  const mutationLease = mutationLeaseForBuffer(locks.leases, target.buffer)
  return {
    buffer: target.buffer,
    ...(mutationLease ? { mutationLease } : {}),
    sourceView: null,
  }
}

function mutationLeaseForBuffer(
  leases: WorkspaceDocumentMutationLeaseSet | null,
  buffer: EditorTextBuffer,
): DocumentMutationLease | null {
  return leases?.entries.find((entry) => entry.buffer === buffer)?.lease ?? null
}

function transitionDocumentUri(
  options: WorkspaceEditLocalPorts,
  locks: HeldWorkspaceLocks,
  target: PreparedTarget,
  fromPath: FilesystemPath,
  toPath: FilesystemPath,
): void {
  const lease = mutationLeaseForBuffer(locks.leases, target.buffer)
  if (!lease) {
    throw workspaceEditError(
      'snapshot-drift',
      'Live document URI transition lost its mutation lease',
    )
  }
  const expectedPoint = target.buffer.getDocumentSyncPoint()
  const rotated = rotateDocumentSyncSegment(target.buffer, expectedPoint, lease)
  if (rotated.status !== 'rotated') {
    throw workspaceEditError('snapshot-drift', 'Live document URI transition became stale')
  }
  options.documentSyncController?.transitionDocumentUri({
    fromUri: fileUriForPath(fromPath),
    syncPoint: rotated.syncPoint,
    previousSyncPoint: expectedPoint,
    toUri: fileUriForPath(toPath),
  })
}

export function tryTransitionDocumentUri(
  options: WorkspaceEditLocalPorts,
  locks: HeldWorkspaceLocks,
  target: PreparedTarget,
  fromPath: FilesystemPath,
  toPath: FilesystemPath,
): boolean {
  try {
    transitionDocumentUri(options, locks, target, fromPath, toPath)
    return true
  } catch {
    return false
  }
}

export function reverseLocalCommit(
  options: WorkspaceEditLocalPorts,
  local: LocalCommit,
  locks: HeldWorkspaceLocks,
): boolean {
  let restored = true
  if (local.projection && !options.fileSync.rollbackWorkspaceMutationProjection(local.projection)) {
    restored = false
  }
  options.documentStore.getState().runWorkspaceDocumentBatch(() => {
    const cursors = beginLocalReverseCursors(local, locks)
    for (const leg of local.legs.reverse()) {
      const reversed = reverseLocalLeg(options, locks, local, cursors, leg)
      if (!reversed) restored = false
    }
    if (!completeLocalReverseCursors(local, locks, cursors)) restored = false
  })
  return restored
}

function beginLocalReverseCursors(
  local: LocalCommit,
  locks: HeldWorkspaceLocks,
): Map<PreparedTarget, DocumentTransactionSequenceReverseCursor> {
  const cursors = new Map<PreparedTarget, DocumentTransactionSequenceReverseCursor>()
  for (const [target, receipt] of local.receipts) {
    if (receipt.segmentCount <= 1) continue
    const started = beginReverseDocumentTransactionSequence(
      documentCommitTarget(target, locks),
      receipt,
    )
    if (started.status === 'started') cursors.set(target, started.cursor)
  }
  return cursors
}

function reverseLocalLeg(
  options: WorkspaceEditLocalPorts,
  locks: HeldWorkspaceLocks,
  local: LocalCommit,
  cursors: Map<PreparedTarget, DocumentTransactionSequenceReverseCursor>,
  leg: LocalLeg,
): boolean {
  if (leg.kind === 'projection') return rollbackLocalProjection(options, locks, local, leg)
  const receipt = local.receipts.get(leg.target)
  if (!receipt) return true
  const target = documentCommitTarget(leg.target, locks)
  if (receipt.segmentCount === 1) {
    const reversed = reverseDocumentTransaction(target, receipt)
    if (reversed.status !== 'reversed') return false
    local.receipts.set(leg.target, reversed.receipt)
    return true
  }
  const cursor = cursors.get(leg.target)
  if (!cursor) return false
  const reversed = reverseNextDocumentTransactionSequenceSegment(
    target,
    cursor,
    leg.sequenceSegmentIndex,
  )
  if (reversed.status !== 'reversed') return false
  cursors.set(leg.target, reversed.cursor)
  return true
}

function rollbackLocalProjection(
  options: WorkspaceEditLocalPorts,
  locks: HeldWorkspaceLocks,
  local: LocalCommit,
  leg: Extract<LocalLeg, { readonly kind: 'projection' }>,
): boolean {
  const rolledBack = options.documentStore
    .getState()
    .rollbackWorkspaceDocumentProjection(leg.projection)
  if (!rolledBack) return false
  const target = leg.resolved.target
  if (target && leg.resolved.operation.kind === 'rename' && leg.resolved.fromPath) {
    const to = requiredPath(leg.resolved.toPath)
    if (!tryTransitionDocumentUri(options, locks, target, to, leg.resolved.fromPath)) return false
    local.paths.set(target, leg.resolved.fromPath)
  }
  return true
}

function completeLocalReverseCursors(
  local: LocalCommit,
  locks: HeldWorkspaceLocks,
  cursors: ReadonlyMap<PreparedTarget, DocumentTransactionSequenceReverseCursor>,
): boolean {
  let completedAll = true
  for (const [target, cursor] of cursors) {
    const completed = completeReverseDocumentTransactionSequence(
      documentCommitTarget(target, locks),
      cursor,
    )
    if (completed.status !== 'completed') {
      completedAll = false
      continue
    }
    local.receipts.set(target, completed.receipt)
  }
  return completedAll
}

export function sealLocalReceipts(local: LocalCommit, locks: HeldWorkspaceLocks): void {
  for (const [target, receipt] of local.receipts) {
    if (receipt.history.kind !== 'external-barrier') continue
    const sealed = sealDocumentTransactionReceipt(documentCommitTarget(target, locks), receipt)
    local.receipts.set(target, sealed.receipt)
  }
}

export function releaseLocalReceipts(local: LocalCommit): void {
  for (const [target, receipt] of local.receipts) {
    releaseDocumentTransactionReceipt({ buffer: target.buffer, sourceView: null }, receipt)
  }
  local.receipts.clear()
}
