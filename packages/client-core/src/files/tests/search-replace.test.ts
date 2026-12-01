import { describe, expect, it } from 'vitest'
import type { WorkspaceSearchMatch, WorkspaceSearchProvenance } from '@workspace/contracts'
import {
  applyOrderedSearchReplaceEdits,
  createStringLineReader,
  expandRegexReplacement,
  planCapturedSearchReplacements,
  previewCapturedSearchReplacement,
  type SearchReplaceQuery,
  type SearchReplaceSourceProvenance,
} from '../search-replace'

const DISK_PROVENANCE: WorkspaceSearchProvenance = { kind: 'disk', version: 'sha256:v1' }
const DISK_SOURCE: SearchReplaceSourceProvenance = { diskVersion: 'sha256:v1' }
const FILE_PATH = 'src/example.ts'

function capturedMatch(
  overrides: Partial<WorkspaceSearchMatch> & {
    column?: number
    endColumn?: number
    line?: number
  } = {},
): WorkspaceSearchMatch {
  return {
    column: 1,
    endColumn: 7,
    kind: 'content',
    line: 1,
    path: FILE_PATH,
    provenance: DISK_PROVENANCE,
    source: 'disk',
    type: 'file',
    ...overrides,
  }
}

function runTextPlan({
  matches,
  path = FILE_PATH,
  provenance = DISK_SOURCE,
  query,
  replacement,
  text,
}: {
  matches: readonly WorkspaceSearchMatch[]
  path?: string
  provenance?: SearchReplaceSourceProvenance
  query: SearchReplaceQuery
  replacement: string
  text: string
}) {
  const plan = planCapturedSearchReplacements({
    matches,
    query,
    replacement,
    source: {
      path,
      provenance,
      readLine: createStringLineReader(text),
    },
  })
  return {
    output: applyOrderedSearchReplaceEdits(text, plan.edits),
    plan,
  }
}

describe('captured-span search replacement planner', () => {
  it('replaces a positive control of captured spans in one pass', () => {
    const text = 'const needle = 1\nconst other = needle\n'
    const { output, plan } = runTextPlan({
      matches: [
        capturedMatch({ column: 15, endColumn: 21, line: 2 }),
        capturedMatch({ column: 7, endColumn: 13, line: 1 }),
      ],
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'pin',
      text,
    })

    expect(plan.changedCount).toBe(2)
    expect(plan.skippedCount).toBe(0)
    expect(plan.unchangedCount).toBe(0)
    expect(plan.edits).toEqual([
      { from: 6, text: 'pin', to: 12 },
      { from: 31, text: 'pin', to: 37 },
    ])
    expect(plan.outcomes.map((o) => o.status)).toEqual(['changed', 'changed'])
    expect(output).toBe('const pin = 1\nconst other = pin\n')
  })

  it.each([
    {
      expected: 'id-12 id-34',
      name: 'numbered capture groups',
      pattern: 'ab(\\d+)',
      replacement: 'id-$1',
      spans: [
        [1, 5],
        [6, 10],
      ],
      text: 'ab12 ab34',
    },
    {
      expected: 'before a//before / after/ab after',
      name: 'named groups, unmatched captures, surrounding text, and $0',
      pattern: '(?<first>a)(x)?b',
      replacement: "$<first>/$2/$`/$'/$0",
      spans: [[8, 10]],
      text: 'before ab after',
    },
    {
      expected: 'x',
      name: 'optional unmatched numbered group',
      pattern: '(a)?b',
      replacement: '$1x',
      spans: [[1, 2]],
      text: 'b',
    },
    {
      expected: 'x',
      name: 'optional unmatched named group',
      pattern: '(?<name>a)?b',
      replacement: '$<name>x',
      spans: [[1, 2]],
      text: 'b',
    },
    {
      expected: '/',
      name: 'missing and empty named group references',
      pattern: '(?<name>a)',
      replacement: '$<missing>/$<>',
      spans: [[1, 2]],
      text: 'a',
    },
    {
      expected: '$<missing>',
      name: 'named group token when regex has no named groups',
      pattern: '(a)',
      replacement: '$<missing>',
      spans: [[1, 2]],
      text: 'a',
    },
    {
      expected: 'j/i9/i',
      name: 'two-digit numbered groups and single-digit fallback',
      pattern: '(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)',
      replacement: '$10/$99/$09',
      spans: [[1, 11]],
      text: 'abcdefghij',
    },
    {
      expected: 'ab\nb\ta\\',
      name: 'escaped newline, tab, backslash, and $0',
      pattern: '(a)(b)',
      replacement: '$0\\n$2\\t$1\\\\',
      spans: [[1, 3]],
      text: 'ab',
    },
    {
      expected: 'before  after',
      name: 'deletion with empty replacement',
      pattern: 'ab',
      replacement: '',
      spans: [[8, 10]],
      text: 'before ab after',
    },
    {
      expected: '$1$1',
      name: 'escaped literal dollar sign',
      pattern: '(a)',
      replacement: '$$1$$1',
      spans: [[1, 2]],
      text: 'a',
    },
  ])(
    'handles regex replacement table case: $name',
    ({ expected, pattern, replacement, spans, text }) => {
      const { output, plan } = runTextPlan({
        matches: spans.map(([column, endColumn]) => capturedMatch({ column, endColumn, line: 1 })),
        query: { matchMode: 'regex', query: pattern },
        replacement,
        text,
      })

      expect(output).toBe(expected)
      expect(plan.skippedCount).toBe(0)
      expect(plan.changedCount + plan.unchangedCount).toBe(spans.length)
    },
  )

  it('enforces case sensitivity and whole-word semantics against the full line', () => {
    const text = 'needle Needle needlex _needle café_needle needle!'
    const { output, plan } = runTextPlan({
      matches: [
        capturedMatch({ column: 1, endColumn: 7 }),
        capturedMatch({ column: 8, endColumn: 14 }),
        capturedMatch({ column: 15, endColumn: 21 }),
        capturedMatch({ column: 24, endColumn: 30 }),
        capturedMatch({ column: 36, endColumn: 42 }),
        capturedMatch({ column: 43, endColumn: 49 }),
      ],
      query: { caseSensitive: true, matchMode: 'literal', query: 'needle', wholeWord: true },
      replacement: 'pin',
      text,
    })

    expect(plan.changedCount).toBe(2)
    expect(plan.skippedCount).toBe(4)
    expect(output).toBe('pin Needle needlex _needle café_needle pin!')
  })

  it('preserves UTF-8 BOM, CRLF line endings, trailing CR, and astral Unicode offsets', () => {
    const text = '\uFEFFneedle\r\n😀 needle\r\n\r\nneedle\r'
    const { output, plan } = runTextPlan({
      matches: [
        capturedMatch({ column: 1, endColumn: 7, line: 1 }),
        capturedMatch({ column: 4, endColumn: 10, line: 2 }),
        capturedMatch({ column: 1, endColumn: 7, line: 4 }),
        capturedMatch({ column: 1, endColumn: 7, line: 5 }),
      ],
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'pin',
      text,
    })

    expect(plan.changedCount).toBe(3)
    expect(plan.skippedCount).toBe(1)
    expect(output).toBe('\uFEFFpin\r\n😀 pin\r\n\r\npin\r')
  })

  it('skips spans that split surrogate pairs', () => {
    const text = '😀'
    const { plan } = runTextPlan({
      matches: [capturedMatch({ column: 1, endColumn: 2, line: 1 })],
      query: { matchMode: 'regex', query: '.' },
      replacement: 'x',
      text,
    })

    expect(plan.changedCount).toBe(0)
    expect(plan.skippedCount).toBe(1)
    expect(plan.outcomes[0]).toMatchObject({ reason: 'invalid-span', status: 'skipped' })
  })

  it('collapses duplicate captures deterministically and skips overlapping ranges', () => {
    const text = 'abcdef'
    const { output, plan } = runTextPlan({
      matches: [
        capturedMatch({ column: 1, endColumn: 4, line: 1 }),
        capturedMatch({ column: 1, endColumn: 4, line: 1 }),
        capturedMatch({ column: 2, endColumn: 5, line: 1 }),
        capturedMatch({ column: 4, endColumn: 7, line: 1 }),
      ],
      query: { matchMode: 'regex', query: '[a-f]{3}' },
      replacement: 'XYZ',
      text,
    })

    expect(output).toBe('XYZXYZ')
    expect(plan.changedCount).toBe(2)
    expect(plan.skippedCount).toBe(2)
    expect(plan.outcomes.map((o) => (o.status === 'skipped' ? o.reason : o.status))).toEqual([
      'changed',
      'duplicate',
      'span-mismatch',
      'changed',
    ])
  })

  it('rejects overlapping spans when both match the line', () => {
    const text = 'abcdef'
    const { output, plan } = runTextPlan({
      matches: [
        capturedMatch({ column: 1, endColumn: 5, line: 1 }),
        capturedMatch({ column: 3, endColumn: 7, line: 1 }),
      ],
      query: { matchMode: 'regex', query: 'abcd|cdef' },
      replacement: 'X',
      text,
    })

    expect(plan.changedCount).toBe(1)
    expect(plan.skippedCount).toBe(1)
    expect(output).toBe('Xef')
  })

  it('counts unchanged no-op replacements separately and emits zero edits', () => {
    const text = 'needle needle\n'
    const { output, plan } = runTextPlan({
      matches: [
        capturedMatch({ column: 1, endColumn: 7, line: 1 }),
        capturedMatch({ column: 8, endColumn: 14, line: 1 }),
      ],
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'needle',
      text,
    })

    expect(plan.changedCount).toBe(0)
    expect(plan.unchangedCount).toBe(2)
    expect(plan.skippedCount).toBe(0)
    expect(plan.edits).toEqual([])
    expect(plan.outcomes.map((o) => o.status)).toEqual(['unchanged', 'unchanged'])
    expect(output).toBe(text)
  })

  it('rejects stale revision even when identical text moved into the old coordinate', () => {
    const text = 'needle\nneedle\n'
    const { output, plan } = runTextPlan({
      matches: [capturedMatch({ column: 1, endColumn: 7, line: 1 })],
      provenance: { diskVersion: 'sha256:v2-after-insert' },
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'pin',
      text,
    })

    expect(plan.changedCount).toBe(0)
    expect(plan.skippedCount).toBe(1)
    expect(plan.edits).toEqual([])
    expect(plan.outcomes[0]).toMatchObject({ reason: 'stale-revision', status: 'skipped' })
    expect(output).toBe(text)
  })

  it('validates file identity, provenance kind, zero-width, fuzzy, and invalid queries', () => {
    const openProvenance: WorkspaceSearchProvenance = {
      documentIncarnation: 'buf:1',
      kind: 'open-buffer',
      revision: 3,
    }
    const { plan: invalidPlan } = runTextPlan({
      matches: [
        capturedMatch({ kind: 'name' }),
        capturedMatch({ path: 'src/other.ts' }),
        capturedMatch({ provenance: undefined }),
        capturedMatch({ provenance: openProvenance }),
        capturedMatch({ column: 1, endColumn: 1 }),
        capturedMatch({ column: 5, endColumn: 3 }),
      ],
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'pin',
      text: 'needle',
    })

    expect(invalidPlan.changedCount).toBe(0)
    expect(invalidPlan.skippedCount).toBe(6)
    expect(invalidPlan.outcomes.map((o) => (o.status === 'skipped' ? o.reason : o.status))).toEqual(
      [
        'non-content',
        'path-mismatch',
        'missing-provenance',
        'stale-revision',
        'zero-width',
        'invalid-span',
      ],
    )

    const { plan: fuzzyPlan } = runTextPlan({
      matches: [capturedMatch()],
      query: { matchMode: 'fuzzy', query: 'needle' },
      replacement: 'pin',
      text: 'needle',
    })
    expect(fuzzyPlan.outcomes[0]).toMatchObject({ reason: 'fuzzy-query', status: 'skipped' })

    const { plan: badRegexPlan } = runTextPlan({
      matches: [capturedMatch()],
      query: { matchMode: 'regex', query: '[unclosed' },
      replacement: 'pin',
      text: 'needle',
    })
    expect(badRegexPlan.outcomes[0]).toMatchObject({ reason: 'invalid-query', status: 'skipped' })
  })

  it('matches open-buffer provenance only when incarnation and revision match', () => {
    const openMatch = capturedMatch({
      provenance: { documentIncarnation: 'buf:7', kind: 'open-buffer', revision: 4 },
      source: 'open-buffer',
    })
    const matching = runTextPlan({
      matches: [openMatch],
      provenance: { openBuffer: { documentIncarnation: 'buf:7', revision: 4 } },
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'pin',
      text: 'needle',
    })
    expect(matching.output).toBe('pin')
    expect(matching.plan.changedCount).toBe(1)

    const wrongRev = runTextPlan({
      matches: [openMatch],
      provenance: { openBuffer: { documentIncarnation: 'buf:7', revision: 5 } },
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'pin',
      text: 'needle',
    })
    expect(wrongRev.plan.skippedCount).toBe(1)
    expect(wrongRev.plan.outcomes[0]).toMatchObject({ reason: 'stale-revision', status: 'skipped' })

    const wrongInc = runTextPlan({
      matches: [openMatch],
      provenance: { openBuffer: { documentIncarnation: 'buf:8', revision: 4 } },
      query: { matchMode: 'literal', query: 'needle' },
      replacement: 'pin',
      text: 'needle',
    })
    expect(wrongInc.plan.skippedCount).toBe(1)
  })

  it('previews regex and literal replacements through the shared validator', () => {
    expect(
      previewCapturedSearchReplacement({
        match: capturedMatch({
          column: 8,
          endColumn: 14,
          preview: 'needle useful unused',
        }),
        query: { matchMode: 'regex', query: 'use(\\w+)' },
        replaceText: 'keep-$1',
      }),
    ).toEqual({
      range: { end: 13, start: 7 },
      text: 'keep-ful',
    })
  })

  it('rejects out-of-order or overlapping edits in applyOrderedSearchReplaceEdits', () => {
    expect(() =>
      applyOrderedSearchReplaceEdits('abcdef', [
        { from: 2, text: 'X', to: 4 },
        { from: 3, text: 'Y', to: 5 },
      ]),
    ).toThrow(/out of order or overlap/i)
  })

  it('expands regex replacements directly via expandRegexReplacement', () => {
    const match = /(?<id>\d+)/gu.exec('item 42')
    expect(match).not.toBeNull()
    expect(expandRegexReplacement('#$<id>', match!)).toBe('#42')
  })
})
