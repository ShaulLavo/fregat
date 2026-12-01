import type {
  Data as MdastData,
  ListItem,
  Literal as MdastLiteral,
  PhrasingContent,
  Root,
  TableCell,
  TableRow,
} from 'mdast'

interface MathNode extends MdastLiteral {
  type: 'math'
  meta?: string | null | undefined
  data?: MdastData | undefined
}

interface InlineMathNode extends MdastLiteral {
  type: 'inlineMath'
  data?: MdastData | undefined
}

declare module 'mdast' {
  interface BlockContentMap {
    math: MathNode
  }

  interface PhrasingContentMap {
    inlineMath: InlineMathNode
  }

  interface RootContentMap {
    inlineMath: InlineMathNode
    math: MathNode
  }
}
import {
  init,
  MarkdownDocument,
  type SemanticBlock,
  type SemanticInline,
  type SemanticListItem,
  type SemanticSnapshot,
  type SemanticTableCell,
  type SemanticTableRow,
} from 'tree-sitter-md'
import { unified, type Plugin, type PluggableList } from 'unified'
import { Parser } from 'web-tree-sitter'

import { remarkCjkAutolinkBoundaries } from './cjk-autolinks'
import { remarkCodeMeta } from './code-meta'
import { attachInlineCodeSource } from './inline-code-source'
import type { MarkdownParser } from './session'

type FrozenTransformer = {
  runSync(root: Root, fileValue: string): Root
}

const subparsePlugin: Plugin<[], string, Root> = function () {
  // Plugins like remarkNormalizeListItemIndentation call `this.parse()` for small recovered fragments.
  this.parser = (source: string) =>
    parseTreeSitterMarkdown(source, { gfm: true, cjk: true, math: true })
}

const DEFAULT_TRANSFORMER: FrozenTransformer = unified()
  .use(subparsePlugin)
  .use(remarkCjkAutolinkBoundaries)
  .use(remarkCodeMeta)
  .freeze() as unknown as FrozenTransformer

const TRANSFORMER_CACHE = new WeakMap<PluggableList, FrozenTransformer>()

function getTransformer(remarkPlugins: PluggableList): FrozenTransformer {
  if (remarkPlugins.length === 0) return DEFAULT_TRANSFORMER
  const cached = TRANSFORMER_CACHE.get(remarkPlugins)
  if (cached) return cached
  const created = unified()
    .use(subparsePlugin)
    .use(remarkCjkAutolinkBoundaries)
    .use(remarkCodeMeta)
    .use(remarkPlugins)
    .freeze() as unknown as FrozenTransformer
  TRANSFORMER_CACHE.set(remarkPlugins, created)
  return created
}

export type TreeSitterMarkdownOptions = {
  readonly gfm?: boolean
  readonly cjk?: boolean
  readonly math?: boolean
}
export type TreeSitterMarkdownInitOptions = NonNullable<Parameters<typeof init>[0]> & {
  readonly parser?: Parameters<typeof Parser.init>[0]
}

type Range = SemanticBlock['range']
type SourcePositions = { readonly lines: readonly number[]; readonly source: string }
type MdastBlock = ListItem['children'][number]

export async function initializeTreeSitterMarkdown(options: TreeSitterMarkdownInitOptions = {}) {
  const { parser, ...nativeOptions } = options
  await Parser.init(parser)
  await init(nativeOptions)
}

/** One-shot parse for direct grammar and specification tests. */
export function parseTreeSitterMarkdown(
  source: string,
  options: TreeSitterMarkdownOptions = {},
): Root {
  const document = new MarkdownDocument({
    ...options,
    gfm: options.gfm ?? true,
    frontmatter: false,
  })
  try {
    document.setText(source)
    return snapshotToMdast(document.semantics(), source)
  } finally {
    document.dispose()
  }
}

/**
 * Creates a parser backed by one retained native `MarkdownDocument`.
 * Subsequent parses apply the minimal UTF-16 edit from the previous text
 * and reuse the native tree and leaf inline cache until `dispose()` runs.
 */
export function createTreeSitterProcessor(remarkPlugins: PluggableList = []): MarkdownParser {
  const document = new MarkdownDocument({
    gfm: true,
    frontmatter: false,
    cjk: true,
    math: true,
  })
  const transformer = getTransformer(remarkPlugins)
  let currentText = ''
  let initialized = false
  let disposed = false
  let lastSnapshot: SemanticSnapshot | null = null

  function parse(source: string): Root {
    if (disposed) throw disposedDocumentError()
    syncDocument(source)
    const snapshot = lastSnapshot ?? document.semantics()
    lastSnapshot = snapshot
    return snapshotToMdast(snapshot, source)
  }

  function syncDocument(source: string): void {
    if (!initialized) {
      document.setText(source)
      currentText = source
      initialized = true
      lastSnapshot = null
      return
    }
    if (source === currentText) return
    applyDocumentChange(source)
    currentText = source
    lastSnapshot = null
  }

  function applyDocumentChange(source: string): void {
    if (source.startsWith(currentText)) {
      document.edit(currentText.length, currentText.length, source.slice(currentText.length))
      return
    }
    const edit = diffTextEdit(currentText, source)
    if (edit.start === 0 && edit.oldEnd === currentText.length) {
      document.setText(source)
      return
    }
    document.edit(edit.start, edit.oldEnd, edit.inserted)
  }

  return {
    parse,
    runSync(root: Root, fileValue: string): Root {
      if (disposed) throw disposedDocumentError()
      return transformer.runSync(root, fileValue)
    },
    reset(): void {
      if (disposed || !initialized || currentText.length === 0) return
      document.setText('')
      currentText = ''
      lastSnapshot = null
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      currentText = ''
      lastSnapshot = null
      document.dispose()
    },
  }
}

function snapshotToMdast(snapshot: SemanticSnapshot, source: string): Root {
  const positions = sourcePositions(source)
  return {
    type: 'root',
    position: nodePosition(snapshot.root.range, positions),
    children: snapshot.root.children.map((node) => blockToMdast(node, positions)),
  }
}

function diffTextEdit(previous: string, next: string) {
  const limit = Math.min(previous.length, next.length)
  let start = 0
  while (start < limit && previous.charCodeAt(start) === next.charCodeAt(start)) start += 1
  let oldEnd = previous.length
  let newEnd = next.length
  while (
    oldEnd > start &&
    newEnd > start &&
    previous.charCodeAt(oldEnd - 1) === next.charCodeAt(newEnd - 1)
  ) {
    oldEnd -= 1
    newEnd -= 1
  }
  return { start, oldEnd, inserted: next.slice(start, newEnd) }
}

function disposedDocumentError(): TypeError {
  return Object.assign(new TypeError('Markdown document is disposed'), {
    code: 'MARKDOWN_DOCUMENT_DISPOSED',
    status: 500,
    why: 'A Markdown session parsed text after its native document handle was disposed.',
    fix: 'Keep updates inside the mounted session lifetime.',
    internal: { state: 'disposed' },
  })
}

function blockToMdast(node: SemanticBlock, positions: SourcePositions): MdastBlock {
  const position = nodePosition(node.range, positions)
  switch (node.type) {
    case 'paragraph':
      return {
        type: 'paragraph',
        position,
        children: inlinesToMdast(node.children, positions),
      }
    case 'heading':
      return {
        type: 'heading',
        position,
        depth: node.depth,
        children: inlinesToMdast(node.children, positions),
      }
    case 'quote':
      return {
        type: 'blockquote',
        position,
        children: node.children.map((child) => blockToMdast(child, positions)),
      }
    case 'list':
      return {
        type: 'list',
        position,
        ordered: node.ordered,
        start: node.start,
        spread: node.spread,
        children: node.items.map((item) => itemToMdast(item, positions)),
      }
    case 'code':
      return {
        type: 'code',
        position,
        value: codeBlockValue(node, positions.source),
        lang: node.language,
        meta: node.meta,
      }
    case 'html':
      return { type: 'html', position, value: node.value }
    case 'math':
      return {
        type: 'math',
        position,
        value: node.value,
        meta: node.meta,
        data: {
          hName: 'pre',
          hChildren: [
            {
              type: 'element',
              tagName: 'code',
              properties: { className: ['language-math', 'math-display'] },
              children: [{ type: 'text', value: node.value }],
            },
          ],
        },
      }
    case 'thematicBreak':
      return { type: 'thematicBreak', position }
    case 'table':
      return {
        type: 'table',
        position,
        align: node.align.slice(),
        children: node.rows.map((row) => rowToMdast(row, positions)),
      }
    case 'definition':
      return {
        type: 'definition',
        position,
        identifier: node.identifier,
        url: node.url,
        title: node.title,
      }
    case 'footnoteDefinition':
      return {
        type: 'footnoteDefinition',
        position,
        identifier: node.identifier,
        children: node.children.map((child) => blockToMdast(child, positions)),
      }
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function isInvalidAngleAutolink(
  node: Extract<SemanticInline, { type: 'link' }>,
  source: string,
): boolean {
  return source[node.range.start - 1] === '<' && source[node.range.end] === '>'
}

function sourceLineEnding(start: number, source: string) {
  if (source.startsWith('\r\n', start)) return '\r\n'
  if (source[start] === '\r') return '\r'
  return '\n'
}

function inlineText(node: SemanticInline): string {
  switch (node.type) {
    case 'text':
    case 'html':
    case 'math':
      return node.value
    case 'code':
      return node.value
    case 'emphasis':
    case 'strong':
    case 'delete':
    case 'link':
      return node.children.map(inlineText).join('')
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

function codeBlockValue(node: Extract<SemanticBlock, { type: 'code' }>, source: string) {
  const endings = source.slice(node.range.start, node.range.end).matchAll(/\r\n|\r|\n/g)
  if (node.fence !== 'indented') endings.next()

  // Native values already remove container prefixes and fence indentation.
  return node.value.replace(/\n/g, (newline) => endings.next().value?.[0] ?? newline)
}

function inlinesToMdast(nodes: readonly SemanticInline[], positions: SourcePositions) {
  return nodes.map((node) => inlineToMdast(node, positions))
}

function inlineToMdast(node: SemanticInline, positions: SourcePositions): PhrasingContent {
  const position = nodePosition(node.range, positions)
  switch (node.type) {
    case 'text':
    case 'html':
      return { type: node.type, position, value: node.value }
    case 'code':
      return codeToMdast(node, positions)
    case 'math':
      return {
        type: 'inlineMath',
        position,
        value: node.value,
        data: {
          hName: 'code',
          hProperties: { className: ['language-math', 'math-inline'] },
          hChildren: [{ type: 'text', value: node.value }],
        },
      }
    case 'emphasis':
    case 'strong':
    case 'delete':
      return {
        type: node.type,
        position,
        children: inlinesToMdast(node.children, positions),
      }
    case 'break':
      return node.hard
        ? { type: 'break', position }
        : {
            type: 'text',
            position,
            value: sourceLineEnding(node.range.start, positions.source),
          }
    case 'link':
      if (node.origin === 'gfm-autolink' && isInvalidAngleAutolink(node, positions.source))
        return {
          type: 'text',
          position,
          value: node.children.map(inlineText).join(''),
        }

      return {
        type: 'link',
        position,
        url: node.origin === 'gfm-autolink' ? node.sourceUrl : node.url,
        title: node.title,
        children:
          node.origin === 'gfm-autolink'
            ? [
                {
                  type: 'text',
                  position: nodePosition(node.range, positions),
                  value: node.sourceValue,
                },
              ]
            : inlinesToMdast(node.children, positions),
      }
    case 'image':
      return { type: 'image', position, url: node.url, title: node.title, alt: node.alt }
    case 'footnoteReference':
      return { type: 'footnoteReference', position, identifier: node.identifier }
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function codeToMdast(
  node: Extract<SemanticInline, { type: 'code' }>,
  positions: SourcePositions,
): Extract<PhrasingContent, { type: 'inlineCode' }> {
  const result: Extract<PhrasingContent, { type: 'inlineCode' }> = {
    type: 'inlineCode',
    position: nodePosition(node.range, positions),
    value: node.sourceValue,
  }
  attachInlineCodeSource(result, node.sourceMap)
  return result
}

function itemToMdast(node: SemanticListItem, positions: SourcePositions): ListItem {
  return {
    type: 'listItem',
    position: nodePosition(node.range, positions),
    spread: node.spread,
    checked: node.checked,
    children: node.children.map((child) => blockToMdast(child, positions)),
  }
}

function rowToMdast(node: SemanticTableRow, positions: SourcePositions): TableRow {
  return {
    type: 'tableRow',
    position: nodePosition(node.range, positions),
    children: node.cells.map((cell) => cellToMdast(cell, positions)),
  }
}

function cellToMdast(node: SemanticTableCell, positions: SourcePositions): TableCell {
  return {
    type: 'tableCell',
    position: node.range === null ? undefined : nodePosition(node.range, positions),
    children: inlinesToMdast(node.children, positions),
  }
}

function sourcePositions(source: string): SourcePositions {
  const lines = [0]
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (character !== '\r' && character !== '\n') continue
    if (character === '\r' && source[index + 1] === '\n') index += 1
    lines.push(index + 1)
  }
  return { lines, source }
}

function nodePosition(range: Range, positions: SourcePositions) {
  return { start: sourcePoint(range.start, positions), end: sourcePoint(range.end, positions) }
}

function sourcePoint(offset: number, { lines }: SourcePositions) {
  let low = 0
  let high = lines.length
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if ((lines[middle] ?? 0) <= offset) low = middle
    else high = middle
  }
  return { offset, line: low + 1, column: offset - (lines[low] ?? 0) + 1 }
}
