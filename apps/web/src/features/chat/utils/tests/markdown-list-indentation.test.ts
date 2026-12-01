import { projectRange } from '@workspace/markdown/utils/positions'
import { childNodesOf, type MarkdownNode } from '@workspace/markdown/utils/semantic-ir'
import { createMarkdownSession } from '@workspace/markdown/utils/session'
import { initializeTreeSitterMarkdown } from '@workspace/markdown/utils/tree-sitter-session'
import { beforeAll } from 'vitest'

import { expect, test } from '../../../../../test/fixtures'
import { normalizeListItemIndentation } from '../markdown/markdown-list-indentation'

beforeAll(() => initializeTreeSitterMarkdown())

const sources = [
  '**production**\n\n-       **aligned** bullet\n\n[docs](https://example.com)',
  '-       **aligned** bullet\n        second line\n',
  '> -       **aligned** bullet\n>         second line\n',
  '-\t\t**aligned** bullet\n',
  '-       **aligned** bullet\r\n        second line\r\n',
]

test('recovered list prose keeps authored source coordinates', () => {
  for (const source of sources) {
    const session = createMarkdownSession({ transforms: [normalizeListItemIndentation] })
    try {
      const blocks = session.update(source, { heal: false })
      const entries = blocks.flatMap((block) =>
        descendants(block.nodes).map((node) => ({ block, node })),
      )
      const emphasis = entries.filter(({ node }) => node.type === 'strong').at(-1)
      const projected = emphasis?.node.range
        ? projectRange(emphasis.block.input, emphasis.node.range)
        : null
      expect(projected?.start).toBe(source.indexOf('**aligned**'))
      expect(projected?.end).toBe(source.indexOf('**aligned**') + '**aligned**'.length)
      expect(entries.some(({ node }) => node.type === 'code' && 'fence' in node)).toBe(false)
      const appended = session.update(source + '\n\nTail', { heal: true })
      const appendedEmphasis = appended
        .flatMap((block) => descendants(block.nodes).map((node) => ({ block, node })))
        .filter(({ node }) => node.type === 'strong')
        .at(-1)
      const appendedProjected = appendedEmphasis?.node.range
        ? projectRange(appendedEmphasis.block.input, appendedEmphasis.node.range)
        : null
      expect(appendedProjected).toEqual(projected)
    } finally {
      session.dispose()
    }
  }
})

function descendants(nodes: readonly MarkdownNode[]): MarkdownNode[] {
  return nodes.flatMap((node) => {
    const children = childNodesOf(node)
    return children ? [node as MarkdownNode].concat(descendants(children)) : [node]
  })
}
