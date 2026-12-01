import { Markdown } from '@workspace/markdown/components/markdown'
import { MarkdownSessionContext } from '@workspace/markdown/providers/session-context'
import {
  loadMarkdownExtension,
  setMarkdownExtensionLoaders,
} from '@workspace/markdown/state/extensions'
import { createMarkdownSession } from '@workspace/markdown/utils/session'
import { beforeAll, onTestFinished, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import { planCommentQuote, planSelectionLines } from '@/features/chat/utils/requests/plan-comment'
import { PREVIEW_MARKDOWN_SLOTS } from '@/features/workbench/components/markdown/markdown-preview-pane'
import { MarkdownPreviewContext } from '@/features/workbench/providers/markdown-preview-context'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import { readyDomExtensions } from '../../../../../../packages/markdown/test/qualification'
import { createBrowserWorkspace } from '../../../../test/factories/browser-workspace'
import {
  createMarkdownBrowser,
  ensureMarkdownBrowserRuntime,
  paintedFrame,
  requiredElement,
} from '../../../../test/factories/markdown-browser'
import { expect, test } from '../../../../test/fixtures'
import { renderWithProviders } from '../../../../test/render'

const PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

beforeAll(async () => {
  await ensureMarkdownBrowserRuntime()
  await Promise.all([loadMarkdownExtension('raw'), loadMarkdownExtension('math')])
})

test('mixed HTML5 details, nested details, adoption-agency links, and unclosed textarea render safely', async () => {
  const proof = await createMarkdownBrowser()

  await proof.update('<details><summary>More</summary>\n\nHidden **answer**.\n\n</details>')
  expect(proof.message().querySelectorAll('details')).toHaveLength(1)
  expect(proof.message().querySelector('summary')?.textContent).toBe('More')
  expect(proof.message().querySelector('details strong')?.textContent).toBe('answer')

  await proof.update(
    [
      '<details><summary>Outer</summary>',
      '',
      '<details><summary>Inner</summary>',
      '',
      '```ts',
      'const nested = 1',
      '```',
      '',
      `![alt](${PIXEL_PNG})`,
      '',
      '</details>',
      '',
      '</details>',
    ].join('\n'),
  )
  expect(proof.message().querySelectorAll('details')).toHaveLength(2)
  expect(
    proof.message().querySelector('details details [data-markdown="code-block"]'),
  ).not.toBeNull()
  expect(proof.message().querySelector('details details img')?.getAttribute('alt')).toBe('alt')

  await proof.update('<a href="https://a.test">[inner](https://b.test)</a>')
  expect(proof.message().querySelector('a a')).toBeNull()
  expect(
    Array.from(proof.message().querySelectorAll('a'), (el) => el.getAttribute('href')),
  ).toContain('https://b.test')

  await proof.update('<textarea>hidden **secret**\n\nVisible paragraph.')
  expect(proof.message().querySelector('textarea')).toBeNull()
  expect(proof.message().textContent).not.toContain('hidden')
  expect(proof.message().textContent).not.toContain('secret')
})

test('final DOM ancestry suppresses nested interactive slots inside Markdown and raw HTML anchors', async () => {
  const workspace = await createBrowserWorkspace('repo')
  const proof = await createMarkdownBrowser({
    application: workspace.application,
    queryClient: workspace.queryClient,
  })

  await proof.update(
    [
      `[![alt](${PIXEL_PNG})](https://a.test)`,
      '',
      '[`src/editor-tab-a.ts`](https://a.test)',
      '',
      '<a href="https://a.test">`src/editor-tab-a.ts`</a>',
      '',
      `<a href="https://a.test">![alt](${PIXEL_PNG})</a>`,
    ].join('\n'),
  )
  expect(proof.message().querySelector('a a')).toBeNull()
  expect(proof.message().querySelector('a button')).toBeNull()
  expect(
    proof.message().querySelectorAll('a[href="https://a.test"]').length,
  ).toBeGreaterThanOrEqual(4)
  expect(proof.message().querySelectorAll('a img[alt="alt"]')).toHaveLength(2)
})

test('whole-document mixed HTML with footnotes exceeding 32 root nodes preserves footnotes and raw HTML', async () => {
  const proof = await createMarkdownBrowser()
  const paragraphs = Array.from({ length: 36 }, (_, index) => `Paragraph ${index + 1}.`).join(
    '\n\n',
  )
  const source = `<details><summary>Long</summary>\n\nRef[^a].\n\n${paragraphs}\n\n</details>\n\n[^a]: Footnote body.`
  await proof.update(source)
  expect(proof.message().querySelector('details summary')?.textContent).toBe('Long')
  expect(proof.message().querySelector('section[data-footnotes]')).not.toBeNull()
  expect(proof.message().querySelector('a[data-footnote-ref]')).not.toBeNull()
  expect(proof.message().querySelector('a[data-footnote-backref]')).not.toBeNull()
})

test('sanitizer and URL policy enforce tag, attribute, protocol, IDREF, and KaTeX trust invariants', async () => {
  const proof = await createMarkdownBrowser()
  const source = [
    '<input>',
    '<input type="checkbox" checked>',
    '',
    '- [ ] open task',
    '- [x] done task',
    '',
    '<img src="data:image/png;base64,AAAA" alt="blocked">',
    '<picture><source srcset="data:image/png;base64,AAAA 1x, javascript:alert(1) 2x"><img src="/ok.png" alt="ok"></picture>',
    '',
    '<a href="irc://irc.example/chan">irc</a>',
    '<a href="ssh://host.example">ssh</a>',
    '<a href="vscode://file/tmp/a.ts">vscode</a>',
    '<a href="tel:+123456">tel</a>',
    '<a href="javascript:alert(1)">js</a>',
    '<a href="vbscript:msgbox(1)">vbs</a>',
    '<a href="data:text/html,hi">data</a>',
    '',
    '<div id="box" name="boxName" aria-label="Safe box" aria-labelledby="box other" aria-describedby="user-content-already desc" data-incomplete="true" data-meta="forged" data-source-line="99" data-m-deadbeef="1"><span data-source-line="99" data-source-code-lines="[4,0,4,99,99]">body</span></div>',
    '',
    '$$\\href{javascript:alert(1)}{click}$$',
  ].join('\n')

  await proof.update(source)

  const inputs = Array.from(proof.message().querySelectorAll('input'))
  expect(inputs).toHaveLength(2)
  for (const input of inputs) {
    expect(input.getAttribute('type')).toBe('checkbox')
    expect(input.hasAttribute('disabled')).toBe(true)
  }

  expect(proof.message().querySelector('img[src^="data:"]')).toBeNull()
  expect(proof.message().querySelector('[role="img"][aria-label="blocked"]')).not.toBeNull()
  const sourceEl = proof.message().querySelector('source')
  expect(sourceEl?.getAttribute('srcset')).toBeNull()

  const linksByText = new Map(
    Array.from(proof.message().querySelectorAll('a'), (el) => [el.textContent ?? '', el]),
  )
  expect(linksByText.get('irc')?.getAttribute('href')).toBe('irc://irc.example/chan')
  expect(linksByText.get('ssh')?.getAttribute('href')).toBe('ssh://host.example')
  expect(linksByText.get('vscode')?.getAttribute('href')).toBe('vscode://file/tmp/a.ts')
  expect(linksByText.get('tel')?.getAttribute('href')).toBe('tel:+123456')
  expect(linksByText.get('js')?.getAttribute('href')).toBeNull()
  expect(linksByText.get('vbs')?.getAttribute('href')).toBeNull()
  expect(linksByText.get('data')?.getAttribute('href')).toBeNull()

  const box = requiredElement(proof.message(), '#user-content-box')
  expect(box.getAttribute('name')).toBe('user-content-boxName')
  expect(box.getAttribute('aria-label')).toBe('Safe box')
  expect(box.getAttribute('aria-labelledby')).toBe('user-content-box user-content-other')
  expect(box.getAttribute('aria-describedby')).toBe('user-content-already user-content-desc')
  expect(box.hasAttribute('data-incomplete')).toBe(false)
  expect(box.hasAttribute('data-meta')).toBe(false)
  expect(box.getAttribute('data-source-line')).not.toBe('99')
  expect(box.hasAttribute('data-m-deadbeef')).toBe(false)
  const innerSpan = box.querySelector('span')
  expect(innerSpan?.getAttribute('data-source-line')).not.toBe('99')
  expect(innerSpan?.hasAttribute('data-source-code-lines')).toBe(false)

  expect(proof.message().querySelector('math a[href^="javascript:"]')).toBeNull()
  expect(proof.message().querySelector('a[href^="javascript:"]')).toBeNull()
})

test('raw HTML source-line authority quotes unambiguous single-line code and withholds multi-line raw code', async () => {
  const proof = await createMarkdownBrowser()

  const singleLine = '<code>x</code>'
  await proof.update(singleLine)
  const singleCode = requiredElement(proof.message(), 'code')
  selectContents(singleCode)
  expect(planSelectionLines(proof.message())).toEqual({ start: 1, end: 1 })
  expect(planCommentQuote(singleLine, { start: 1, end: 1 })).toBe(
    'About the proposed plan, line 1:\n\n> <code>x</code>',
  )

  const multiLine = '<div>\n<code>alpha\nbeta</code>\n</div>'
  await proof.update(multiLine)
  const multiCode = requiredElement(proof.message(), 'code')
  expect(multiCode.getAttribute('data-source-code-lines')).toBe('')
  expect(proof.message().querySelector('[data-source-line="1"]')).not.toBeNull()
  selectContents(multiCode)
  expect(planSelectionLines(proof.message())).toBeNull()
})

test('preview slots rewrite <picture>, <source>, raw HTML <img>, and <picture> inside <a>', async () => {
  const view = renderWithProviders(
    <MarkdownSessionContext value={createMarkdownSession}>
      <MarkdownPreviewContext
        value={{
          documentPath: 'repo/README.md',
          rootPath: 'repo',
          origin: 'http://example.com',
          openFile: () => {},
          colorMode: 'light',
        }}
      >
        <Markdown
          slots={PREVIEW_MARKDOWN_SLOTS}
          text={[
            '<picture>',
            '  <source media="(prefers-color-scheme: light)" srcset="/docs/light.svg 1x, docs/light@2x.svg 2x">',
            '  <img alt="logo" src="/docs/dark.svg">',
            '</picture>',
            '',
            '<picture>',
            '  <source srcset="./dark.png">',
            '  <img alt="cors" src="https://cdn.example/logo.png">',
            '</picture>',
            '',
            '<p align="center"><img alt="raw" src="docs/logo.png" width="200"></p>',
            '',
            '<a href="https://example.test"><picture><source srcset="docs/a.png 1x"><img alt="linked" src="docs/b.png"></picture></a>',
          ].join('\n')}
        />
      </MarkdownPreviewContext>
    </MarkdownSessionContext>,
  )
  onTestFinished(() => view.unmount())

  await vi.waitFor(() => expect(view.container.querySelectorAll('picture')).toHaveLength(3))
  const firstSource = view.container.querySelector('picture source')
  expect(firstSource?.getAttribute('srcset')).toBe(
    'http://example.com/fs/blob?path=repo%2Fdocs%2Flight.svg 1x, http://example.com/fs/blob?path=repo%2Fdocs%2Flight%402x.svg 2x',
  )
  expect(firstSource?.getAttribute('media')).toBe('all')

  const corsImg = view.container.querySelector('img[alt="cors"]')
  expect(corsImg?.getAttribute('crossorigin')).toBe('anonymous')

  const rawImg = view.container.querySelector('img[alt="raw"]')
  expect(rawImg?.getAttribute('src')).toBe('http://example.com/fs/blob?path=repo%2Fdocs%2Flogo.png')

  const linkedPicture = view.container.querySelector(
    'a[href="https://example.test"] picture img[alt="linked"]',
  )
  expect(linkedPicture?.getAttribute('src')).toBe(
    'http://example.com/fs/blob?path=repo%2Fdocs%2Fb.png',
  )
})

test('granular extension loads preserve unaffected sibling DOM and upgrade fenced math', async () => {
  const rawGate = Promise.withResolvers<void>()
  const mathGate = Promise.withResolvers<void>()
  setMarkdownExtensionLoaders({
    raw: async () => {
      await rawGate.promise
      const extensions = await readyDomExtensions()
      if (!extensions.dompurify) throw createClientInvariantError('Missing DOMPurify')
      return { default: extensions.dompurify }
    },
    math: async () => {
      await mathGate.promise
      const extensions = await readyDomExtensions()
      if (!extensions.katex) throw createClientInvariantError('Missing KaTeX')
      return { default: extensions.katex }
    },
  })
  onTestFinished(() => {
    rawGate.resolve()
    mathGate.resolve()
    setMarkdownExtensionLoaders(null)
  })

  const proof = await createMarkdownBrowser()
  await proof.update('Unaffected sibling.\n\n<kbd>Ctrl</kbd>\n\n```math\nx^2\n```')
  const sibling = requiredElement(proof.message(), 'p')
  expect(sibling.textContent).toBe('Unaffected sibling.')
  expect(proof.message().querySelector('kbd')).toBeNull()
  expect(proof.message().querySelector('math')).toBeNull()

  rawGate.resolve()
  await loadMarkdownExtension('raw')
  await vi.waitFor(() => expect(proof.message().querySelector('kbd')?.textContent).toBe('Ctrl'))
  expect(sibling.isConnected).toBe(true)

  mathGate.resolve()
  await loadMarkdownExtension('math')
  await vi.waitFor(() => expect(proof.message().querySelector('math')).not.toBeNull())
  expect(sibling.isConnected).toBe(true)
})

test('repeated footnotes emit unique ref ids and working backlinks', async () => {
  const proof = await createMarkdownBrowser()
  await proof.update('One[^a] two[^a] three[^a].\n\n[^a]: Repeated note.')
  const refs = Array.from(proof.message().querySelectorAll('a[data-footnote-ref]'))
  expect(refs.map((ref) => ref.id)).toEqual([
    'user-content-fnref-a',
    'user-content-fnref-a-2',
    'user-content-fnref-a-3',
  ])
  const backrefs = Array.from(proof.message().querySelectorAll('a[data-footnote-backref]'))
  expect(backrefs.map((ref) => ref.getAttribute('href'))).toEqual([
    '#user-content-fnref-a',
    '#user-content-fnref-a-2',
    '#user-content-fnref-a-3',
  ])
})

test('focusing the wrap toggle inside a streaming fence keeps focus and state across appended tokens', async () => {
  const proof = await createMarkdownBrowser()
  await proof.update('```ts\nconst a = 1', true)
  const block = requiredElement(proof.message(), '[data-markdown="code-block"]')
  const wrapButton = page.getByRole('button', { name: 'Wrap lines' })
  await userEvent.click(wrapButton)
  expect(block.getAttribute('data-wrap')).toBe('true')
  const stopWrap = requiredElement(proof.message(), 'button[aria-label="Stop wrapping lines"]')
  stopWrap.focus()
  expect(document.activeElement).toBe(stopWrap)

  await proof.update('```ts\nconst a = 1\nconst b = 2', true)
  await paintedFrame()
  expect(document.activeElement).toBe(stopWrap)
  expect(
    requiredElement(proof.message(), '[data-markdown="code-block"]').getAttribute('data-wrap'),
  ).toBe('true')
  expect(
    requiredElement(proof.message(), '[data-markdown="code-block-body"]').textContent,
  ).toContain('const b = 2')
})

test('streaming a fence inside a blockquote preserves host identity, focus, selection, and wrap state', async () => {
  await verifyStreamingBlockquoteFence('> Quoted intro', 'Quoted intro')
})

test('transitive and cyclic footnote definitions render with live links and complete backlinks', async () => {
  const proof = await createMarkdownBrowser()
  await proof.update(
    'Main[^a].\n\n[^a]: A points to B[^b].\n\n[^b]: B body pointing back to A[^a].',
  )
  expect(proof.message().querySelector('#user-content-fn-a')).not.toBeNull()
  expect(proof.message().querySelector('#user-content-fn-b')).not.toBeNull()
  const refB = proof.message().querySelector('a[href="#user-content-fn-b"]')
  expect(refB?.textContent).toBe('2')
  const aBackrefs = Array.from(
    proof.message().querySelectorAll('#user-content-fn-a a[data-footnote-backref]'),
    (el) => el.getAttribute('href'),
  )
  expect(aBackrefs).toEqual(['#user-content-fnref-a', '#user-content-fnref-a-2'])
  expect(
    proof
      .message()
      .querySelector('#user-content-fn-b a[data-footnote-backref]')
      ?.getAttribute('href'),
  ).toBe('#user-content-fnref-b')
})

test('raw HTML link portals preserve sanitized name, aria-labelledby, and multiline srcset', async () => {
  const proof = await createMarkdownBrowser()
  await proof.update(
    [
      '<span id="label">Heading</span>',
      '<a name="target" aria-labelledby="label" aria-label="Jump" dir="ltr" lang="en">Anchor</a>',
      '',
      '<picture>',
      '  <source srcset="/review-a.png 1x,\n/review-b.png 2x">',
      '  <img alt="multi" src="/review-a.png">',
      '</picture>',
    ].join('\n'),
  )
  const anchor = requiredElement(proof.message(), 'a[name="user-content-target"]')
  expect(anchor.getAttribute('aria-labelledby')).toBe('user-content-label')
  expect(anchor.getAttribute('aria-label')).toBe('Jump')
  expect(anchor.getAttribute('dir')).toBe('ltr')
  expect(anchor.getAttribute('lang')).toBe('en')
  expect(anchor.textContent).toBe('Anchor')

  const source = proof.message().querySelector('picture source')
  expect(source?.getAttribute('srcset')).toBe('/review-a.png 1x, /review-b.png 2x')
})

test('streaming a fence below inline HTML inside a blockquote preserves host, focus, selection, and wrap state', async () => {
  await verifyStreamingBlockquoteFence('> Intro <kbd>x</kbd>', 'Intro x', 'kbd')
})

async function verifyStreamingBlockquoteFence(
  introLine: string,
  expectedSelection: string,
  retainedSelector?: string,
): Promise<void> {
  const proof = await createMarkdownBrowser()
  await proof.update(`${introLine}\n>\n> \`\`\`ts\n> const a = 1`, true)
  const quote = requiredElement(proof.message(), 'blockquote')
  const intro = requiredElement(quote, 'p')
  const retained = retainedSelector ? requiredElement(intro, retainedSelector) : null
  const slotHost = requiredElement(quote, '[data-md-slot="code-block"]')
  const block = requiredElement(quote, '[data-markdown="code-block"]')

  await userEvent.click(page.getByRole('button', { name: 'Wrap lines' }))
  expect(block.getAttribute('data-wrap')).toBe('true')

  selectContents(intro)
  expect(window.getSelection()?.toString()).toBe(expectedSelection)

  await proof.update(`${introLine}\n>\n> \`\`\`ts\n> const a = 1 line`, true)
  await paintedFrame()

  expect(requiredElement(proof.message(), 'blockquote')).toBe(quote)
  if (retainedSelector && retained) expect(requiredElement(quote, retainedSelector)).toBe(retained)
  expect(requiredElement(quote, '[data-md-slot="code-block"]')).toBe(slotHost)
  expect(requiredElement(quote, '[data-markdown="code-block"]')).toBe(block)
  expect(block.getAttribute('data-wrap')).toBe('true')
  expect(window.getSelection()?.toString()).toBe(expectedSelection)
  expect(requiredElement(quote, '[data-markdown="code-block-body"]').textContent).toContain(
    'const a = 1 line',
  )

  const stopWrap = requiredElement(quote, 'button[aria-label="Stop wrapping lines"]')
  stopWrap.focus()
  expect(document.activeElement).toBe(stopWrap)

  await proof.update(`${introLine}\n>\n> \`\`\`ts\n> const a = 1 line\n> const b = 2`, true)
  await paintedFrame()

  expect(requiredElement(proof.message(), 'blockquote')).toBe(quote)
  if (retainedSelector && retained) expect(requiredElement(quote, retainedSelector)).toBe(retained)
  expect(requiredElement(quote, '[data-md-slot="code-block"]')).toBe(slotHost)
  expect(document.activeElement).toBe(stopWrap)
  expect(block.getAttribute('data-wrap')).toBe('true')
  expect(requiredElement(quote, '[data-markdown="code-block-body"]').textContent).toContain(
    'const b = 2',
  )
}

test('tight list updates nested blockquote data-source-end-line in place while streaming a fence', async () => {
  const proof = await createMarkdownBrowser()
  const fiveLines =
    '- Intro paragraph\n  > ```ts\n  > const a = 1\n  > const b = 2\n  > const c = 3'
  const sixLines = `${fiveLines}\n  > const d = 4`
  await proof.update(fiveLines, true)
  const quote = requiredElement(proof.message(), 'blockquote')
  const list = requiredElement(proof.message(), 'ul')
  const item = requiredElement(proof.message(), 'li')
  const slotHost = requiredElement(quote, '[data-md-slot="code-block"]')
  expect(quote.getAttribute('data-source-end-line')).toBe('5')

  await proof.update(sixLines, true)
  await paintedFrame()

  expect(requiredElement(proof.message(), 'blockquote')).toBe(quote)
  expect(requiredElement(quote, '[data-md-slot="code-block"]')).toBe(slotHost)
  expect(quote.getAttribute('data-source-end-line')).toBe('6')
  expect(item.getAttribute('data-source-end-line')).toBe('6')
  expect(list.getAttribute('data-source-end-line')).toBe('6')
})

test('streaming a foster-parented fence after a raw table updates each fence in its own host', async () => {
  const initial = [
    '<table><tr><td>',
    '',
    '```ts',
    'const inside = 1',
    '```',
    '',
    '</td></tr>',
    '',
    '```ts',
    'const outside = 2',
  ].join('\n')
  const updated = `${initial}\nconst extra = 3`

  const proof = await createMarkdownBrowser()
  await proof.update(initial, true)
  const table = requiredElement(proof.message(), 'table')
  const insideHost = requiredElement(table, '[data-md-slot="code-block"]')
  const allHosts = Array.from(proof.message().querySelectorAll('[data-md-slot="code-block"]'))
  const outsideHost = allHosts.find((host) => host !== insideHost)
  expect(outsideHost).toBeDefined()

  await proof.update(updated, true)
  await paintedFrame()

  expect(requiredElement(table, '[data-md-slot="code-block"]')).toBe(insideHost)
  expect(outsideHost?.isConnected).toBe(true)

  const fresh = await createMarkdownBrowser()
  await fresh.update(updated, true)
  const bodySelector = '[data-markdown="code-block-body"]'
  const readPair = (root: HTMLElement) => {
    const inside = requiredElement(root, `table td ${bodySelector}`).textContent
    const bodies = Array.from(root.querySelectorAll(bodySelector), (el) => el.textContent)
    const outside = bodies.find((text) => text !== inside) ?? null
    return [inside, outside]
  }
  const expected = readPair(fresh.message())
  expect(expected).toEqual(['const inside = 1', 'const outside = 2\nconst extra = 3'])
  expect(readPair(proof.message())).toEqual(expected)
})

test('streaming updates shifted nested blockquote ranges and raw details end-line in place', async () => {
  const initialQuote = [
    '> ```ts',
    '> const a = 1',
    '> ```',
    '>',
    '> > ```ts',
    '> > const b = 2',
  ].join('\n')
  const grownQuote = [
    '> ```ts',
    '> const a = 1',
    '> const a2 = 2',
    '> ```',
    '>',
    '> > ```ts',
    '> > const b = 2',
  ].join('\n')

  const quoteProof = await createMarkdownBrowser()
  await quoteProof.update(initialQuote, true)
  const [outerQuote, innerQuote] = Array.from(quoteProof.message().querySelectorAll('blockquote'))
  const quoteHosts = Array.from(
    quoteProof.message().querySelectorAll('[data-md-slot="code-block"]'),
  )
  expect(innerQuote?.getAttribute('data-source-line')).toBe('5')
  expect(innerQuote?.getAttribute('data-source-end-line')).toBe('6')

  await quoteProof.update(grownQuote, true)
  await paintedFrame()

  const freshQuote = await createMarkdownBrowser()
  await freshQuote.update(grownQuote, true)
  const freshInner = Array.from(freshQuote.message().querySelectorAll('blockquote'))[1]
  expect(Array.from(quoteProof.message().querySelectorAll('blockquote'))).toEqual([
    outerQuote,
    innerQuote,
  ])
  expect(Array.from(quoteProof.message().querySelectorAll('[data-md-slot="code-block"]'))).toEqual(
    quoteHosts,
  )
  expect(freshInner?.getAttribute('data-source-line')).toBe('6')
  expect(freshInner?.getAttribute('data-source-end-line')).toBe('7')
  expect(innerQuote?.getAttribute('data-source-line')).toBe('6')
  expect(innerQuote?.getAttribute('data-source-end-line')).toBe('7')

  const initialDetails = [
    '<details open>',
    '<summary>More</summary>',
    '',
    '```ts',
    'const a = 1',
  ].join('\n')
  const grownDetails = `${initialDetails}\nconst b = 2`

  const detailsProof = await createMarkdownBrowser()
  await detailsProof.update(initialDetails, true)
  const details = requiredElement(detailsProof.message(), 'details')
  const detailsHost = requiredElement(details, '[data-md-slot="code-block"]')
  expect(details.getAttribute('data-source-end-line')).toBe('5')

  await detailsProof.update(grownDetails, true)
  await paintedFrame()

  const freshDetailsProof = await createMarkdownBrowser()
  await freshDetailsProof.update(grownDetails, true)
  const freshDetails = requiredElement(freshDetailsProof.message(), 'details')
  expect(requiredElement(detailsProof.message(), 'details')).toBe(details)
  expect(requiredElement(details, '[data-md-slot="code-block"]')).toBe(detailsHost)
  expect(freshDetails.getAttribute('data-source-end-line')).toBe('6')
  expect(details.getAttribute('data-source-end-line')).toBe('6')
})

test('streaming updates foster-parented blockquotes and preserves hosts with foster-parented raw images', async () => {
  const initialQuotes = [
    '<table><tr><td>',
    '',
    '> ```ts',
    '> const inside = 1',
    '> ```',
    '',
    '</td></tr>',
    '',
    '> ```ts',
    '> const outside = 2',
  ].join('\n')
  const grownQuotes = `${initialQuotes}\n> const extra = 3`

  const quoteProof = await createMarkdownBrowser()
  await quoteProof.update(initialQuotes, true)
  const quoteTable = requiredElement(quoteProof.message(), 'table')
  const insideQuote = requiredElement(quoteTable, 'blockquote')
  const allQuotes = Array.from(quoteProof.message().querySelectorAll('blockquote'))
  const outsideQuote = allQuotes.find((el) => el !== insideQuote)
  const quoteHosts = Array.from(
    quoteProof.message().querySelectorAll('[data-md-slot="code-block"]'),
  )
  expect(outsideQuote?.getAttribute('data-source-end-line')).toBe('10')

  await quoteProof.update(grownQuotes, true)
  await paintedFrame()

  const freshQuotes = await createMarkdownBrowser()
  await freshQuotes.update(grownQuotes, true)
  const freshTable = requiredElement(freshQuotes.message(), 'table')
  const freshInsideQuote = requiredElement(freshTable, 'blockquote')
  const freshOutsideQuote = Array.from(freshQuotes.message().querySelectorAll('blockquote')).find(
    (el) => el !== freshInsideQuote,
  )
  expect(Array.from(quoteProof.message().querySelectorAll('blockquote'))).toEqual(allQuotes)
  expect(Array.from(quoteProof.message().querySelectorAll('[data-md-slot="code-block"]'))).toEqual(
    quoteHosts,
  )
  expect(freshOutsideQuote?.getAttribute('data-source-end-line')).toBe('11')
  expect(outsideQuote?.getAttribute('data-source-end-line')).toBe('11')
  expect(outsideQuote?.getAttribute('data-source-line')).toBe(
    freshOutsideQuote?.getAttribute('data-source-line'),
  )

  const initialImage = [
    '<table><tr><td>cell</td></tr>',
    '<img src="/icons/icon-192.png" alt="dot">',
    '',
    '```ts',
    'const a = 1',
  ].join('\n')
  const grownImage = `${initialImage}\nconst b = 2`

  const imageProof = await createMarkdownBrowser()
  await imageProof.update(initialImage, true)
  const imageSlotHost = requiredElement(imageProof.message(), '[data-md-slot="image"]')
  const fenceHost = requiredElement(imageProof.message(), '[data-md-slot="code-block"]')

  await imageProof.update(grownImage, true)
  await paintedFrame()

  const freshImage = await createMarkdownBrowser()
  await freshImage.update(grownImage, true)
  const freshImageSlotHost = requiredElement(freshImage.message(), '[data-md-slot="image"]')
  const freshFenceHost = requiredElement(freshImage.message(), '[data-md-slot="code-block"]')
  const normalizeSlotHtml = (html: string) => html.replace(/\sid="base-ui-[^"]*"/g, '')

  expect(imageSlotHost.isConnected).toBe(true)
  expect(fenceHost.isConnected).toBe(true)
  expect(requiredElement(imageProof.message(), '[data-md-slot="image"]')).toBe(imageSlotHost)
  expect(requiredElement(imageProof.message(), '[data-md-slot="code-block"]')).toBe(fenceHost)
  expect(normalizeSlotHtml(imageSlotHost.innerHTML)).toBe(
    normalizeSlotHtml(freshImageSlotHost.innerHTML),
  )
  await vi.waitFor(() => {
    expect(requiredElement(fenceHost, '[data-markdown="code-block-body"]').innerHTML).toBe(
      requiredElement(freshFenceHost, '[data-markdown="code-block-body"]').innerHTML,
    )
  })
})

function selectContents(element: Element): void {
  const range = document.createRange()
  range.selectNodeContents(element)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}
