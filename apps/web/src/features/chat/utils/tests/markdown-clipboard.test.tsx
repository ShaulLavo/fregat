import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
} from '@/features/chat/utils/markdown/markdown-clipboard'
import { expect, test } from '../../../../../test/fixtures'
import { renderMarkdown } from '../../../../../test/factories/markdown'

test('a rendered selection copies back as markdown, not flattened text', () => {
  const markdown = serialize(`
    <p>Fix <strong>this</strong> in <code>src/foo.ts</code>:</p>
    <ul><li>first</li><li>second</li></ul>
    <pre data-language="ts"><code class="language-ts">const a = 1</code></pre>
  `)

  expect(markdown).toContain('Fix **this** in `src/foo.ts`:')
  expect(markdown).toContain('- first\n- second')
  expect(markdown).toContain('```ts\nconst a = 1\n```')
})

test('links keep their destination and tables keep their columns', () => {
  const markdown = serialize(`
    <p><a href="https://example.com/guide">the docs</a></p>
    <table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
  `)

  expect(markdown).toContain('[the docs](https://example.com/guide)')
  expect(markdown).toContain('| a | b |')
  expect(markdown).toContain('| --- | --- |')
  expect(markdown).toContain('| 1 | 2 |')
})

test('a file link chip copies as the markdown it was rendered from', () => {
  const markdown = serialize(
    '<p>See <a data-markdown-copy="`src/foo.ts:42`" href="/repo/src/foo.ts">src/foo.ts:42</a></p>',
  )

  expect(markdown).toBe('See `src/foo.ts:42`')
})

test('interface chrome is left out of the copied markdown', () => {
  const markdown = serialize(
    '<div><button type="button">Copy code</button><span aria-hidden="true">icon</span><p>kept</p></div>',
  )

  expect(markdown).toBe('kept')
})

test('an empty copy override drops a header; a class name decides nothing', () => {
  const markdown = serialize(
    '<div data-markdown-copy=""><span>ts</span></div><p class="select-none">kept</p>',
  )

  expect(markdown).toBe('kept')
})

test('real rendered markdown clipboard preserves text/plain and strips slot wrappers from text/html across all constructs', () => {
  const source = [
    'Read [the **docs**](https://example.com/guide) and `src/foo.ts:42` and ![chart](https://example.com/c.png).',
    '',
    '- tight one',
    '- tight two',
    '',
    '- loose one',
    '',
    '- loose two',
    '',
    '| colA | colB |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```ts',
    'const x = 1',
    '```',
    '',
    '```mermaid',
    'graph TD',
    '  A --> B',
    '```',
  ].join('\n')

  const { container } = renderMarkdown(source)
  const root = container.querySelector('[data-chat-markdown]') as HTMLElement
  const range = document.createRange()
  range.selectNodeContents(root)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  try {
    const payload = chatMarkdownClipboardPayload(selection)
    expect(payload).not.toBeNull()
    if (!payload) return

    expect(payload.text).toContain('[the **docs**](https://example.com/guide)')
    expect(payload.text).toContain('`src/foo.ts:42`')
    expect(payload.text).toContain('![chart](https://example.com/c.png)')
    expect(payload.text).toContain('- tight one\n- tight two')
    expect(payload.text).toContain('- loose one')
    expect(payload.text).toContain('| colA | colB |')
    expect(payload.text).toContain('```ts\nconst x = 1\n```')
    expect(payload.text).toContain('graph TD')

    const rich = document.createElement('div')
    rich.innerHTML = payload.html
    expect(rich.querySelector('[data-md-children]')).toBeNull()
    expect(rich.querySelector('[data-md-slot]')).toBeNull()
    expect(rich.querySelector('[data-markdown-image]')).toBeNull()
    expect(rich.querySelector('a[href="https://example.com/guide"] strong')?.textContent).toBe(
      'docs',
    )
    expect(rich.querySelector('img')?.getAttribute('src')).toBe('https://example.com/c.png')
    expect(rich.querySelector('table')).not.toBeNull()
  } finally {
    selection.removeAllRanges()
  }
})

function serialize(html: string) {
  const container = document.createElement('div')
  container.innerHTML = html

  return serializeRenderedMarkdownFragment(container)
}
