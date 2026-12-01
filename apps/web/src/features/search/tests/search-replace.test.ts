import { describe } from 'vitest'
import { expect, test as it } from '../../../../test/fixtures'
import { createStringTextSnapshot } from '@singapore-editor/core/document'
import type {
  WorkspaceSearchMatch,
  WorkspaceSearchProvenance,
  WorkspaceSearchQuery,
} from '@workspace/contracts'

import {
  applyWorkspaceSearchReplaceEdits,
  workspaceSearchReplacementPreview,
  workspaceSearchReplacePlan,
} from '@/features/search/utils/replace'

const FILE_PATH = 'repo/src/app.ts'
const DISK_VERSION = 'sha256:app-v1'
const DISK_PROVENANCE: WorkspaceSearchProvenance = { kind: 'disk', version: DISK_VERSION }
const QUERY: WorkspaceSearchQuery = {
  capture: true,
  includeContent: true,
  limit: 20,
  path: 'repo',
  query: 'needle',
}

describe('workspace search replacement planner', () => {
  it('replaces snapshot matches after CRLF without consuming line endings', () => {
    const source = 'alpha\r\nneedle\r\n\r\nneedle\r'
    const plan = workspaceSearchReplacePlan({
      matches: [
        match({ column: 1, endColumn: 7, line: 2 }),
        match({ column: 1, endColumn: 7, line: 4 }),
        match({ column: 1, endColumn: 7, line: 5 }),
      ],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: QUERY,
      replaceText: 'pin',
      text: createStringTextSnapshot(source),
    })
    expect(plan.appliedCount).toBe(2)
    expect(plan.skippedCount).toBe(1)
    expect(applyWorkspaceSearchReplaceEdits(source, plan.edits)).toBe('alpha\r\npin\r\n\r\npin\r')
  })

  it('previews literal replacements against the match preview', () => {
    expect(
      workspaceSearchReplacementPreview({
        match: match({
          column: 7,
          endColumn: 13,
          preview: 'const needle = true',
        }),
        query: QUERY,
        replaceText: 'pin',
      }),
    ).toEqual({
      range: { end: 12, start: 6 },
      text: 'pin',
    })
  })

  it('previews regex capture replacements against the match preview', () => {
    expect(
      workspaceSearchReplacementPreview({
        match: match({
          column: 8,
          endColumn: 14,
          preview: 'needle useful unused',
        }),
        query: {
          ...QUERY,
          matchMode: 'regex',
          query: 'use(\\w+)',
        },
        replaceText: 'keep-$1',
      }),
    ).toEqual({
      range: { end: 13, start: 7 },
      text: 'keep-ful',
    })
  })

  it('does not preview replacements that fail case-sensitive or whole-word validation', () => {
    expect(
      workspaceSearchReplacementPreview({
        match: match({ column: 1, endColumn: 7, preview: 'Needle' }),
        query: { ...QUERY, caseSensitive: true },
        replaceText: 'pin',
      }),
    ).toBeNull()
    expect(
      workspaceSearchReplacementPreview({
        match: match({ column: 1, endColumn: 7, preview: 'needlex' }),
        query: { ...QUERY, wholeWord: true },
        replaceText: 'pin',
      }),
    ).toBeNull()
  })

  it('does not preview stale or out-of-preview ranges', () => {
    expect(
      workspaceSearchReplacementPreview({
        match: match({ column: 1, endColumn: 7, preview: 'changed needle' }),
        query: QUERY,
        replaceText: 'pin',
      }),
    ).toBeNull()
    expect(
      workspaceSearchReplacementPreview({
        match: match({
          column: 1,
          endColumn: 7,
          preview: 'needle',
          previewStartColumn: 20,
        }),
        query: QUERY,
        replaceText: 'pin',
      }),
    ).toBeNull()
  })

  it('plans literal replacements for validated content ranges', () => {
    const plan = workspaceSearchReplacePlan({
      matches: [match({ column: 7, endColumn: 13 })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: QUERY,
      replaceText: 'pin',
      text: 'const needle = true',
    })

    expect(plan).toMatchObject({
      appliedCount: 1,
      changedCount: 1,
      edits: [{ from: 6, text: 'pin', to: 12 }],
      skippedCount: 0,
      unchangedCount: 0,
    })
    expect(applyWorkspaceSearchReplaceEdits('const needle = true', plan.edits)).toBe(
      'const pin = true',
    )
  })

  it('respects case-sensitive and whole-word validation', () => {
    const plan = workspaceSearchReplacePlan({
      matches: [
        match({ column: 1, endColumn: 7 }),
        match({ column: 8, endColumn: 14 }),
        match({ column: 15, endColumn: 21 }),
      ],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: { ...QUERY, caseSensitive: true, wholeWord: true },
      replaceText: 'pin',
      text: 'needle Needle needlex',
    })

    expect(plan).toMatchObject({
      appliedCount: 1,
      edits: [{ from: 0, text: 'pin', to: 6 }],
      skippedCount: 2,
      unchangedCount: 0,
    })
  })

  it('plans regex capture replacements', () => {
    const query = {
      ...QUERY,
      matchMode: 'regex' as const,
      query: 'use(\\w+)',
    }
    const plan = workspaceSearchReplacePlan({
      matches: [match({ column: 8, endColumn: 14 })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query,
      replaceText: 'keep-$1',
      text: 'needle useful unused',
    })

    expect(plan).toMatchObject({
      appliedCount: 1,
      edits: [{ from: 7, text: 'keep-ful', to: 13 }],
      skippedCount: 0,
      unchangedCount: 0,
    })
  })

  it('supports replacement escapes for regex mode', () => {
    const plan = workspaceSearchReplacePlan({
      matches: [match({ column: 1, endColumn: 7 })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: { ...QUERY, matchMode: 'regex', query: '(needle)' },
      replaceText: '$1\\n\\t$1',
      text: 'needle',
    })

    expect(applyWorkspaceSearchReplaceEdits('needle', plan.edits)).toBe('needle\n\tneedle')
  })

  it('applies adjacent edits in order without overlapping', () => {
    const plan = workspaceSearchReplacePlan({
      matches: [match({ column: 1, endColumn: 7 }), match({ column: 7, endColumn: 13 })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: QUERY,
      replaceText: 'x',
      text: 'needleneedle',
    })

    expect(plan.edits).toEqual([
      { from: 0, text: 'x', to: 6 },
      { from: 6, text: 'x', to: 12 },
    ])
    expect(applyWorkspaceSearchReplaceEdits('needleneedle', plan.edits)).toBe('xx')
  })

  it('keeps CRLF line offsets stable', () => {
    const plan = workspaceSearchReplacePlan({
      matches: [match({ column: 1, endColumn: 7, line: 2 })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: QUERY,
      replaceText: 'pin',
      text: 'first\r\nneedle\r\nlast',
    })

    expect(plan.edits).toEqual([{ from: 7, text: 'pin', to: 13 }])
    expect(applyWorkspaceSearchReplaceEdits('first\r\nneedle\r\nlast', plan.edits)).toBe(
      'first\r\npin\r\nlast',
    )
  })

  it('handles Unicode code-point boundaries', () => {
    const plan = workspaceSearchReplacePlan({
      matches: [match({ column: 4, endColumn: 10 })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: QUERY,
      replaceText: 'pin',
      text: '😀 needle',
    })

    expect(plan.edits).toEqual([{ from: 3, text: 'pin', to: 9 }])
    expect(applyWorkspaceSearchReplaceEdits('😀 needle', plan.edits)).toBe('😀 pin')
  })

  it('skips stale revisions even when an identical line was inserted at the old coordinate', () => {
    const plan = workspaceSearchReplacePlan({
      matches: [match({ column: 1, endColumn: 7, line: 1 })],
      path: FILE_PATH,
      provenance: { diskVersion: 'sha256:app-v2' },
      query: QUERY,
      replaceText: 'pin',
      text: 'needle\nneedle',
    })

    expect(plan).toMatchObject({
      appliedCount: 0,
      edits: [],
      skippedCount: 1,
      unchangedCount: 0,
    })
  })

  it('skips unproven captures and counts no-op replacements separately', () => {
    const unproven = workspaceSearchReplacePlan({
      matches: [match({ column: 1, endColumn: 7, provenance: undefined })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: QUERY,
      replaceText: 'pin',
      text: 'needle',
    })
    expect(unproven).toMatchObject({ appliedCount: 0, edits: [], skippedCount: 1 })

    const noop = workspaceSearchReplacePlan({
      matches: [match({ column: 1, endColumn: 7 })],
      path: FILE_PATH,
      provenance: { diskVersion: DISK_VERSION },
      query: QUERY,
      replaceText: 'needle',
      text: 'needle',
    })
    expect(noop).toMatchObject({
      appliedCount: 0,
      edits: [],
      skippedCount: 0,
      unchangedCount: 1,
    })
  })
})

function match(input: {
  column: number
  endColumn: number
  line?: number
  preview?: string
  previewStartColumn?: number
  provenance?: WorkspaceSearchProvenance
}): WorkspaceSearchMatch {
  const { column, endColumn, line = 1, preview, previewStartColumn } = input
  const provenance = 'provenance' in input ? input.provenance : DISK_PROVENANCE
  return {
    column,
    endColumn,
    kind: 'content',
    line,
    path: FILE_PATH,
    preview,
    previewStartColumn,
    provenance,
    source: 'disk',
    type: 'file',
  }
}

it('expands named groups, surrounding text and unmatched captures in web replacements', () => {
  const plan = workspaceSearchReplacePlan({
    matches: [match({ column: 8, endColumn: 10, line: 1 })],
    path: FILE_PATH,
    provenance: { diskVersion: DISK_VERSION },
    query: { ...QUERY, matchMode: 'regex', query: '(?<first>a)(x)?b' },
    replaceText: "$<first>/$2/$`/$'/$0",
    text: 'before ab after',
  })
  expect(applyWorkspaceSearchReplaceEdits('before ab after', plan.edits)).toBe(
    'before a//before / after/ab after',
  )
})
