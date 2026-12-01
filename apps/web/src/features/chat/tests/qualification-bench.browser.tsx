import { loadMarkdownExtension } from '@workspace/markdown/state/extensions'
import { beforeAll, vi } from 'vitest'

import { expect, test } from '../../../../test/fixtures'
import {
  observeMarkdownDom,
  observeMarkdownSemantics,
} from '../../../../test/factories/markdown-observation'
import {
  checkChatExpectations,
  createMarkdownBrowser,
  ensureMarkdownBrowserRuntime,
  paintedFrame,
  requiredElement,
  type MarkdownPaintReceipt,
} from '../../../../test/factories/markdown-browser'
import { MARKDOWN_CASES } from '../../../../../../packages/markdown/test/fixtures/cases'
import {
  fixedChunks,
  mixedWorkload,
  pathologicalWorkloads,
  referenceRevisions,
  timelineWorkloads,
  type BenchmarkFamily,
  type Workload,
} from '../../../../../../scripts/markdown/workloads'
import frozenExpectations from './qualification-bench-expectations.json'

type BrowserMetric = {
  readonly family: BenchmarkFamily
  readonly fixture: string
  readonly revision: number
  readonly field: string
  readonly sample: number
  readonly unit: 'ms' | 'bytes' | 'count'
  readonly sourceBytes: number
  readonly outputMatches: boolean
  readonly trial: number
  readonly cacheState: string
}

type FrozenProjection = {
  readonly tagCounts: Readonly<Record<string, number>>
  readonly parentPathsSha256: string
  readonly elementsSha256: string
}

const EXPECTATIONS: Readonly<Record<string, FrozenProjection>> = frozenExpectations

const PROJECTION_TAGS: readonly string[] = [
  'p',
  'strong',
  'em',
  'a',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'blockquote',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'pre',
  'code',
  'hr',
  'input',
  'br',
  'del',
  'img',
  'details',
  'summary',
  'kbd',
  'sup',
  'sub',
  'section',
  'dl',
  'dt',
  'dd',
  'b',
  'i',
  's',
  'script',
  'iframe',
]

const RELEVANT_TAGS = new Set(PROJECTION_TAGS)

const SEMANTIC_ATTRIBUTES = new Set([
  'href',
  'src',
  'alt',
  'title',
  'align',
  'start',
  'type',
  'disabled',
  'checked',
  'colspan',
  'rowspan',
  'open',
  'id',
  'name',
  'aria-label',
  'aria-describedby',
  'aria-labelledby',
])

beforeAll(() => ensureMarkdownBrowserRuntime())

test('records real first-message mount to a matching painted frame', async () => {
  const fixture = MARKDOWN_CASES.find((entry) => entry.id === 'plain-paragraph')
  expect(fixture).toBeDefined()
  if (!fixture) return
  const proof = await createMarkdownBrowser()
  const receipt = await proof.update(fixture.source)
  expect(checkChatExpectations(proof.message(), fixture.expected)).toEqual([])
  metric({
    family: 'cold-mount',
    fixture: fixture.id,
    revision: receipt.revision,
    field: 'firstMeaningfulCommitMs',
    sample: receipt.committed - receipt.received,
    unit: 'ms',
    sourceBytes: bytes(fixture.source),
    outputMatches: true,
    trial: 0,
    cacheState: 'fresh React mount; loaded modules retained; development build',
  })
  metric({
    family: 'cold-mount',
    fixture: fixture.id,
    revision: receipt.revision,
    field: 'firstMeaningfulPaintMs',
    sample: receipt.painted - receipt.received,
    unit: 'ms',
    sourceBytes: bytes(fixture.source),
    outputMatches: true,
    trial: 0,
    cacheState: 'fresh React mount; loaded modules retained; development build',
  })
})

test.each([256, 2048, 8192, 32768, 131072])(
  'records warm completed-message commit and paint for %i bytes',
  async (size) => {
    const workload = mixedWorkload(size)
    const expected = frozenProjection(`warm:${size}`)
    const proof = await createMarkdownBrowser()
    await proof.update('Warmup.')
    const receipt = await proof.update(workload.source)
    await expectFrozenProjection(proof.message(), expected)
    latency('warm-completed', workload, receipt, 'completedToCommitMs', 'completedToPaintMs')
  },
  30_000,
)

test('frozen projection checks reject an unexpected empty semantic element', async () => {
  const source = 'Plain.'
  const expected = frozenProjection('plain')
  const proof = await createMarkdownBrowser()
  await proof.update(source)
  await expectFrozenProjection(proof.message(), expected)
  requiredElement(proof.host, 'p').append(document.createElement('strong'))
  const observed = await observeProjection(proof.message())
  expect(observed.tagCounts).not.toEqual(expected.tagCounts)
})

test('frozen projection checks reject changed nesting with equal tag counts and text', async () => {
  const source = '**_label_**'
  const expected = frozenProjection('nested')
  const proof = await createMarkdownBrowser()
  await proof.update(source)
  await expectFrozenProjection(proof.message(), expected)
  const paragraph = requiredElement(proof.host, 'p')
  const strong = requiredElement(proof.host, 'strong')
  const emphasis = requiredElement(proof.host, 'em')
  paragraph.replaceChildren(emphasis)
  emphasis.replaceChildren(strong)
  strong.textContent = 'label'
  const observed = await observeProjection(proof.message())
  expect(observed.tagCounts).toEqual(expected.tagCounts)
  expect(observed.parentPathsSha256).not.toBe(expected.parentPathsSha256)
})

test('frozen projection checks reject changed text or href with equal tag counts and nesting', async () => {
  const source = mixedWorkload(256).source
  const expected = frozenProjection('warm:256')
  const proof = await createMarkdownBrowser()
  await proof.update(source)
  await expectFrozenProjection(proof.message(), expected)

  const link = requiredElement(proof.host, 'a')
  const originalHref = link.getAttribute('href')
  link.setAttribute('href', 'https://tampered.test/evil')
  const tamperedHref = await observeProjection(proof.message())
  expect(tamperedHref.tagCounts).toEqual(expected.tagCounts)
  expect(tamperedHref.parentPathsSha256).toBe(expected.parentPathsSha256)
  expect(tamperedHref.elementsSha256).not.toBe(expected.elementsSha256)

  if (originalHref !== null) link.setAttribute('href', originalHref)
  const heading = requiredElement(proof.host, 'h1')
  heading.textContent = 'Tampered heading'
  const tamperedText = await observeProjection(proof.message())
  expect(tamperedText.tagCounts).toEqual(expected.tagCounts)
  expect(tamperedText.parentPathsSha256).toBe(expected.parentPathsSha256)
  expect(tamperedText.elementsSha256).not.toBe(expected.elementsSha256)
})

test('records streamed prefixes, completion receipts, held syntax and release paint separately', async () => {
  const workload = mixedWorkload(256)
  const proof = await createMarkdownBrowser()
  let receipts = 0
  let settledWatch: SettledNodeWatch | null = null
  let settled: MarkdownPaintReceipt
  try {
    for (const chunk of fixedChunks(workload.source, 24)) {
      const expected = frozenProjection(`stream256:${chunk.offset}`)
      const receipt = await proof.update(chunk.text, true)
      await expectFrozenProjection(proof.message(), expected)
      settledWatch ??= tryWatchSettledHeading(proof.message())
      receipts += 1
      latency(
        'streaming-replay',
        {
          ...workload,
          id: `${workload.id}-prefix-${chunk.offset}`,
          sourceBytes: bytes(chunk.text),
        },
        receipt,
        'receiptToCommitMs',
        'receiptToMatchingPaintMs',
      )
    }
    settled = await proof.update(workload.source)
    await expectFrozenProjection(proof.message(), frozenProjection('warm:256'))
    expect(settledWatch?.node.isConnected).toBe(true)
    expect(settledWatch?.mutations()).toBe(0)
    latency('streaming-replay', workload, settled, 'settlementCommitMs', 'settlementPaintMs')
  } finally {
    settledWatch?.disconnect()
  }
  const heldSource = 'Stable\n\n## '
  const held = await proof.update(heldSource, true)
  expect(observeMarkdownDom(proof.message()).text).toBe('Stable')
  latency(
    'streaming-replay',
    { id: 'held-heading', source: heldSource, sourceBytes: bytes(heldSource), shape: 'held' },
    held,
    'heldPrefixCommitMs',
    'heldPrefixProcessingAndPaintMs',
  )
  const releasedSource = 'Stable\n\n## Ready'
  const released = await proof.update(releasedSource, true)
  expect(requiredElement(proof.host, 'h2').textContent).toBe('Ready')
  latency(
    'streaming-replay',
    {
      id: 'released-heading',
      source: releasedSource,
      sourceBytes: bytes(releasedSource),
      shape: 'held',
    },
    released,
    'heldReleaseCommitMs',
    'heldReleasePaintMs',
  )
  metric({
    family: 'streaming-replay',
    fixture: workload.id,
    revision: settled.revision,
    field: 'completionReceipts',
    sample: receipts + 1,
    unit: 'count',
    sourceBytes: workload.sourceBytes,
    outputMatches: true,
    trial: 0,
    cacheState: 'warm modules; synchronous commit receipt plus two RAF checkpoints',
  })
})

test.each(pathologicalWorkloads(8192))(
  '$id records complete rendered output and large-message paint',
  async (workload) => {
    const expected = frozenProjection(`path:${workload.id}`)
    const proof = await createMarkdownBrowser()
    const receipt = await proof.update(workload.source)
    await expectFrozenProjection(proof.message(), expected)
    latency(
      'pathological-scaling',
      workload,
      receipt,
      'largeMessageCommitMs',
      'largeMessagePaintMs',
    )
  },
  30_000,
)

test('records earlier-link publication through late definition edits and removal', async () => {
  const proof = await createMarkdownBrowser()
  for (const revision of referenceRevisions()) {
    const expected = frozenProjection(`ref:${revision.id}`)
    const receipt = await proof.update(revision.source, true)
    await expectFrozenProjection(proof.message(), expected)
    latency(
      'reference-invalidation',
      {
        id: revision.id,
        source: revision.source,
        sourceBytes: bytes(revision.source),
        shape: 'references',
      },
      receipt,
      'earlierLinkCommitMs',
      'earlierLinkPaintMs',
    )
  }
})

test('records arbitrary middle-edit latency and exact projection on an 8 KiB message', async () => {
  const workload = mixedWorkload(8192)
  const proof = await createMarkdownBrowser()
  await proof.update(workload.source)
  const anchor = workload.source.indexOf('\n\n', Math.floor(workload.source.length / 2))
  const split = anchor === -1 ? Math.floor(workload.source.length / 2) : anchor + 2
  const revisions = [
    `${workload.source.slice(0, split)}**Edited middle** paragraph.\n\n${workload.source.slice(split)}`,
    `${workload.source.slice(0, split)}*Updated middle* paragraph.\n\n${workload.source.slice(split)}`,
    workload.source,
  ]
  for (const [index, next] of revisions.entries()) {
    const expected = frozenProjection(`mid8k:${index + 1}`)
    const receipt = await proof.update(next)
    await expectFrozenProjection(proof.message(), expected)
    latency(
      'streaming-replay',
      {
        id: `${workload.id}-middle-edit-${index + 1}`,
        source: next,
        sourceBytes: bytes(next),
        shape: 'mixed-edit',
      },
      receipt,
      'middleEditCommitMs',
      'middleEditPaintMs',
    )
  }
}, 30_000)

test('records combined code highlighting, raw HTML and loaded math publication on the real message', async () => {
  const proof = await createMarkdownBrowser()
  const code = '```ts\nconst answer: number = 42\n```'
  const receipt = await proof.update(code)
  await vi.waitFor(
    () =>
      expect(
        proof.host.querySelectorAll('[data-markdown="code-block-body"] span[style]').length,
      ).toBeGreaterThan(1),
    { timeout: 10_000 },
  )
  await paintedFrame()
  expect(requiredElement(proof.host, '[data-markdown="code-block-body"]').textContent).toBe(
    'const answer: number = 42',
  )
  metric({
    family: 'highlighting-extensions',
    fixture: 'typescript-highlight',
    revision: receipt.revision,
    field: 'combinedReadyPaintMs',
    sample: performance.now() - receipt.received,
    unit: 'ms',
    sourceBytes: bytes(code),
    outputMatches: true,
    trial: 0,
    cacheState: 'real theme and grammar loader; development build',
  })

  const mixedSource = [
    '<details><summary>More</summary>',
    '',
    'Press <kbd>Ctrl</kbd> to evaluate $$x^2 + y^2$$.',
    '',
    '</details>',
  ].join('\n')
  const coldReceipt = await proof.update(mixedSource)
  await Promise.all([loadMarkdownExtension('raw'), loadMarkdownExtension('math')])
  await vi.waitFor(() => {
    expect(proof.host.querySelector('details')).not.toBeNull()
    expect(proof.host.querySelector('kbd')?.textContent).toBe('Ctrl')
    expect(proof.host.querySelector('math')).not.toBeNull()
  })
  await paintedFrame()
  metric({
    family: 'highlighting-extensions',
    fixture: 'mixed-html-math-cold',
    revision: coldReceipt.revision,
    field: 'combinedReadyPaintMs',
    sample: performance.now() - coldReceipt.received,
    unit: 'ms',
    sourceBytes: bytes(mixedSource),
    outputMatches: true,
    trial: 0,
    cacheState: 'cold raw HTML + KaTeX load; development build',
  })

  const warmProof = await createMarkdownBrowser()
  const warmReceipt = await warmProof.update(mixedSource)
  expect(warmProof.host.querySelector('details')).not.toBeNull()
  expect(warmProof.host.querySelector('kbd')?.textContent).toBe('Ctrl')
  expect(warmProof.host.querySelector('math')).not.toBeNull()
  latency(
    'highlighting-extensions',
    {
      id: 'mixed-html-math-warm',
      source: mixedSource,
      sourceBytes: bytes(mixedSource),
      shape: 'mixed-html-math',
    },
    warmReceipt,
    'mixedHtmlMathCommitMs',
    'mixedHtmlMathPaintMs',
  )
}, 30_000)

test.each([1, 20, 100])(
  'records %i simultaneous real messages while the final message streams',
  async (count) => {
    const source = 'A **rendered** answer.'
    const workloads = timelineWorkloads(count, source)
    const proof = await createMarkdownBrowser()
    const messages = workloads.map((workload) => ({
      id: workload.id,
      text: workload.source,
      live: false,
    }))
    const receipt = await proof.updateMessages(messages)
    expect(proof.host.querySelectorAll('[data-chat-markdown]')).toHaveLength(count)
    expect(proof.host.querySelectorAll('strong')).toHaveLength(count)
    expect(
      Array.from(proof.host.querySelectorAll('strong'), (element) => element.textContent),
    ).toEqual(Array.from({ length: count }, () => 'rendered'))
    latency(
      'timeline-input',
      { id: `messages-${count}`, source, sourceBytes: count * bytes(source), shape: 'messages' },
      receipt,
      'simultaneousMessagesCommitMs',
      'simultaneousMessagesReadyPaintMs',
    )

    const settledNodes = Array.from(proof.host.querySelectorAll('[data-chat-markdown]')).slice(
      0,
      -1,
    )
    let settledMutations = 0
    const observer = new MutationObserver((records) => {
      settledMutations += records.length
    })
    for (const node of settledNodes) {
      observer.observe(node, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      })
    }
    try {
      const streamed = messages
        .slice(0, -1)
        .concat([{ id: messages.at(-1)?.id ?? 'last', text: source + ' Tail **grows', live: true }])
      const update = await proof.updateMessages(streamed)
      expect(proof.host.querySelectorAll('[data-chat-markdown]')).toHaveLength(count)
      expect(proof.host.querySelectorAll('strong')).toHaveLength(count + 1)
      expect(settledMutations).toBe(0)
      latency(
        'timeline-input',
        {
          id: `messages-${count}-stream`,
          source,
          sourceBytes: count * bytes(source) + bytes(' Tail **grows'),
          shape: 'messages',
        },
        update,
        'lastMessageUpdateCommitMs',
        'lastMessageUpdateToPaintMs',
      )

      // Also verify settled blocks inside the actively streaming message from their parent container.
      const lastId = messages.at(-1)?.id ?? 'last'
      const prefix = messages.slice(0, -1)
      await proof.updateMessages(
        prefix.concat([{ id: lastId, text: `${source}\n\nTail **grows`, live: true }]),
      )
      const activeContainer = Array.from(
        proof.host.querySelectorAll<HTMLElement>('[data-chat-markdown] [data-source-line-offset]'),
      ).at(-1)!
      const settledParagraph = activeContainer.querySelector<HTMLElement>('p')!
      let activeSettledMutations = 0
      const activeObserver = new MutationObserver((records) => {
        if (recordsTouchNode(records, settledParagraph)) activeSettledMutations += 1
      })
      activeObserver.observe(activeContainer, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      })
      try {
        await proof.updateMessages(
          prefix.concat([{ id: lastId, text: `${source}\n\nTail **grows more**`, live: true }]),
        )
        expect(settledParagraph.isConnected).toBe(true)
        expect(activeSettledMutations).toBe(0)
        expect(settledMutations).toBe(0)
      } finally {
        activeObserver.disconnect()
      }
    } finally {
      observer.disconnect()
    }
  },
  30_000,
)

test('records observed DOM and query cleanup across twenty message lifetimes', async () => {
  const source = 'Cycle **completed**.'
  const begin = performance.now()
  for (let trial = 0; trial < 20; trial += 1) {
    const proof = await createMarkdownBrowser()
    await proof.update(source, true)
    await proof.update(source)
    expect(requiredElement(proof.host, 'strong').textContent).toBe('completed')
    const disposal = proof.dispose()
    expect(disposal.queryObserversAfterUnmount).toBe(0)
    expect(disposal.queryEntriesAfterHarnessClear).toBe(0)
    expect(proof.host.isConnected).toBe(false)
    metric({
      family: 'resources',
      fixture: 'message-disposal',
      revision: 2,
      field: 'queryObserversAfterUnmount',
      sample: disposal.queryObserversAfterUnmount,
      unit: 'count',
      sourceBytes: bytes(source),
      outputMatches: true,
      trial,
      cacheState:
        'owned app query observers after React unmount, before harness cache clear; shared renderer caches retained',
    })
    metric({
      family: 'resources',
      fixture: 'message-disposal',
      revision: 2,
      field: 'queryEntriesBeforeHarnessClear',
      sample: disposal.queryEntriesBeforeClear,
      unit: 'count',
      sourceBytes: bytes(source),
      outputMatches: true,
      trial,
      cacheState:
        'cached entries before explicit harness queryClient.clear; retained inactive cache entries are allowed',
    })
    metric({
      family: 'resources',
      fixture: 'message-disposal',
      revision: 2,
      field: 'queryEntriesAfterHarnessClear',
      sample: disposal.queryEntriesAfterHarnessClear,
      unit: 'count',
      sourceBytes: bytes(source),
      outputMatches: true,
      trial,
      cacheState:
        'explicit harness queryClient.clear result; does not measure renderer subscriptions',
    })
  }
  metric({
    family: 'resources',
    fixture: 'message-disposal',
    revision: 40,
    field: 'retainedMessageNodes',
    sample: document.querySelectorAll('[data-markdown-proof]').length,
    unit: 'count',
    sourceBytes: bytes(source),
    outputMatches: true,
    trial: 19,
    cacheState: 'after twenty create/update/dispose cycles',
  })
  metric({
    family: 'resources',
    fixture: 'message-disposal',
    revision: 40,
    field: 'cyclesElapsedMs',
    sample: performance.now() - begin,
    unit: 'ms',
    sourceBytes: bytes(source),
    outputMatches: true,
    trial: 19,
    cacheState: 'includes fixture setup and teardown; diagnostic only',
  })
}, 30_000)

test('records actual Resource Timing entries exposed during code and math publication', async () => {
  const proof = await createMarkdownBrowser()
  const source = '```ts\nconst payload = true\n```\n\nInline $$x^2$$ result.'
  const start = performance.now()
  const receipt = await proof.update(source)
  await loadMarkdownExtension('math')
  await vi.waitFor(() => expect(proof.host.querySelector('math')).not.toBeNull())
  await paintedFrame()
  expect(requiredElement(proof.host, '[data-markdown="code-block-body"]').textContent).toBe(
    'const payload = true',
  )
  const entries = performance
    .getEntriesByType('resource')
    .filter(
      (entry): entry is PerformanceResourceTiming =>
        entry instanceof PerformanceResourceTiming && entry.startTime >= start,
    )
  const transferred = entries.reduce((sum, entry) => sum + entry.transferSize, 0)
  metric({
    family: 'payload',
    fixture: 'code-and-math',
    revision: receipt.revision,
    field: 'observedTransferBytes',
    sample: transferred,
    unit: 'bytes',
    sourceBytes: bytes(source),
    outputMatches: true,
    trial: 0,
    cacheState:
      'Resource Timing visible entries during mount; cached or cross-origin transfers may report zero',
  })
  metric({
    family: 'payload',
    fixture: 'code-and-math',
    revision: receipt.revision,
    field: 'observedResourceRequests',
    sample: entries.length,
    unit: 'count',
    sourceBytes: bytes(source),
    outputMatches: true,
    trial: 0,
    cacheState:
      'development build; loaded modules retained; does not measure total production payload',
  })
}, 30_000)

function metric(record: BrowserMetric) {
  console.info(
    'MARKDOWN_BROWSER_METRIC ' +
      JSON.stringify({
        ...record,
        build: 'development',
        engine: 'tree-sitter',
      }),
  )
}

function latency(
  family: BenchmarkFamily,
  workload: Workload,
  receipt: MarkdownPaintReceipt,
  commitField: string,
  paintField: string,
) {
  metric({
    family,
    fixture: workload.id,
    revision: receipt.revision,
    field: commitField,
    sample: receipt.committed - receipt.received,
    unit: 'ms',
    sourceBytes: workload.sourceBytes,
    outputMatches: true,
    trial: 0,
    cacheState: 'development build; loaded modules retained; synchronous flushSync commit',
  })
  metric({
    family,
    fixture: workload.id,
    revision: receipt.revision,
    field: paintField,
    sample: receipt.painted - receipt.received,
    unit: 'ms',
    sourceBytes: workload.sourceBytes,
    outputMatches: true,
    trial: 0,
    cacheState:
      'development build; loaded modules retained; synchronous commit plus two RAF checkpoints',
  })
}

function frozenProjection(key: string): FrozenProjection {
  const entry = EXPECTATIONS[key]
  expect(entry, `Missing frozen benchmark expectation for ${key}`).toBeDefined()
  return entry!
}

async function expectFrozenProjection(
  host: HTMLElement,
  expected: FrozenProjection,
): Promise<void> {
  const observed = await observeProjection(host)
  expect(observed.tagCounts).toEqual(expected.tagCounts)
  expect(observed.parentPathsSha256).toBe(expected.parentPathsSha256)
  expect(observed.elementsSha256).toBe(expected.elementsSha256)
}

async function observeProjection(host: HTMLElement): Promise<{
  readonly tagCounts: Record<string, number>
  readonly parentPathsSha256: string
  readonly elementsSha256: string
}> {
  const elements = observeMarkdownSemantics(host).elements.filter((element) =>
    RELEVANT_TAGS.has(element.tag),
  )
  const tagCounts: Record<string, number> = {}
  const parentPaths = elements.map((element) => {
    tagCounts[element.tag] = (tagCounts[element.tag] ?? 0) + 1
    return {
      tag: element.tag,
      parents: (element.parents ?? []).filter((tag) => RELEVANT_TAGS.has(tag)),
    }
  })
  const semanticElements = elements.map((element) => ({
    tag: element.tag,
    text: element.text,
    attributes: filterSemanticAttributes(element.attributes),
    parents: (element.parents ?? []).filter((tag) => RELEVANT_TAGS.has(tag)),
  }))
  const [parentPathsSha256, elementsSha256] = await Promise.all([
    sha256Hex(JSON.stringify(parentPaths)),
    sha256Hex(JSON.stringify(semanticElements)),
  ])
  return { tagCounts, parentPathsSha256, elementsSha256 }
}

function filterSemanticAttributes(
  attributes: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (!SEMANTIC_ATTRIBUTES.has(key)) continue
    if (
      (key === 'id' || key === 'aria-describedby' || key === 'aria-labelledby') &&
      value.includes('react-generated-')
    ) {
      continue
    }
    result[key] = value
  }
  return result
}

type SettledNodeWatch = {
  readonly node: HTMLElement
  readonly mutations: () => number
  readonly disconnect: () => void
}

function tryWatchSettledHeading(message: HTMLElement): SettledNodeWatch | null {
  const heading = message.querySelector<HTMLElement>('h1')
  const root = message.querySelector<HTMLElement>('[data-source-line-offset]')
  if (!heading || !root || root.children.length < 2) return null
  let count = 0
  const observer = new MutationObserver((records) => {
    if (recordsTouchNode(records, heading)) count += 1
  })
  observer.observe(root, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })
  return {
    node: heading,
    mutations: () => count,
    disconnect: () => observer.disconnect(),
  }
}

function recordsTouchNode(records: readonly MutationRecord[], targetNode: Node): boolean {
  for (const record of records) {
    if (record.target === targetNode || targetNode.contains(record.target)) return true
    if (nodeListTouches(record.addedNodes, targetNode)) return true
    if (nodeListTouches(record.removedNodes, targetNode)) return true
  }
  return false
}

function nodeListTouches(nodes: NodeList, targetNode: Node): boolean {
  for (const node of nodes) {
    if (node === targetNode || node.contains(targetNode) || targetNode.contains(node)) return true
  }
  return false
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function bytes(source: string) {
  return new TextEncoder().encode(source).byteLength
}
