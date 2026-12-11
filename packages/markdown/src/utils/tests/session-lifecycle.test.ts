import { setImmediate } from 'node:timers/promises'
import { MarkdownDocument, memoryBytes } from 'tree-sitter-md'
import { assert, expect, test, vi } from 'vitest'

import { MARKDOWN_CASES } from '../../../test/fixtures/cases'
import { semanticSnapshotOf } from '../../../test/qualification'
import { mapBlockInlines, type MarkdownInlineNode, type MarkdownTransform } from '../semantic-ir'
import { createMarkdownSession } from '../session'

const ROOT = Symbol('markdown-session-lifecycle')
const modes = [{ heal: false }, { heal: true }] as const

function source() {
  const fixture = MARKDOWN_CASES.find((entry) => entry.id === 'two-paragraphs')
  assert(fixture)
  return fixture.source
}

function rootObjects() {
  const objects = Array.from({ length: 1000 }, (_, index) => ({ index }))
  Reflect.defineProperty(globalThis, ROOT, { configurable: true, value: objects })
  return objects.map((object) => new WeakRef(object))
}

function rootClearedSession(heal: boolean) {
  const session = createMarkdownSession()
  Reflect.defineProperty(globalThis, ROOT, { configurable: true, value: session })
  const blocks = session.update(source(), { heal })
  expect(blocks).toHaveLength(2)
  expect(blocks.map((block) => block.settled)).toEqual([true, false])
  const references = blocks.map((block) => new WeakRef(block))
  expect(session.update('', { heal })).toEqual([])
  return references
}

function alive(references: readonly WeakRef<object>[]) {
  return references.filter((reference) => reference.deref() !== undefined).length
}

async function collectAfterUnwind(collect: NonNullable<typeof globalThis.gc>) {
  // WeakRef targets remain alive until the current JavaScript job ends.
  await setImmediate()
  collect()
}

test.for(modes)('empty update preserves reset behavior with heal=$heal', ({ heal }) => {
  const session = createMarkdownSession()
  const fresh = createMarkdownSession()
  try {
    const first = session.update(source(), { heal })
    const appended = session.update(source() + ' More.', { heal })
    expect(appended[0]).toBe(first[0])
    expect(session.update(source() + ' More.', { heal })).toBe(appended)
    const empty = session.update('', { heal })
    expect(empty).toEqual([])
    expect(session.update('', { heal })).toBe(empty)
    expect(session.update('', { heal: !heal })).toEqual([])
    const restarted = session.update(source(), { heal })
    expect(semanticSnapshotOf(restarted)).toEqual(
      semanticSnapshotOf(fresh.update(source(), { heal })),
    )
    expect(restarted[0]).not.toBe(first[0])
  } finally {
    session.dispose()
    fresh.dispose()
  }
})

test.for(modes)(
  'empty update releases old blocks with heal=$heal while alive',
  async ({ heal }, context) => {
    const collect = globalThis.gc
    if (!collect) {
      context.skip('GC is unavailable; run Node with --expose-gc to check reachability')
      return
    }
    try {
      const controls = rootObjects()
      await collectAfterUnwind(collect)
      expect(alive(controls)).toBe(1000)
      Reflect.deleteProperty(globalThis, ROOT)
      await collectAfterUnwind(collect)
      expect(alive(controls)).toBe(0)

      const blocks = rootClearedSession(heal)
      await collectAfterUnwind(collect)
      const retained = Reflect.get(globalThis, ROOT)
      expect(typeof retained?.update).toBe('function')
      expect(alive(blocks)).toBe(0)
      retained?.dispose?.()
      Reflect.deleteProperty(globalThis, ROOT)
      await collectAfterUnwind(collect)
      expect(alive(blocks)).toBe(0)
    } finally {
      Reflect.get(globalThis, ROOT)?.dispose?.()
      Reflect.deleteProperty(globalThis, ROOT)
    }
  },
)

test('eager scratch document allocation for transforms allocates zero native handles during updates and disposes cleanly', () => {
  const dispose = vi.spyOn(MarkdownDocument.prototype, 'dispose')
  const subparseTransform: MarkdownTransform = (blocks, context) => {
    context.parseFragment('**nested**')
    return blocks
  }
  const bytesBefore = memoryBytes()
  try {
    const session = createMarkdownSession({ transforms: [subparseTransform] })
    const bytesAfterCreate = memoryBytes()
    session.update('hello world', { heal: false })
    session.update('hello **world**', { heal: false })
    expect(memoryBytes()).toBeLessThanOrEqual(bytesAfterCreate + 1024 * 1024)
    session.dispose()
    expect(dispose).toHaveBeenCalledTimes(2)
    expect(memoryBytes()).toBe(bytesBefore)
  } finally {
    dispose.mockRestore()
  }
})

test('independently created sessions with transform factories keep isolated closure state', () => {
  const createStatefulTransform = (): MarkdownTransform => {
    let seen = 0
    return (blocks) => {
      seen += 1
      const current = seen
      return mapBlockInlines(blocks, (inlines) =>
        inlines.map((inline): MarkdownInlineNode =>
          inline.type === 'text' ? { ...inline, value: `${current}:${inline.value}` } : inline,
        ),
      )
    }
  }
  const first = createMarkdownSession({ transforms: [createStatefulTransform()] })
  const second = createMarkdownSession({ transforms: [createStatefulTransform()] })
  try {
    const firstBlock = first.update('alpha', { heal: false })[0]
    const secondBlock = second.update('beta', { heal: false })[0]
    expect(JSON.stringify(firstBlock?.nodes)).toContain('1:alpha')
    expect(JSON.stringify(secondBlock?.nodes)).toContain('1:beta')
  } finally {
    first.dispose()
    second.dispose()
  }
})
