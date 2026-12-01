import { createHash } from 'node:crypto'
import { describe, expect, test } from 'vitest'

import { semanticSnapshotOf } from '../../../test/qualification'
import { createMarkdownSession, type MarkdownSession } from '../session'

const ATOMS: readonly string[] = [
  '*',
  '**',
  '_',
  '`',
  '```\n',
  '[x]',
  '(https://example.test/a)',
  '\n\n',
  '> ',
  '- ',
  '[x]: /target\n',
  '| a | b |\n|---|---|\n',
  '&amp;',
  '\r\n',
  'אבג',
  '🧑‍💻',
  '$x$',
]

type Edit = { readonly source: string; readonly operation: string }

function seededEdits(seed: number, count: number): Edit[] {
  let state = seed >>> 0
  const random = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 0x1_0000_0000) * limit)
  }
  const edits: Edit[] = [{ source: 'A **seeded** message.\n\n', operation: 'initial' }]
  for (let index = 0; index < count; index += 1) {
    const source = edits.at(-1)?.source ?? ''
    const position = random(source.length + 1)
    const kind = random(4)
    if (kind === 0 && edits.length > 1) {
      edits.push({ source: edits[edits.length - 2]!.source, operation: 'undo' })
      continue
    }
    if (kind === 1 || source.length > 4096) {
      const end = position + 1 + random(16)
      edits.push({
        source: source.slice(0, position) + source.slice(end),
        operation: `delete ${position}:${end}`,
      })
      continue
    }
    const atom = ATOMS[random(ATOMS.length)]!
    edits.push({
      source: source.slice(0, position) + atom + source.slice(position),
      operation: `insert ${position} ${JSON.stringify(atom)}`,
    })
  }
  return edits
}

function projectDigest(session: MarkdownSession, source: string, heal: boolean): string {
  const snapshot = semanticSnapshotOf(session.update(source, { heal }))
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}

function freshDigest(source: string, heal: boolean): string {
  const session = createMarkdownSession()
  try {
    return projectDigest(session, source, heal)
  } finally {
    session.dispose()
  }
}

const SEEDS = Array.from({ length: 64 }, (_, index) => index + 176)
const OPERATIONS = 64

describe('deterministic arbitrary-edit fuzz schedules (8,320 revisions)', () => {
  test('retains the full 64-seed x 65-revision x 2-mode denominator', () => {
    expect(SEEDS).toHaveLength(64)
    expect(SEEDS[0]).toBe(176)
    expect(SEEDS.at(-1)).toBe(239)
    expect(SEEDS.length * (OPERATIONS + 1) * 2).toBe(8320)
  })

  test.each(SEEDS)(
    'seed %i matches fresh output across completed and live inserts, deletes, undo, CRLF and UTF-16 edits',
    (seed) => {
      const edits = seededEdits(seed, OPERATIONS)
      for (const heal of [false, true]) {
        const retained = createMarkdownSession()
        try {
          for (const [revision, edit] of edits.entries()) {
            const actual = projectDigest(retained, edit.source, heal)
            const expected = freshDigest(edit.source, heal)
            expect(actual, `seed=${seed} heal=${heal} rev=${revision} (${edit.operation})`).toBe(
              expected,
            )
          }
        } finally {
          retained.dispose()
        }
      }
    },
    30_000,
  )
})
