import type { Element, Nodes, Root } from 'hast'
import rehypeRaw from 'rehype-raw'
import { beforeAll, expect, test } from 'vitest'

import {
  blockToHast,
  createHastProcessor,
  loadRawHastExtension,
  type HastExtensions,
} from '../hast'
import { sourcePoint } from '../positions'
import { createMarkdownSession } from '../session'

let canonicalRaw: HastExtensions['raw'] = null

beforeAll(async () => {
  canonicalRaw = (await loadRawHastExtension()).default
})

function render(source: string, raw: HastExtensions['raw']) {
  const processor = createHastProcessor({ raw, math: null })
  const session = createMarkdownSession()
  try {
    return session
      .update(source, { heal: true })
      .flatMap((block) => blockToHast(block, processor).children)
  } finally {
    session.dispose()
  }
}

function elements(node: Nodes, tag: string): Element[] {
  const own = node.type === 'element' && node.tagName === tag ? [node] : []
  if (!('children' in node)) return own
  return own.concat(node.children.flatMap((child) => elements(child, tag)))
}

function checkOpener(source: string) {
  const root: Root = { type: 'root', children: render(source, canonicalRaw) }
  const opener = elements(root, 'kbd')
  expect(opener).toHaveLength(1)
  expect(opener[0]?.position).toEqual({
    start: sourcePoint(source, source.indexOf('<kbd>')),
    end: sourcePoint(source, source.length),
  })
  expect(opener[0]?.children).toEqual([])
}

test('projects the original terminal HTML prefix with the canonical raw loader', () => {
  checkOpener('A <kbd>')
})

test('retains a nonzero UTF16 block window for a terminal raw opener', () => {
  checkOpener('🧑‍💻\n\nA <kbd>')
})

const table = '| a | b |\n| - | - |\n| x | before <textarea> after |'

test('retains the authored last table-cell end through the canonical raw loader', () => {
  const root: Root = { type: 'root', children: render(table, canonicalRaw) }
  const cells = elements(root, 'td')
  expect(cells).toHaveLength(2)
  expect(cells[1]?.position).toEqual({
    start: { line: 3, column: 5, offset: 24 },
    end: { line: 3, column: 32, offset: 51 },
  })
})

test('renders valid raw ranges through bare rehype-raw', () => {
  const source = 'A <kbd>Ctrl</kbd> key.'
  const root: Root = { type: 'root', children: render(source, rehypeRaw) }
  const opener = elements(root, 'kbd')
  expect(opener).toHaveLength(1)
  expect(opener[0]?.position).toEqual({
    start: sourcePoint(source, 2),
    end: sourcePoint(source, 17),
  })
  expect(opener[0]?.children).toMatchObject([{ type: 'text', value: 'Ctrl' }])
})

test('keeps malformed bare raw output strict', () => {
  for (const source of ['A <kbd>', table])
    expect(() => render(source, rehypeRaw)).toThrow('Invalid Markdown position')
})
