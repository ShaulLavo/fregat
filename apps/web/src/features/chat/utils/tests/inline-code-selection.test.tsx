import { emitBlock } from '@workspace/markdown/dom/emit-nodes'
import { decodeCodeLines } from '@workspace/markdown/utils/inline-code-source'
import { createMarkdownSession } from '@workspace/markdown/utils/session'

import { expect, test } from '../../../../../test/fixtures'
import { chatMarkdownClipboardPayload } from '../markdown/markdown-clipboard'
import { planCommentQuote, planSelectionLines } from '../requests/plan-comment'

function appendBlocks(
  container: HTMLElement,
  blocks: ReturnType<ReturnType<typeof createMarkdownSession>['update']>,
): void {
  for (const block of blocks) {
    const emitted = emitBlock(document, block, { dompurify: null, katex: null }, {})
    for (const node of emitted.nodes) container.append(node)
  }
}

function rendered(source: string, heal: boolean) {
  const session = createMarkdownSession()
  try {
    const container = document.createElement('div')
    appendBlocks(container, session.update(source, { heal }))
    document.body.appendChild(container)
    return container
  } finally {
    session.dispose()
  }
}

function select(container: HTMLElement, start: number, end: number) {
  const text = container.querySelector('code')?.firstChild
  if (!text) throw new TypeError('Expected code text')
  const range = document.createRange()
  range.setStart(text, start)
  range.setEnd(text, end)
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  return selection
}

const pairCases = [false, true].flatMap((heal) =>
  ['\n', '\r\n', '\r'].map((eol) => ({ heal, eol })),
)
test.each(pairCases)('distinguishes equal code DOM $heal $eol', ({ heal, eol }) => {
  for (const [source, line, quote] of [
    [`\`one${eol}two three\``, 2, '> two three`'],
    [`\`one two${eol}three\``, 1, '> `one two'],
  ] as const) {
    const container = rendered(source, heal)
    try {
      expect(select(container, 4, 7).toString()).toBe('two')
      expect(planSelectionLines(container)).toEqual({ start: line, end: line })
      expect(planCommentQuote(source, { start: line, end: line })).toBe(
        `About the proposed plan, line ${line}:\n\n${quote}`,
      )
    } finally {
      document.getSelection()?.removeAllRanges()
      container.remove()
    }
  }
})

const literalCases = [
  {
    source: '`one\ntwo`',
    from: 0,
    to: 7,
    start: 1,
    end: 2,
    text: 'one two',
    quote: '> `one\n> two`',
  },
  {
    source: '`\none\ntwo\n`',
    from: 0,
    to: 7,
    start: 2,
    end: 3,
    text: 'one two',
    quote: '> one\n> two',
  },
  { source: '`one\ntwo`', from: 0, to: 3, start: 1, end: 1, text: 'one', quote: '> `one' },
  { source: '`one\ntwo`', from: 0, to: 4, start: 1, end: 1, text: 'one ', quote: '> `one' },
  { source: '`one\ntwo`', from: 3, to: 5, start: 1, end: 2, text: ' t', quote: '> `one\n> two`' },
  {
    source: '`one\nx\ntwo`',
    from: 3,
    to: 7,
    start: 1,
    end: 3,
    text: ' x t',
    quote: '> `one\n> x\n> two`',
  },
  { source: '> `one\n> two`', from: 4, to: 7, start: 2, end: 2, text: 'two', quote: '> > two`' },
  { source: '- `one\n  two`', from: 4, to: 7, start: 2, end: 2, text: 'two', quote: '>   two`' },
  { source: '> `one\ntwo`', from: 4, to: 7, start: 2, end: 2, text: 'two', quote: '> two`' },
  { source: '>\t`a\n>\tb`', from: 2, to: 5, start: 2, end: 2, text: '  b', quote: '> >\tb`' },
  {
    source: '<div>\n\nref[^x]\n\n[^x]: `one\n    two`\n\n</div>',
    from: 4,
    to: 7,
    start: 6,
    end: 6,
    text: 'two',
    quote: '>     two`',
  },
  {
    source: '| a |\n| - |\n| `a\\|b` |',
    from: 1,
    to: 2,
    start: 3,
    end: 3,
    text: '|',
    quote: '> | `a\\|b` |',
  },
  {
    source: '`😀e\u0301\ud800\ntwo\udfff🧑‍💻`',
    from: 1,
    to: 2,
    start: 1,
    end: 1,
    text: '\ude00',
    quote: '> `😀e\u0301\ud800',
  },
  {
    source: '`😀e\u0301\ud800\ntwo\udfff🧑‍💻`',
    from: 9,
    to: 10,
    start: 2,
    end: 2,
    text: '\udfff',
    quote: '> two\udfff🧑‍💻`',
  },
  { source: '``a`b\nc``', from: 4, to: 5, start: 2, end: 2, text: 'c', quote: '> c``' },
  { source: '`a\0b`', from: 1, to: 2, start: 1, end: 1, text: '\ufffd', quote: '> `a\0b`' },
  {
    source: '# prefix\n\n`one\ntwo`',
    from: 4,
    to: 7,
    start: 4,
    end: 4,
    text: 'two',
    quote: '> two`',
  },
]

test.each([false, true])('quotes independent literal witnesses heal=%s', (heal) => {
  for (const fixture of literalCases) {
    const container = rendered(fixture.source, heal)
    try {
      expect(container.querySelector('code'), fixture.source).not.toBeNull()
      expect(select(container, fixture.from, fixture.to).toString(), fixture.source).toBe(
        fixture.text,
      )
      const lines = planSelectionLines(container)
      expect(lines, fixture.source).toEqual({ start: fixture.start, end: fixture.end })
      expect(planCommentQuote(fixture.source, lines!), fixture.source).toBe(
        `About the proposed plan, ${fixture.start === fixture.end ? `line ${fixture.start}` : `lines ${fixture.start}–${fixture.end}`}:\n\n${fixture.quote}`,
      )
    } finally {
      document.getSelection()?.removeAllRanges()
      container.remove()
    }
  }
})

test('selects repeated code occurrences and applies only the nearest offset', () => {
  const source = '`one\ntwo`\n\n`one two\nthree`'
  const container = rendered(source, false)
  try {
    const code = container.querySelectorAll('code')[1]!
    const inner = document.createElement('div')
    inner.dataset.sourceLineOffset = '2'
    code.replaceWith(inner)
    inner.appendChild(code)
    container.dataset.sourceLineOffset = '17'
    const range = document.createRange()
    range.setStart(code.firstChild!, 4)
    range.setEnd(code.firstChild!, 7)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)
    expect(planSelectionLines(container, 4)).toEqual({ start: 10, end: 10 })
    expect(planSelectionLines(inner)).toEqual({ start: 6, end: 6 })
  } finally {
    document.getSelection()?.removeAllRanges()
    container.remove()
  }
})

function installRange(start: Node, from: number, end: Node, to: number): void {
  const range = document.createRange()
  range.setStart(start, from)
  range.setEnd(end, to)
  document.getSelection()!.removeAllRanges()
  document.getSelection()!.addRange(range)
}

test('resolves actual cross-node, element, exclusive and backwards endpoints', () => {
  const container = rendered('`one\ntwo`\n*three* and `red\nblue`', false)
  try {
    const codes = container.querySelectorAll('code')
    const emphasis = container.querySelector('em')!
    const paragraph = container.querySelector('p')!
    installRange(codes[0]!.firstChild!, 4, emphasis.firstChild!, 5)
    expect(planSelectionLines(container)).toEqual({ start: 2, end: 3 })
    installRange(codes[0]!.firstChild!, 4, codes[1]!.firstChild!, 8)
    expect(planSelectionLines(container)).toEqual({ start: 2, end: 4 })
    installRange(paragraph, 0, paragraph, 1)
    expect(planSelectionLines(container)).toEqual({ start: 1, end: 2 })
    installRange(paragraph, 2, paragraph, 3)
    expect(planSelectionLines(container)).toEqual({ start: 3, end: 3 })
    document.getSelection()!.setBaseAndExtent(emphasis.firstChild!, 5, codes[0]!.firstChild!, 4)
    expect(planSelectionLines(container)).toEqual({ start: 2, end: 3 })
  } finally {
    document.getSelection()?.removeAllRanges()
    container.remove()
  }
})

test('rejects collapsed, whitespace-only, outside and unmapped selections', () => {
  const container = rendered('`one\ntwo`', false)
  const outside = document.createTextNode('outside')
  document.body.appendChild(outside)
  try {
    select(container, 4, 4)
    expect(planSelectionLines(container)).toBeNull()
    select(container, 3, 4)
    expect(planSelectionLines(container)).toBeNull()
    installRange(outside, 0, outside, 3)
    expect(planSelectionLines(container)).toBeNull()
    const code = container.querySelector('code')!
    code.dataset.sourceCodeLines = '[7]'
    select(container, 4, 7)
    expect(planSelectionLines(container)).toBeNull()
    code.dataset.sourceCodeLines = ''
    select(container, 4, 7)
    expect(planSelectionLines(container)).toBeNull()
    code.dataset.sourceCodeLines = '[7,0,3,1,1,6,7,2,2]'
    select(container, 4, 6)
    expect(planSelectionLines(container)).toBeNull()
    select(container, 4, 7)
    expect(planSelectionLines(container)).toEqual({ start: 2, end: 2 })
  } finally {
    document.getSelection()?.removeAllRanges()
    container.remove()
    outside.remove()
  }
})

test('healed closers and repeated updates preserve original quotes', () => {
  const session = createMarkdownSession()
  try {
    for (const source of ['`one\ntwo', '`one\ntwo`', '`one\nnew`', '`one\nnew']) {
      const container = document.createElement('div')
      document.body.appendChild(container)
      try {
        appendBlocks(container, session.update(source, { heal: true }))
        select(container, 4, 7)
        expect(planSelectionLines(container)).toEqual({ start: 2, end: 2 })
        expect(planCommentQuote(source, planSelectionLines(container)!)).toBe(
          `About the proposed plan, line 2:\n\n> ${source.slice(5)}`,
        )
      } finally {
        document.getSelection()?.removeAllRanges()
        container.remove()
      }
    }
  } finally {
    session.dispose()
  }
})

const anchorCases = [
  {
    name: '186/completed/51',
    source: '`[x]: $x`\n$/t[x(https://example.test/a)]: /t\nar[x]\n`',
    heal: false,
    line: 2,
    quote: '> $/t[x(https://example.test/a)]: /t',
  },
  {
    name: '210/completed/55',
    source:
      '|*>\r\n * a&amp;| a b &amp;|\n|----|\n---|\n |--| a | b\n.[`| a | b |\n|`---|(https://example.tes| a | b |\n|---|-|\n\n',
    heal: false,
    line: 7,
    quote: '> |`---|(https://example.tes| a | b |',
  },
  {
    name: '210/live/55',
    source:
      '|*>\r\n * a&amp;| a b &amp;|\n|----|\n---|\n |--| a | b\n.[`| a | b |\n|`---|(https://example.tes| a | b |\n|---|-|\n\n',
    heal: true,
    line: 7,
    quote: '> |`---|(https://example.tes| a | b |',
  },
]

function checkAnchor(source: string, heal: boolean, expected: number[], quote?: string): void {
  const container = rendered(source, heal)
  try {
    const links = container.querySelectorAll('a')
    expect(links.length).toBe(expected.length)
    for (const [index, link] of links.entries())
      checkSelectedLink(container, link, source, expected[index]!, quote)
  } finally {
    document.getSelection()?.removeAllRanges()
    container.remove()
  }
}

test('retains saved 186/210 anchors and repeated URL occurrences', () => {
  for (const fixture of anchorCases)
    checkAnchor(fixture.source, fixture.heal, [fixture.line], fixture.quote)
  checkAnchor('https://example.test/a\n\nhttps://example.test/a', false, [1, 3])
})

test('copy text stays rendered Markdown and partial rich fragments reject inherited maps', () => {
  const container = rendered('`one\ntwo`', false)
  try {
    const code = container.querySelector('code')!
    const paragraph = code.parentNode!
    installRange(paragraph, 0, code.firstChild!, 7)
    expect(chatMarkdownClipboardPayload(document.getSelection()!)?.text).toBe('`one two`')
    installRange(code.firstChild!, 4, paragraph, 1)
    const mapped = chatMarkdownClipboardPayload(document.getSelection()!)!
    expect(mapped.text).toBe('`two`')
    const fragment = document.createElement('div')
    fragment.innerHTML = mapped.html
    const copied = fragment.querySelector('code')!
    expect(decodeCodeLines(copied.dataset.sourceCodeLines!, copied.textContent!.length)).toBeNull()
    delete code.dataset.sourceCodeLines
    expect(chatMarkdownClipboardPayload(document.getSelection()!)?.text).toBe(mapped.text)
  } finally {
    document.getSelection()?.removeAllRanges()
    container.remove()
  }
})

function checkSelectedLink(
  container: HTMLElement,
  link: Element,
  source: string,
  line: number,
  quote?: string,
): void {
  installRange(link, 0, link, link.childNodes.length)
  expect(planSelectionLines(container)).toEqual({ start: line, end: line })
  if (quote)
    expect(planCommentQuote(source, planSelectionLines(container)!)).toBe(
      `About the proposed plan, line ${line}:\n\n${quote}`,
    )
}

test('intersects code maps across split text and element endpoints', () => {
  const container = rendered('`one\ntwo`', false)
  try {
    const code = container.querySelector('code')!
    const span = document.createElement('span')
    span.textContent = 'tw'
    code.replaceChildren(document.createTextNode('one '), span, document.createTextNode('o'))
    installRange(span, 0, code, 3)
    expect(document.getSelection()!.toString()).toBe('two')
    expect(planSelectionLines(container)).toEqual({ start: 2, end: 2 })
  } finally {
    document.getSelection()?.removeAllRanges()
    container.remove()
  }
})

test('preserves fenced code block selection quotes', () => {
  const source = '```\nx\n```'
  const container = rendered(source, false)
  try {
    const code = container.querySelector('code')!
    installRange(code, 0, code, code.childNodes.length)
    const lines = planSelectionLines(container)
    expect(lines).toEqual({ start: 1, end: 1 })
    expect(planCommentQuote(source, lines!)).toBe('About the proposed plan, line 1:\n\n> ```')
  } finally {
    document.getSelection()?.removeAllRanges()
    container.remove()
  }
})
