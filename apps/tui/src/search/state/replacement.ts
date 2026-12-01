import type { Client } from '@workspace/client-core/transport/client'
import { readFilePreview } from '@workspace/client-core/files/read'
import {
  applyOrderedSearchReplaceEdits,
  createStringLineReader,
  groupContentMatchesByPath,
  isSkippableSearchReplaceReadError,
  planCapturedSearchReplacements,
} from '@workspace/client-core/files/search-replace'
import { commitWorkspaceEdits } from '@workspace/client-core/files/write'
import { toWorkspaceRelative } from '@workspace/client-core/files/path'
import {
  hasLoneCarriageReturn,
  type BatchEditOperation,
  type BatchEditResult,
  type WorkspaceSearchMatch,
  type WorkspaceSearchQuery,
} from '@workspace/contracts'
import { createTuiError } from '@/host/utils/structured-errors'

const replacementPlanBrand = Symbol('ReplacementPlan')
export type ReplacementPlan = {
  readonly [replacementPlanBrand]: true
  readonly changedCount: number
  readonly count: number
  readonly operations: readonly BatchEditOperation[]
  readonly skippedCount: number
  readonly unchangedCount: number
}
type ReplacementOwner = {
  readonly client: Client
  readonly rootPath: string
  readonly signal: AbortSignal
  submission?: Promise<BatchEditResult>
}
const owners = new WeakMap<ReplacementPlan, ReplacementOwner>()

export async function prepareReplacement({
  client,
  query,
  matches,
  replacement,
  signal,
}: {
  client: Client
  query: WorkspaceSearchQuery
  matches: readonly WorkspaceSearchMatch[]
  replacement: string
  signal: AbortSignal
}): Promise<ReplacementPlan> {
  const capturedQuery = structuredClone(query)
  const capturedMatches = structuredClone(matches)
  const owner: ReplacementOwner = { client, rootPath: capturedQuery.path, signal }
  const operations: BatchEditOperation[] = []
  let changedCount = 0
  let skippedCount = 0
  let unchangedCount = 0

  for (const [path, pathMatches] of groupContentMatchesByPath(capturedMatches)) {
    const relativePath = toWorkspaceRelative(capturedQuery.path, path)
    if (relativePath === null) {
      throw createTuiError(
        'Replacement file is outside the selected workspace.',
        'Refresh search results before preparing the replacement.',
      )
    }

    const planned = await planFileReplacement({
      client,
      matches: pathMatches,
      path,
      query: capturedQuery,
      replacement,
      signal,
    })
    changedCount += planned.changedCount
    skippedCount += planned.skippedCount
    unchangedCount += planned.unchangedCount
    if (!planned.write) continue

    operations.push(
      Object.freeze({
        kind: 'write',
        index: operations.length,
        path: relativePath,
        text: planned.write.text,
        expected: Object.freeze({
          kind: 'snapshot',
          mtimeMs: planned.write.mtimeMs,
          version: planned.write.version,
        }),
      }),
    )
  }

  signal.throwIfAborted()
  const plan = Object.freeze({
    [replacementPlanBrand]: true,
    changedCount,
    count: changedCount,
    operations: Object.freeze(operations),
    skippedCount,
    unchangedCount,
  } satisfies ReplacementPlan)
  owners.set(plan, owner)
  return plan
}

export function applyReplacement(plan: ReplacementPlan): Promise<BatchEditResult> {
  const owner = owners.get(plan)
  if (!owner) throw createTuiError('Replacement plan is invalid.', 'Prepare the replacement again.')
  if (plan.operations.length === 0) {
    owner.submission ??= Promise.resolve({
      applied: [],
      entries: [],
      status: 'applied',
      writeId: '',
    })
    return owner.submission
  }
  owner.submission ??= commitWorkspaceEdits({ ...owner, operations: plan.operations })
  return owner.submission
}

async function planFileReplacement({
  client,
  matches,
  path,
  query,
  replacement,
  signal,
}: {
  client: Client
  matches: readonly WorkspaceSearchMatch[]
  path: string
  query: WorkspaceSearchQuery
  replacement: string
  signal: AbortSignal
}): Promise<{
  readonly changedCount: number
  readonly skippedCount: number
  readonly unchangedCount: number
  readonly write: {
    readonly mtimeMs: number
    readonly text: string
    readonly version: string
  } | null
}> {
  if (!hasDiskProvenance(matches)) {
    return skipUnavailableFileMatches(matches, path, query, replacement)
  }

  let file: Awaited<ReturnType<typeof readFilePreview>>
  try {
    file = await readFilePreview({ acceptTextOnly: true, client, path, signal })
  } catch (error) {
    if (!signal.aborted && isSkippableSearchReplaceReadError(error)) {
      return skipUnavailableFileMatches(matches, path, query, replacement)
    }
    throw error
  }
  const eligible =
    !file.seemsBinary &&
    !file.lossy &&
    file.encoding === 'utf8' &&
    !hasLoneCarriageReturn(file.content)
  const plan = planCapturedSearchReplacements({
    matches,
    query,
    replacement,
    source: {
      path,
      provenance: eligible ? { diskVersion: file.version } : {},
      readLine: eligible ? createStringLineReader(file.content) : () => null,
    },
  })
  if (plan.edits.length === 0) {
    return {
      changedCount: plan.changedCount,
      skippedCount: plan.skippedCount,
      unchangedCount: plan.unchangedCount,
      write: null,
    }
  }

  const nextText = applyOrderedSearchReplaceEdits(file.content, plan.edits)
  if (nextText === file.content) {
    return {
      changedCount: 0,
      skippedCount: plan.skippedCount,
      unchangedCount: plan.unchangedCount + plan.changedCount,
      write: null,
    }
  }

  return {
    changedCount: plan.changedCount,
    skippedCount: plan.skippedCount,
    unchangedCount: plan.unchangedCount,
    write: { mtimeMs: file.mtimeMs, text: nextText, version: file.version },
  }
}

function skipUnavailableFileMatches(
  matches: readonly WorkspaceSearchMatch[],
  path: string,
  query: WorkspaceSearchQuery,
  replacement: string,
) {
  const emptyPlan = planCapturedSearchReplacements({
    matches,
    query,
    replacement,
    source: { path, provenance: {}, readLine: () => null },
  })
  return {
    changedCount: emptyPlan.changedCount,
    skippedCount: emptyPlan.skippedCount,
    unchangedCount: emptyPlan.unchangedCount,
    write: null,
  }
}

function hasDiskProvenance(matches: readonly WorkspaceSearchMatch[]) {
  return matches.some((match) => match.provenance?.kind === 'disk')
}
