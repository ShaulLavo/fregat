import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'

import { MarkdownSessionContext } from '../../providers/session-context'
import {
  mapBlockInlines,
  type MarkdownInlineNode,
  type MarkdownTransform,
} from '../../utils/semantic-ir'
import { createMarkdownSession, type MarkdownSessionFactory } from '../../utils/session'
import { Markdown } from '../markdown'

afterEach(cleanup)

function prefixInlineText(nodes: readonly MarkdownInlineNode[]): readonly MarkdownInlineNode[] {
  return nodes.map((node) => {
    if (node.type === 'text') return { ...node, value: `Scoped ${node.value}` }
    if (
      node.type === 'emphasis' ||
      node.type === 'strong' ||
      node.type === 'delete' ||
      node.type === 'link'
    ) {
      return { ...node, children: prefixInlineText(node.children) }
    }
    return node
  })
}

const scopedTransform: MarkdownTransform = (blocks) => mapBlockInlines(blocks, prefixInlineText)

const labelledSession: MarkdownSessionFactory = (options = {}) =>
  createMarkdownSession({
    transforms: (options.transforms ?? []).concat([scopedTransform]),
  })

test('a scoped factory reaches Markdown while siblings keep the default session', () => {
  const view = render(
    <>
      <MarkdownSessionContext value={labelledSession}>
        <Markdown text='**answer**' />
      </MarkdownSessionContext>
      <Markdown text='**answer**' />
    </>,
  )
  expect(Array.from(view.container.querySelectorAll('strong'), (node) => node.textContent)).toEqual(
    ['Scoped answer', 'answer'],
  )
})

test('changing the scoped factory replaces its parse cache and keeps the current source', () => {
  const view = render(
    <MarkdownSessionContext value={labelledSession}>
      <Markdown text='**answer**' />
    </MarkdownSessionContext>,
  )
  expect(view.container.querySelector('strong')?.textContent).toBe('Scoped answer')
  view.rerender(
    <MarkdownSessionContext value={createMarkdownSession}>
      <Markdown text='**answer**' />
    </MarkdownSessionContext>,
  )
  expect(view.container.querySelector('strong')?.textContent).toBe('answer')
})

test('a null boundary restores the default session inside an explicit host factory', () => {
  const view = render(
    <MarkdownSessionContext value={labelledSession}>
      <Markdown text='**host**' />
      <MarkdownSessionContext value={null}>
        <Markdown text='**preview**' />
      </MarkdownSessionContext>
    </MarkdownSessionContext>,
  )
  expect(Array.from(view.container.querySelectorAll('strong'), (node) => node.textContent)).toEqual(
    ['Scoped host', 'preview'],
  )
})
