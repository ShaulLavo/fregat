import type { Root } from 'hast'
import rehypeRaw from 'rehype-raw'
import { describe, expect, test } from 'vitest'

import { observeHast } from '../../../test/qualification'
import { blockToHast, createHastProcessor } from '../hast'
import { createMarkdownSession } from '../session'

const cases = [
  {
    name: 'row 12',
    source: '[x]:* [x]: /target\n| a | *b |\n|---|---|\n/```\n&\ud83e',
  },
  {
    name: 'row 28',
    source: 'A *`\r\n> \u05d0\u05d1\u05d2*e_\r\ndee.\n- \n| a | b |\n|---|---|\n',
  },
  {
    name: 'row 36',
    source: 'A **seede$** m-\u05d0\u05d1\u05d2 \n| a | b |```\n\n|--_-|---|\n-|---|\nss',
  },
  {
    name: 'short padded table row',
    source: '| a | *b |\n|---|---|\nx',
  },
  {
    name: 'padded underscore row',
    source: '|--_-|---|\n-|---|\nss',
  },
  {
    name: 'three-column padded table row',
    source: '| a | b | *c |\n|---|---|---|\nx',
  },
]
const processor = createHastProcessor({ raw: rehypeRaw, math: null })

describe('synthetic-cell tail repair', () => {
  test.each(cases)('$name keeps authored text in short table rows', ({ source }) => {
    for (const heal of [false, true]) {
      const incremental = createMarkdownSession()
      const fresh = createMarkdownSession()
      try {
        for (let offset = 1; offset <= source.length; offset += 1) {
          incremental.update(source.slice(0, offset), { heal })
        }
        const blocks = incremental.update(source, { heal })
        const freshBlocks = fresh.update(source, { heal })
        expect(blocks.map((block) => block.source).join(''), `heal=${heal}`).toBe(source)
        expect(renderBlocks(blocks)).toEqual(renderBlocks(freshBlocks))
      } finally {
        incremental.dispose()
        fresh.dispose()
      }
    }
  })

  test('keeps the empty padded cells and heals an authored final-cell opener', () => {
    const source = '| a | b |\n|---|---|\n| x | *y'
    const session = createMarkdownSession()
    try {
      const blocks = session.update(source, { heal: true })
      const observed = renderBlocks(blocks)
      expect(observed.elements.filter((element) => element.tag === 'em')).toHaveLength(1)
      expect(observed.elements.filter((element) => element.tag === 'td')).toHaveLength(2)
    } finally {
      session.dispose()
    }
  })
})

function renderBlocks(blocks: ReturnType<ReturnType<typeof createMarkdownSession>['update']>) {
  const root: Root = {
    type: 'root',
    children: blocks.flatMap((block) => blockToHast(block, processor).children),
  }
  return observeHast(root)
}
