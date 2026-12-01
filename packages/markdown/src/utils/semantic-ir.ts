import type {
  Alignment,
  SemanticBlock,
  SemanticInline,
  SemanticListItem,
  SemanticSnapshot,
  SemanticTableCell,
  SemanticTableRow,
} from 'tree-sitter-md'

export type CodeMap = Extract<SemanticInline, { type: 'code' }>['sourceMap']
export type CodeRun = CodeMap['runs'][number]
export type SourceRange = { readonly start: number; readonly end: number }
export type SourceLines = { readonly start: number; readonly end: number }

export type NodeSource = {
  readonly range: SourceRange | null
  readonly sourceLines?: SourceLines
}

export type MarkdownTextNode = NodeSource & {
  readonly type: 'text'
  readonly value: string
}

export type MarkdownHtmlInlineNode = NodeSource & {
  readonly type: 'html'
  readonly value: string
}

export type MarkdownInlineMathNode = NodeSource & {
  readonly type: 'inlineMath'
  readonly value: string
}

export type MarkdownInlineCodeNode = NodeSource & {
  readonly type: 'code'
  readonly value: string
  readonly sourceMap: CodeMap | null
}

export type MarkdownEmphasisNode = NodeSource & {
  readonly type: 'emphasis'
  readonly children: readonly MarkdownInlineNode[]
}

export type MarkdownStrongNode = NodeSource & {
  readonly type: 'strong'
  readonly children: readonly MarkdownInlineNode[]
}

export type MarkdownDeleteNode = NodeSource & {
  readonly type: 'delete'
  readonly children: readonly MarkdownInlineNode[]
}

export type MarkdownBreakNode = NodeSource & {
  readonly type: 'break'
}

export type MarkdownLinkNode = NodeSource & {
  readonly type: 'link'
  readonly url: string
  readonly title: string | null
  readonly children: readonly MarkdownInlineNode[]
  readonly incomplete?: boolean
}

export type MarkdownImageNode = NodeSource & {
  readonly type: 'image'
  readonly alt: string
  readonly url: string
  readonly title: string | null
}

export type MarkdownFootnoteReferenceNode = NodeSource & {
  readonly type: 'footnoteReference'
  readonly identifier: string
}

export type MarkdownInlineNode =
  | MarkdownTextNode
  | MarkdownHtmlInlineNode
  | MarkdownInlineMathNode
  | MarkdownInlineCodeNode
  | MarkdownEmphasisNode
  | MarkdownStrongNode
  | MarkdownDeleteNode
  | MarkdownBreakNode
  | MarkdownLinkNode
  | MarkdownImageNode
  | MarkdownFootnoteReferenceNode

export type MarkdownListItemNode = NodeSource & {
  readonly type: 'listItem'
  readonly spread: boolean
  readonly checked: boolean | null
  readonly children: readonly MarkdownBlockNode[]
}

export type MarkdownTableCellNode = NodeSource & {
  readonly type: 'tableCell'
  readonly children: readonly MarkdownInlineNode[]
}

export type MarkdownTableRowNode = NodeSource & {
  readonly type: 'tableRow'
  readonly cells: readonly MarkdownTableCellNode[]
}

export type MarkdownParagraphNode = NodeSource & {
  readonly type: 'paragraph'
  readonly children: readonly MarkdownInlineNode[]
}

export type MarkdownHeadingNode = NodeSource & {
  readonly type: 'heading'
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6
  readonly children: readonly MarkdownInlineNode[]
}

export type MarkdownQuoteNode = NodeSource & {
  readonly type: 'quote'
  readonly children: readonly MarkdownBlockNode[]
}

export type MarkdownListNode = NodeSource & {
  readonly type: 'list'
  readonly ordered: boolean
  readonly start: number | null
  readonly spread: boolean
  readonly items: readonly MarkdownListItemNode[]
}

export type MarkdownCodeBlockNode = NodeSource & {
  readonly type: 'code'
  readonly value: string
  readonly language: string | null
  readonly meta: string | null
  readonly fence: 'open' | 'closed' | 'indented'
}

export type MarkdownHtmlBlockNode = NodeSource & {
  readonly type: 'html'
  readonly value: string
}

export type MarkdownMathBlockNode = NodeSource & {
  readonly type: 'math'
  readonly value: string
  readonly meta: string | null
}

export type MarkdownThematicBreakNode = NodeSource & {
  readonly type: 'thematicBreak'
}

export type MarkdownTableNode = NodeSource & {
  readonly type: 'table'
  readonly align: readonly Alignment[]
  readonly rows: readonly MarkdownTableRowNode[]
}

export type MarkdownDefinitionNode = NodeSource & {
  readonly type: 'definition'
  readonly identifier: string
  readonly url: string
  readonly title: string | null
}

export type MarkdownFootnoteDefinitionNode = NodeSource & {
  readonly type: 'footnoteDefinition'
  readonly identifier: string
  readonly children: readonly MarkdownBlockNode[]
}

export type MarkdownBlockNode =
  | MarkdownParagraphNode
  | MarkdownHeadingNode
  | MarkdownQuoteNode
  | MarkdownListNode
  | MarkdownCodeBlockNode
  | MarkdownHtmlBlockNode
  | MarkdownMathBlockNode
  | MarkdownThematicBreakNode
  | MarkdownTableNode
  | MarkdownDefinitionNode
  | MarkdownFootnoteDefinitionNode

export type MarkdownNode =
  | MarkdownBlockNode
  | MarkdownListItemNode
  | MarkdownTableRowNode
  | MarkdownTableCellNode
  | MarkdownInlineNode

export type MarkdownTransformContext = {
  readonly source: string
  readonly parseFragment: (source: string) => readonly MarkdownBlockNode[]
}

export type MarkdownTransform = (
  blocks: readonly MarkdownBlockNode[],
  context: MarkdownTransformContext,
) => readonly MarkdownBlockNode[]

export function childNodesOf(node: MarkdownNode): readonly MarkdownNode[] | null {
  if (node.type === 'list') return node.items
  if (node.type === 'table') return node.rows
  if (node.type === 'tableRow') return node.cells
  if ('children' in node) return node.children
  return null
}

/**
 * Walks every inline sequence inside a block array, preserving object identity
 * whenever `mapInlines` returns the same array reference.
 */
export function mapBlockInlines(
  blocks: readonly MarkdownBlockNode[],
  mapInlines: (nodes: readonly MarkdownInlineNode[]) => readonly MarkdownInlineNode[],
): readonly MarkdownBlockNode[] {
  let changed = false
  const next = blocks.map((block) => {
    const updated = mapSingleBlockInlines(block, mapInlines)
    if (updated !== block) changed = true
    return updated
  })
  return changed ? next : blocks
}

function mapSingleBlockInlines(
  block: MarkdownBlockNode,
  mapInlines: (nodes: readonly MarkdownInlineNode[]) => readonly MarkdownInlineNode[],
): MarkdownBlockNode {
  switch (block.type) {
    case 'paragraph':
    case 'heading': {
      const children = mapInlines(block.children)
      return children === block.children ? block : { ...block, children }
    }
    case 'quote':
    case 'footnoteDefinition': {
      const children = mapBlockInlines(block.children, mapInlines)
      return children === block.children ? block : { ...block, children }
    }
    case 'list': {
      let changed = false
      const items = block.items.map((item) => {
        const children = mapBlockInlines(item.children, mapInlines)
        if (children === item.children) return item
        changed = true
        return { ...item, children }
      })
      return changed ? { ...block, items } : block
    }
    case 'table': {
      let changed = false
      const rows = block.rows.map((row) => {
        const nextRow = mapTableRowInlines(row, mapInlines)
        if (nextRow !== row) changed = true
        return nextRow
      })
      return changed ? { ...block, rows } : block
    }
    default:
      return block
  }
}

function mapTableRowInlines(
  row: MarkdownTableRowNode,
  mapInlines: (nodes: readonly MarkdownInlineNode[]) => readonly MarkdownInlineNode[],
): MarkdownTableRowNode {
  let changed = false
  const cells = row.cells.map((cell) => {
    const children = mapInlines(cell.children)
    if (children === cell.children) return cell
    changed = true
    return { ...cell, children }
  })
  return changed ? { ...row, cells } : row
}

export function snapshotToSemanticBlocks(
  snapshot: SemanticSnapshot,
  source: string,
  offset = 0,
): MarkdownBlockNode[] {
  const bomShift =
    source.startsWith('\uFEFF') && snapshot.root.range.end === source.length - 1 ? 1 : 0
  const shift = offset + bomShift
  return snapshot.root.children.map((node) => blockFromSemantic(node, source, shift))
}

function shiftRange(range: SourceRange, shift: number): SourceRange {
  if (shift === 0) return { start: range.start, end: range.end }
  return { start: range.start + shift, end: range.end + shift }
}

function blockFromSemantic(node: SemanticBlock, source: string, shift: number): MarkdownBlockNode {
  const range = shiftRange(node.range, shift)
  switch (node.type) {
    case 'paragraph':
      return {
        type: 'paragraph',
        range,
        children: inlinesFromSemantic(node.children, source, shift),
      }
    case 'heading':
      return {
        type: 'heading',
        range,
        depth: node.depth,
        children: inlinesFromSemantic(node.children, source, shift),
      }
    case 'quote':
      return {
        type: 'quote',
        range,
        children: node.children.map((child) => blockFromSemantic(child, source, shift)),
      }
    case 'list':
      return {
        type: 'list',
        range,
        ordered: node.ordered,
        start: node.start,
        spread: node.spread,
        items: node.items.map((item) => itemFromSemantic(item, source, shift)),
      }
    case 'code':
      return {
        type: 'code',
        range,
        value: codeBlockValue(node, source),
        language: node.language,
        meta: node.meta,
        fence: node.fence,
      }
    case 'html':
      return { type: 'html', range, value: node.value }
    case 'math':
      return { type: 'math', range, value: node.value, meta: node.meta }
    case 'thematicBreak':
      return { type: 'thematicBreak', range }
    case 'table':
      return {
        type: 'table',
        range,
        align: node.align.slice(),
        rows: node.rows.map((row) => rowFromSemantic(row, source, shift)),
      }
    case 'definition':
      return {
        type: 'definition',
        range,
        identifier: node.identifier,
        url: node.url,
        title: node.title,
      }
    case 'footnoteDefinition':
      return {
        type: 'footnoteDefinition',
        range,
        identifier: node.identifier,
        children: node.children.map((child) => blockFromSemantic(child, source, shift)),
      }
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function itemFromSemantic(
  node: SemanticListItem,
  source: string,
  shift: number,
): MarkdownListItemNode {
  return {
    type: 'listItem',
    range: shiftRange(node.range, shift),
    spread: node.spread,
    checked: node.checked,
    children: node.children.map((child) => blockFromSemantic(child, source, shift)),
  }
}

function rowFromSemantic(
  node: SemanticTableRow,
  source: string,
  shift: number,
): MarkdownTableRowNode {
  return {
    type: 'tableRow',
    range: shiftRange(node.range, shift),
    cells: node.cells.map((cell) => cellFromSemantic(cell, source, shift)),
  }
}

function cellFromSemantic(
  node: SemanticTableCell,
  source: string,
  shift: number,
): MarkdownTableCellNode {
  return {
    type: 'tableCell',
    range: node.range === null ? null : shiftRange(node.range, shift),
    children: inlinesFromSemantic(node.children, source, shift),
  }
}

function inlinesFromSemantic(
  nodes: readonly SemanticInline[],
  source: string,
  shift: number,
): MarkdownInlineNode[] {
  return nodes.map((node) => inlineFromSemantic(node, source, shift))
}

function inlineFromSemantic(
  node: SemanticInline,
  source: string,
  shift: number,
): MarkdownInlineNode {
  const range = shiftRange(node.range, shift)
  switch (node.type) {
    case 'text':
      return { type: 'text', range, value: node.value }
    case 'html':
      return { type: 'html', range, value: node.value }
    case 'code':
      return {
        type: 'code',
        range,
        value: node.sourceValue,
        sourceMap: compactCodeMap(node.sourceMap),
      }
    case 'math':
      return { type: 'inlineMath', range, value: node.value }
    case 'emphasis':
    case 'strong':
    case 'delete':
      return {
        type: node.type,
        range,
        children: inlinesFromSemantic(node.children, source, shift),
      }
    case 'break':
      return node.hard
        ? { type: 'break', range }
        : { type: 'text', range, value: sourceLineEnding(node.range.start, source) }
    case 'link':
      return linkFromSemantic(node, source, shift, range)
    case 'image':
      return { type: 'image', range, url: node.url, title: node.title, alt: node.alt }
    case 'footnoteReference':
      return { type: 'footnoteReference', range, identifier: node.identifier }
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function linkFromSemantic(
  node: Extract<SemanticInline, { type: 'link' }>,
  source: string,
  shift: number,
  range: SourceRange,
): MarkdownInlineNode {
  if (node.origin === 'gfm-autolink' && isInvalidAngleAutolink(node, source)) {
    return { type: 'text', range, value: node.children.map(semanticInlineText).join('') }
  }
  if (node.origin === 'gfm-autolink') {
    return {
      type: 'link',
      range,
      url: node.sourceUrl,
      title: node.title,
      children: [{ type: 'text', range, value: node.sourceValue }],
    }
  }
  return {
    type: 'link',
    range,
    url: node.url,
    title: node.title,
    children: inlinesFromSemantic(node.children, source, shift),
  }
}

function compactCodeMap(map: CodeMap): CodeMap {
  const runs: CodeRun[] = []
  for (const run of map.runs) appendCodeRun(runs, run)
  return { ...map, runs }
}

function appendCodeRun(runs: CodeRun[], run: CodeRun): void {
  const previous = runs.at(-1)
  if (
    previous?.kind === 'copy' &&
    run.kind === 'copy' &&
    previous.valueStart + previous.length === run.valueStart &&
    previous.tokenOffset + previous.length === run.tokenOffset
  ) {
    runs[runs.length - 1] = { ...previous, length: previous.length + run.length }
    return
  }
  runs.push(run)
}

function isInvalidAngleAutolink(
  node: Extract<SemanticInline, { type: 'link' }>,
  source: string,
): boolean {
  return source[node.range.start - 1] === '<' && source[node.range.end] === '>'
}

function sourceLineEnding(start: number, source: string): string {
  if (source.startsWith('\r\n', start)) return '\r\n'
  if (source[start] === '\r') return '\r'
  return '\n'
}

function semanticInlineText(node: SemanticInline): string {
  switch (node.type) {
    case 'text':
    case 'html':
    case 'math':
    case 'code':
      return node.value
    case 'emphasis':
    case 'strong':
    case 'delete':
    case 'link':
      return node.children.map(semanticInlineText).join('')
    case 'break':
      return node.hard ? '' : '\n'
    case 'image':
      return node.alt
    case 'footnoteReference':
      return node.identifier
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function codeBlockValue(node: Extract<SemanticBlock, { type: 'code' }>, source: string): string {
  const endings = source.slice(node.range.start, node.range.end).matchAll(/\r\n|\r|\n/g)
  if (node.fence !== 'indented') endings.next()
  // Native values already remove container prefixes and fence indentation.
  return node.value.replace(/\n/g, (newline) => endings.next().value?.[0] ?? newline)
}
