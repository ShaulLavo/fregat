import { describe, expect, test } from 'vitest'

import { sourcePoint } from '../positions'
import {
  childNodesOf,
  type MarkdownBlockNode,
  type MarkdownLinkNode,
  type MarkdownNode,
} from '../semantic-ir'
import { createTreeSitterDocument } from '../tree-sitter-session'

function parse(source: string): readonly MarkdownBlockNode[] {
  const document = createTreeSitterDocument()
  try {
    return document.transform(document.parse(source), source)
  } finally {
    document.dispose?.()
  }
}

function collectLinks(nodes: readonly MarkdownNode[], found: MarkdownLinkNode[]): void {
  for (const node of nodes) {
    if (node.type === 'link') found.push(node)
    const children = childNodesOf(node)
    if (children) collectLinks(children, found)
  }
}

function links(blocks: readonly MarkdownBlockNode[]): MarkdownLinkNode[] {
  const found: MarkdownLinkNode[] = []
  collectLinks(blocks, found)
  return found
}

function positionOf(source: string, node: MarkdownNode | undefined) {
  if (!node?.range) return undefined
  return {
    start: sourcePoint(source, node.range.start),
    end: sourcePoint(source, node.range.end),
  }
}

const literalUrl = 'https://example.test/a&amp;b_c'
const prefix = '😀前 &amp; \\* [x('
const literalSource = `${prefix}${literalUrl})]`
const quotedPrefix = '> 😀 &amp; [x('
const repeatedLine = `${quotedPrefix}${literalUrl})]`
const crlfSource = `${repeatedLine}\r\n${repeatedLine}`

describe('GFM literal autolink token positions', () => {
  test('literal URLs map to their complete source tokens with literal spelling', () => {
    const [link] = links(parse(literalSource))
    expect(link?.url).toBe(literalUrl)
    expect(positionOf(literalSource, link)).toEqual({
      start: { line: 1, column: prefix.length + 1, offset: prefix.length },
      end: {
        line: 1,
        column: prefix.length + literalUrl.length + 1,
        offset: prefix.length + literalUrl.length,
      },
    })
    expect(link?.children[0]?.range).toEqual(link?.range)
    expect(link?.range && literalSource.slice(link.range.start, link.range.end)).toBe(literalUrl)
  })

  test('CRLF and container prefixes retain separate identical occurrences', () => {
    const found = links(parse(crlfSource))
    expect(found).toHaveLength(2)
    expect(found.map((link) => link.url)).toEqual([literalUrl, literalUrl])
    expect(found.map((link) => positionOf(crlfSource, link))).toEqual(
      [0, 1].map((index) => ({
        start: {
          line: index + 1,
          column: quotedPrefix.length + 1,
          offset: index * (repeatedLine.length + 2) + quotedPrefix.length,
        },
        end: {
          line: index + 1,
          column: quotedPrefix.length + literalUrl.length + 1,
          offset: index * (repeatedLine.length + 2) + quotedPrefix.length + literalUrl.length,
        },
      })),
    )
  })

  test('UTF16 offsets preserve astral characters and lone surrogates', () => {
    const start = '😀\ud800 [x('
    const url = 'https://example.test/🦀'
    const source = `${start}${url})]`
    const [link] = links(parse(source))
    expect(positionOf(source, link)?.start).toEqual({
      line: 1,
      column: start.length + 1,
      offset: start.length,
    })
    expect(positionOf(source, link)?.end).toEqual({
      line: 1,
      column: start.length + url.length + 1,
      offset: start.length + url.length,
    })
    expect(link?.children).toEqual([
      { type: 'text', value: 'https://example.test/🦀', range: link?.range },
    ])
  })

  test('identical literal links in one paragraph retain their token occurrences', () => {
    const token = '[x(https://example.test/a)]'
    const source = `${token} ${token}`
    const found = links(parse(source))
    expect(found).toHaveLength(2)
    expect(found.map((link) => positionOf(source, link))).toEqual(
      [0, token.length + 1].map((offset) => ({
        start: { line: 1, column: offset + 4, offset: offset + 3 },
        end: { line: 1, column: offset + token.length - 1, offset: offset + token.length - 2 },
      })),
    )
    expect(found.map((link) => link.children[0]?.range)).toEqual(found.map((link) => link.range))
  })

  test.each([
    ['www.example.test/a', 'http://www.example.test/a'],
    ['user@example.test', 'mailto:user@example.test'],
    ['https://example.test/a', 'https://example.test/a'],
  ])('positions literal URL and email tokens: %s', (token, url) => {
    const source = `[x(${token})]`
    const [link] = links(parse(source))
    expect(link?.url).toBe(url)
    expect(positionOf(source, link)).toEqual({
      start: { line: 1, column: 4, offset: 3 },
      end: { line: 1, column: token.length + 4, offset: token.length + 3 },
    })
    expect(link?.children[0]?.range).toEqual(link?.range)
  })

  test.each([
    'user&commat;example.test',
    'https&colon;//example.test/a',
    'https&#58;//example.test/a',
    'https&#x3a;//example.test/a',
  ])('does not falsely autolink entity-encoded scheme or email syntax: %s', (token) => {
    expect(links(parse(`[x(${token})]`))).toEqual([])
  })

  test('positioned Markdown, angle and literal links keep exact bounds', () => {
    const source = '[label](https://example.test/a) <https://example.test/b> https://example.test/c'
    const found = links(parse(source))
    expect(found.map((link) => link.url)).toEqual([
      'https://example.test/a',
      'https://example.test/b',
      'https://example.test/c',
    ])
    for (const link of found) {
      expect(link.range?.start).toBeGreaterThanOrEqual(0)
      expect(link.range?.end).toBeLessThanOrEqual(source.length)
    }
  })
})
