import { copy, rewrite, type TrackedText } from './repair-origin'
import { childNodesOf, type MarkdownBlockNode, type MarkdownNode } from './semantic-ir'

/** Blockquote markers and indentation in front of a line's own syntax. */
const LINE_PREFIX = /^(?:[ \t]*>)*[ \t]*/u
const HEADING_MARKS = /^#+[ \t]*$/u
const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])[ \t]*$/u
const TRAILING_BACKTICKS = /`+$/u
const PIPE_ROW = /^(?:[ \t]*>)*[ \t]*\|/u
const PARTIAL_DELIMITER_ROW = /^(?:[ \t]*>)*[ \t]*\|[ \t:|-]*$/u
/** Blocks whose text is literal, so a `#` or a backtick in them is content. */
const LITERAL_BLOCKS = new Set(['code', 'html', 'math'])
const CONTAINER_BLOCKS = new Set(['quote', 'footnoteDefinition', 'list', 'listItem'])

/**
 * Cuts a trailing construct off the live tail while it cannot render right yet:
 * a line of only `#` marks, a bare list marker, an unmatched trailing backtick
 * run, and a `|` row whose separator row has not arrived. `nodes` is the tail
 * parsed as it stands.
 */
export function holdAmbiguousTail(source: string, nodes: readonly MarkdownBlockNode[]): string {
  return source.slice(0, heldTailEnd(source, nodes))
}

function heldTailEnd(source: string, nodes: readonly MarkdownBlockNode[]): number {
  const block = lastBlock(nodes)
  if (!block || LITERAL_BLOCKS.has(block.type)) return source.length
  const lineHeld = source.slice(0, lineHoldStart(source, block))
  return tableHoldStart(lineHeld, block.type === 'table')
}

/** Where a held `#` line, list marker or backtick run on the last line starts. */
function lineHoldStart(source: string, block: MarkdownNode): number {
  const lineStart = source.lastIndexOf('\n') + 1
  const line = source.slice(lineStart)
  const body = line.replace(LINE_PREFIX, '')
  if (HEADING_MARKS.test(body) || LIST_MARKER.test(body)) return lineStart

  const backticks = TRAILING_BACKTICKS.exec(line)
  if (!backticks || lastLeaf(block).type === 'code') return source.length

  return lineStart + backticks.index
}

/**
 * Where a held table header starts: a `|` row at the end, or one followed only
 * by a delimiter row that has not parsed as a table yet.
 */
function tableHoldStart(source: string, endsInTable: boolean): number {
  const lines = source.split('\n')
  const last = lines.length - 1
  const lastLine = lines[last] ?? ''
  const header = lastLine.trim() === '' ? last - 1 : last
  if (isHeaderCandidate(lines, header)) return lineOffset(lines, header)
  if (endsInTable || !PARTIAL_DELIMITER_ROW.test(lastLine)) return source.length
  if (!isHeaderCandidate(lines, last - 1)) return source.length

  return lineOffset(lines, last - 1)
}

/** A `|` row that could open a table: the row above it is not one. */
function isHeaderCandidate(lines: readonly string[], index: number): boolean {
  if (index < 0) return false
  if (!PIPE_ROW.test(lines[index] ?? '')) return false

  return !PIPE_ROW.test(lines[index - 1] ?? '')
}

function lineOffset(lines: readonly string[], index: number): number {
  let offset = 0
  for (const line of lines.slice(0, index)) offset += line.length + 1

  return offset
}

export function lastBlock(nodes: readonly MarkdownBlockNode[]): MarkdownNode | null {
  let node: MarkdownNode | undefined = nodes.at(-1)
  while (node && CONTAINER_BLOCKS.has(node.type)) {
    const children = childNodesOf(node)
    const child = children?.at(-1)
    if (!child) return node
    node = child
  }

  return node ?? null
}

export function lastLeaf(node: MarkdownNode): MarkdownNode {
  let leaf = node
  while (true) {
    const children = childNodesOf(leaf)
    const child = children?.at(-1)
    if (!child) return leaf
    leaf = child
  }
}

export function holdTail(input: TrackedText, nodes: readonly MarkdownBlockNode[]): TrackedText {
  const end = heldTailEnd(input.text, nodes)
  if (end === input.text.length) return input
  return rewrite({
    input,
    owner: 'hold',
    site: 'hold.tail',
    parts: [copy(input, 0, end)],
    expected: input.text.slice(0, end),
  })
}
