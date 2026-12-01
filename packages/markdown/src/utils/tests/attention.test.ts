import { createHash } from 'node:crypto'

import { describe, expect, test } from 'vitest'

import { sourcePoint } from '../positions'
import {
  childNodesOf,
  type MarkdownBlockNode,
  type MarkdownInlineNode,
  type MarkdownNode,
} from '../semantic-ir'
import { createTreeSitterDocument } from '../tree-sitter-session'

import { independentAttentionCases, type AttentionCore } from './attention-commonmark'

function parse(source: string): readonly MarkdownBlockNode[] {
  const document = createTreeSitterDocument()
  try {
    return document.transform(document.parse(source), source)
  } finally {
    document.dispose?.()
  }
}

function inline(nodes: readonly MarkdownNode[]): string {
  return nodes.map(inlineNode).join('')
}

function inlineNode(node: MarkdownNode): string {
  if (node.type === 'text') return node.value
  if (node.type === 'code' && !('fence' in node)) return `<code>${node.value}</code>`
  if (node.type === 'inlineMath') return `<math>${node.value}</math>`
  const children = childNodesOf(node)
  if (!children) return ''
  const rendered = inline(children)
  if (node.type === 'emphasis') return `<em>${rendered}</em>`
  if (node.type === 'strong') return `<strong>${rendered}</strong>`
  if (node.type === 'delete') return `<del>${rendered}</del>`
  return rendered
}

describe('attention uses original delimiter-run lengths', () => {
  test.each([
    ['A ****sd** me**ssage.\n\n', 'A **<strong>sd</strong> me**ssage.'],
    ['A ****sd** me**ssage.\n\n\n\n', 'A **<strong>sd</strong> me**ssage.'],
    ['A ****sd*e**ssage.\n\n\n\n', 'A ***<em>sd</em>e**ssage.'],
    ['A ****sd*```\ne**ssage.\n\n\n\n', 'A ***<em>sd</em>```\ne**ssage.'],
    ['A **`*s]de**-` d*$x$$*_x$*```', 'A *<em><code>*s]de**-</code> d</em>$x$$<em>_x$</em>```'],
  ])('preserves independent allocation for %j', (source, expected) => {
    expect(inline(parse(source))).toBe(expected)
  })
})

describe('adjacent attention markers', () => {
  test.each(['a*_b*', 'a**_b**', '*a_*b'])('keeps %s literal', (source) => {
    expect(inline(parse(source))).toBe(source)
  })

  test('retains GFM tilde participation and ordinary mixed-marker nesting', () => {
    expect(inline(parse('*~~a~~*'))).toBe('<em><del>a</del></em>')
    expect(inline(parse('*_a_*'))).toBe('<em><em>a</em></em>')
  })
})

describe('CJK scalar tokenizer behavior', () => {
  test.each([
    ['日本語**強調。**続き', '日本語<strong>強調。</strong>続き'],
    ['中文**（强调）**文字', '中文<strong>（强调）</strong>文字'],
    ['**강조(괄호)**문장', '<strong>강조(괄호)</strong>문장'],
    ['𠮷**（字）**続き', '𠮷<strong>（字）</strong>続き'],
    ['漢\u{e0100}**（字）**続き', '漢\u{e0100}<strong>（字）</strong>続き'],
    ['a**b**🧑', 'a<strong>b</strong>🧑'],
    ['🧑**b**a', '🧑<strong>b</strong>a'],
    ['日本語~~古い。~~続き', '日本語<del>古い。</del>続き'],
  ])('preserves %j', (source, expected) => {
    expect(inline(parse(source))).toBe(expected)
  })
})

describe('token ownership and source fidelity', () => {
  test.each([
    ['A \\****sd** me**ssage.', 'A *<em><strong>sd</strong> me</em>*ssage.'],
    ['*a\\**', '<em>a*</em>'],
    ['日本語\\*\\*強調。\\*\\*続き', '日本語**強調。**続き'],
    ['`A ****sd** me**ssage.`', '<code>A ****sd** me**ssage.</code>'],
    ['**$$x*y$$**', '<strong><math>x*y</math></strong>'],
  ])('preserves escaping and occlusion for %j', (source, expected) => {
    expect(inline(parse(source))).toBe(expected)
  })

  test('accurate UTF16 source anchors survive CRLF, scalar pairs and malformed units', () => {
    const source = '> 😀\ud800 A ****sd**\r\n> me**ssage.'
    const blocks = parse(source)
    const allocations: MarkdownNode[] = []
    collect(blocks, allocations)
    expect(allocations).toHaveLength(1)
    const range = allocations[0]?.range
    expect(range).toBeDefined()
    expect({
      start: sourcePoint(source, range!.start),
      end: sourcePoint(source, range!.end),
    }).toEqual({
      start: { line: 1, column: 11, offset: 10 },
      end: { line: 1, column: 17, offset: 16 },
    })
    expect(source.slice(range!.start, range!.end)).toBe('**sd**')
    expect(inline(blocks)).toBe('😀\ud800 A **<strong>sd</strong>\r\nme**ssage.')
  })

  test('original runs remain owned inside link labels and nested emphasis', () => {
    expect(inline(parse('[A ****sd** me**ssage.](https://example.test)'))).toBe(
      'A **<strong>sd</strong> me**ssage.',
    )
    expect(inline(parse('a***b***c'))).toBe('a<em><strong>b</strong></em>c')
  })

  test('the rendered-core observation handles ordinary multiline code', () => {
    expect(coreParagraph(parse('`a\nb`'), 0)).toEqual([{ type: 'inlineCode', value: 'a b' }])
  })
})

function collect(nodes: readonly MarkdownNode[], allocations: MarkdownNode[]): void {
  for (const node of nodes) {
    if (node.type === 'strong' || node.type === 'emphasis') allocations.push(node)
    const children = childNodesOf(node)
    if (children) collect(children, allocations)
  }
}

describe('saved independent current-CommonMark paragraph expectations', () => {
  test.each(independentAttentionCases)('$id explicit scalar/LF control', (control) => {
    expect(coreParagraph(parse(control.scalarLfSource), control.paragraph)).toEqual(
      control.expected,
    )
  })

  test.each(independentAttentionCases)(
    '$id original units retain their source identity',
    (control) => {
      expect(
        createHash('sha256').update(Buffer.from(control.source, 'utf16le')).digest('hex'),
      ).toBe(control.sourceUtf16LeSha256)
      const blocks = parse(control.source)
      const lastEnd = blocks.at(-1)?.range?.end ?? 0
      expect(lastEnd).toBeLessThanOrEqual(control.source.length)
      expect(blocks.length).toBeGreaterThan(0)
    },
  )
})

function coreChildren(nodes: readonly MarkdownInlineNode[]): AttentionCore[] {
  const result: AttentionCore[] = []
  for (const node of nodes) {
    const projected = coreNode(node)
    for (const child of projected) appendCore(result, child)
  }
  return result
}

function appendCore(result: AttentionCore[], child: AttentionCore): void {
  const previous = result.at(-1)
  if (previous?.type === 'text' && child.type === 'text') {
    previous.value += child.value
    return
  }
  result.push(child)
}

function coreNode(node: MarkdownInlineNode): AttentionCore[] {
  if (node.type === 'text') return [{ type: 'text', value: node.value }]
  if (node.type === 'link') return coreChildren(node.children)
  if (node.type === 'emphasis') return [{ type: 'emphasis', children: coreChildren(node.children) }]
  if (node.type === 'strong') return [{ type: 'strong', children: coreChildren(node.children) }]
  if (node.type === 'code') {
    return [{ type: 'inlineCode', value: node.value.replace(/\r?\n|\r/g, ' ') }]
  }
  return expect.unreachable(`Unexpected core node ${node.type}`)
}

function coreParagraph(blocks: readonly MarkdownBlockNode[], index: number): AttentionCore[] {
  const paragraphs = blocks.filter((node) => node.type === 'paragraph')
  const node = paragraphs[index]
  if (!node || node.type !== 'paragraph') return expect.unreachable('Expected the saved paragraph')
  return coreChildren(node.children)
}
