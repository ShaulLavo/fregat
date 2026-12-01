import {
  advancePastEmptyMatch,
  createWorkspaceSearchMatcher,
  errorStringField,
  isWholeWordMatch,
  type WorkspaceSearchMatch,
  type WorkspaceSearchMatcher,
  type WorkspaceSearchProvenance,
  type WorkspaceSearchQuery,
} from '@workspace/contracts'
import { rpcErrorPayload } from '../transport/rpc-error'
import { searchErrors } from './search-errors'

const SKIPPABLE_READ_ERROR_CODES = new Set([
  'NOT_FOUND',
  'NOT_A_FILE',
  'FILE_IS_BINARY',
  'FILE_TOO_LARGE',
  'FILE_CHANGED',
  'client.BINARY_TEXT_UNAVAILABLE',
  'unsafe-text-round-trip',
])

export function isSkippableSearchReplaceReadError(error: unknown): boolean {
  const code = errorStringField(error, 'code') ?? errorStringField(rpcErrorPayload(error), 'code')
  return code !== undefined && SKIPPABLE_READ_ERROR_CODES.has(code)
}

export type SearchReplaceLineRange = {
  readonly end: number
  readonly start: number
  readonly text: string
}

export type SearchReplaceLineReader = (lineIndex: number) => SearchReplaceLineRange | null

export type SearchReplaceSourceProvenance = {
  readonly diskVersion?: string
  readonly openBuffer?: {
    readonly documentIncarnation: string
    readonly revision: number
  }
}

export type SearchReplaceSource = {
  readonly path: string
  readonly provenance: SearchReplaceSourceProvenance
  readonly readLine: SearchReplaceLineReader
}

export type SearchReplaceQuery = Pick<
  WorkspaceSearchQuery,
  'caseSensitive' | 'matchMode' | 'query' | 'wholeWord'
>

export type SearchReplaceEdit = {
  readonly from: number
  readonly text: string
  readonly to: number
}

export type SearchReplaceSkipReason =
  | 'duplicate'
  | 'fuzzy-query'
  | 'invalid-query'
  | 'invalid-span'
  | 'missing-provenance'
  | 'non-content'
  | 'overlapping'
  | 'path-mismatch'
  | 'span-mismatch'
  | 'stale-revision'
  | 'zero-width'

export type SearchReplaceMatchOutcome =
  | {
      readonly edit: SearchReplaceEdit
      readonly index: number
      readonly match: WorkspaceSearchMatch
      readonly status: 'changed'
    }
  | {
      readonly index: number
      readonly match: WorkspaceSearchMatch
      readonly status: 'unchanged'
    }
  | {
      readonly index: number
      readonly match: WorkspaceSearchMatch
      readonly reason: SearchReplaceSkipReason
      readonly status: 'skipped'
    }

export type SearchReplaceFilePlan = {
  readonly changedCount: number
  readonly edits: readonly SearchReplaceEdit[]
  readonly outcomes: readonly SearchReplaceMatchOutcome[]
  readonly skippedCount: number
  readonly unchangedCount: number
}

export type SearchReplacementPreview = {
  readonly range: {
    readonly end: number
    readonly start: number
  }
  readonly text: string
}

type PreparedQuery =
  | { readonly ok: false; readonly reason: 'fuzzy-query' | 'invalid-query' }
  | {
      readonly caseSensitive: boolean
      readonly matcher: WorkspaceSearchMatcher
      readonly mode: 'literal'
      readonly ok: true
      readonly query: string
      readonly wholeWord: boolean
    }
  | {
      readonly mode: 'regex'
      readonly ok: true
      readonly regex: RegExp
      readonly wholeWord: boolean
    }

type NormalizedCandidate = {
  readonly endCol: number
  readonly index: number
  readonly lineIndex: number
  readonly match: WorkspaceSearchMatch
  readonly startCol: number
}

type LineEvaluationCache = {
  lineIndex: number
  lineRange: SearchReplaceLineRange | null
  literalSpans: ReadonlySet<string> | null
  regexCaptures: ReadonlyMap<string, RegExpExecArray> | null
}

type PlanState = {
  changedCount: number
  readonly edits: SearchReplaceEdit[]
  readonly outcomes: Array<SearchReplaceMatchOutcome | undefined>
  previousSpan: { readonly from: number; readonly to: number } | null
  skippedCount: number
  unchangedCount: number
}

export function planCapturedSearchReplacements({
  matches,
  query,
  replacement,
  source,
}: {
  readonly matches: readonly WorkspaceSearchMatch[]
  readonly query: SearchReplaceQuery
  readonly replacement: string
  readonly source: SearchReplaceSource
}): SearchReplaceFilePlan {
  const state: PlanState = {
    changedCount: 0,
    edits: [],
    outcomes: Array.from<SearchReplaceMatchOutcome | undefined>({ length: matches.length }),
    previousSpan: null,
    skippedCount: 0,
    unchangedCount: 0,
  }
  const prepared = prepareSearchReplaceQuery(query)
  if (!prepared.ok) {
    skipAllMatches(state, matches, prepared.reason)
    return finalizePlan(state)
  }

  const candidates = collectEligibleCandidates(state, matches, source)
  candidates.sort(compareCandidates)
  evaluateSortedCandidates(state, candidates, source, prepared, replacement)
  return finalizePlan(state)
}

export function groupContentMatchesByPath(
  matches: readonly WorkspaceSearchMatch[],
): Map<string, WorkspaceSearchMatch[]> {
  const groups = new Map<string, WorkspaceSearchMatch[]>()
  for (const match of matches) {
    if (match.kind !== 'content') continue
    const group = groups.get(match.path)
    if (group) {
      group.push(match)
      continue
    }
    groups.set(match.path, [match])
  }
  return groups
}

export function createStringLineReader(text: string): SearchReplaceLineReader {
  // Match ripgrep and editor buffer coordinates by skipping a leading UTF-8 BOM on line 1 while
  // preserving it in the file prefix when edits are applied.
  const bomOffset = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const lineStarts = [bomOffset]
  for (
    let index = text.indexOf('\n', bomOffset);
    index !== -1;
    index = text.indexOf('\n', index + 1)
  ) {
    lineStarts.push(index + 1)
  }
  return (lineIndex: number) => {
    if (!Number.isSafeInteger(lineIndex) || lineIndex < 0 || lineIndex >= lineStarts.length) {
      return null
    }
    const start = lineStarts[lineIndex]!
    const rawEnd = lineIndex + 1 < lineStarts.length ? lineStarts[lineIndex + 1]! - 1 : text.length
    const end = rawEnd > start && text.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd
    return { end, start, text: text.slice(start, end) }
  }
}

export function applyOrderedSearchReplaceEdits(
  text: string,
  edits: readonly SearchReplaceEdit[],
): string {
  if (edits.length === 0) return text

  const parts: string[] = []
  let cursor = 0
  for (const edit of edits) {
    if (edit.from < cursor || edit.to < edit.from || edit.to > text.length) {
      throw searchErrors.INVALID_REPLACE_EDIT_ORDER({
        internal: { cursor, from: edit.from, length: text.length, to: edit.to },
      })
    }
    if (edit.from > cursor) parts.push(text.slice(cursor, edit.from))
    if (edit.text) parts.push(edit.text)
    cursor = edit.to
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts.join('')
}

export function previewCapturedSearchReplacement({
  match,
  query,
  replaceText,
}: {
  readonly match: WorkspaceSearchMatch
  readonly query: SearchReplaceQuery
  readonly replaceText: string
}): SearchReplacementPreview | null {
  if (!replaceText) return null
  if (match.kind !== 'content' || match.preview === undefined) return null

  const prepared = prepareSearchReplaceQuery(query)
  if (!prepared.ok) return null

  const coordinates = normalizeOneBasedSpan(match)
  if (!coordinates.ok) return null

  const previewOffset = match.previewStartColumn ?? 0
  const startCol = coordinates.startCol - previewOffset
  const endCol = coordinates.endCol - previewOffset
  if (startCol < 0 || endCol <= startCol || endCol > match.preview.length) return null
  if (splitsSurrogatePair(match.preview, startCol) || splitsSurrogatePair(match.preview, endCol)) {
    return null
  }

  const evaluated = matchInLine(match.preview, startCol, endCol, prepared, replaceText)
  if (!evaluated.matched) return null

  return {
    range: { end: endCol, start: startCol },
    text: evaluated.replacementText,
  }
}

export function expandRegexReplacement(replacement: string, match: RegExpExecArray) {
  const tokens = match.groups
    ? /\\[nt\\]|\$(\$|&|`|'|\d{1,2}|<[^>]*>)/gu
    : /\\[nt\\]|\$(\$|&|`|'|\d{1,2})/gu
  return replacement.replace(tokens, (token: string, name: string | undefined) => {
    if (token === '\\n') return '\n'
    if (token === '\\t') return '\t'
    if (token === '\\\\') return '\\'
    if (name === undefined) return token
    return replacementCapture(token, name, match)
  })
}

function replacementCapture(token: string, name: string, match: RegExpExecArray) {
  if (name === '$') return '$'
  if (name === '&' || name === '0') return match[0]
  if (name === '`') return match.input.slice(0, match.index)
  if (name === "'") return match.input.slice(match.index + match[0].length)
  if (name.startsWith('<')) return match.groups?.[name.slice(1, -1)] ?? ''
  const index = Number(name)
  if (index > 0 && index < match.length) return match[index] ?? ''
  const firstDigit = Number(name[0])
  if (name.length === 2 && firstDigit > 0 && firstDigit < match.length)
    return `${match[firstDigit] ?? ''}${name[1]}`
  return token
}

function prepareSearchReplaceQuery(query: SearchReplaceQuery): PreparedQuery {
  if (query.matchMode === 'fuzzy') return { ok: false, reason: 'fuzzy-query' }
  if (!query.query || query.query.includes('\n') || query.query.includes('\r')) {
    return { ok: false, reason: 'invalid-query' }
  }
  if (query.matchMode === 'regex') {
    const regex = compileSearchRegex(query.query, query.caseSensitive === true)
    if (!regex) return { ok: false, reason: 'invalid-query' }
    return { mode: 'regex', ok: true, regex, wholeWord: query.wholeWord === true }
  }
  return {
    caseSensitive: query.caseSensitive === true,
    matcher: createWorkspaceSearchMatcher({
      caseSensitive: query.caseSensitive === true,
      matchMode: 'literal',
      query: query.query,
      wholeWord: query.wholeWord === true,
    }),
    mode: 'literal',
    ok: true,
    query: query.query,
    wholeWord: query.wholeWord === true,
  }
}

function compileSearchRegex(pattern: string, caseSensitive: boolean): RegExp | null {
  try {
    return new RegExp(pattern, caseSensitive ? 'gu' : 'giu')
  } catch {
    return null
  }
}

function skipAllMatches(
  state: PlanState,
  matches: readonly WorkspaceSearchMatch[],
  reason: SearchReplaceSkipReason,
) {
  for (let index = 0; index < matches.length; index += 1) {
    recordSkipped(state, index, matches[index]!, reason)
  }
}

function collectEligibleCandidates(
  state: PlanState,
  matches: readonly WorkspaceSearchMatch[],
  source: SearchReplaceSource,
): NormalizedCandidate[] {
  const candidates: NormalizedCandidate[] = []
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!
    const failure = validateMatchIdentityAndProvenance(match, source)
    if (failure) {
      recordSkipped(state, index, match, failure)
      continue
    }
    const span = normalizeOneBasedSpan(match)
    if (!span.ok) {
      recordSkipped(state, index, match, span.reason)
      continue
    }
    candidates.push({
      endCol: span.endCol,
      index,
      lineIndex: span.lineIndex,
      match,
      startCol: span.startCol,
    })
  }
  return candidates
}

function validateMatchIdentityAndProvenance(
  match: WorkspaceSearchMatch,
  source: SearchReplaceSource,
): SearchReplaceSkipReason | null {
  if (match.kind !== 'content') return 'non-content'
  if (match.path !== source.path) return 'path-mismatch'
  if (!match.provenance) return 'missing-provenance'
  if (!provenanceMatchesSource(match.provenance, source.provenance)) return 'stale-revision'
  return null
}

function provenanceMatchesSource(
  captured: WorkspaceSearchProvenance,
  source: SearchReplaceSourceProvenance,
): boolean {
  if (captured.kind === 'disk') {
    return source.diskVersion !== undefined && captured.version === source.diskVersion
  }
  return (
    source.openBuffer !== undefined &&
    captured.documentIncarnation === source.openBuffer.documentIncarnation &&
    captured.revision === source.openBuffer.revision
  )
}

function normalizeOneBasedSpan(match: WorkspaceSearchMatch):
  | {
      readonly endCol: number
      readonly lineIndex: number
      readonly ok: true
      readonly startCol: number
    }
  | { readonly ok: false; readonly reason: 'invalid-span' | 'zero-width' } {
  const { column, endColumn, line } = match
  if (
    typeof line !== 'number' ||
    typeof column !== 'number' ||
    typeof endColumn !== 'number' ||
    !Number.isSafeInteger(line) ||
    !Number.isSafeInteger(column) ||
    !Number.isSafeInteger(endColumn) ||
    line < 1 ||
    column < 1 ||
    endColumn < 1
  ) {
    return { ok: false, reason: 'invalid-span' }
  }
  if (endColumn === column) return { ok: false, reason: 'zero-width' }
  if (endColumn < column) return { ok: false, reason: 'invalid-span' }

  return {
    endCol: endColumn - 1,
    lineIndex: line - 1,
    ok: true,
    startCol: column - 1,
  }
}

function compareCandidates(left: NormalizedCandidate, right: NormalizedCandidate) {
  return (
    left.lineIndex - right.lineIndex ||
    left.startCol - right.startCol ||
    left.endCol - right.endCol ||
    left.index - right.index
  )
}

function evaluateSortedCandidates(
  state: PlanState,
  candidates: readonly NormalizedCandidate[],
  source: SearchReplaceSource,
  prepared: Extract<PreparedQuery, { readonly ok: true }>,
  replacement: string,
) {
  const lineCache: LineEvaluationCache = {
    lineIndex: -1,
    lineRange: null,
    literalSpans: null,
    regexCaptures: null,
  }
  for (const candidate of candidates) {
    evaluateCandidate(state, candidate, source, prepared, replacement, lineCache)
  }
}

function evaluateCandidate(
  state: PlanState,
  candidate: NormalizedCandidate,
  source: SearchReplaceSource,
  prepared: Extract<PreparedQuery, { readonly ok: true }>,
  replacement: string,
  lineCache: LineEvaluationCache,
) {
  const lineRange = loadCachedLine(lineCache, candidate.lineIndex, source)
  if (!lineRange || candidate.endCol > lineRange.text.length) {
    recordSkipped(state, candidate.index, candidate.match, 'invalid-span')
    return
  }
  if (
    splitsSurrogatePair(lineRange.text, candidate.startCol) ||
    splitsSurrogatePair(lineRange.text, candidate.endCol)
  ) {
    recordSkipped(state, candidate.index, candidate.match, 'invalid-span')
    return
  }

  const evaluated = matchInCachedLine(lineCache, lineRange.text, candidate, prepared, replacement)
  if (!evaluated.matched) {
    recordSkipped(state, candidate.index, candidate.match, 'span-mismatch')
    return
  }

  const from = lineRange.start + candidate.startCol
  const to = lineRange.start + candidate.endCol
  const conflict = spanConflict(state.previousSpan, from, to)
  if (conflict) {
    recordSkipped(state, candidate.index, candidate.match, conflict)
    return
  }

  state.previousSpan = { from, to }
  const currentText = lineRange.text.slice(candidate.startCol, candidate.endCol)
  if (evaluated.replacementText === currentText) {
    state.unchangedCount += 1
    state.outcomes[candidate.index] = {
      index: candidate.index,
      match: candidate.match,
      status: 'unchanged',
    }
    return
  }

  const edit: SearchReplaceEdit = { from, text: evaluated.replacementText, to }
  state.edits.push(edit)
  state.changedCount += 1
  state.outcomes[candidate.index] = {
    edit,
    index: candidate.index,
    match: candidate.match,
    status: 'changed',
  }
}

function loadCachedLine(
  cache: LineEvaluationCache,
  lineIndex: number,
  source: SearchReplaceSource,
): SearchReplaceLineRange | null {
  if (cache.lineIndex === lineIndex) return cache.lineRange

  cache.lineIndex = lineIndex
  cache.lineRange = source.readLine(lineIndex)
  cache.literalSpans = null
  cache.regexCaptures = null
  return cache.lineRange
}

function matchInCachedLine(
  cache: LineEvaluationCache,
  line: string,
  candidate: NormalizedCandidate,
  prepared: Extract<PreparedQuery, { readonly ok: true }>,
  replacement: string,
): { readonly matched: false } | { readonly matched: true; readonly replacementText: string } {
  const key = `${candidate.startCol}:${candidate.endCol}`
  if (prepared.mode === 'regex') {
    cache.regexCaptures ??= regexLineCaptures(line, prepared.regex, prepared.wholeWord)
    const capture = cache.regexCaptures.get(key)
    if (!capture) return { matched: false }
    return { matched: true, replacementText: expandRegexReplacement(replacement, capture) }
  }

  cache.literalSpans ??= literalLineSpans(line, prepared.matcher)
  if (!cache.literalSpans.has(key)) return { matched: false }
  const slice = line.slice(candidate.startCol, candidate.endCol)
  if (!sameLiteralText(slice, prepared.query, prepared.caseSensitive)) return { matched: false }
  if (!isWholeWordMatch(line, candidate.startCol, candidate.endCol, prepared.wholeWord)) {
    return { matched: false }
  }
  return { matched: true, replacementText: replacement }
}

function matchInLine(
  line: string,
  startCol: number,
  endCol: number,
  prepared: Extract<PreparedQuery, { readonly ok: true }>,
  replacement: string,
): { readonly matched: false } | { readonly matched: true; readonly replacementText: string } {
  const key = `${startCol}:${endCol}`
  if (prepared.mode === 'regex') {
    const capture = regexLineCaptures(line, prepared.regex, prepared.wholeWord).get(key)
    if (!capture) return { matched: false }
    return { matched: true, replacementText: expandRegexReplacement(replacement, capture) }
  }

  const slice = line.slice(startCol, endCol)
  if (!sameLiteralText(slice, prepared.query, prepared.caseSensitive)) return { matched: false }
  if (!isWholeWordMatch(line, startCol, endCol, prepared.wholeWord)) return { matched: false }
  return { matched: true, replacementText: replacement }
}

function literalLineSpans(line: string, matcher: WorkspaceSearchMatcher): ReadonlySet<string> {
  const spans = new Set<string>()
  for (const match of matcher.lineMatches(line)) {
    if (match.end > match.start) spans.add(`${match.start}:${match.end}`)
  }
  return spans
}

function regexLineCaptures(
  line: string,
  regex: RegExp,
  wholeWord: boolean,
): ReadonlyMap<string, RegExpExecArray> {
  const captures = new Map<string, RegExpExecArray>()
  regex.lastIndex = 0
  while (true) {
    const match = regex.exec(line)
    if (!match) return captures
    const start = match.index
    const end = start + match[0].length
    if (end > start && isWholeWordMatch(line, start, end, wholeWord)) {
      captures.set(`${start}:${end}`, match)
    }
    if (end > start) continue
    advancePastEmptyMatch(regex, line)
  }
}

function sameLiteralText(candidate: string, query: string, caseSensitive: boolean) {
  if (caseSensitive) return candidate === query
  return candidate.toLocaleLowerCase() === query.toLocaleLowerCase()
}

function spanConflict(
  previous: { readonly from: number; readonly to: number } | null,
  from: number,
  to: number,
): 'duplicate' | 'overlapping' | null {
  if (!previous) return null
  if (from === previous.from && to === previous.to) return 'duplicate'
  if (from < previous.to) return 'overlapping'
  return null
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false
  const prev = text.charCodeAt(offset - 1)
  const curr = text.charCodeAt(offset)
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff
}

function recordSkipped(
  state: PlanState,
  index: number,
  match: WorkspaceSearchMatch,
  reason: SearchReplaceSkipReason,
) {
  state.skippedCount += 1
  state.outcomes[index] = { index, match, reason, status: 'skipped' }
}

function finalizePlan(state: PlanState): SearchReplaceFilePlan {
  return {
    changedCount: state.changedCount,
    edits: state.edits,
    outcomes: state.outcomes.filter(
      (outcome): outcome is SearchReplaceMatchOutcome => outcome !== undefined,
    ),
    skippedCount: state.skippedCount,
    unchangedCount: state.unchangedCount,
  }
}
