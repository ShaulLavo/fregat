import { matchNoun } from '@/features/search/utils/match-noun'
import { filesystemPath } from '@/lib/documents/utils/identity'
import type { TextChangeTarget, WorkspaceTextChanges } from '@/lib/workspace-edits/utils/types'
import { workspaceSearchReplacePlan } from '@/features/search/utils/replace'
import type { ApplyWorkspaceEditResult } from '@singapore-editor/lsp/editor'
import {
  groupContentMatchesByPath,
  isSkippableSearchReplaceReadError,
} from '@workspace/client-core/files/search-replace'
import type { WorkspaceSearchMatch, WorkspaceSearchQuery } from '@workspace/contracts'

export type AppliedWorkspaceSearchReplaceResult = {
  readonly changedFiles: number
  readonly replacedMatches: number
  readonly skippedMatches: number
  readonly status: 'applied'
  readonly unchangedMatches: number
}

export type WorkspaceSearchReplaceResult =
  | AppliedWorkspaceSearchReplaceResult
  | Exclude<ApplyWorkspaceEditResult, { readonly status: 'applied' }>

export async function replaceWorkspaceSearchMatches({
  workspaceEdits,
  signal,
  matches,
  query,
  replaceText,
}: {
  workspaceEdits: WorkspaceTextChanges
  signal: AbortSignal
  matches: readonly WorkspaceSearchMatch[]
  query: WorkspaceSearchQuery
  replaceText: string
}): Promise<WorkspaceSearchReplaceResult> {
  let changedFiles = 0
  let replacedMatches = 0
  let skippedMatches = 0
  let unchangedMatches = 0
  const groups = groupContentMatchesByPath(structuredClone(matches))
  const capturedQuery = structuredClone(query)
  const result = await workspaceEdits.applyTextChange({
    source: 'search-replace',
    signal,
    prepare: async (operation) => {
      const targets: TextChangeTarget[] = []
      for (const [path, pathMatches] of groups) {
        const source = await readReplaceTargetSource(operation, filesystemPath(path), signal)
        if (!source) {
          skippedMatches += pathMatches.length
          continue
        }
        const plan = workspaceSearchReplacePlan({
          matches: pathMatches,
          path: source.path,
          provenance: source.provenance,
          query: capturedQuery,
          replaceText,
          text: source.textSnapshot,
        })
        skippedMatches += plan.skippedCount
        unchangedMatches += plan.unchangedCount
        if (plan.edits.length === 0) continue
        changedFiles += 1
        replacedMatches += plan.changedCount
        targets.push({ source, edits: plan.edits })
      }
      return {
        label: replaceLabel(replacedMatches, skippedMatches),
        requireConfirmation: true,
        targets,
      }
    },
  })
  if (result.status !== 'applied') return result
  return { changedFiles, replacedMatches, skippedMatches, status: 'applied', unchangedMatches }
}

export function workspaceSearchReplaceSummary(result: AppliedWorkspaceSearchReplaceResult) {
  const parts = [
    `${result.replacedMatches.toLocaleString()} ${matchNoun(result.replacedMatches)} replaced`,
  ]
  if (result.unchangedMatches > 0) {
    parts.push(`${result.unchangedMatches.toLocaleString()} unchanged`)
  }
  if (result.skippedMatches > 0) {
    parts.push(`${result.skippedMatches.toLocaleString()} skipped`)
  }

  return `${parts.join(', ')}.`
}

async function readReplaceTargetSource(
  operation: Parameters<Parameters<WorkspaceTextChanges['applyTextChange']>[0]['prepare']>[0],
  path: ReturnType<typeof filesystemPath>,
  signal: AbortSignal,
) {
  try {
    return await operation.readText(path)
  } catch (error) {
    if (!signal.aborted && isSkippableSearchReplaceReadError(error)) return null
    throw error
  }
}

function replaceLabel(count: number, skipped: number) {
  const base = `Replace ${count.toLocaleString()} ${matchNoun(count)}`
  if (skipped <= 0) return base

  return `${base} (${skipped.toLocaleString()} skipped)`
}
