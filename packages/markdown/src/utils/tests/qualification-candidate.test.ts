import { hash } from 'node:crypto'
import { beforeAll, describe, expect, test } from 'vitest'

import { MARKDOWN_CASES } from '../../../test/fixtures/cases'
import {
  checkExpectations,
  createMarkdownReplay,
  observeHast,
  renderMarkdown,
} from '../../../test/qualification'
import commonmark from '../../../test/reference/commonmark.json'
import gfm from '../../../test/reference/gfm.json'
import differences from '../../../test/reference/gfm-differences.json'
import { canonicalMarkdownOutput, expectedOutput } from '../../../test/reference/oracle'
import { adversarialUtf16, everyPrefix, seededChunks } from '../../../test/schedules'
import { loadRawHastExtension, type HastExtensions } from '../hast'
import { parseTreeSitterMarkdown } from '../tree-sitter-session'

let loadedHtml: HastExtensions

beforeAll(async () => {
  const { default: raw } = await loadRawHastExtension()
  loadedHtml = { raw, math: null }
})

describe('Tree-sitter completed semantics against the official output', () => {
  test.each(commonmark)('$id CommonMark includes decoded text and complete nesting', (example) => {
    const parsed = parseTreeSitterMarkdown(example.source, { gfm: false })
    expect(canonicalMarkdownOutput(parsed)).toEqual(expectedOutput(example.html))
  })

  test.each(gfm)('$id GFM includes every column, list start, URL and title', (example) => {
    const parsed = parseTreeSitterMarkdown(example.source, { gfm: true })
    const actual = canonicalMarkdownOutput(parsed)
    const expected = expectedOutput(example.html)
    const difference = differences.find((entry) => entry.id === example.id)
    if (difference) {
      const candidateSha256 = difference.candidateSha256 ?? difference.actualSha256
      expect(hash('sha256', JSON.stringify(actual), 'hex')).toBe(candidateSha256)
      expect(hash('sha256', JSON.stringify(expected), 'hex')).toBe(difference.expectedSha256)
      expect(difference.reason.length).toBeGreaterThan(20)
      if (difference.candidateSha256) expect(actual).toEqual(expected)
      return
    }
    expect(actual).toEqual(expected)
  })
})

describe('CHAT grammar matches the reviewed base spec output', () => {
  const examples = commonmark
    .map((example) => ({ ...example, gfm: false }))
    .concat(gfm.map((example) => ({ ...example, gfm: true })))

  test.each(examples)('$id preserves base semantics with gfm=$gfm', (example) => {
    const base = parseTreeSitterMarkdown(example.source, { gfm: example.gfm })
    const chat = parseTreeSitterMarkdown(example.source, {
      gfm: example.gfm,
      cjk: true,
      math: true,
    })
    expect(canonicalMarkdownOutput(chat)).toEqual(canonicalMarkdownOutput(base))
  })

  test('the math control selects the CHAT grammar', () => {
    const source = '$$x\ny\n$$'
    expect(parseTreeSitterMarkdown(source, { math: false }).children[0]?.type).toBe('paragraph')
    expect(parseTreeSitterMarkdown(source, { cjk: true, math: true }).children[0]?.type).toBe(
      'math',
    )
  })
})

describe('Tree-sitter mixed delimiter parity', () => {
  test.each([
    [
      '~_~a_~',
      {
        text: '~_a_',
        elements: [
          {
            tag: 'p',
            text: '~_a_',
            attributes: { 'data-source-end-line': '1', 'data-source-line': '1' },
            parents: [],
          },
          {
            tag: 'del',
            text: 'a_',
            attributes: { 'data-source-end-line': '1', 'data-source-line': '1' },
            parents: ['p'],
          },
        ],
      },
    ],
    [
      '*~~a*~~',
      {
        text: '~~a~~',
        elements: [
          {
            tag: 'p',
            text: '~~a~~',
            attributes: { 'data-source-end-line': '1', 'data-source-line': '1' },
            parents: [],
          },
          {
            tag: 'em',
            text: '~~a',
            attributes: { 'data-source-end-line': '1', 'data-source-line': '1' },
            parents: ['p'],
          },
        ],
      },
    ],
    [
      '*~~*a~~*',
      {
        text: '~~a~~*',
        elements: [
          {
            tag: 'p',
            text: '~~a~~*',
            attributes: { 'data-source-end-line': '1', 'data-source-line': '1' },
            parents: [],
          },
          {
            tag: 'em',
            text: '~~',
            attributes: { 'data-source-end-line': '1', 'data-source-line': '1' },
            parents: ['p'],
          },
        ],
      },
    ],
  ] as const)('%s keeps exact mixed delimiter ownership', (source, expected) => {
    const actual = observeHast(renderMarkdown(source, false, { extensions: loadedHtml }))
    expect(actual).toEqual(expected)
  })
})

describe('Tree-sitter actual product semantics', () => {
  test.each(MARKDOWN_CASES)(
    '$id preserves the completed independently authored expectation',
    (fixture) => {
      const actual = renderMarkdown(fixture.source, false, { extensions: loadedHtml })
      expect(checkExpectations(observeHast(actual), fixture.expected)).toEqual([])
    },
  )

  test.each(MARKDOWN_CASES.filter((fixture) => fixture.checkpoints.length > 0))(
    '$id paints all live checkpoints and settles to fresh output',
    (fixture) => {
      const replay = createMarkdownReplay({ extensions: loadedHtml })
      try {
        for (const checkpoint of fixture.checkpoints) {
          const actual = observeHast(
            replay.update(fixture.source.slice(0, checkpoint.offset), checkpoint.live),
          )
          expect(checkExpectations(actual, checkpoint.expected)).toEqual([])
          for (const text of checkpoint.textIncludes ?? []) expect(actual.text).toContain(text)
          for (const text of checkpoint.textExcludes ?? []) expect(actual.text).not.toContain(text)
        }
        expect(observeHast(replay.update(fixture.source, false))).toEqual(
          observeHast(renderMarkdown(fixture.source, false, { extensions: loadedHtml })),
        )
      } finally {
        replay.dispose()
      }
    },
  )

  test.each(MARKDOWN_CASES.filter((fixture) => fixture.source.length <= 512))(
    '$id remains equivalent to a fresh session at every UTF-16 prefix',
    (fixture) => {
      const replay = createMarkdownReplay({ extensions: loadedHtml })
      try {
        for (const revision of adversarialUtf16(fixture.source)) {
          expect(observeHast(replay.update(revision.text, true))).toEqual(
            observeHast(renderMarkdown(revision.text, true, { extensions: loadedHtml })),
          )
        }
      } finally {
        replay.dispose()
      }
    },
  )

  test.each(MARKDOWN_CASES.filter((fixture) => fixture.source.length <= 512))(
    '$id remains equivalent to a fresh session at every complete Unicode prefix',
    (fixture) => {
      const replay = createMarkdownReplay({ extensions: loadedHtml })
      try {
        for (const revision of everyPrefix(fixture.source)) {
          expect(
            observeHast(replay.update(revision.text, true)),
            `prefix ${revision.offset}`,
          ).toEqual(observeHast(renderMarkdown(revision.text, true, { extensions: loadedHtml })))
        }
      } finally {
        replay.dispose()
      }
    },
  )

  test.each(MARKDOWN_CASES)('$id settles over a deterministic transport schedule', (fixture) => {
    const replay = createMarkdownReplay({ extensions: loadedHtml })
    try {
      for (const revision of seededChunks(fixture.source, { seed: 176, maxUnits: 24 }))
        replay.update(revision.text, true)
      expect(observeHast(replay.update(fixture.source, false))).toEqual(
        observeHast(renderMarkdown(fixture.source, false, { extensions: loadedHtml })),
      )
    } finally {
      replay.dispose()
    }
  })
})
