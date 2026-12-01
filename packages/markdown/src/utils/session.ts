import {
  endsInUnclosedFence,
  groupRootNodes,
  markIncompleteLinks,
  publishBlock,
  scanNodeFeatures,
  type MarkdownBlock,
  type NodeGroup,
} from './blocks'
import {
  insertNestedCloser,
  insertedRepairIsLiteral,
  nestedStrongRepair,
  visibleRepairIsLiteral,
} from './heal'
import { holdTail } from './hold'
import { countLines, sourcePoint } from './positions'
import { remendWithOrigins } from './remend-origin'
import { beginRepair, toAuthoredOffset, type TrackedText } from './repair-origin'
import {
  childNodesOf,
  type MarkdownBlockNode,
  type MarkdownNode,
  type MarkdownTransform,
} from './semantic-ir'
import { createTreeSitterDocument } from './tree-sitter-session'

export type MarkdownSessionOptions = {
  readonly transforms?: readonly MarkdownTransform[]
  readonly parser?: MarkdownParser
}

export type MarkdownParser = {
  parse(text: string, offset?: number): readonly MarkdownBlockNode[]
  transform(blocks: readonly MarkdownBlockNode[], source: string): readonly MarkdownBlockNode[]
  reset?: () => void
  dispose?: () => void
}

export type MarkdownUpdateOptions = {
  /** Hold or close unfinished syntax at the tail. On for a stream, off for a settled document. */
  readonly heal: boolean
}

export type MarkdownSession = {
  update(text: string, options: MarkdownUpdateOptions): readonly MarkdownBlock[]
  dispose(): void
}

export type MarkdownSessionFactory = (options?: MarkdownSessionOptions) => MarkdownSession

export type MarkdownSessionAcquirer = (
  options?: MarkdownSessionOptions,
) => MarkdownSession | Promise<MarkdownSession>

const EMPTY_BLOCKS: readonly MarkdownBlock[] = []

type LastUpdate = {
  readonly blocks: readonly MarkdownBlock[]
  readonly heal: boolean
  readonly text: string
}

type Tail = {
  readonly input: TrackedText
  readonly fileValue: string
  readonly nodes: readonly MarkdownBlockNode[]
  readonly start: number
}

/** Definitions and footnotes reach across the whole document, so no prefix is ever settled. */
const FOOTNOTE = /\[\^[^\]\n]+\]/u

/**
 * One retained Tree-sitter session per rendered document. Every update parses
 * only the text after the last settled block, shifts the new nodes to absolute
 * UTF-16 ranges, and settles everything but the final block. Settled blocks keep
 * their nodes for as long as the text still starts with their source.
 *
 * Healing happens after settling and only to the final block: the settled
 * text is always the author's, so a block never goes stale when the stream
 * ends and healing stops. Call `dispose()` when the owning consumer unmounts.
 */
export function createMarkdownSession(options: MarkdownSessionOptions = {}): MarkdownSession {
  const parser = options.parser ?? createTreeSitterDocument(options.transforms)
  let settled: MarkdownBlock[] = []
  let last: LastUpdate | null = null
  let disposed = false

  return {
    update(text, { heal }) {
      if (disposed) throw disposedSessionError()
      if (last && last.text === text && last.heal === heal) return last.blocks

      if (text.length === 0) {
        settled = []
        parser.reset?.()
        last = { blocks: EMPTY_BLOCKS, heal, text }
        return EMPTY_BLOCKS
      }
      const blocks = parse(text, heal)
      last = { blocks, heal, text }

      return blocks
    },
    dispose() {
      if (disposed) return
      disposed = true
      settled = []
      last = null
      parser.dispose?.()
    },
  }

  function parse(text: string, heal: boolean): readonly MarkdownBlock[] {
    const edited = last !== null && !text.startsWith(last.text)
    const truncated = last !== null && text.length < last.text.length && last.text.startsWith(text)
    settled = reusableBlocks(settled, text, edited, truncated)
    let prefix = settled.at(-1)
    let prefixEnd = prefix?.end ?? 0
    if (!isIncrementallyParsable(text.slice(prefixEnd))) {
      settled = []
      return [wholeDocument(parser, text, heal)]
    }
    if (hasDefinition(settled)) {
      settled = []
      return [wholeDocument(parser, text, heal)]
    }

    let children = parseFrom(parser, text, prefixEnd)
    if (children.length === 0 && prefix) {
      // Without a following node, the last settled block becomes the tail.
      settled.pop()
      prefix = settled.at(-1)
      prefixEnd = prefix?.end ?? 0
      children = parseFrom(parser, text, prefixEnd)
    }
    if (containsDefinition(children)) {
      settled = []
      return [wholeDocument(parser, text, heal)]
    }
    const groups = groupRootNodes(children, prefixEnd, text.length, text)
    for (const group of groups.slice(0, -1)) {
      settled.push(settledBlock(group, text, settled.at(-1)?.endLine ?? 0))
    }
    const tailStart = settled.at(-1)?.end ?? prefixEnd
    const tail: Tail = {
      input: identityInput(text, tailStart),
      fileValue: text,
      nodes: groups.at(-1)?.nodes ?? [],
      start: tailStart,
    }

    return settled.concat([tailBlock(heal ? healedTail(parser, tail) : tail, heal)])
  }
}

function isIncrementallyParsable(suffix: string): boolean {
  if (suffix.includes('\r')) return false
  if (suffix.includes('\uFEFF')) return false

  return !FOOTNOTE.test(suffix)
}

function hasDefinition(blocks: readonly MarkdownBlock[]): boolean {
  return blocks.some((block) => containsDefinition(block.nodes))
}

function containsDefinition(nodes: readonly MarkdownNode[]): boolean {
  for (const node of nodes) {
    if (node.type === 'definition') return true
    const children = childNodesOf(node)
    if (children && containsDefinition(children)) return true
  }

  return false
}

/** Edits can change the previous block through lazy continuation or table delimiters. */
function reusableBlocks(
  blocks: MarkdownBlock[],
  text: string,
  edited: boolean,
  truncated: boolean,
): MarkdownBlock[] {
  let count = 0
  for (const block of blocks) {
    if (!text.startsWith(block.source, block.start)) break
    count += 1
  }
  // Trimming a block's trailing separator leaves its preceding boundary unchanged.
  const truncatedBlockEnd = truncated ? blocks[count]?.nodes.at(-1)?.range?.end : undefined
  const separatedTail =
    truncated && count === blocks.length && blocks.at(-1)?.source.endsWith('\n\n')
  if (
    edited &&
    !separatedTail &&
    (truncatedBlockEnd === undefined || text.length < truncatedBlockEnd)
  )
    count = Math.max(0, count - 1)
  if (count === blocks.length) return blocks

  return blocks.slice(0, count)
}

/** Parses `fileValue` from `offset`, a line start, and reports document-prepared ranges. */
function parseFrom(
  parser: MarkdownParser,
  fileValue: string,
  offset: number,
): readonly MarkdownBlockNode[] {
  const suffix = offset === 0 ? fileValue : fileValue.slice(offset)
  const nodes = parser.parse(suffix, offset)
  return parser.transform(nodes, fileValue)
}

function wholeDocument(parser: MarkdownParser, text: string, heal: boolean): MarkdownBlock {
  const tail: Tail = {
    input: identityInput(text, 0),
    fileValue: text,
    nodes: parseFrom(parser, text, 0),
    start: 0,
  }

  return tailBlock(heal ? healedTail(parser, tail) : tail, heal)
}

/**
 * Re-parses the tail with an ambiguous trailing construct held back and
 * unfinished syntax closed. Text that stops inside a fence is left alone: the
 * only place a closer could go is inside the code.
 */
function healedTail(parser: MarkdownParser, tail: Tail): Tail {
  if (endsInUnclosedFence(tail.nodes, tail.fileValue)) return tail

  const source = tail.fileValue.slice(tail.start)
  const held = holdTail(tail.input, tail.nodes)
  const healed = remendWithOrigins(held)
  let prepared = healed.text === source ? tail : parseTail(parser, tail, healed)
  if (visibleTailRepairIsLiteral(held.text, healed.text, prepared.nodes))
    prepared = parseTail(parser, tail, held)
  const repair = nestedStrongRepair(prepared.fileValue, prepared.nodes)
  if (!repair) return prepared
  const repaired = insertNestedCloser(prepared.input, repair)
  const result = parseTail(parser, prepared, repaired)
  return insertedRepairIsLiteral(result.nodes, repair.offset, repair.offset + repair.closers.length)
    ? prepared
    : result
}

function visibleTailRepairIsLiteral(
  source: string,
  repaired: string,
  nodes: readonly MarkdownBlockNode[],
): boolean {
  if (visibleRepairIsLiteral(source, repaired, nodes)) return true
  if (!repaired.startsWith(source)) return false
  const suffix = repaired.slice(source.length)
  if (!/^[*_~`]+$/u.test(suffix)) return false
  const leaf = lastAuthoredLeaf(nodes.at(-1))
  return leaf?.type === 'text' && leaf.value.endsWith(suffix)
}

function lastAuthoredLeaf(node: MarkdownNode | undefined): MarkdownNode | undefined {
  if (!node) return node
  const children = childNodesOf(node)
  if (!children) return node
  // Padded table cells have no source and cannot hide an appended literal marker.
  const child = children.findLast(
    (entry) => entry.type !== 'tableCell' || entry.range !== null || entry.children.length > 0,
  )
  return child ? lastAuthoredLeaf(child) : node
}

function parseTail(parser: MarkdownParser, tail: Tail, input: TrackedText): Tail {
  const fileValue = tail.fileValue.slice(0, tail.start) + input.text
  return {
    input,
    fileValue,
    nodes: parseFrom(parser, fileValue, tail.start),
    start: tail.start,
  }
}

function settledBlock(group: NodeGroup, text: string, lineBefore: number): MarkdownBlock {
  const source = text.slice(group.start, group.end)
  const features = scanNodeFeatures(group.nodes)

  return publishBlock(identityInput(text, group.start, group.end), group.nodes, {
    endLine: lineBefore + countLines(source),
    hasHtml: features.html,
    hasMath: features.math,
    key: group.start,
    lastNodeType: group.nodes.at(-1)?.type ?? null,
    openFence: false,
    settled: true,
  })
}

function tailBlock({ input, fileValue, nodes, start }: Tail, streaming: boolean): MarkdownBlock {
  const marked = streaming ? markIncompleteLinks(nodes) : nodes
  const features = scanNodeFeatures(marked)

  return publishBlock(input, marked, {
    endLine: 0,
    hasHtml: features.html,
    hasMath: features.math,
    key: start,
    lastNodeType: marked.at(-1)?.type ?? null,
    openFence: streaming && endsInUnclosedFence(marked, fileValue),
    settled: false,
  })
}

function identityInput(fileValue: string, start: number, end = fileValue.length): TrackedText {
  return beginRepair({
    text: fileValue.slice(start, end),
    start: toAuthoredOffset(start),
    point: sourcePoint(fileValue, start),
  })
}

function disposedSessionError(): TypeError {
  return Object.assign(new TypeError('Markdown session is disposed'), {
    code: 'MARKDOWN_SESSION_DISPOSED',
    status: 500,
    why: 'A Markdown session received an update after it was disposed.',
    fix: 'Stop calling update after disposing the session.',
    internal: { state: 'disposed' },
  })
}
