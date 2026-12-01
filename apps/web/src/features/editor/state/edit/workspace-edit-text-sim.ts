import {
  applyBatchToPieceTable,
  diffPieceTableSnapshots,
  offsetToPoint,
  pieceTableSnapshotsHaveSameText,
  pointToOffset,
  readPieceTableTextRange,
  type PieceTableSnapshot,
  type TextEdit,
} from '@singapore-editor/core/document'
import type {
  WorkspaceEditOperation,
  WorkspaceTextDocumentProvenance,
} from '@singapore-editor/lsp-plugin/workspace-edit'
import type {
  PreparedTarget,
  PreparedTextReplay,
  SimulatedTextSegment,
} from '@/features/editor/state/edit/workspace-edit-types'
import { workspaceEditError } from '@/features/editor/state/edit/workspace-edit-errors'

type TextOperation = Extract<WorkspaceEditOperation, { readonly kind: 'text-document' }>
type LspTextEdit = TextOperation['edits'][number]

export type TextSimulationSegmentInput = {
  readonly operations: readonly {
    readonly operation: TextOperation
    readonly operationIndex: number
  }[]
  readonly segmentIndex: number
  readonly uri: string
}

type SimulationState = {
  snapshot: PieceTableSnapshot
  sourcePoint: PreparedTarget['initialSyncPoint'] | null
  uri: string | null
  version: number | null
  versionUri: string | null
}

type IndexedTextEdit = {
  readonly annotationId?: string
  readonly editIndex: number
  readonly from: number
  readonly text: string
  readonly to: number
}

export function simulateWorkspaceTextTarget(
  target: PreparedTarget,
  segments: readonly TextSimulationSegmentInput[],
  provenance: readonly WorkspaceTextDocumentProvenance[],
): PreparedTextReplay {
  assertTargetCurrent(target)
  const initialUri = segments[0]?.uri ?? null
  const initialProv = initialUri
    ? exactProvenance(provenance, initialUri, target.initialSyncPoint)
    : null
  const initialVersion = validVersion(initialProv) ? initialProv.version : null
  const state: SimulationState = {
    snapshot: target.initialSnapshot.snapshot,
    sourcePoint: target.initialSyncPoint,
    uri: initialUri,
    version: initialVersion,
    versionUri: initialVersion === null ? null : initialUri,
  }

  const simulated: SimulatedTextSegment[] = []
  for (const segment of segments) {
    simulated.push(simulateSegment(provenance, state, segment))
  }
  return Object.freeze({ segments: Object.freeze(simulated) })
}

function assertTargetCurrent(target: PreparedTarget): void {
  const expectedRevision = target.liveStamp?.bufferRevision ?? target.buffer.getRevision()
  if (target.buffer.getRevision() !== expectedRevision) {
    throw workspaceEditError('snapshot-drift', 'Target buffer revision changed during preparation')
  }
  if (target.buffer.getSnapshot() !== target.initialSnapshot.snapshot) {
    throw workspaceEditError('snapshot-drift', 'Target buffer snapshot changed during preparation')
  }
  const point = target.buffer.getDocumentSyncPoint()
  const captured = target.initialSyncPoint
  if (
    point.segment !== captured.segment ||
    point.revision !== captured.revision ||
    point.textVersion !== captured.textVersion
  ) {
    throw workspaceEditError('snapshot-drift', 'Target sync point changed during preparation')
  }
}

function simulateSegment(
  provenance: readonly WorkspaceTextDocumentProvenance[],
  state: SimulationState,
  segment: TextSimulationSegmentInput,
): SimulatedTextSegment {
  enterSegmentUri(provenance, state, segment.uri)
  const snapshotBefore = state.snapshot
  const sourcePointBefore = state.sourcePoint
  const simulatedVersionBefore = state.version
  const steps: { readonly operationIndex: number }[] = []
  let logicalRevisionCount = 0

  for (const entry of segment.operations) {
    if (entry.operation.uri !== segment.uri) {
      throw workspaceEditError(
        'invalid-workspace-edit',
        `Text operation URI does not match its segment (operation ${entry.operationIndex})`,
      )
    }
    validateOperationVersion(provenance, state, entry.operation, entry.operationIndex)
    const edits = convertLspTextEdits(state.snapshot, entry.operation.edits, entry.operationIndex)
    const candidate = applyBatchToPieceTable(state.snapshot, edits)
    const effective = !pieceTableSnapshotsHaveSameText(state.snapshot, candidate)
    if (effective) {
      state.snapshot = candidate
      state.sourcePoint = null
      logicalRevisionCount += 1
      advanceSimulatedVersion(state, entry.operationIndex)
    }
    steps.push(Object.freeze({ operationIndex: entry.operationIndex }))
  }

  if (pieceTableSnapshotsHaveSameText(snapshotBefore, state.snapshot)) {
    state.snapshot = snapshotBefore
    state.sourcePoint = sourcePointBefore
    return Object.freeze({
      forwardEdit: null,
      inverseEdit: null,
      logicalRevisionCount: 0,
      segmentIndex: segment.segmentIndex,
      simulatedVersionAfter: state.version,
      simulatedVersionBefore,
      snapshotAfter: snapshotBefore,
      snapshotBefore,
      steps: Object.freeze(steps),
      uri: segment.uri,
    })
  }

  const forwardEdit = diffPieceTableSnapshots(snapshotBefore, state.snapshot)
  const inverseEdit = diffPieceTableSnapshots(state.snapshot, snapshotBefore)
  return Object.freeze({
    forwardEdit,
    inverseEdit,
    logicalRevisionCount,
    segmentIndex: segment.segmentIndex,
    simulatedVersionAfter: state.version,
    simulatedVersionBefore,
    snapshotAfter: state.snapshot,
    snapshotBefore,
    steps: Object.freeze(steps),
    uri: segment.uri,
  })
}

function enterSegmentUri(
  provenance: readonly WorkspaceTextDocumentProvenance[],
  state: SimulationState,
  uri: string,
): void {
  if (state.uri === uri) return
  state.uri = uri
  state.versionUri = null
  const mapped = exactProvenance(provenance, uri, state.sourcePoint)
  if (!validVersion(mapped)) return
  if (state.version !== null && state.version !== mapped.version) return
  state.version = mapped.version
  state.versionUri = uri
}

function validateOperationVersion(
  provenance: readonly WorkspaceTextDocumentProvenance[],
  state: SimulationState,
  operation: TextOperation,
  operationIndex: number,
): void {
  const declared = operation.version
  if (declared === null) return
  if (!Number.isSafeInteger(declared)) {
    throw workspaceEditError(
      'version-mismatch',
      `Text document version must be a safe integer (operation ${operationIndex})`,
    )
  }
  if (state.versionUri !== operation.uri || state.version === null) {
    const mapped = exactProvenance(provenance, operation.uri, state.sourcePoint)
    if (!validVersion(mapped)) {
      throw workspaceEditError(
        'version-mismatch',
        `No exact lane provenance exists for this text snapshot (operation ${operationIndex})`,
      )
    }
    if (state.version !== null && state.version !== mapped.version) {
      throw workspaceEditError(
        'version-mismatch',
        `URI provenance does not continue the simulated version (operation ${operationIndex})`,
      )
    }
    state.version = mapped.version
    state.versionUri = operation.uri
  }
  if (state.version !== declared) {
    throw workspaceEditError(
      'version-mismatch',
      `Text document version does not match provenance (operation ${operationIndex})`,
    )
  }
}

function advanceSimulatedVersion(state: SimulationState, operationIndex: number): void {
  if (state.version === null) return
  if (!Number.isSafeInteger(state.version + 1)) {
    throw workspaceEditError(
      'version-mismatch',
      `Simulated text document version overflowed (operation ${operationIndex})`,
    )
  }
  state.version += 1
}

function convertLspTextEdits(
  snapshot: PieceTableSnapshot,
  edits: readonly LspTextEdit[],
  operationIndex: number,
): readonly TextEdit[] {
  const converted: IndexedTextEdit[] = []
  for (let editIndex = 0; editIndex < edits.length; editIndex += 1) {
    converted.push(convertSingleEdit(snapshot, edits[editIndex]!, operationIndex, editIndex))
  }
  converted.sort((left, right) => left.from - right.from || left.to - right.to)
  assertNoBatchConflict(converted, operationIndex)
  const effective = converted.filter((edit) => edit.from !== edit.to || edit.text.length > 0)
  return snapSurrogateEdits(snapshot, effective, operationIndex)
}

function convertSingleEdit(
  snapshot: PieceTableSnapshot,
  edit: LspTextEdit,
  operationIndex: number,
  editIndex: number,
): IndexedTextEdit {
  const from = strictPositionOffset(snapshot, edit.range.start)
  if (from === null) {
    throw workspaceEditError(
      'invalid-position',
      `Invalid range start (operation ${operationIndex}, edit ${editIndex})`,
    )
  }
  const to = strictPositionOffset(snapshot, edit.range.end)
  if (to === null) {
    throw workspaceEditError(
      'invalid-position',
      `Invalid range end (operation ${operationIndex}, edit ${editIndex})`,
    )
  }
  if (from > to) {
    throw workspaceEditError(
      'reversed-range',
      `Text edit range is reversed (operation ${operationIndex}, edit ${editIndex})`,
    )
  }
  return {
    annotationId: edit.annotationId,
    editIndex,
    from,
    text: normalizeInsertedText(edit.newText),
    to,
  }
}

function strictPositionOffset(
  snapshot: PieceTableSnapshot,
  position: { readonly character: number; readonly line: number },
): number | null {
  if (!Number.isInteger(position.line) || position.line < 0) return null
  if (!Number.isInteger(position.character) || position.character < 0) return null
  const offset = pointToOffset(snapshot, { column: position.character, row: position.line })
  const roundTrip = offsetToPoint(snapshot, offset)
  if (roundTrip.row !== position.line || roundTrip.column !== position.character) return null
  return offset
}

function assertNoBatchConflict(edits: readonly IndexedTextEdit[], operationIndex: number): void {
  let previous: IndexedTextEdit | null = null
  for (const current of edits) {
    if (previous) {
      const prevInsert = previous.from === previous.to
      const currInsert = current.from === current.to
      if (prevInsert && currInsert && previous.from === current.from) {
        throw workspaceEditError(
          'ambiguous-inserts',
          `Coincident inserts have no defined protocol order (operation ${operationIndex}, edit ${current.editIndex})`,
        )
      }
      if (current.from < previous.to) {
        throw workspaceEditError(
          'overlapping-edits',
          `Text edit ranges overlap (operation ${operationIndex}, edit ${current.editIndex})`,
        )
      }
    }
    if (!previous || current.to > previous.to) previous = current
  }
}

function snapSurrogateEdits(
  snapshot: PieceTableSnapshot,
  edits: readonly IndexedTextEdit[],
  operationIndex: number,
): readonly TextEdit[] {
  const starts = new Map<number, number>()
  const ends = new Map<number, number>()
  for (const edit of edits) {
    if (edit.from === edit.to) continue
    starts.set(edit.from, (starts.get(edit.from) ?? 0) + 1)
    ends.set(edit.to, (ends.get(edit.to) ?? 0) + 1)
  }

  const merged: { annotationId?: string; from: number; text: string; to: number }[] = []
  for (const edit of edits) {
    const snapped = snapSingleEdit(snapshot, edit, starts, ends)
    const previous = merged.at(-1)
    if (!previous || snapped.from >= previous.to) {
      merged.push({
        annotationId: snapped.annotationId,
        from: snapped.from,
        text: snapped.text,
        to: snapped.to,
      })
      continue
    }
    if (previous.annotationId !== snapped.annotationId) {
      throw workspaceEditError(
        'overlapping-edits',
        `Surrogate snapping cannot merge edits with different annotation ids (operation ${operationIndex}, edit ${edit.editIndex})`,
      )
    }
    previous.text += snapped.text
    previous.to = Math.max(previous.to, snapped.to)
  }

  return merged.map(({ from, text, to }) => Object.freeze({ from, text, to }))
}

function snapSingleEdit(
  snapshot: PieceTableSnapshot,
  edit: IndexedTextEdit,
  starts: ReadonlyMap<number, number>,
  ends: ReadonlyMap<number, number>,
): IndexedTextEdit {
  const snapStart =
    splitsSurrogatePair(snapshot, edit.from) &&
    (ends.get(edit.from) ?? 0) === 0 &&
    !isLowSurrogate(edit.text.charCodeAt(0))
  const snapEnd =
    splitsSurrogatePair(snapshot, edit.to) &&
    (starts.get(edit.to) ?? 0) === 0 &&
    !isHighSurrogate(edit.text.charCodeAt(edit.text.length - 1))
  if (!snapStart && !snapEnd) return edit
  const collapsed = edit.from === edit.to
  let from = edit.from
  let to = edit.to
  if (collapsed || snapStart) from -= 1
  if (collapsed) to -= 1
  if (!collapsed && snapEnd) to += 1
  return { ...edit, from, to }
}

function splitsSurrogatePair(snapshot: PieceTableSnapshot, offset: number): boolean {
  if (offset <= 0 || offset >= snapshot.length) return false
  const pair = readPieceTableTextRange(snapshot, offset - 1, offset + 1)
  return isHighSurrogate(pair.charCodeAt(0)) && isLowSurrogate(pair.charCodeAt(1))
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function normalizeInsertedText(text: string): string {
  return /[\r\u2028\u2029]/u.test(text) ? text.replace(/\r\n|[\r\u2028\u2029]/gu, '\n') : text
}

function exactProvenance(
  provenance: readonly WorkspaceTextDocumentProvenance[],
  uri: string,
  point: PreparedTarget['initialSyncPoint'] | null,
): WorkspaceTextDocumentProvenance | null {
  if (!point) return null
  return (
    provenance.find(
      (entry) =>
        entry.uri === uri &&
        entry.sourceRevision === point.revision &&
        entry.sourceSegment === point.segment,
    ) ?? null
  )
}

function validVersion(
  provenance: WorkspaceTextDocumentProvenance | null,
): provenance is WorkspaceTextDocumentProvenance & { readonly version: number } {
  return provenance !== null && Number.isSafeInteger(provenance.version)
}
