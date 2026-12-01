import {
  mapBlockInlines,
  type MarkdownBlockNode,
  type MarkdownInlineNode,
  type MarkdownLinkNode,
  type MarkdownTextNode,
  type SourceRange,
} from './semantic-ir'

const CJK_PUNCTUATION = new Set([
  '。',
  '．',
  '，',
  '、',
  '？',
  '！',
  '：',
  '；',
  '（',
  '）',
  '【',
  '】',
  '「',
  '」',
  '『',
  '』',
  '〈',
  '〉',
  '《',
  '》',
])

const AUTOLINK = /^(https?:\/\/|mailto:|www\.)/i

function isLiteralAutolink(link: MarkdownLinkNode): boolean {
  if (link.children.length !== 1) return false
  const [child] = link.children
  return child?.type === 'text' && child.value === link.url
}

function cjkPunctuationOffset(url: string): number | null {
  let offset = 0
  for (const character of url) {
    if (CJK_PUNCTUATION.has(character)) return offset
    offset += character.length
  }
  return null
}

/**
 * GFM's literal autolinks run until whitespace, so `https://x.dev。` swallows
 * the full-width period. Runs after GFM and splits the punctuation back out.
 */
export function cjkAutolinkBoundaries(
  blocks: readonly MarkdownBlockNode[],
): readonly MarkdownBlockNode[] {
  return mapBlockInlines(blocks, transformInlines)
}

function transformInlines(nodes: readonly MarkdownInlineNode[]): readonly MarkdownInlineNode[] {
  let output: MarkdownInlineNode[] | null = null
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!
    const split = splitAutolink(node)
    if (split) {
      output ??= nodes.slice(0, index)
      output.push(split[0], split[1])
      continue
    }
    const updated = transformInlineContainer(node)
    if (updated !== node) output ??= nodes.slice(0, index)
    if (output) output.push(updated)
  }
  return output ?? nodes
}

function transformInlineContainer(node: MarkdownInlineNode): MarkdownInlineNode {
  if (
    node.type !== 'emphasis' &&
    node.type !== 'strong' &&
    node.type !== 'delete' &&
    node.type !== 'link'
  )
    return node
  const children = transformInlines(node.children)
  return children === node.children ? node : { ...node, children }
}

function splitAutolink(
  node: MarkdownInlineNode,
): readonly [MarkdownLinkNode, MarkdownTextNode] | null {
  if (node.type !== 'link') return null
  if (!isLiteralAutolink(node) || !AUTOLINK.test(node.url)) return null
  const offset = cjkPunctuationOffset(node.url)
  if (offset === null || offset === 0) return null
  const url = node.url.slice(0, offset)
  const tail = node.url.slice(offset)
  const ranges = splitRange(node.range, offset, node.url.length)
  const trimmed: MarkdownLinkNode = {
    ...node,
    url,
    range: ranges.link,
    children: [{ type: 'text', value: url, range: ranges.link }],
  }
  const trailing: MarkdownTextNode = { type: 'text', value: tail, range: ranges.tail }
  return [trimmed, trailing]
}

function splitRange(
  range: SourceRange | null,
  offset: number,
  fullLength: number,
): { readonly link: SourceRange | null; readonly tail: SourceRange | null } {
  if (!range || range.end - range.start !== fullLength) return { link: range, tail: null }
  const split = range.start + offset
  return {
    link: { start: range.start, end: split },
    tail: { start: split, end: range.end },
  }
}
