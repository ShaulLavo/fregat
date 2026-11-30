import { documentKey } from '@/lib/documents/utils/identity'
import type { HistoryComparisonInput } from '@/lib/comparisons/snapshot-comparison'
import type { SnapshotComparisonScope } from '@/lib/documents/utils/snapshot-comparison'
import { languageIdForFilePath } from '@/lib/files/file-language'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type { EditorTextBuffer, HistoryComparisonSide } from '@singapore-editor/core/document'
import { createTextDiff, type DiffFile } from '@singapore-editor/diff'
import { materializePieceTableFullText } from '@singapore-editor/textbuffer'

// Past this a full-text diff stops being a quick preview; the pane says so instead.
const MAX_HISTORY_COMPARE_LENGTH = 2 * 1024 * 1024

export type HistoryComparisonResult = DiffFile | 'too-large'

// Both snapshots are materialized only for the diff and dropped with it: holding a
// snapshot keeps every piece it references alive, including text deleted since.
export function compareHistoryStates(
  oldSide: HistoryComparisonSide,
  newSide: HistoryComparisonSide,
  path: FilesystemPath,
): HistoryComparisonResult {
  if (
    oldSide.snapshot.length > MAX_HISTORY_COMPARE_LENGTH ||
    newSide.snapshot.length > MAX_HISTORY_COMPARE_LENGTH
  ) {
    return 'too-large'
  }
  const languageId = languageIdForFilePath(path)
  return createTextDiff({
    newFile: { languageId, path, text: materializePieceTableFullText(newSide.snapshot) },
    oldFile: { languageId, path, text: materializePieceTableFullText(oldSide.snapshot) },
  })
}

export function historyComparisonInput(
  buffer: EditorTextBuffer,
  path: FilesystemPath,
  scope: SnapshotComparisonScope,
  old: HistoryComparisonSide,
  next: HistoryComparisonSide,
): HistoryComparisonInput {
  return {
    kind: 'history',
    scope,
    path,
    buffer,
    subject: documentKey({ kind: 'history', file: { path } }),
    old,
    new: next,
    coverage:
      old.snapshot.length > MAX_HISTORY_COMPARE_LENGTH ||
      next.snapshot.length > MAX_HISTORY_COMPARE_LENGTH
        ? 'too-large'
        : 'full',
  }
}
