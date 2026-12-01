import type { SourceLines, SourceRange } from './semantic-ir'
import type { SourcePoint, TrackedText } from './repair-origin'

export type ResolvedPoint = {
  readonly line: number
  readonly column: number
  readonly offset: number
}

export type SourceLineIndex = {
  readonly text: string
  readonly starts: readonly number[]
}

const documentStart: SourcePoint = { line: 1, column: 1, offset: 0 }
// The default base retains one source; window entries live only as long as their owners.
const sourceIndexes = new WeakMap<object, SourceLineIndex>()

function invalidPosition(constraint: string): never {
  throw Object.assign(new RangeError('Invalid Markdown position'), {
    code: 'MARKDOWN_POSITION',
    status: 500,
    why: 'A Markdown node has invalid source coordinates.',
    fix: 'Check the parser or transform that created the position.',
    internal: { constraint },
  })
}

export function createSourceLineIndex(text: string): SourceLineIndex {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charCodeAt(index)
    if (character !== 13 && character !== 10) continue
    if (character === 13 && text.charCodeAt(index + 1) === 10) index += 1
    starts.push(index + 1)
  }
  return { text, starts }
}

function sourceIndex(text: string, owner: object): SourceLineIndex {
  const previous = sourceIndexes.get(owner)
  if (previous?.text === text) return previous
  const result = createSourceLineIndex(text)
  sourceIndexes.set(owner, result)
  return result
}

function baseOffset(base: SourcePoint): number {
  const start = base.offset ?? invalidPosition('base offset')
  if (!Number.isSafeInteger(start) || start < 0) invalidPosition('base offset')
  if (!Number.isSafeInteger(base.line) || !Number.isSafeInteger(base.column))
    invalidPosition('integer base')
  if (base.line < 1 || base.column < 1) invalidPosition('positive base')
  return start
}

export function indexedPoint(
  source: SourceLineIndex,
  local: number,
  base: SourcePoint,
  offset: number,
): ResolvedPoint {
  let from = 0
  let to = source.starts.length
  while (from + 1 < to) {
    const middle = Math.floor((from + to) / 2)
    if (source.starts[middle]! <= local) from = middle
    else to = middle
  }
  const line = base.line + from
  const column = local - source.starts[from]! + (from === 0 ? base.column : 1)
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column)) invalidPosition('point range')
  return { line, column, offset }
}

export function indexedSourcePoint(
  text: string,
  offset: number,
  base: SourcePoint,
  owner: object,
): ResolvedPoint {
  const local = offset - baseOffset(base)
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(local) ||
    local < 0 ||
    local > text.length
  )
    invalidPosition('point domain')
  return indexedPoint(sourceIndex(text, owner), local, base, offset)
}

export function sourcePoint(
  text: string,
  offset: number,
  base: SourcePoint = documentStart,
): ResolvedPoint {
  return indexedSourcePoint(text, offset, base, base)
}

export function countLines(text: string): number {
  let lines = 0
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) {
    lines += 1
  }
  return lines
}

/** Offset of the first character of the line containing `offset`. */
export function lineStartOffset(text: string, offset: number): number {
  if (offset <= 0) return 0
  const lastLf = text.lastIndexOf('\n', offset - 1)
  if (lastLf === offset - 1) return offset
  // Only scan back to lastLf for bare CR; any earlier CR cannot exceed lastLf.
  for (let index = offset - 1; index > lastLf; index -= 1) {
    if (text.charCodeAt(index) === 13) return index + 1
  }
  return lastLf + 1
}

/** Projects a prepared UTF-16 range through `input` to an authored UTF-16 range. */
export function projectRange(input: TrackedText, range: SourceRange): SourceRange {
  const localStart = range.start - input.window.start
  const length = range.end - range.start
  if (localStart < 0 || length < 0 || localStart + length > input.text.length) {
    return {
      start: Math.max(
        input.window.start,
        Math.min(input.window.start + input.window.text.length, range.start),
      ),
      end: Math.max(
        input.window.start,
        Math.min(input.window.start + input.window.text.length, range.end),
      ),
    }
  }
  const origin = input.project(localStart, length)
  if (origin.kind === 'authored') {
    return { start: origin.span.start, end: origin.span.start + origin.span.length }
  }
  return { start: origin.at, end: origin.at }
}

/** Projects a prepared UTF-16 range through `input` to 1-based authored `(start, end)` line numbers. */
export function projectRangeLines(
  input: TrackedText,
  range: SourceRange,
  lineIndex?: SourceLineIndex,
): SourceLines {
  const authored = projectRange(input, range)
  const index = lineIndex ?? sourceIndex(input.window.text, input.window)
  const start = indexedPoint(
    index,
    authored.start - input.window.start,
    input.window.point,
    authored.start,
  ).line
  const end = indexedPoint(
    index,
    authored.end - input.window.start,
    input.window.point,
    authored.end,
  ).line
  return { start, end }
}
