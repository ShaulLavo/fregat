import { createHash } from 'node:crypto'

import { describe, expect, test } from 'vitest'

import { observeBlocks } from '../../../test/qualification-node'
import { projectRange, sourcePoint } from '../positions'
import { childNodesOf, type MarkdownBlockNode, type MarkdownNode } from '../semantic-ir'
import { createMarkdownSession, type MarkdownSession } from '../session'
import { createTreeSitterDocument } from '../tree-sitter-session'

function parse(source: string): readonly MarkdownBlockNode[] {
  const document = createTreeSitterDocument()
  try {
    return document.transform(document.parse(source), source)
  } finally {
    document.dispose?.()
  }
}

function kinds(nodes: readonly MarkdownNode[]): MarkdownNode['type'][] {
  return nodes.flatMap((node) => {
    const children = childNodesOf(node)
    const own: MarkdownNode['type'][] = [node.type]
    return children ? own.concat(kinds(children)) : own
  })
}

describe('paragraph-scoped table rejection', () => {
  test.each([
    ['a|b\n|---\n|---|', ['paragraph']],
    ['|---\n|---|', ['table']],
    ['b\n|---|', ['table']],
    ['a|b\n|---\nb\n|---|', ['paragraph']],
    ['a|b\nx\nb\n|---|', ['paragraph', 'table']],
    ['a|b\n|---\n\nb\n|---|', ['paragraph', 'table']],
    ['a\nb\n|---|', ['paragraph', 'table']],
    ['b|c\n|---|', ['paragraph']],
  ])('retains independent block kinds for %j', (source, expected) => {
    expect(parse(source).map((node) => node.type)).toEqual(expected)
  })

  test('rejection retains the whole original paragraph and its positions', () => {
    const source = 'a|b\n|---\nb\n|---|'
    const [paragraph] = parse(source)
    expect(paragraph?.type).toBe('paragraph')
    expect({
      start: sourcePoint(source, paragraph!.range!.start),
      end: sourcePoint(source, paragraph!.range!.end),
    }).toEqual({
      start: { line: 1, column: 1, offset: 0 },
      end: { line: 4, column: 6, offset: 16 },
    })
    if (paragraph?.type !== 'paragraph') return
    expect(paragraph.children.every((child) => child.type === 'text')).toBe(true)
    expect(
      paragraph.children.map((child) => (child.type === 'text' ? child.value : '')).join(''),
    ).toBe(source)
    expect(sourcePoint(source, paragraph.children[0]!.range!.start)).toEqual({
      line: 1,
      column: 1,
      offset: 0,
    })
    expect(sourcePoint(source, paragraph.children.at(-1)!.range!.end)).toEqual({
      line: 4,
      column: 6,
      offset: 16,
    })
  })
})

const original =
  '\ud83e\uddd1\u200d\ud83d\udcbb`>a | b |\n|---\r\n|---|\n **see\n\n\r\n> _de| a** | b |\n|[x]: /target\n---|---|\nd'

function updateNodes(current: MarkdownSession, source: string, heal: boolean) {
  return current.update(source, { heal }).flatMap((block) => block.nodes)
}

function sessionNodes(source: string, heal: boolean) {
  const current = createMarkdownSession()
  try {
    return updateNodes(current, source, heal)
  } finally {
    current.dispose()
  }
}

function tableKinds(nodes: readonly MarkdownNode[]) {
  return kinds(nodes).filter((kind) => kind === 'table')
}

describe('original seed219 sources and modes', () => {
  test.each([
    { id: '219/completed/29', heal: false },
    { id: '219/live/29', heal: true },
  ])('$id preserves original UTF16 identity and rejects the table', ({ heal }) => {
    expect(original.length).toBe(78)
    expect(createHash('sha256').update(Buffer.from(original, 'utf16le')).digest('hex')).toBe(
      '59e41db054adb43b7379617b8a2a312f49812f3d2e133ff30fc0ee9c940657b7',
    )
    expect(createHash('sha256').update(JSON.stringify(original)).digest('hex')).toBe(
      'ebc0de05df6a0c792a2ed03050d8ecc7325c66c60204e9179068794c7cd4924b',
    )
    const session = createMarkdownSession()
    try {
      const blocks = session.update(original, { heal })
      const observed = observeBlocks(blocks)
      expect(
        observed.elements.filter((el) => el.parents?.length === 0).map((el) => el.tag),
      ).toEqual(['p', 'blockquote'])
      const nodes = blocks.flatMap((block) => block.nodes)
      expect(nodes.map((node) => node.type)).toEqual(['paragraph', 'quote'])
      expect(kinds(nodes)).not.toContain('table')
      const projected = projectRange(blocks[0]!.input, nodes[0]!.range!)
      expect(sourcePoint(original, projected.end)).toEqual({
        line: 4,
        column: 7,
        offset: original.indexOf('\n\n'),
      })
    } finally {
      session.dispose()
    }
  })
})

describe('container and tokenizer boundaries', () => {
  test.each([
    ['> a|b\n|---\n> c|d\n> -|-\n', 1],
    ['> a|b\n> |---\n> b\n> |---|', 0],
    ['> a|b\n> |---\n>\n> b\n> |---|', 1],
    ['> a|b\n> |---\n\nb\n|---|', 1],
    ['- a|b\n  |---\n  b\n  |---|\n\n- b\n  |---|', 1],
    ['> - a|b\n>   |---\n>   b\n>   |---|\n>\n>   b\n>   |---|', 1],
    ['a|b\n|:\nb\n|---|', 1],
    ['a|b\n|-||\nb\n|---|', 1],
    ['a\\|b\n|---\n|---|', 1],
    ['a|b\r\n|---\r\nb\r\n|---|', 0],
    ['a|b\n|---\n    indented\n    continuation\nb\n|---|', 0],
    ['\ud800|b\n|---\nb\n|---|', 0],
  ])('counts tables across %j', (source, count) => {
    expect(kinds(parse(source)).filter((kind) => kind === 'table')).toHaveLength(count)
  })

  test('one document keeps rejection local to each parse', () => {
    const parser = createTreeSitterDocument()
    try {
      expect(parser.parse('a|b\n|---\nb\n|---|').map((node) => node.type)).toEqual(['paragraph'])
      expect(parser.parse('b\n|---|').map((node) => node.type)).toEqual(['table'])
    } finally {
      parser.dispose?.()
    }
  })

  test.each([false, true])('real session edit and undo with heal=%s', (heal) => {
    const current = createMarkdownSession()
    try {
      const sources = [
        'a|b\n|---\nb\n|---|',
        'a|b\nx\nb\n|---|',
        'a|b\n|---\nb\n|---|',
        'b\n|---|',
        original,
      ]
      for (const source of sources) {
        const actual = updateNodes(current, source, heal)
        expect(actual).toEqual(sessionNodes(source, heal))
      }
    } finally {
      current.dispose()
    }
  })

  test.each([false, true])('exact seed219 insertion and undo with heal=%s', (heal) => {
    const current = createMarkdownSession()
    try {
      const before = original.slice(0, 19) + original.slice(21)
      expect(before.slice(0, 19) + '\r\n' + before.slice(19)).toBe(original)
      for (const source of [before, original, before, original]) {
        const actual = updateNodes(current, source, heal)
        expect(actual).toEqual(sessionNodes(source, heal))
      }
      expect(current.update(original, { heal }).map((block) => block.nodes[0]?.type)).not.toContain(
        'table',
      )
    } finally {
      current.dispose()
    }
  })

  test.each([false, true])('lazy prefix edit and undo with heal=%s', (heal) => {
    const current = createMarkdownSession()
    try {
      const lazy = '> a|b\n|---\n> c|d\n> -|-\n'
      const prefixed = '> a|b\n> |---\n> c|d\n> -|-\n'
      const steps = [
        { source: lazy, count: 1 },
        { source: prefixed, count: 0 },
        { source: lazy, count: 1 },
      ]
      for (const { source, count } of steps) {
        const actual = updateNodes(current, source, heal)
        expect(actual).toEqual(sessionNodes(source, heal))
        const tables = tableKinds(actual)
        expect(tables).toHaveLength(count)
      }
    } finally {
      current.dispose()
    }
  })
})
