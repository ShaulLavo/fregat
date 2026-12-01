import {
  createSourceLineIndex,
  indexedPoint,
  type SourceLineIndex,
} from '@workspace/markdown/utils/positions'
import type {
  MarkdownBlockNode,
  MarkdownCodeBlockNode,
  MarkdownInlineNode,
  MarkdownListItemNode,
  MarkdownTableCellNode,
  MarkdownTableRowNode,
  MarkdownTransform,
  SourceRange,
} from '@workspace/markdown/utils/semantic-ir'

import { createClientInvariantError } from '@/lib/errors/structured-errors'

/**
 * CommonMark turns four or more spaces after a list marker into an indented
 * code block. Agents align bullets by hand (`-       text`), so that rule paints
 * a full code card over ordinary prose. Blocks that keep excess indentation and
 * start on the marker's own line are re-parsed as markdown; explicit fences and
 * conventional indented blocks stay code.
 */

type FragmentParser = (source: string) => readonly MarkdownBlockNode[]

type RecoveredMarkdown = {
  readonly blocks: readonly MarkdownBlockNode[]
  readonly source: string
}

type RecoveredLine = { readonly start: number; readonly end: number; readonly content: number }

const INLINE_PARSE_PREFIX = 'platform-markdown-inline-prefix:'
const ORIGIN = { line: 1, column: 1, offset: 0 } as const

export const normalizeListItemIndentation: MarkdownTransform = (blocks, context) => {
  return visitBlocks(blocks, context.source, context.parseFragment)
}

function visitBlocks(
  blocks: readonly MarkdownBlockNode[],
  source: string,
  parseFragment: FragmentParser,
): readonly MarkdownBlockNode[] {
  let changed = false
  const next = blocks.map((block) => {
    const updated = visitBlock(block, source, parseFragment)
    if (updated !== block) changed = true
    return updated
  })
  return changed ? next : blocks
}

function visitBlock(
  block: MarkdownBlockNode,
  source: string,
  parseFragment: FragmentParser,
): MarkdownBlockNode {
  if (block.type === 'quote' || block.type === 'footnoteDefinition') {
    const children = visitBlocks(block.children, source, parseFragment)
    return children === block.children ? block : { ...block, children }
  }
  if (block.type !== 'list') return block
  let changed = false
  const items = block.items.map((item) => {
    const updated = visitListItem(item, source, parseFragment)
    if (updated !== item) changed = true
    return updated
  })
  return changed ? { ...block, items } : block
}

function visitListItem(
  item: MarkdownListItemNode,
  source: string,
  parseFragment: FragmentParser,
): MarkdownListItemNode {
  let changed = false
  const next: MarkdownBlockNode[] = []
  for (const child of item.children) {
    if (!isSameLineOverIndentedCode(child, item, source)) {
      const visited = visitBlock(child, source, parseFragment)
      if (visited !== child) changed = true
      next.push(visited)
      continue
    }
    changed = true
    for (const block of recoverCodeBlock(child, source, parseFragment)) next.push(block)
  }
  return changed ? { ...item, children: next } : item
}

function recoverCodeBlock(
  code: MarkdownCodeBlockNode,
  source: string,
  parseFragment: FragmentParser,
): readonly MarkdownBlockNode[] {
  const recovered = parseRecoveredMarkdown(code.value.trim(), parseFragment)
  const visited = visitBlocks(recovered.blocks, recovered.source, parseFragment)
  const lines = recoveredSourceLines(code.range!, source, recovered.source)
  const index = createSourceLineIndex(recovered.source)
  return visited.map((block) => projectRecoveredBlock(block, index, lines))
}

function isSameLineOverIndentedCode(
  node: MarkdownBlockNode,
  parent: MarkdownListItemNode,
  source: string,
): node is MarkdownCodeBlockNode {
  if (node.type !== 'code') return false
  if (!/^[\t ]/u.test(node.value)) return false
  if (!node.range || !parent.range) return false
  if (node.range.start < parent.range.start) return false
  const between = source.slice(parent.range.start, node.range.start)
  if (between.includes('\n') || between.includes('\r')) return false

  const character = source[node.range.start]
  return character !== '`' && character !== '~'
}

function recoveredSourceLines(
  range: SourceRange,
  source: string,
  recovered: string,
): readonly RecoveredLine[] {
  const authored = source.slice(range.start, range.end).matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)
  const values = recovered.slice(INLINE_PARSE_PREFIX.length).split(/\r\n|\r|\n/u)
  return values.map((value) => {
    const line = authored.next().value
    if (!line) throw createClientInvariantError('Recovered list prose has no authored line')
    const text = line[1]!
    const offset = range.start + line.index
    const content = text.lastIndexOf(value.trimStart())
    if (content < 0)
      throw createClientInvariantError('Recovered list prose differs from its source')
    return {
      start: offset,
      end: offset + text.length,
      content: offset + content - (value.length - value.trimStart().length),
    }
  })
}

function projectRecoveredOffset(
  offset: number,
  index: SourceLineIndex,
  lines: readonly RecoveredLine[],
): number {
  const point = indexedPoint(index, offset, ORIGIN, offset)
  const line = lines[point.line - 1]
  if (!line) throw createClientInvariantError('Recovered list position has no authored line')
  const prefix = point.line === 1 ? INLINE_PARSE_PREFIX.length : 0
  const column = Math.max(0, point.column - 1 - prefix)
  return Math.max(line.start, Math.min(line.end, line.content + column))
}

function projectRecoveredRange(
  range: SourceRange | null,
  index: SourceLineIndex,
  lines: readonly RecoveredLine[],
): SourceRange | null {
  if (!range) return null
  return {
    start: projectRecoveredOffset(range.start, index, lines),
    end: projectRecoveredOffset(range.end, index, lines),
  }
}

function projectRecoveredBlock(
  node: MarkdownBlockNode,
  index: SourceLineIndex,
  lines: readonly RecoveredLine[],
): MarkdownBlockNode {
  const range = projectRecoveredRange(node.range, index, lines)
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return {
        ...node,
        range,
        children: node.children.map((child) => projectRecoveredInline(child, index, lines)),
      }
    case 'quote':
    case 'footnoteDefinition':
      return {
        ...node,
        range,
        children: node.children.map((child) => projectRecoveredBlock(child, index, lines)),
      }
    case 'list':
      return {
        ...node,
        range,
        items: node.items.map((item) => projectRecoveredItem(item, index, lines)),
      }
    case 'table':
      return {
        ...node,
        range,
        rows: node.rows.map((row) => projectRecoveredRow(row, index, lines)),
      }
    default:
      return { ...node, range }
  }
}

function projectRecoveredItem(
  item: MarkdownListItemNode,
  index: SourceLineIndex,
  lines: readonly RecoveredLine[],
): MarkdownListItemNode {
  return {
    ...item,
    range: projectRecoveredRange(item.range, index, lines),
    children: item.children.map((child) => projectRecoveredBlock(child, index, lines)),
  }
}

function projectRecoveredRow(
  row: MarkdownTableRowNode,
  index: SourceLineIndex,
  lines: readonly RecoveredLine[],
): MarkdownTableRowNode {
  return {
    ...row,
    range: projectRecoveredRange(row.range, index, lines),
    cells: row.cells.map((cell) => projectRecoveredCell(cell, index, lines)),
  }
}

function projectRecoveredCell(
  cell: MarkdownTableCellNode,
  index: SourceLineIndex,
  lines: readonly RecoveredLine[],
): MarkdownTableCellNode {
  return {
    ...cell,
    range: projectRecoveredRange(cell.range, index, lines),
    children: cell.children.map((child) => projectRecoveredInline(child, index, lines)),
  }
}

function projectRecoveredInline(
  node: MarkdownInlineNode,
  index: SourceLineIndex,
  lines: readonly RecoveredLine[],
): MarkdownInlineNode {
  const range = projectRecoveredRange(node.range, index, lines)
  if (node.type === 'code') return { ...node, range, sourceMap: null }
  if (
    node.type === 'emphasis' ||
    node.type === 'strong' ||
    node.type === 'delete' ||
    node.type === 'link'
  ) {
    return {
      ...node,
      range,
      children: node.children.map((child) => projectRecoveredInline(child, index, lines)),
    }
  }
  return { ...node, range }
}

function parseRecoveredMarkdown(value: string, parseFragment: FragmentParser): RecoveredMarkdown {
  // A text prefix forces block-looking input into a paragraph. Later root
  // children stay blocks so blank-line-separated content is never discarded.
  const source = `${INLINE_PARSE_PREFIX}${value}`
  const blocks = parseFragment(source)
  const paragraph = blocks[0]
  if (paragraph?.type !== 'paragraph') {
    return {
      blocks: [
        { type: 'paragraph', range: null, children: [{ type: 'text', range: null, value }] },
      ],
      source,
    }
  }
  const first = paragraph.children[0]
  if (first?.type !== 'text' || !first.value.startsWith(INLINE_PARSE_PREFIX)) {
    return {
      blocks: [
        { type: 'paragraph', range: null, children: [{ type: 'text', range: null, value }] },
      ],
      source,
    }
  }

  const firstValue = first.value.slice(INLINE_PARSE_PREFIX.length)
  const firstRange = first.range
    ? { start: first.range.start + INLINE_PARSE_PREFIX.length, end: first.range.end }
    : null
  const leading: MarkdownInlineNode[] = firstValue
    ? [{ ...first, value: firstValue, range: firstRange }]
    : []
  const recoveredParagraph: MarkdownBlockNode = {
    ...paragraph,
    children: leading.concat(paragraph.children.slice(1)),
  }

  const head: readonly MarkdownBlockNode[] = [recoveredParagraph]

  return {
    blocks: head.concat(blocks.slice(1)),
    source,
  }
}
