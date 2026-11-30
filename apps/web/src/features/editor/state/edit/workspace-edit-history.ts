import { fileDocumentKey } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import {
  beginReverseDocumentTransactionSequence,
  completeReverseDocumentTransactionSequence,
  reverseDocumentTransaction,
  reverseNextDocumentTransactionSequenceSegment,
  type DocumentTransactionReceipt,
  type DocumentTransactionSequenceReverseCursor,
  type EditorTextBuffer,
} from '@singapore-editor/core/document'
import type {
  EditorDocumentStore,
  EditorDocumentStoreApi,
} from '@/features/editor/state/document/document-state'
import type { WorkspaceDocumentTargetStamp } from '@/lib/editor-documents/types'
import type {
  WorkspaceEditLocalPorts,
  PreparedTarget,
  LocalLeg,
  WorkspaceEditGroup,
  HeldWorkspaceLocks,
} from '@/features/editor/state/edit/workspace-edit-types'
import { requiredPath } from '@/features/editor/state/edit/workspace-edit-plan'
import {
  documentCommitTarget,
  tryTransitionDocumentUri,
} from '@/features/editor/state/edit/workspace-edit-local'
import { workspaceEditError } from '@/features/editor/state/edit/workspace-edit-errors'

export function groupHoldsBarrier(group: WorkspaceEditGroup, buffer: EditorTextBuffer): boolean {
  for (const [target, receipt] of group.receipts) {
    if (target.buffer !== buffer) continue
    if (receipt.history.kind === 'external-barrier') return true
  }
  return false
}

export function groupLiveTargetStamps(
  state: ReturnType<EditorDocumentStoreApi['getState']>,
  group: WorkspaceEditGroup,
): WorkspaceDocumentTargetStamp[] {
  const stamps: WorkspaceDocumentTargetStamp[] = []
  const targets = new Set(group.receipts.keys())
  for (const leg of group.legs) {
    if (leg.kind !== 'projection' || !leg.resolved.target) continue
    targets.add(leg.resolved.target)
  }
  for (const target of targets) {
    if (!target.liveStamp) continue
    const stamp = state.prepareWorkspaceDocumentTarget(
      fileDocumentKey(group.paths.get(target) ?? target.initialPath),
    )
    if (!stamp || stamp.buffer !== target.buffer) {
      throw workspaceEditError('workspace-edit-stale', 'Workspace history document moved')
    }
    const receipt = group.receipts.get(target)
    if (!receipt) {
      stamps.push(stamp)
      continue
    }
    if (
      receipt.snapshotAfter !== target.buffer.getSnapshot() ||
      receipt.revisionAfter !== target.buffer.getRevision()
    ) {
      throw workspaceEditError('workspace-edit-stale', 'Workspace history text changed')
    }
    stamps.push(stamp)
  }
  return stamps
}

export function reverseGroupLocal(
  options: WorkspaceEditLocalPorts,
  group: WorkspaceEditGroup,
  locks: HeldWorkspaceLocks,
  direction: 'redo' | 'undo',
): Map<PreparedTarget, DocumentTransactionReceipt> | null {
  const receipts = new Map(group.receipts)
  let succeeded = true
  options.documentStore.getState().runWorkspaceDocumentBatch(() => {
    const cursors = beginGroupReverseCursors(group, locks)
    const legs = direction === 'undo' ? group.legs.toReversed() : group.legs
    for (const leg of legs) {
      if (!reverseGroupLeg(options, group, locks, receipts, cursors, leg, direction)) {
        succeeded = false
        break
      }
    }
    if (succeeded && !completeGroupReverseCursors(locks, receipts, cursors)) succeeded = false
  })
  return succeeded ? receipts : null
}

function beginGroupReverseCursors(
  group: WorkspaceEditGroup,
  locks: HeldWorkspaceLocks,
): Map<PreparedTarget, DocumentTransactionSequenceReverseCursor> {
  const cursors = new Map<PreparedTarget, DocumentTransactionSequenceReverseCursor>()
  for (const [target, receipt] of group.receipts) {
    if (receipt.segmentCount <= 1) continue
    const started = beginReverseDocumentTransactionSequence(
      documentCommitTarget(target, locks),
      receipt,
    )
    if (started.status !== 'started') {
      throw workspaceEditError('workspace-edit-stale', 'Workspace history receipt is stale')
    }
    cursors.set(target, started.cursor)
  }
  return cursors
}

function reverseGroupLeg(
  options: WorkspaceEditLocalPorts,
  group: WorkspaceEditGroup,
  locks: HeldWorkspaceLocks,
  receipts: Map<PreparedTarget, DocumentTransactionReceipt>,
  cursors: Map<PreparedTarget, DocumentTransactionSequenceReverseCursor>,
  leg: LocalLeg,
  direction: 'redo' | 'undo',
): boolean {
  if (leg.kind === 'projection') {
    return reverseGroupProjection(options, group, locks, leg, direction)
  }
  const receipt = group.receipts.get(leg.target)
  if (!receipt) return true
  const target = documentCommitTarget(leg.target, locks)
  if (receipt.segmentCount === 1) {
    const reversed = reverseDocumentTransaction(target, receipt)
    if (reversed.status !== 'reversed') return false
    receipts.set(leg.target, reversed.receipt)
    return true
  }
  const cursor = cursors.get(leg.target)
  if (!cursor) return false
  const segmentIndex = groupReceiptSegmentIndex(receipt, leg.sequenceSegmentIndex, direction)
  const reversed = reverseNextDocumentTransactionSequenceSegment(target, cursor, segmentIndex)
  if (reversed.status !== 'reversed') return false
  cursors.set(leg.target, reversed.cursor)
  return true
}

function groupReceiptSegmentIndex(
  receipt: DocumentTransactionReceipt,
  originalIndex: number,
  direction: 'redo' | 'undo',
): number {
  if (direction === 'undo') return originalIndex
  return receipt.segmentCount - 1 - originalIndex
}

function reverseGroupProjection(
  options: WorkspaceEditLocalPorts,
  group: WorkspaceEditGroup,
  locks: HeldWorkspaceLocks,
  leg: Extract<LocalLeg, { readonly kind: 'projection' }>,
  direction: 'redo' | 'undo',
): boolean {
  if (leg.resolved.operation.kind === 'rename') {
    return reverseGroupRenameProjection(options, group, locks, leg, direction)
  }
  if (leg.resolved.operation.kind !== 'delete') return true
  if (direction === 'undo') {
    const projection = { ...leg.projection, reservation: locks.reservation }
    return options.documentStore.getState().rollbackWorkspaceDocumentProjection(projection)
  }
  const projection = options.documentStore
    .getState()
    .prepareWorkspaceDocumentDelete(leg.resolved.path, locks.reservation)
  if (!projection) return false
  if (!options.documentStore.getState().commitWorkspaceDocumentProjection(projection)) return false
  leg.projection = projection
  return true
}

function reverseGroupRenameProjection(
  options: WorkspaceEditLocalPorts,
  group: WorkspaceEditGroup,
  locks: HeldWorkspaceLocks,
  leg: Extract<LocalLeg, { readonly kind: 'projection' }>,
  direction: 'redo' | 'undo',
): boolean {
  const originalFrom = requiredPath(leg.resolved.fromPath)
  const originalTo = requiredPath(leg.resolved.toPath)
  const from = direction === 'undo' ? originalTo : originalFrom
  const to = direction === 'undo' ? originalFrom : originalTo
  const projection = options.documentStore
    .getState()
    .prepareWorkspaceDocumentRename(from, to, locks.reservation)
  if (!projection) return false
  if (!options.documentStore.getState().commitWorkspaceDocumentProjection(projection)) return false
  if (leg.resolved.target) {
    if (!tryTransitionDocumentUri(options, locks, leg.resolved.target, from, to)) return false
    group.paths.set(leg.resolved.target, to)
  }
  leg.projection = projection
  return true
}

function completeGroupReverseCursors(
  locks: HeldWorkspaceLocks,
  receipts: Map<PreparedTarget, DocumentTransactionReceipt>,
  cursors: ReadonlyMap<PreparedTarget, DocumentTransactionSequenceReverseCursor>,
): boolean {
  for (const [target, cursor] of cursors) {
    const completed = completeReverseDocumentTransactionSequence(
      documentCommitTarget(target, locks),
      cursor,
    )
    if (completed.status !== 'completed') return false
    receipts.set(target, completed.receipt)
  }
  return true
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
    )
      continue
    paths.add(document.target.resource.path)
  }
  return Array.from(paths)
}
