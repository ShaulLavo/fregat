import { hash } from 'node:crypto'
import { describe, expect, test } from 'vitest'

import { MARKDOWN_CASES } from '../../../test/fixtures/cases'
import {
  checkExpectations,
  createMarkdownReplay,
  RAW_HTML_CASE_IDS,
  renderMarkdownBlocks,
  semanticSnapshotOf,
} from '../../../test/qualification'
import { observeBlocks } from '../../../test/qualification-node'
import commonmark from '../../../test/reference/commonmark.json'
import gfm from '../../../test/reference/gfm.json'
import differences from '../../../test/reference/gfm-differences.json'
import { canonicalMarkdownOutput, expectedOutput } from '../../../test/reference/oracle'
import { adversarialUtf16, everyPrefix, seededChunks } from '../../../test/schedules'
import { parseTreeSitterMarkdown } from '../tree-sitter-session'

const FAST_PATH_CASES = MARKDOWN_CASES.filter((fixture) => !RAW_HTML_CASE_IDS.has(fixture.id))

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

  test('the math control selects the math grammar', () => {
    const source = '$$x\ny\n$$'
    expect(parseTreeSitterMarkdown(source, { math: false })[0]?.type).toBe('paragraph')
    expect(parseTreeSitterMarkdown(source, { cjk: true, math: true })[0]?.type).toBe('math')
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
    const actual = observeBlocks(renderMarkdownBlocks(source, false))
    expect(actual).toEqual(expected)
  })
})

describe('Tree-sitter actual product semantics', () => {
  test.each(FAST_PATH_CASES)(
    '$id preserves the completed independently authored expectation',
    (fixture) => {
      const actual = renderMarkdownBlocks(fixture.source, false)
      expect(checkExpectations(observeBlocks(actual), fixture.expected)).toEqual([])
    },
  )

  test.each(FAST_PATH_CASES.filter((fixture) => fixture.checkpoints.length > 0))(
    '$id paints all live checkpoints and settles to fresh output',
    (fixture) => {
      const replay = createMarkdownReplay()
      try {
        for (const checkpoint of fixture.checkpoints) {
          const actual = observeBlocks(
            replay.update(fixture.source.slice(0, checkpoint.offset), checkpoint.live),
          )
          expect(checkExpectations(actual, checkpoint.expected)).toEqual([])
          for (const text of checkpoint.textIncludes ?? []) expect(actual.text).toContain(text)
          for (const text of checkpoint.textExcludes ?? []) expect(actual.text).not.toContain(text)
        }
        expect(semanticSnapshotOf(replay.update(fixture.source, false))).toEqual(
          semanticSnapshotOf(renderMarkdownBlocks(fixture.source, false)),
        )
      } finally {
        replay.dispose()
      }
    },
  )

  test.each(MARKDOWN_CASES.filter((fixture) => fixture.source.length <= 512))(
    '$id remains equivalent to a fresh session at every UTF-16 prefix',
    (fixture) => {
      const replay = createMarkdownReplay()
      try {
        for (const revision of adversarialUtf16(fixture.source)) {
          expect(semanticSnapshotOf(replay.update(revision.text, true))).toEqual(
            semanticSnapshotOf(renderMarkdownBlocks(revision.text, true)),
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
      const replay = createMarkdownReplay()
      try {
        for (const revision of everyPrefix(fixture.source)) {
          expect(
            semanticSnapshotOf(replay.update(revision.text, true)),
            `prefix ${revision.offset}`,
          ).toEqual(semanticSnapshotOf(renderMarkdownBlocks(revision.text, true)))
        }
      } finally {
        replay.dispose()
      }
    },
  )

  test.each(MARKDOWN_CASES)('$id settles over a deterministic transport schedule', (fixture) => {
    const replay = createMarkdownReplay()
    try {
      for (const revision of seededChunks(fixture.source, { seed: 176, maxUnits: 24 }))
        replay.update(revision.text, true)
      expect(semanticSnapshotOf(replay.update(fixture.source, false))).toEqual(
        semanticSnapshotOf(renderMarkdownBlocks(fixture.source, false)),
      )
    } finally {
      replay.dispose()
    }
  })
})
