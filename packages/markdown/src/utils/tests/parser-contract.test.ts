import type { Root } from 'mdast'
import { expect, test } from 'vitest'

import { createMarkdownSession, type MarkdownParser } from '../session'

test('an injected parser supplies all syntax, receives authored full source, and disposes once', () => {
  const sources: string[] = []
  let disposed = 0
  let resets = 0
  const processor: MarkdownParser = {
    parse(text): Root {
      return {
        type: 'root',
        children: [
          {
            type: 'paragraph',
            position: {
              start: { line: 1, column: 1, offset: 0 },
              end: { line: 1, column: text.length + 1, offset: text.length },
            },
            children: [{ type: 'text', value: text }],
          },
        ],
      }
    },
    runSync(root, source) {
      sources.push(source)
      return root
    },
    reset() {
      resets += 1
    },
    dispose() {
      disposed += 1
    },
  }
  const session = createMarkdownSession({ processor })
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
