import { sourcePoint } from './positions'
import type { TrackedText } from './repair-origin'
import type { CodeMap, CodeRun, SourceRange } from './semantic-ir'

export type CodeLineRun = Readonly<{
  from: number
  to: number
  firstLine: number
  lastLine: number
}>

export type CodeLines = Readonly<{ length: number; runs: readonly CodeLineRun[] }>

type ValueCursor = { readonly runs: readonly CodeRun[]; index: number }

function valueLength(run: CodeRun): number {
  return run.kind === 'copy' ? run.length : run.valueLength
}

function sourceLength(run: CodeRun): number {
  return run.kind === 'copy' ? run.length : run.sourceLength
}

function natural(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export function validateCodeMap(
  value: string,
  range: SourceRange | null,
  map: CodeMap | null,
): CodeMap | null {
  if (!map || !range || map.value !== value) return null
  if (map.tokenLength !== range.end - range.start) return null
  let cursor = 0
  let sourceEnd = 0
  for (const run of map.runs) {
    if (!validRun(run, cursor, sourceEnd, map.tokenLength)) return null
    cursor += valueLength(run)
    sourceEnd = run.tokenOffset + sourceLength(run)
  }
  return cursor === value.length ? map : null
}

function validRun(run: CodeRun, cursor: number, sourceEnd: number, tokenLength: number): boolean {
  return (
    natural(run.valueStart) &&
    run.valueStart === cursor &&
    natural(valueLength(run)) &&
    valueLength(run) > 0 &&
    natural(run.tokenOffset) &&
    run.tokenOffset >= sourceEnd &&
    natural(sourceLength(run)) &&
    sourceLength(run) > 0 &&
    run.tokenOffset + sourceLength(run) <= tokenLength
  )
}

function matchesPreparedCode(range: SourceRange, map: CodeMap, input: TrackedText): boolean {
  const start = range.start - input.window.start
  if (start < 0 || start + map.tokenLength > input.text.length) return false
  return map.runs.every(
    (run) =>
      run.kind !== 'copy' ||
      input.text.slice(start + run.tokenOffset, start + run.tokenOffset + run.length) ===
        map.value.slice(run.valueStart, run.valueStart + run.length),
  )
}

export function composeCodeLines(
  value: string,
  range: SourceRange | null,
  map: CodeMap | null,
  input: TrackedText,
): CodeLines | null {
  const valid = validateCodeMap(value, range, map)
  if (!valid || !range || !matchesPreparedCode(range, valid, input)) return null
  const runs: CodeLineRun[] = []
  const tokenStart = range.start - input.window.start
  const values: ValueCursor = { runs: valid.runs, index: 0 }
  let cursor = 0
  let output = 0
  for (const match of valid.value.matchAll(/\r?\n|\r/g)) {
    projectValue(runs, values, input, tokenStart, cursor, match.index, output, false)
    output += match.index - cursor
    projectValue(
      runs,
      values,
      input,
      tokenStart,
      match.index,
      match.index + match[0].length,
      output,
      true,
    )
    output += 1
    cursor = match.index + match[0].length
  }
  projectValue(runs, values, input, tokenStart, cursor, valid.value.length, output, false)
  return { length: output + valid.value.length - cursor, runs }
}

function sliceValue(cursor: ValueCursor, from: number, to: number): CodeRun[] {
  const result: CodeRun[] = []
  if (from >= to) return result
  while (cursor.index < cursor.runs.length) {
    const run = cursor.runs[cursor.index]!
    if (run.valueStart >= to) break
    const limit = run.valueStart + valueLength(run)
    const start = Math.max(from, run.valueStart)
    const end = Math.min(to, limit)
    if (start < end) result.push(sliceRun(run, start, end))
    if (limit > to) break
    cursor.index += 1
  }
  return result
}

function sliceRun(run: CodeRun, start: number, end: number): CodeRun {
  return run.kind === 'copy'
    ? {
        kind: 'copy',
        valueStart: start,
        length: end - start,
        tokenOffset: run.tokenOffset + start - run.valueStart,
      }
    : { ...run, valueStart: start, valueLength: end - start }
}

function projectValue(
  output: CodeLineRun[],
  cursor: ValueCursor,
  input: TrackedText,
  tokenStart: number,
  from: number,
  to: number,
  at: number,
  eol: boolean,
): void {
  for (const run of sliceValue(cursor, from, to)) {
    const start = tokenStart + run.tokenOffset
    const out = eol ? at : at + run.valueStart - from
    projectContribution(
      output,
      input,
      start,
      sourceLength(run),
      out,
      eol ? 1 : valueLength(run),
      eol || run.kind === 'atom',
      eol,
    )
  }
}

function projectContribution(
  output: CodeLineRun[],
  input: TrackedText,
  start: number,
  length: number,
  at: number,
  size: number,
  atom: boolean,
  eol: boolean,
): void {
  let cursor = 0
  for (const origin of input.slice(start, length)) {
    const units = origin.kind === 'copy' ? origin.source.length : origin.text.length
    if (origin.kind === 'copy') {
      const first = sourcePoint(input.window.text, origin.source.start, input.window.point).line
      const end = origin.source.start + origin.source.length - (eol ? 0 : 1)
      const last = sourcePoint(input.window.text, end, input.window.point).line
      appendLine(output, {
        from: atom ? at : at + cursor,
        to: atom ? at + size : at + cursor + units,
        firstLine: first,
        lastLine: last,
      })
    }
    cursor += units
  }
}

function appendLine(runs: CodeLineRun[], run: CodeLineRun): void {
  const previous = runs.at(-1)
  if (previous && previous.from === run.from && previous.to === run.to) {
    runs[runs.length - 1] = {
      ...run,
      firstLine: Math.min(previous.firstLine, run.firstLine),
      lastLine: Math.max(previous.lastLine, run.lastLine),
    }
    return
  }
  if (
    previous &&
    previous.to === run.from &&
    previous.firstLine === run.firstLine &&
    previous.lastLine === run.lastLine
  ) {
    runs[runs.length - 1] = { ...previous, to: run.to }
    return
  }
  runs.push(run)
}

export function encodeCodeLines(lines: CodeLines): string {
  return JSON.stringify(
    [lines.length].concat(
      lines.runs.flatMap((run) => [run.from, run.to, run.firstLine, run.lastLine]),
    ),
  )
}

export function decodeCodeLines(encoded: string, length: number): CodeLines | null {
  let value: unknown
  try {
    value = JSON.parse(encoded)
  } catch {
    return null
  }
  if (!numericArray(value) || value.length % 4 !== 1 || value[0] !== length || !natural(length))
    return null
  const runs: CodeLineRun[] = []
  let previous = 0
  for (let index = 1; index < value.length; index += 4) {
    const [from, to, firstLine, lastLine] = value.slice(index, index + 4)
    if (from < previous || to <= from || to > length || firstLine < 1 || lastLine < firstLine)
      return null
    runs.push({ from, to, firstLine, lastLine })
    previous = to
  }
  return { length, runs }
}

function numericArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'number' && natural(item))
}
