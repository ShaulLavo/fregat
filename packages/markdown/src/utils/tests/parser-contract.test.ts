import { expect, test } from 'vitest'

import { createMarkdownSession, type MarkdownParser } from '../session'

test('an injected parser supplies all syntax, receives authored full source, and disposes once', () => {
  const sources: string[] = []
  let disposed = 0
  let resets = 0
  const parser: MarkdownParser = {
    parse(text) {
      return [
        {
          type: 'paragraph',
          range: { start: 0, end: text.length },
          children: [{ type: 'text', value: text, range: { start: 0, end: text.length } }],
        },
      ]
    },
    transform(blocks, source) {
      sources.push(source)
      return blocks
    },
    reset() {
      resets += 1
    },
    dispose() {
      disposed += 1
    },
  }
  const session = createMarkdownSession({ parser })
  const blocks = session.update('**authored**', { heal: false })
  expect(blocks[0]?.nodes).toMatchObject([
    { type: 'paragraph', children: [{ type: 'text', value: '**authored**' }] },
  ])
  expect(sources).toEqual(['**authored**'])
  expect(session.update('**authored**', { heal: false })).toBe(blocks)
  expect(session.update('', { heal: false })).toEqual([])
  expect(resets).toBe(1)
  session.dispose()
  session.dispose()
  expect(disposed).toBe(1)
  expect(() => session.update('after', { heal: false })).toThrow('Markdown session is disposed')
})
