import {
  applyOrderedSearchReplaceEdits,
  createStringLineReader,
  planCapturedSearchReplacements,
  previewCapturedSearchReplacement,
  type SearchReplaceMatchOutcome,
  type SearchReplacementPreview,
  type SearchReplaceQuery,
  type SearchReplaceSourceProvenance,
} from '@workspace/client-core/files/search-replace'
import { textSnapshotLineRange } from '@/lib/editor-documents/text-snapshot'
import type { TextEdit, TextSnapshot } from '@singapore-editor/core/document'
import type { WorkspaceSearchMatch, WorkspaceSearchQuery } from '@workspace/contracts'

export type WorkspaceSearchReplacePlan = {
  readonly appliedCount: number
  readonly changedCount: number
  readonly edits: readonly TextEdit[]
  readonly outcomes: readonly SearchReplaceMatchOutcome[]
  readonly skippedCount: number
  readonly unchangedCount: number
}

export type WorkspaceSearchReplacementPreview = SearchReplacementPreview

type SearchReplaceText = string | TextSnapshot

export function workspaceSearchReplacePlan({
  matches,
  path,
  provenance,
  query,
  replaceText,
  text,
}: {
  readonly matches: readonly WorkspaceSearchMatch[]
  readonly path: string
  readonly provenance: SearchReplaceSourceProvenance
  readonly query: WorkspaceSearchQuery
  readonly replaceText: string
  readonly text: SearchReplaceText
}): WorkspaceSearchReplacePlan {
  const readLine =
    typeof text === 'string'
      ? createStringLineReader(text)
      : (lineIndex: number) => textSnapshotLineRange(text, lineIndex)
  const plan = planCapturedSearchReplacements({
    matches,
    query,
    replacement: replaceText,
    source: { path, provenance, readLine },
  })
  return {
    appliedCount: plan.changedCount,
    changedCount: plan.changedCount,
    edits: plan.edits,
    outcomes: plan.outcomes,
    skippedCount: plan.skippedCount,
    unchangedCount: plan.unchangedCount,
  }
}

export function applyWorkspaceSearchReplaceEdits(text: string, edits: readonly TextEdit[]) {
  return applyOrderedSearchReplaceEdits(text, edits)
}

export function workspaceSearchReplacementPreview({
  match,
  query,
  replaceText,
}: {
  readonly match: WorkspaceSearchMatch
  readonly query: SearchReplaceQuery
  readonly replaceText: string
}): WorkspaceSearchReplacementPreview | null {
  return previewCapturedSearchReplacement({ match, query, replaceText })
}
