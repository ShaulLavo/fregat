import {
  isFileEntry,
  workspaceSearchPreview,
  type WorkspaceSearchDiskProvenance,
} from '@workspace/contracts'
import { readCaptureTextFile, type CaptureTextFileResult } from '../read'
import type { WorkspacePaths } from '../path'
import type { FsEntryStats } from '../stat'
import {
  safeEntryStats,
  searchMatchMode,
  shouldSearchContent,
  type FindContext,
  type FindMatch,
  type FindOptions,
} from './shared'

const BOUNDED_QUANTIFIER = /^\{(\d{1,2})(?:,(\d{0,2}))?\}/u
const MAX_REGEX_REPETITION_PRODUCT = 100
const SAFE_OUTSIDE_ESCAPES = new Set([
  'w',
  'd',
  't',
  '.',
  '\\',
  '/',
  '-',
  '+',
  '*',
  '?',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '^',
  '$',
  '|',
])
const SAFE_CLASS_ESCAPES = new Set(['w', 'd', 't', '\\', '-', ']', '[', '^', '/'])
const MAX_CAPTURE_CONCURRENCY = 8

export type CaptureBudget = {
  committedFiles: number
  committedMatches: number
  readonly maxFiles: number
  readonly maxMatches: number
  pendingReservations: number
  remainingFiles: number
  remainingMatches: number
  readonly waiters: Set<() => void>
}

export function isEligibleCaptureQuery(options: FindOptions): boolean {
  if (!shouldSearchContent(options)) return false

  const mode = searchMatchMode(options)
  if (mode === 'literal') return options.query.length > 0
  if (mode !== 'regex') return false

  return compilesInJsRegex(options.query, options.caseSensitive === true)
}

export function canUseRgCapturePrefilter(options: FindOptions): boolean {
  if (!isEligibleCaptureQuery(options)) return false

  const mode = searchMatchMode(options)
  if (mode === 'literal') return canUseRgLiteralPrefilter(options)

  return isPrintableAscii(options.query) && isConservativeRgRegex(options.query)
}

export async function captureFileMatches({
  budget,
  context,
  entry,
  maxMatches,
  paths,
  relativePath,
  signal,
}: {
  budget?: CaptureBudget
  context: FindContext
  entry?: FsEntryStats | null
  maxMatches: number
  paths: WorkspacePaths
  relativePath: string
  signal?: AbortSignal
}): Promise<FindMatch[]> {
  if (signal?.aborted || maxMatches <= 0) return []
  if (!isEligibleCaptureQuery(context.options)) return []
  if (!(await waitForUnreservedBudget(maxMatches, budget, signal))) return []

  const captured = await readCaptureTextFile(paths, relativePath, context.options.maxContentBytes)
  if (!captured) return []

  const spans = await reserveCapturedSpans(captured.content, context, maxMatches, budget, signal)
  if (spans.length === 0) return []

  try {
    const entryKind = await captureEntryKind(paths, context, relativePath, entry)
    if (!entryKind) {
      refundCaptureBudget(budget, spans.length)
      return []
    }

    commitCaptureBudget(budget, spans.length)
    const provenance: WorkspaceSearchDiskProvenance = {
      kind: 'disk',
      version: captured.version,
    }
    return spans.map((span) =>
      buildCapturedMatch(captured, entryKind, relativePath, span, provenance),
    )
  } catch (error) {
    refundCaptureBudget(budget, spans.length)
    throw error
  }
}

async function reserveCapturedSpans(
  content: string,
  context: FindContext,
  maxMatches: number,
  budget: CaptureBudget | undefined,
  signal: AbortSignal | undefined,
): Promise<readonly CapturedSpan[]> {
  while (!signal?.aborted) {
    if (!(await waitForUnreservedBudget(maxMatches, budget, signal))) return []
    if (!hasUnreservedCapacity(maxMatches, budget)) continue

    const remaining = availableMatchBudget(maxMatches, budget)
    const spans = collectCapturedSpans(content, context, remaining)
    if (spans.length === 0) return []

    reserveCaptureBudget(budget, spans.length)
    return spans
  }
  return []
}

function availableMatchBudget(maxMatches: number, budget?: CaptureBudget) {
  return budget ? Math.min(maxMatches, budget.remainingMatches) : maxMatches
}

function hasFileBudget(budget?: CaptureBudget) {
  return !budget || budget.remainingFiles > 0
}

function budgetCommittedExhausted(budget?: CaptureBudget) {
  return (
    budget !== undefined &&
    (budget.committedMatches >= budget.maxMatches || budget.committedFiles >= budget.maxFiles)
  )
}

function hasUnreservedCapacity(maxMatches: number, budget?: CaptureBudget) {
  return availableMatchBudget(maxMatches, budget) > 0 && hasFileBudget(budget)
}

async function waitForUnreservedBudget(
  maxMatches: number,
  budget: CaptureBudget | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  while (!signal?.aborted) {
    if (budgetCommittedExhausted(budget)) return false
    if (hasUnreservedCapacity(maxMatches, budget)) return true
    if (!budget || budget.pendingReservations <= 0) return false
    await waitForBudgetChange(budget, signal)
  }
  return false
}

function waitForBudgetChange(budget: CaptureBudget, signal: AbortSignal | undefined) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      budget.waiters.delete(finish)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    budget.waiters.add(finish)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

function notifyBudgetChange(budget: CaptureBudget) {
  const waiters = Array.from(budget.waiters)
  budget.waiters.clear()
  for (const wake of waiters) wake()
}

function reserveCaptureBudget(budget: CaptureBudget | undefined, matchCount: number) {
  if (!budget) return
  budget.remainingMatches -= matchCount
  budget.remainingFiles -= 1
  budget.pendingReservations += 1
}

function commitCaptureBudget(budget: CaptureBudget | undefined, matchCount: number) {
  if (!budget) return
  budget.committedMatches += matchCount
  budget.committedFiles += 1
  budget.pendingReservations -= 1
  notifyBudgetChange(budget)
}

function refundCaptureBudget(budget: CaptureBudget | undefined, matchCount: number) {
  if (!budget) return
  budget.remainingMatches += matchCount
  budget.remainingFiles += 1
  budget.pendingReservations -= 1
  notifyBudgetChange(budget)
}

export async function* captureCandidateFiles({
  candidates,
  context,
  paths,
  signal,
}: {
  candidates: (producerSignal: AbortSignal) => AsyncIterable<string>
  context: FindContext
  paths: WorkspacePaths
  signal?: AbortSignal
}): AsyncGenerator<FindMatch> {
  if (!isEligibleCaptureQuery(context.options)) return
  if (signal?.aborted) return

  const producerController = new AbortController()
  const detach = linkAbortSignal(signal, producerController)
  const runner = createCapturePool(
    candidates(producerController.signal),
    context,
    paths,
    producerController,
    signal,
  )

  try {
    yield* drainCapturePool(runner, signal)
  } finally {
    producerController.abort()
    detach()
    await runner.settled
  }
}

type CapturedSpan = {
  readonly endColumnIndex: number
  readonly line: string
  readonly lineNumber: number
  readonly startColumnIndex: number
}

type CaptureEntryKind = {
  readonly targetType?: FindMatch['targetType']
  readonly type: FindMatch['type']
}

type CapturePool = {
  readonly budget: CaptureBudget
  bufferedCount: number
  error: unknown
  fileCount: number
  inFlight: number
  readonly maxFiles: number
  readonly maxMatches: number
  producerDone: boolean
  readonly ready: FindMatch[][]
  settled: Promise<void>
  wait: () => Promise<void>
  wake: () => void
}

function createCapturePool(
  candidates: AsyncIterable<string>,
  context: FindContext,
  paths: WorkspacePaths,
  producerController: AbortController,
  callerSignal: AbortSignal | undefined,
): CapturePool {
  let resolveWake: (() => void) | null = null
  const maxFiles =
    context.options.fileLimit === undefined ? Infinity : context.options.fileLimit + 1
  const maxMatches = context.options.limit + 1
  const pool: CapturePool = {
    budget: {
      committedFiles: 0,
      committedMatches: 0,
      maxFiles,
      maxMatches,
      pendingReservations: 0,
      remainingFiles: maxFiles,
      remainingMatches: maxMatches,
      waiters: new Set(),
    },
    bufferedCount: 0,
    error: null,
    fileCount: 0,
    inFlight: 0,
    maxFiles,
    maxMatches,
    producerDone: false,
    ready: [],
    settled: Promise.resolve(),
    wait: () =>
      new Promise<void>((resolve) => {
        resolveWake = resolve
      }),
    wake: () => {
      const current = resolveWake
      resolveWake = null
      current?.()
    },
  }
  pool.settled = driveCapturePool(
    pool,
    candidates,
    context,
    paths,
    producerController,
    callerSignal,
  )
  return pool
}

async function driveCapturePool(
  pool: CapturePool,
  candidates: AsyncIterable<string>,
  context: FindContext,
  paths: WorkspacePaths,
  producerController: AbortController,
  callerSignal: AbortSignal | undefined,
): Promise<void> {
  const tasks = new Set<Promise<void>>()
  const concurrency = Math.max(1, Math.min(MAX_CAPTURE_CONCURRENCY, pool.maxMatches))
  try {
    for await (const relativePath of candidates) {
      if (producerController.signal.aborted || committedBudgetExhausted(pool)) break
      while (shouldPauseCandidateIntake(pool, concurrency, tasks, producerController.signal)) {
        await Promise.race(tasks)
      }
      if (producerController.signal.aborted || committedBudgetExhausted(pool)) break
      launchCaptureWorker(
        pool,
        tasks,
        paths,
        context,
        relativePath,
        producerController,
        callerSignal,
      )
    }
  } catch (error) {
    if (!producerController.signal.aborted && !callerSignal?.aborted) pool.error = error
  } finally {
    await Promise.allSettled(tasks)
    pool.producerDone = true
    pool.wake()
  }
}

function shouldPauseCandidateIntake(
  pool: CapturePool,
  concurrency: number,
  tasks: ReadonlySet<Promise<void>>,
  signal: AbortSignal,
) {
  if (signal.aborted || committedBudgetExhausted(pool) || tasks.size === 0) return false
  if (pool.inFlight >= concurrency) return true
  return !hasUnreservedCapacity(pool.maxMatches, pool.budget)
}

function launchCaptureWorker(
  pool: CapturePool,
  tasks: Set<Promise<void>>,
  paths: WorkspacePaths,
  context: FindContext,
  relativePath: string,
  producerController: AbortController,
  callerSignal: AbortSignal | undefined,
) {
  if (committedBudgetExhausted(pool)) return

  pool.inFlight += 1
  const task = captureFileMatches({
    budget: pool.budget,
    context,
    maxMatches: pool.maxMatches,
    paths,
    relativePath,
    signal: producerController.signal,
  })
    .then((matches) => {
      admitCapturedBatch(pool, matches, producerController, callerSignal)
    })
    .catch((error) => {
      if (!callerSignal?.aborted) {
        pool.error = error
        producerController.abort()
      }
    })
    .finally(() => {
      pool.inFlight -= 1
      tasks.delete(task)
      pool.wake()
    })
  tasks.add(task)
}

function admitCapturedBatch(
  pool: CapturePool,
  matches: FindMatch[],
  producerController: AbortController,
  callerSignal: AbortSignal | undefined,
) {
  if (matches.length === 0 || callerSignal?.aborted) return

  const remaining = pool.maxMatches - pool.bufferedCount
  if (remaining <= 0) {
    producerController.abort()
    return
  }

  const batch = matches.length > remaining ? matches.slice(0, remaining) : matches
  pool.ready.push(batch)
  pool.bufferedCount += batch.length
  pool.fileCount += 1
  if (committedBudgetExhausted(pool)) producerController.abort()
}

function committedBudgetExhausted(pool: CapturePool) {
  return (
    budgetCommittedExhausted(pool.budget) ||
    pool.bufferedCount >= pool.maxMatches ||
    pool.fileCount >= pool.maxFiles
  )
}

async function* drainCapturePool(
  pool: CapturePool,
  callerSignal: AbortSignal | undefined,
): AsyncGenerator<FindMatch> {
  while (true) {
    const batch = pool.ready.shift()
    if (!batch) {
      if (pool.error) throw pool.error
      if (pool.producerDone && pool.inFlight === 0) return
      await pool.wait()
      continue
    }

    for (const match of batch) {
      if (callerSignal?.aborted) return
      yield match
    }
  }
}

function collectCapturedSpans(
  content: string,
  context: FindContext,
  maxMatches: number,
): CapturedSpan[] {
  const spans: CapturedSpan[] = []
  let lineNumber = 1
  // Strip a leading UTF-8 BOM from line 1 coordinates to match ripgrep and editor buffers while
  // keeping the raw-byte file digest intact.
  let start = content.charCodeAt(0) === 0xfeff ? 1 : 0

  while (spans.length < maxMatches) {
    const newline = content.indexOf('\n', start)
    const rawEnd = newline === -1 ? content.length : newline
    const end = rawEnd > start && content.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd
    const line = content.slice(start, end)
    appendLineSpans(spans, line, lineNumber, context, maxMatches - spans.length)
    if (newline === -1) break
    start = newline + 1
    lineNumber += 1
  }

  return spans
}

function appendLineSpans(
  spans: CapturedSpan[],
  line: string,
  lineNumber: number,
  context: FindContext,
  remaining: number,
) {
  if (remaining <= 0) return

  for (const match of context.matcher.lineMatches(line, remaining)) {
    if (match.end <= match.start) continue
    spans.push({
      endColumnIndex: match.end,
      line,
      lineNumber,
      startColumnIndex: match.start,
    })
  }
}

async function captureEntryKind(
  paths: WorkspacePaths,
  context: FindContext,
  relativePath: string,
  entry?: FsEntryStats | null,
): Promise<CaptureEntryKind | null> {
  const stats =
    entry ??
    (await safeEntryStats(
      paths.resolve(relativePath).absolutePath,
      context.measurement,
      relativePath,
      context.statCache,
    ))
  if (!stats || !isFileEntry(stats)) return null

  return { targetType: stats.targetType, type: stats.type }
}

function buildCapturedMatch(
  captured: CaptureTextFileResult,
  entryKind: CaptureEntryKind,
  relativePath: string,
  span: CapturedSpan,
  provenance: WorkspaceSearchDiskProvenance,
): FindMatch {
  const preview = workspaceSearchPreview(span.line, span.startColumnIndex, span.endColumnIndex)
  return {
    birthtimeMs: captured.birthtimeMs,
    column: span.startColumnIndex + 1,
    endColumn: span.endColumnIndex + 1,
    kind: 'content',
    line: span.lineNumber,
    mtimeMs: captured.mtimeMs,
    path: relativePath,
    preview: preview.text,
    previewStartColumn: preview.startColumn,
    provenance,
    size: captured.size,
    source: 'disk',
    targetType: entryKind.targetType,
    type: entryKind.type,
  }
}

function canUseRgLiteralPrefilter(options: FindOptions): boolean {
  if (options.caseSensitive) return true
  if (!isAsciiOnly(options.query)) return false

  // JS toLocaleLowerCase() expands U+0130 (İ) to "i\u0307", which matches an ASCII needle ending
  // in "i" while rg -i does not.
  return !/i$/iu.test(options.query)
}

function compilesInJsRegex(pattern: string, caseSensitive: boolean): boolean {
  try {
    new RegExp(pattern, caseSensitive ? 'gu' : 'giu')
    return true
  } catch {
    return false
  }
}

function isAsciiOnly(text: string): boolean {
  if (text.length === 0) return false
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) return false
  }
  return true
}

function isPrintableAscii(text: string): boolean {
  if (text.length === 0) return false
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

function isConservativeRgRegex(pattern: string): boolean {
  let inClass = false
  let repetitionProduct = 1
  for (let index = 0; index < pattern.length; index += 1) {
    const step = inspectRgRegexToken(pattern, index, inClass, repetitionProduct)
    if (!step.ok) return false
    inClass = step.inClass
    repetitionProduct = step.repetitionProduct
    index = step.nextIndex
  }
  return !inClass
}

function inspectRgRegexToken(
  pattern: string,
  index: number,
  inClass: boolean,
  repetitionProduct: number,
): {
  readonly inClass: boolean
  readonly nextIndex: number
  readonly ok: boolean
  readonly repetitionProduct: number
} {
  const character = pattern[index]!
  if (inClass) return { ...inspectClassToken(pattern, index, character), repetitionProduct }
  if (character === '\\') {
    return { ...inspectEscape(pattern, index, SAFE_OUTSIDE_ESCAPES, false), repetitionProduct }
  }
  if (character === '[') {
    const next = pattern[index + 1]
    // Empty `[]` is valid in JS but invalid in Rust regex; `[^...]` can diverge on Unicode/newlines.
    if (next === '^' || next === ']' || next === undefined) {
      return { inClass: true, nextIndex: index, ok: false, repetitionProduct }
    }
    return { inClass: true, nextIndex: index, ok: true, repetitionProduct }
  }
  if (character === '(' && pattern[index + 1] === '?') {
    return { ...inspectGroupPrefix(pattern, index), repetitionProduct }
  }
  if (character === '{') return inspectQuantifier(pattern, index, repetitionProduct)
  return { inClass: false, nextIndex: index, ok: true, repetitionProduct }
}

function inspectClassToken(pattern: string, index: number, character: string) {
  if (character === '\\') return inspectEscape(pattern, index, SAFE_CLASS_ESCAPES, true)
  // Reject nested classes and Rust character-class set operators (`&&`, `--`, `~~`).
  if (character === '[' || character === '&' || character === '~') {
    return { inClass: true, nextIndex: index, ok: false }
  }
  if (character === '-' && pattern[index + 1] === '-') {
    return { inClass: true, nextIndex: index, ok: false }
  }
  if (character === ']') return { inClass: false, nextIndex: index, ok: true }
  return { inClass: true, nextIndex: index, ok: true }
}

function inspectEscape(
  pattern: string,
  index: number,
  allowed: ReadonlySet<string>,
  inClass: boolean,
) {
  const escaped = pattern[index + 1]
  if (!escaped || !allowed.has(escaped)) return { inClass, nextIndex: index, ok: false }
  return { inClass, nextIndex: index + 1, ok: true }
}

function inspectGroupPrefix(pattern: string, index: number) {
  if (pattern[index + 2] === ':') return { inClass: false, nextIndex: index + 2, ok: true }
  return { inClass: false, nextIndex: index, ok: false }
}

function inspectQuantifier(pattern: string, index: number, repetitionProduct: number) {
  const match = BOUNDED_QUANTIFIER.exec(pattern.slice(index))
  if (!match) return { inClass: false, nextIndex: index, ok: false, repetitionProduct }
  const minCount = Number(match[1])
  const maxCount = match[2] ? Number(match[2]) : minCount
  const nextProduct = repetitionProduct * Math.max(1, minCount, maxCount)
  if (nextProduct > MAX_REGEX_REPETITION_PRODUCT) {
    return { inClass: false, nextIndex: index, ok: false, repetitionProduct: nextProduct }
  }
  return {
    inClass: false,
    nextIndex: index + match[0].length - 1,
    ok: true,
    repetitionProduct: nextProduct,
  }
}

function linkAbortSignal(parent: AbortSignal | undefined, child: AbortController) {
  if (!parent) return () => {}
  if (parent.aborted) {
    child.abort(parent.reason)
    return () => {}
  }
  const onAbort = () => child.abort(parent.reason)
  parent.addEventListener('abort', onAbort, { once: true })
  return () => parent.removeEventListener('abort', onAbort)
}
