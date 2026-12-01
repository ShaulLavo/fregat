import { createEditorTextBuffer } from '@singapore-editor/core/document'
import {
  createMarkdownSession,
  type MarkdownSessionFactory,
} from '@workspace/markdown/utils/session'
import { treeSitterMarkdownAssets as assets } from '@workspace/markdown/utils/tree-sitter-runtime'
import { onTestFinished } from 'vitest'
import { commands, page } from 'vitest/browser'

import { MarkdownPreviewPane } from '@/features/workbench/components/markdown/markdown-preview-pane'
import { createMarkdownScrollSync } from '@/features/workbench/state/markdown-scroll-sync'
import { markdownRuntimeQueryOptions } from '@/lib/markdown/state/runtime'
import { markdownMutationKeys } from '@/lib/markdown/utils/mutation-keys'
import { markdownQueryKeys } from '@/lib/markdown/utils/query-keys'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { TestEditorStateProvider } from '../../../../test/factories/editor-state-provider'
import {
  createMarkdownBrowser,
  readyForScreenshot,
} from '../../../../test/factories/markdown-browser'
import { observeMarkdownSemantics } from '../../../../test/factories/markdown-observation'
import { expect, test } from '../../../../test/fixtures'
import { renderWithProviders } from '../../../../test/render'

test('cold production chat and workbench preview share one runtime initialization and settle cleanly', async () => {
  expect(resourceQueryClient.getQueryData(markdownQueryKeys.runtime)).toBeUndefined()
  const grammar = new URL(assets.grammar, location.href)
  await commands.delayRequest({ ms: 750, path: `${grammar.pathname}${grammar.search}` })

  const preview = renderWithProviders(
    <TestEditorStateProvider>
      <MarkdownPreviewPane
        buffer={createEditorTextBuffer('## Preview via WASM\n\n**preview**')}
        documentPath='preview.md'
        rootPath=''
        sync={createMarkdownScrollSync()}
      />
    </TestEditorStateProvider>,
  )
  onTestFinished(() => {
    preview.unmount()
    preview.queryClient.clear()
  })

  const proof = await createMarkdownBrowser({ sessionFactory: null })
  const source = '**production**\n\n-       aligned bullet\n\n[docs](https://example.com)'
  const observations: {
    readonly raw: string | null
    readonly pending: boolean
    readonly observation: ReturnType<typeof observeMarkdownSemantics>
  }[] = []
  const observer = new MutationObserver(() => {
    const message = proof.host.querySelector('[data-chat-markdown]')
    if (!(message instanceof HTMLElement)) return
    observations.push({
      raw: message.querySelector('[data-chat-markdown-raw]')?.textContent ?? null,
      pending: message.querySelector('[role="status"]') !== null,
      observation: observeMarkdownSemantics(message),
    })
  })
  observer.observe(proof.host, { childList: true, characterData: true, subtree: true })
  onTestFinished(() => observer.disconnect())
  await proof.update(source, false)
  expect(proof.message().textContent).toBe(source)
  expect(proof.message().querySelector('[data-chat-markdown-raw]')?.textContent).toBe(source)
  expect(proof.message().querySelector('strong')).toBeNull()
  expect(proof.message().querySelector('[role="status"]')).not.toBeNull()
  expect(preview.container.querySelector('[role="status"]')).not.toBeNull()

  await resourceQueryClient.query(markdownRuntimeQueryOptions())
  await expect.poll(() => proof.message().querySelector('strong')?.textContent).toBe('production')
  await expect.poll(() => preview.container.querySelector('strong')?.textContent).toBe('preview')

  const runtime = resourceQueryClient.getQueryData(markdownRuntimeQueryOptions().queryKey)
  expect(runtime?.createSession).toBe(createMarkdownSession)
  expect(proof.message().querySelector('li')?.textContent).toBe('aligned bullet')
  expect(proof.message().querySelector('a')?.getAttribute('href')).toBe('https://example.com')
  expect(observations.length).toBeGreaterThan(0)
  const fresh = await createMarkdownBrowser({ sessionFactory: createMarkdownSession })
  await fresh.update(source, false)
  const settled = observeMarkdownSemantics(fresh.message())
  expect(observeMarkdownSemantics(proof.message())).toEqual(settled)
  expect(proof.message().querySelector('[data-chat-markdown-raw]')).toBeNull()
  expect(proof.message().querySelector('[role="status"]')).toBeNull()
  expect(proof.message().textContent).not.toContain('**')
  expect(proof.message().textContent).not.toContain('[docs]')
  const pending = observations.filter((entry) => entry.raw !== null)
  const ready = observations.filter((entry) => entry.raw === null)
  expect(pending.length).toBeGreaterThan(0)
  expect(ready.length).toBeGreaterThan(0)
  for (const entry of pending) {
    expect(entry.raw).toBe(source)
    expect(entry.observation.text).toBe(source)
    expect(entry.pending).toBe(true)
    expect(entry.observation.elements.some((element) => element.tag === 'strong')).toBe(false)
  }
  for (const entry of ready) {
    expect(entry.pending).toBe(false)
    expect(entry.observation).toEqual(settled)
  }
  expect(
    resourceQueryClient.getMutationCache().findAll({ mutationKey: markdownMutationKeys.runtime }),
  ).toHaveLength(1)
  await readyForScreenshot(proof.host)
  await page.screenshot({ path: 'markdown-production-boundary.png' })
}, 30_000)

test('explicit session factories bypass shared runtime mutations while sharing the same engine', async () => {
  const runtime = await resourceQueryClient.query(markdownRuntimeQueryOptions())
  const mutationsBefore = resourceQueryClient
    .getMutationCache()
    .findAll({ mutationKey: markdownMutationKeys.runtime }).length
  let customCalls = 0
  const customFactory: MarkdownSessionFactory = (options) => {
    customCalls += 1
    return runtime.createSession(options)
  }
  const target = await createMarkdownBrowser({ sessionFactory: customFactory })
  const source = '## Same source\n\n~~gone~~ and **kept**'
  await target.update(source)
  expect(customCalls).toBe(1)
  expect(target.message().querySelector('del')?.textContent).toBe('gone')
  expect(target.message().querySelector('strong')?.textContent).toBe('kept')
  expect(
    resourceQueryClient.getMutationCache().findAll({ mutationKey: markdownMutationKeys.runtime }),
  ).toHaveLength(mutationsBefore)
})

test('production appends preserve settled blocks and the native selection', async () => {
  const proof = await createMarkdownBrowser({ sessionFactory: null })
  await proof.update('Settled **answer**.\n\nStreaming', true)
  await expect.poll(() => proof.message().querySelector('strong')?.textContent).toBe('answer')
  const settled = proof.message().querySelector('p')!
  const range = document.createRange()
  range.selectNodeContents(settled)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  const selected = selection.toString()
  await proof.update('Settled **answer**.\n\nStreaming **tail', true)
  expect(proof.message().querySelector('p')).toBe(settled)
  expect(selection.toString()).toBe(selected)
  expect(proof.message().textContent).not.toContain('**')
  await proof.update('Settled **answer**.\n\nStreaming **tail**.', false)
  expect(proof.message().querySelector('p')).toBe(settled)
  expect(selection.toString()).toBe(selected)
  expect(proof.message().textContent).toContain('Streaming tail.')
})

test('workbench split preview applies source scroll updates received while the parser loads', async () => {
  resourceQueryClient.removeQueries({ queryKey: markdownQueryKeys.runtime, exact: true })
  const grammar = new URL(assets.grammar, location.href)
  await commands.delayRequest({ ms: 500, path: `${grammar.pathname}${grammar.search}` })

  const listeners = new Set<(line: number) => void>()
  const sync: ReturnType<typeof createMarkdownScrollSync> = {
    plugin: createMarkdownScrollSync().plugin,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    revealLine() {},
  }
  const source = Array.from(
    { length: 80 },
    (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1} body text.`,
  ).join('\n\n')
  const view = renderWithProviders(
    <TestEditorStateProvider>
      <div style={{ height: '240px', display: 'flex', flexDirection: 'column' }}>
        <MarkdownPreviewPane
          buffer={createEditorTextBuffer(source)}
          documentPath='long.md'
          rootPath=''
          sync={sync}
        />
      </div>
    </TestEditorStateProvider>,
  )
  onTestFinished(() => {
    view.unmount()
    view.queryClient.clear()
  })

  expect(view.container.querySelector('[data-markdown-preview-raw]')).not.toBeNull()
  for (const listener of listeners) {
    listener(40)
    listener(120)
  }

  await expect
    .poll(() => view.container.querySelectorAll('h2').length, { timeout: 15_000 })
    .toBe(80)
  const scroller = view.container.querySelector<HTMLElement>('.app-scrollbar-thin')
  expect(scroller).not.toBeNull()
  await expect.poll(() => scroller?.scrollTop ?? 0).toBeGreaterThan(0)
}, 30_000)

test('manual scrolling during parser load cancels any queued source jump', async () => {
  resourceQueryClient.removeQueries({ queryKey: markdownQueryKeys.runtime, exact: true })
  const grammar = new URL(assets.grammar, location.href)
  await commands.delayRequest({ ms: 500, path: `${grammar.pathname}${grammar.search}` })

  const listeners = new Set<(line: number) => void>()
  const sync: ReturnType<typeof createMarkdownScrollSync> = {
    plugin: createMarkdownScrollSync().plugin,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    revealLine() {},
  }
  const source = Array.from(
    { length: 80 },
    (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1} body text.`,
  ).join('\n\n')
  const view = renderWithProviders(
    <TestEditorStateProvider>
      <div style={{ height: '240px', display: 'flex', flexDirection: 'column' }}>
        <MarkdownPreviewPane
          buffer={createEditorTextBuffer(source)}
          documentPath='long-manual.md'
          rootPath=''
          sync={sync}
        />
      </div>
    </TestEditorStateProvider>,
  )
  onTestFinished(() => {
    view.unmount()
    view.queryClient.clear()
  })

  expect(view.container.querySelector('[data-markdown-preview-raw]')).not.toBeNull()
  for (const listener of listeners) listener(120)

  const scroller = view.container.querySelector<HTMLElement>('.app-scrollbar-thin')
  expect(scroller).not.toBeNull()
  if (!scroller) return
  scroller.scrollTop = 180
  scroller.dispatchEvent(new Event('scroll'))

  await expect
    .poll(() => view.container.querySelectorAll('h2').length, { timeout: 15_000 })
    .toBe(80)
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  expect(scroller.scrollTop).toBe(180)
}, 30_000)
