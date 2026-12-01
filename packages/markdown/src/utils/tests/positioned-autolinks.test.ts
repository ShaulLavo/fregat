import type { Link, Root } from 'mdast'
import { visit } from 'unist-util-visit'
import { describe, expect, test } from 'vitest'

import { createTreeSitterProcessor } from '../tree-sitter-session'

function parse(source: string): Root {
  const processor = createTreeSitterProcessor()
  try {
    return processor.runSync(processor.parse(source), source)
  } finally {
    processor.dispose?.()
  }
}

function links(tree: Root): Link[] {
  const found: Link[] = []
  visit(tree, 'link', (link) => {
    found.push(link)
  })
  return found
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
    expect(link?.position).toEqual({
      start: { line: 1, column: prefix.length + 1, offset: prefix.length },
      end: {
        line: 1,
        column: prefix.length + literalUrl.length + 1,
        offset: prefix.length + literalUrl.length,
      },
    })
    expect(link?.children[0]?.position).toEqual(link?.position)
    expect(
      link?.position && literalSource.slice(link.position.start.offset, link.position.end.offset),
    ).toBe(literalUrl)
  })

  test('CRLF and container prefixes retain separate identical occurrences', () => {
    const found = links(parse(crlfSource))
    expect(found).toHaveLength(2)
    expect(found.map((link) => link.url)).toEqual([literalUrl, literalUrl])
    expect(found.map((link) => link.position)).toEqual(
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
    expect(link?.position?.start).toEqual({
      line: 1,
      column: start.length + 1,
      offset: start.length,
    })
    expect(link?.position?.end).toEqual({
      line: 1,
      column: start.length + url.length + 1,
      offset: start.length + url.length,
    })
    expect(link?.children).toEqual([
      { type: 'text', value: 'https://example.test/🦀', position: link?.position },
    ])
  })

  test('identical literal links in one paragraph retain their token occurrences', () => {
    const token = '[x(https://example.test/a)]'
    const source = `${token} ${token}`
    const found = links(parse(source))
    expect(found).toHaveLength(2)
    expect(found.map((link) => link.position)).toEqual(
      [0, token.length + 1].map((offset) => ({
        start: { line: 1, column: offset + 4, offset: offset + 3 },
        end: { line: 1, column: offset + token.length - 1, offset: offset + token.length - 2 },
      })),
    )
    expect(found.map((link) => link.children[0]?.position)).toEqual(
      found.map((link) => link.position),
    )
  })

  test.each([
    ['www.example.test/a', 'http://www.example.test/a'],
    ['user@example.test', 'mailto:user@example.test'],
    ['https://example.test/a', 'https://example.test/a'],
  ])('positions literal URL and email tokens: %s', (token, url) => {
    const [link] = links(parse(`[x(${token})]`))
    expect(link?.url).toBe(url)
    expect(link?.position).toEqual({
      start: { line: 1, column: 4, offset: 3 },
      end: { line: 1, column: token.length + 4, offset: token.length + 3 },
    })
    expect(link?.children[0]?.position).toEqual(link?.position)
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
      expect(link.position?.start.offset).toBeGreaterThanOrEqual(0)
      expect(link.position?.end.offset).toBeLessThanOrEqual(source.length)
    }
  })
})
