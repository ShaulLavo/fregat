import DOMPurify from 'dompurify'
import { afterEach, describe, expect, test } from 'vitest'

import { emitBlock, type MarkdownDomExtensions, type MarkdownHostOptions } from '../emit-nodes'
import { createFootnoteCollector } from '../footnotes'
import { createMarkdownDomReconciler } from '../reconcile'
import { validateMarkdownUrl } from '../../utils/sanitize-schema'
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

  test('preserves nested blockquote fence portal host in place while streaming', () => {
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
        session.update('> Intro\n>\n> ```ts\n> const a = 1', { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      const quote = container.querySelector('blockquote')
      const intro = container.querySelector('blockquote p')
      const codeHost = first.slots[0]?.host
      expect(quote).not.toBeNull()
      expect(intro?.textContent).toBe('Intro')
      expect(codeHost).not.toBeUndefined()

      const second = reconciler.reconcile(
        container,
        session.update('> Intro\n>\n> ```ts\n> const a = 1 line', { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      expect(container.querySelector('blockquote')).toBe(quote)
      expect(container.querySelector('blockquote p')).toBe(intro)
      expect(second.slots[0]?.host).toBe(codeHost)
      expect(codeHost?.isConnected).toBe(true)
      expect(second.slots[0]?.island).toBe('ts:const a = 1 line:true')
    } finally {
      reconciler.dispose()
      session.dispose()
    }
  })

  test('expands transitive and cyclic footnote definitions with complete backlinks', () => {
    const transitive = renderFast('Main[^a].\n\n[^a]: A points to B[^b].\n\n[^b]: B body.')
    expect(transitive.container.querySelector('#user-content-fn-a')).not.toBeNull()
    expect(transitive.container.querySelector('#user-content-fn-b')).not.toBeNull()
    expect(transitive.container.querySelector('a[href="#user-content-fn-b"]')?.textContent).toBe(
      '2',
    )
    expect(
      transitive.container
        .querySelector('#user-content-fn-b a[data-footnote-backref]')
        ?.getAttribute('href'),
    ).toBe('#user-content-fnref-b')

    const cyclic = renderFast(
      'Main[^a].\n\n[^a]: A points to B[^b].\n\n[^b]: B points back to A[^a].',
    )
    expect(cyclic.container.querySelector('#user-content-fn-a')).not.toBeNull()
    expect(cyclic.container.querySelector('#user-content-fn-b')).not.toBeNull()
    const aBackrefs = Array.from(
      cyclic.container.querySelectorAll('#user-content-fn-a a[data-footnote-backref]'),
      (el) => el.getAttribute('href'),
    )
    expect(aBackrefs).toEqual(['#user-content-fnref-a', '#user-content-fnref-a-2'])
    expect(cyclic.container.querySelector('#user-content-fnref-a-2')).not.toBeNull()
  })

  test('validates multiline srcset candidates while rejecting control chars and bad schemes', () => {
    expect(validateMarkdownUrl('/review-a.png 1x,\n/review-b.png 2x', 'srcset')).toBe(
      '/review-a.png 1x, /review-b.png 2x',
    )
    expect(
      validateMarkdownUrl(
        'https://example.test/a.png 1x,\r\njavascript:alert(1) 2x,\n\t/b.png 3x',
        'srcset',
      ),
    ).toBe('https://example.test/a.png 1x, /b.png 3x')
    expect(validateMarkdownUrl('/a.png\u0000 1x', 'srcset')).toBeNull()
  })

  test('updates nested blockquote data-source-end-line inside a tight list while preserving host', () => {
    const session = createMarkdownSession()
    const reconciler = createMarkdownDomReconciler<string>()
    const container = document.createElement('div')
    document.body.append(container)
    const hostOptions: MarkdownHostOptions<string> = {
      slots: {
        codeBlock: (input) => `${input.language}:${input.code}:${input.incomplete}`,
      },
    }
    const fiveLines =
      '- Intro paragraph\n  > ```ts\n  > const a = 1\n  > const b = 2\n  > const c = 3'
    const sixLines = `${fiveLines}\n  > const d = 4`
    try {
      const first = reconciler.reconcile(
        container,
        session.update(fiveLines, { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      const quote = container.querySelector('blockquote')
      const list = container.querySelector('ul')
      const item = container.querySelector('li')
      const codeHost = first.slots[0]?.host
      expect(quote?.getAttribute('data-source-end-line')).toBe('5')

      const second = reconciler.reconcile(
        container,
        session.update(sixLines, { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      expect(container.querySelector('blockquote')).toBe(quote)
      expect(second.slots[0]?.host).toBe(codeHost)
      expect(quote?.getAttribute('data-source-end-line')).toBe('6')
      expect(item?.getAttribute('data-source-end-line')).toBe('6')
      expect(list?.getAttribute('data-source-end-line')).toBe('6')
    } finally {
      reconciler.dispose()
      session.dispose()
    }
  })

  test('updates shifted nested blockquote start and end lines when an earlier fence grows', () => {
    const session = createMarkdownSession()
    const reconciler = createMarkdownDomReconciler<string>()
    const container = document.createElement('div')
    document.body.append(container)
    const hostOptions: MarkdownHostOptions<string> = {
      slots: {
        codeBlock: (input) =>
          `${input.code}@${input.sourceLines?.start ?? ''}-${input.sourceLines?.end ?? ''}`,
      },
    }
    const initial = ['> ```ts', '> const a = 1', '> ```', '>', '> > ```ts', '> > const b = 2'].join(
      '\n',
    )
    const grown = [
      '> ```ts',
      '> const a = 1',
      '> const a2 = 2',
      '> ```',
      '>',
      '> > ```ts',
      '> > const b = 2',
    ].join('\n')
    try {
      const first = reconciler.reconcile(
        container,
        session.update(initial, { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      const [outerQuote, innerQuote] = Array.from(container.querySelectorAll('blockquote'))
      const firstHosts = first.slots.map((slot) => slot.host)
      expect(outerQuote?.getAttribute('data-source-line')).toBe('1')
      expect(outerQuote?.getAttribute('data-source-end-line')).toBe('6')
      expect(innerQuote?.getAttribute('data-source-line')).toBe('5')
      expect(innerQuote?.getAttribute('data-source-end-line')).toBe('6')

      const second = reconciler.reconcile(
        container,
        session.update(grown, { heal: true }),
        BARE,
        hostOptions,
        false,
      )
      const [nextOuter, nextInner] = Array.from(container.querySelectorAll('blockquote'))
      expect(nextOuter).toBe(outerQuote)
      expect(nextInner).toBe(innerQuote)
      expect(second.slots.map((slot) => slot.host)).toEqual(firstHosts)
      expect(outerQuote?.getAttribute('data-source-line')).toBe('1')
      expect(outerQuote?.getAttribute('data-source-end-line')).toBe('7')
      expect(innerQuote?.getAttribute('data-source-line')).toBe('6')
      expect(innerQuote?.getAttribute('data-source-end-line')).toBe('7')
      const fresh = renderFast(grown, true, hostOptions)
      expect(second.slots.map((slot) => slot.island)).toEqual(
        fresh.slots.map((slot) => slot.island),
      )
    } finally {
      reconciler.dispose()
      session.dispose()
    }
  })

  test('expands a deep footnote chain once per definition with a monotonic O(N) cursor', () => {
    const count = 512
    const definitions = Array.from({ length: count }, (_, index) => ({
      type: 'footnoteDefinition' as const,
      identifier: `n${index}`,
      label: `n${index}`,
      range: null,
      children: [],
    }))
    const collector = createFootnoteCollector(definitions)
    collector.registerReference('n0')
    const visited: string[] = []
    let iterations = 0
    for (
      let pending = collector.nextPendingDefinition();
      pending !== null;
      pending = collector.nextPendingDefinition()
    ) {
      iterations += 1
      visited.push(pending.key)
      const next = Number(pending.key.slice(1)) + 1
      if (next < count) collector.registerReference(`n${next}`)
    }
    expect(iterations).toBe(count)
    expect(visited).toHaveLength(count)
    expect(visited[0]).toBe('N0')
    expect(visited.at(-1)).toBe(`N${count - 1}`)
    expect(collector.nextPendingDefinition()).toBeNull()
  })

  test('rebinds raw block-range slot sourceLines in place while preserving fence host', () => {
    const session = createMarkdownSession()
    const reconciler = createMarkdownDomReconciler<string>()
    const container = document.createElement('div')
    document.body.append(container)
    const hostOptions: MarkdownHostOptions<string> = {
      slots: {
        codeBlock: (input) =>
          `code:${input.code}@${input.sourceLines?.start ?? ''}-${input.sourceLines?.end ?? ''}`,
        picture: (input) =>
          `pic:${input.img?.alt ?? ''}@${input.sourceLines?.start ?? ''}-${input.sourceLines?.end ?? ''}`,
      },
    }
    const extensions: MarkdownDomExtensions = {
      dompurify: DOMPurify,
      katex: null,
    }
    const initial = [
      '<details open>',
      '<summary>More</summary>',
      '<picture><img src="/dot.png" alt="dot"></picture>',
      '',
      '```ts',
      'const a = 1',
    ].join('\n')
    const grown = `${initial}\nconst b = 2`
    try {
      const first = reconciler.reconcile(
        container,
        session.update(initial, { heal: true }),
        extensions,
        hostOptions,
        false,
      )
      const firstPictureSlot = first.slots.find((slot) => slot.kind === 'picture')
      const firstCodeSlot = first.slots.find((slot) => slot.kind === 'codeBlock')
      expect(firstPictureSlot?.island).toBe('pic:dot@1-6')
      expect(firstCodeSlot?.island).toBe('code:const a = 1@5-6')

      const second = reconciler.reconcile(
        container,
        session.update(grown, { heal: true }),
        extensions,
        hostOptions,
        false,
      )
      const secondPictureSlot = second.slots.find((slot) => slot.kind === 'picture')
      const secondCodeSlot = second.slots.find((slot) => slot.kind === 'codeBlock')
      expect(secondPictureSlot?.host).toBe(firstPictureSlot?.host)
      expect(secondCodeSlot?.host).toBe(firstCodeSlot?.host)
      expect(secondPictureSlot?.island).toBe('pic:dot@1-7')
      expect(secondCodeSlot?.island).toBe('code:const a = 1\nconst b = 2@5-7')
    } finally {
      reconciler.dispose()
      session.dispose()
    }
  })
})
