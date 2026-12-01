import { afterEach, describe, expect, test } from 'vitest'

import { emitBlock, type MarkdownDomExtensions, type MarkdownHostOptions } from '../emit-nodes'
import { createMarkdownDomReconciler } from '../reconcile'
import { createMarkdownSession } from '../../utils/session'

const BARE: MarkdownDomExtensions = { dompurify: null, katex: null }

function renderFast(text: string, heal = false, hostOptions: MarkdownHostOptions<string> = {}) {
  const session = createMarkdownSession()
  const container = document.createElement('div')
  try {
    const blocks = session.update(text, { heal })
    const slots = []
    for (const block of blocks) {
      const emitted = emitBlock(document, block, BARE, hostOptions)
      container.append(...emitted.nodes)
      slots.push(...emitted.slots)
    }
    return { container, slots }
  } finally {
    session.dispose()
  }
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('direct DOM fast-path emission', () => {
  test('strips unsafe URL schemes on the fast path while preserving safe protocols', () => {
    const { container } = renderFast(
      '[bad](javascript:alert(1)) [data](data:text/html,hi) [tel](tel:+12345) [ssh](ssh://host/a) [vscode](vscode://file/x)',
    )
    const links = Array.from(container.querySelectorAll('a'))
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      null,
      null,
      'tel:+12345',
      'ssh://host/a',
      'vscode://file/x',
    ])
  })

  test('drops raw HTML when DOMPurify has not loaded', () => {
    const { container } = renderFast('<details><summary>More</summary>\n\nhidden\n\n</details>')
    expect(container.querySelector('details')).toBeNull()
    expect(container.textContent).toContain('hidden')
  })

  test.each(['first  \nsecond', 'first\\\nsecond'])(
    'emits one hard break without synthetic trailing newline: %j',
    (source) => {
      const { container } = renderFast(source)
      const paragraph = container.querySelector('p')!
      expect(paragraph.querySelectorAll('br')).toHaveLength(1)
      expect(
        Array.from(paragraph.childNodes, (node) =>
          node instanceof HTMLBRElement ? '\n' : (node.textContent ?? ''),
        ).join(''),
      ).toBe('first\nsecond')
    },
  )

  test('decorates block elements, wraps tables, and skips inline code class inside fences', () => {
    const { container } = renderFast(
      '# Title\n\n- item\n\n> quote\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n`inline`\n\n```ts title="src/a.ts"\nconst x = 1\n```',
    )
    expect(container.querySelector('h1')?.className).toContain('text-3xl')
    expect(container.querySelector('ul')?.className).toContain('list-disc')
    const table = container.querySelector('table')
    expect(table?.parentElement?.tagName).toBe('DIV')
    expect(table?.parentElement?.className).toContain('overflow-x-auto')
    const codes = Array.from(container.querySelectorAll('code'))
    expect(codes[0]?.className).toContain('font-mono')
    expect(codes[0]?.getAttribute('data-markdown')).toBe('inline-code')
    expect(codes[1]?.className).toBe('language-ts')
    expect(codes[1]?.getAttribute('data-meta')).toBe('title="src/a.ts"')
  })

  test('unwraps tight list paragraphs and preserves loose list paragraphs and task checkboxes', () => {
    const tight = renderFast('- one\n- two').container
    expect(tight.querySelector('li > p')).toBeNull()

    const loose = renderFast('- one\n\n- two').container
    expect(loose.querySelectorAll('li > p')).toHaveLength(2)

    const tasks = renderFast('- [ ] todo\n- [x] done').container
    const inputs = Array.from(tasks.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
    expect(inputs).toHaveLength(2)
    expect(inputs[0]?.disabled).toBe(true)
    expect(inputs[0]?.hasAttribute('checked')).toBe(false)
    expect(inputs[1]?.disabled).toBe(true)
    expect(inputs[1]?.hasAttribute('checked')).toBe(true)
    expect(tasks.querySelector('ul')?.className).toContain('contains-task-list')
    expect(tasks.querySelector('li')?.className).toContain('task-list-item')
  })

  test('marks unfinished streaming links and open fences with data-incomplete', () => {
    const linkDom = renderFast('see [docs](https://exa', true).container
    const link = linkDom.querySelector('a')
    expect(link?.getAttribute('href')).toBeNull()
    expect(link?.getAttribute('data-incomplete')).toBe('true')

    const fenceDom = renderFast('```ts title="a.ts"\nconst x =', true).container
    const code = fenceDom.querySelector('code')
    expect(code?.getAttribute('data-incomplete')).toBe('true')
    expect(code?.getAttribute('data-meta')).toBe('title="a.ts"')
  })

  test('builds GFM footnotes with first-appearance ordering, unique repeated ref ids, and backlinks', () => {
    const { container } = renderFast(
      'First[^b], again[^b], second[^a].\n\n[^a]: Alpha.\n[^b]: Beta.\n[^unused]: Ignored.',
    )
    const refs = Array.from(container.querySelectorAll('a[data-footnote-ref]'))
    expect(refs.map((ref) => [ref.id, ref.getAttribute('href'), ref.textContent])).toEqual([
      ['user-content-fnref-b', '#user-content-fn-b', '1'],
      ['user-content-fnref-b-2', '#user-content-fn-b', '1'],
      ['user-content-fnref-a', '#user-content-fn-a', '2'],
    ])
    const section = container.querySelector('section[data-footnotes]')
    expect(section).not.toBeNull()
    expect(section?.querySelector('h2#user-content-footnote-label')?.className).toBe('sr-only')
    const items = Array.from(section?.querySelectorAll('li') ?? [])
    expect(items.map((item) => item.id)).toEqual(['user-content-fn-b', 'user-content-fn-a'])
    const backrefs = Array.from(section?.querySelectorAll('a[data-footnote-backref]') ?? [])
    expect(
      backrefs.map((backref) => [
        backref.getAttribute('href'),
        backref.getAttribute('aria-label'),
        backref.textContent,
      ]),
    ).toEqual([
      ['#user-content-fnref-b', 'Back to reference 1', '↩'],
      ['#user-content-fnref-b-2', 'Back to reference 1-2', '↩2'],
      ['#user-content-fnref-a', 'Back to reference 2', '↩'],
    ])
  })

  test('tracks insideLink on fast path so nested file chips and image buttons stay suppressed', () => {
    const seen: { kind: string; insideLink: boolean }[] = []
    renderFast(
      '[![alt](https://example.com/a.png)](https://example.com) [`src/a.ts`](https://example.com)',
      false,
      {
        slots: {
          image: (input) => {
            seen.push({ kind: 'image', insideLink: input.insideLink })
            return null
          },
          inlineCode: (input) => {
            seen.push({ kind: 'inlineCode', insideLink: input.insideLink })
            return null
          },
        },
      },
    )
    expect(seen).toEqual([
      { kind: 'image', insideLink: true },
      { kind: 'inlineCode', insideLink: true },
    ])
  })
})

describe('DOM reconciler reuse and focus-safe streaming fence updates', () => {
  test('reuses settled blocks untouched and updates a streaming fence host in place', () => {
    const session = createMarkdownSession()
    const reconciler = createMarkdownDomReconciler<string>()
    const container = document.createElement('div')
    document.body.append(container)
    const hostOptions: MarkdownHostOptions<string> = {
      slots: {
        codeBlock: (input) => `${input.language}:${input.code}:${input.incomplete}`,
      },
    }
    try {
      const first = reconciler.reconcile(
        container,
        session.update('# Heading\n\n```ts\nconst a = 1', { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      const heading = container.querySelector('h1')
      const codeHost = first.slots[0]?.host
      expect(heading).not.toBeNull()
      expect(codeHost).not.toBeUndefined()
      expect(first.slotsChanged).toBe(true)

      const second = reconciler.reconcile(
        container,
        session.update('# Heading\n\n```ts\nconst a = 1\nconst b = 2', { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      expect(container.querySelector('h1')).toBe(heading)
      expect(second.slots[0]?.host).toBe(codeHost)
      expect(second.slots[0]?.island).toBe('ts:const a = 1\nconst b = 2:true')
      expect(second.slotsChanged).toBe(true)

      const settled = reconciler.reconcile(
        container,
        session.update('# Heading\n\n```ts\nconst a = 1\nconst b = 2\n```', { heal: false }),
        BARE,
        hostOptions,
        false,
      )
      expect(container.querySelector('h1')).toBe(heading)
      expect(settled.slots[0]?.host).toBe(codeHost)
      expect(settled.slots[0]?.island).toBe('ts:const a = 1\nconst b = 2:false')
    } finally {
      reconciler.dispose()
      session.dispose()
    }
    expect(container.childNodes).toHaveLength(0)
  })

  test('skips slot updates when prose streams with unchanged slots', () => {
    const session = createMarkdownSession()
    const reconciler = createMarkdownDomReconciler<string>()
    const container = document.createElement('div')
    const hostOptions: MarkdownHostOptions<string> = {}
    try {
      const first = reconciler.reconcile(
        container,
        session.update('Hello', { heal: true }),
        BARE,
        hostOptions,
        true,
      )
      expect(first.slotsChanged).toBe(false)
      const second = reconciler.reconcile(
        container,
        session.update('Hello **world', { heal: true }),
        BARE,
        hostOptions,
        true,
      )
      expect(second.slotsChanged).toBe(false)
      expect(container.querySelector('strong')?.textContent).toBe('world')
    } finally {
      reconciler.dispose()
      session.dispose()
    }
  })
})
