import { isUnclosedFencedCode } from './fence'
import { trackOpenHtmlTags } from './html-tags'
import { lineStartOffset } from './positions'
import type { TrackedText } from './repair-origin'
import {
  childNodesOf,
  mapBlockInlines,
  type MarkdownBlockNode,
  type MarkdownCodeBlockNode,
  type MarkdownInlineNode,
  type MarkdownNode,
} from './semantic-ir'

/**
 * A run of top-level nodes rendered as one unit. Settled blocks are immutable:
 * their source can only be extended after them, never changed, so their nodes
 * and their rendered output are reused for the rest of the message.
 */
export type MarkdownBlock = {
  /** Start offset in the source; stable for a settled block, so it doubles as the block key. */
  readonly key: number
  readonly start: number
  /** Exclusive end offset. The tail block always ends at the end of the text. */
  readonly end: number
  /** Newlines in the text before `end`, for shifting suffix positions. */
  readonly endLine: number
  readonly source: string
  /** Authored window and repair provenance for projecting prepared ranges at DOM emission. */
  readonly input: TrackedText
  /** Transformed semantic IR nodes, ready for direct DOM emission. */
  readonly nodes: readonly MarkdownBlockNode[]
  readonly settled: boolean
  readonly hasHtml: boolean
  readonly hasMath: boolean
  /** The tail ends inside a fence that has not closed yet. */
  readonly openFence: boolean
  readonly lastNodeType: string | null
}

const MAX_NODES_PER_OPEN_TAG = 32

export type NodeGroup = {
  readonly nodes: MarkdownBlockNode[]
  readonly start: number
  readonly end: number
}

/**
 * Cuts root children into groups at boundaries where no raw HTML tag is left
 * open. Every boundary is a line start, so a group's source always parses the
 * same on its own as it did in context.
 */
export function groupRootNodes(
  children: readonly MarkdownBlockNode[],
  start: number,
  end: number,
  source: string,
): NodeGroup[] {
  const groups: NodeGroup[] = []
  const openTags: string[] = []
  let current: MarkdownBlockNode[] = []
  let currentStart = start

  for (const node of children) {
    const lineStart = node.range === null ? null : lineStartOffset(source, node.range.start)
    // A tag nobody closes must not pin the rest of the document into one block.
    if (current.length >= MAX_NODES_PER_OPEN_TAG) openTags.length = 0
    if (current.length > 0 && openTags.length === 0 && lineStart !== null) {
      groups.push({ nodes: current, start: currentStart, end: lineStart })
      current = []
      currentStart = lineStart
    }
    current.push(node)
    if (node.type === 'html') trackOpenHtmlTags(openTags, node.value)
  }
  if (current.length > 0) groups.push({ nodes: current, start: currentStart, end })

  return groups
}

export type NodeFeatures = {
  readonly html: boolean
  readonly math: boolean
}

/** Which deferred rendering stages a group of nodes needs. */
export function scanNodeFeatures(nodes: readonly MarkdownBlockNode[]): NodeFeatures {
  const found = { html: false, math: false }
  for (const node of nodes) scanNode(node, found)
  return found
}

function scanNode(node: MarkdownNode, found: { html: boolean; math: boolean }): void {
  if (node.type === 'html') found.html = true
  if (
    node.type === 'math' ||
    node.type === 'inlineMath' ||
    (node.type === 'code' && 'fence' in node && node.language === 'math')
  ) {
    found.math = true
  }
  if (found.html && found.math) return
  const children = childNodesOf(node)
  if (!children) return
  for (const child of children) scanNode(child, found)
}

/** The placeholder destination the healer gives a link whose URL has not arrived. */
const INCOMPLETE_LINK_URL = 'streamdown:incomplete-link'

/**
 * Whether the last fence in the tail runs to the end of the text without a
 * closing line. Read off the parsed nodes so fences inside blockquotes and
 * list items count too.
 */
export function endsInUnclosedFence(nodes: readonly MarkdownBlockNode[], text: string): boolean {
  const code = lastCode(nodes)
  if (!code?.range) return false
  if (code.range.end < text.trimEnd().length) return false
  return isUnclosedFencedCode(text.slice(code.range.start, code.range.end))
}

function lastCode(nodes: readonly MarkdownBlockNode[]): MarkdownCodeBlockNode | null {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]
    if (!node) continue
    if (node.type === 'code') return node
    const nested = nestedLastCode(node)
    if (nested) return nested
  }
  return null
}

function nestedLastCode(node: MarkdownBlockNode): MarkdownCodeBlockNode | null {
  if (node.type === 'quote' || node.type === 'footnoteDefinition') {
    return lastCode(node.children)
  }
  if (node.type !== 'list') return null
  for (let index = node.items.length - 1; index >= 0; index -= 1) {
    const item = node.items[index]
    if (!item) continue
    const found = lastCode(item.children)
    if (found) return found
  }
  return null
}

/** A link whose destination has not arrived is flagged so the renderer keeps it inert. */
export function markIncompleteLinks(
  nodes: readonly MarkdownBlockNode[],
): readonly MarkdownBlockNode[] {
  return mapBlockInlines(nodes, markInlineLinks)
}

function markInlineLinks(nodes: readonly MarkdownInlineNode[]): readonly MarkdownInlineNode[] {
  let changed = false
  const next = nodes.map((node) => {
    const updated = markInlineLink(node)
    if (updated !== node) changed = true
    return updated
  })
  return changed ? next : nodes
}

function markInlineLink(node: MarkdownInlineNode): MarkdownInlineNode {
  if (node.type === 'link') {
    const children = markInlineLinks(node.children)
    if (node.url === INCOMPLETE_LINK_URL) {
      return { ...node, url: '', incomplete: true, children }
    }
    return children === node.children ? node : { ...node, children }
  }
  if (node.type !== 'emphasis' && node.type !== 'strong' && node.type !== 'delete') return node
  const children = markInlineLinks(node.children)
  return children === node.children ? node : { ...node, children }
}

export function publishBlock(
  input: TrackedText,
  nodes: readonly MarkdownBlockNode[],
  metadata: Omit<MarkdownBlock, 'source' | 'start' | 'end' | 'input' | 'nodes'>,
): MarkdownBlock {
  return {
    ...metadata,
    source: input.window.text,
    start: input.window.start,
    end: input.window.start + input.window.text.length,
    input,
    nodes,
  }
}
