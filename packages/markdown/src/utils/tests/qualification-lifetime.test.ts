import { expect, test } from 'vitest'

import {
  createMarkdownReplay,
  readyKatexExtension,
  semanticSnapshotOf,
} from '../../../test/qualification'
import { observeBlocks } from '../../../test/qualification-node'
import { createMarkdownSession } from '../session'

test('blocks with raw HTML flag hasHtml and drop raw tags before dompurify loads', () => {
  const source = '<details><summary>More</summary>\n\nSafe **answer**.\n\n</details>'
  const bare = createMarkdownReplay()
  try {
    const blocks = bare.update(source, false)
    expect(blocks.some((block) => block.hasHtml)).toBe(true)
    const observation = observeBlocks(blocks)
    expect(observation.elements.some((element) => element.tag === 'details')).toBe(false)
    expect(observation.elements.find((element) => element.tag === 'strong')?.text).toBe('answer')
  } finally {
    bare.dispose()
  }
})

test('loaded KaTeX replaces fallback code while retaining exact source math and safe markup', async () => {
  const source = 'Before $$x + y$$ after.'
  const replay = createMarkdownReplay()
  const katexExtensions = await readyKatexExtension()
  try {
    const blocks = replay.update(source, false)
    expect(blocks.some((block) => block.hasMath)).toBe(true)
    expect(observeBlocks(blocks).elements.find((element) => element.tag === 'code')?.text).toBe(
      'x + y',
    )
    const observation = observeBlocks(blocks, katexExtensions)
    expect(observation.elements.some((element) => element.attributes.class === 'katex')).toBe(true)
    expect(observation.elements.find((element) => element.tag === 'annotation')?.text).toBe('x + y')
    expect(observation.elements.some((element) => element.tag === 'script')).toBe(false)
  } finally {
    replay.dispose()
  }
})

test('settled code identities survive unrelated appends, repeated updates and completion', () => {
  const session = createMarkdownSession()
  try {
    const prefix = '```ts\nconst answer = 1\n```\n\n'
    const first = session.update(prefix + 'A live tail', { heal: true })
    const appended = session.update(prefix + 'A live tail grows', { heal: true })
    const repeated = session.update(prefix + 'A live tail grows', { heal: true })
    const completed = session.update(prefix + 'A live tail grows', { heal: false })
    expect(first[0]?.settled).toBe(true)
    expect(appended[0]).toBe(first[0])
    expect(repeated).toBe(appended)
    expect(completed[0]).toBe(first[0])
  } finally {
    session.dispose()
  }
})

test('source replacement and healing-mode changes invalidate only eligible session state', () => {
  const session = createMarkdownSession()
  const freshUnfinished = createMarkdownSession()
  const freshReplaced = createMarkdownSession()
  try {
    const live = session.update('Read **unfinished', { heal: true })
    const complete = session.update('Read **unfinished', { heal: false })
    expect(complete).not.toBe(live)
    expect(semanticSnapshotOf(complete)).toEqual(
      semanticSnapshotOf(freshUnfinished.update('Read **unfinished', { heal: false })),
    )
    const replaced = session.update('# New document', { heal: false })
    expect(semanticSnapshotOf(replaced)).toEqual(
      semanticSnapshotOf(freshReplaced.update('# New document', { heal: false })),
    )
  } finally {
    session.dispose()
    freshUnfinished.dispose()
    freshReplaced.dispose()
  }
})
