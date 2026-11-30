import type { TerminalLogicalLine, TerminalWorkingDirectorySpan } from 'ghostty-webgpu'

import { readTerminalPathLinks } from '@/features/terminal/utils/links'
import { expect, test } from '../../../../../test/fixtures'

const ROOT = 'file:///home/dev/repo'
const SUBDIRECTORY = 'file:///home/dev/repo/nested'

test('uses logical text offsets for a wrapped stack trace with a wide prefix', () => {
  const text = '🙂  at run (src/long-name.test.ts:42:7)'
  const link = readTerminalPathLinks({ ...logicalLine(text), firstRow: 4, lastRow: 5 })[0]

  expect(link).toEqual({
    column: 7,
    line: 42,
    range: { textStart: 12, textEnd: text.length - 1 },
    target: { path: 'src/long-name.test.ts', directoryUri: ROOT },
    text: 'src/long-name.test.ts:42:7',
  })
})

test('binds each reference to the provenance that covers it', () => {
  const text = 'src/a.ts:3 src/b.ts:2 src/c.ts:4'
  const workingDirectories = [span(0, 10, ROOT), span(11, 21, SUBDIRECTORY), span(23, 31, ROOT)]
  const links = readTerminalPathLinks({ ...logicalLine(text), workingDirectories })

  expect(links.map((link) => link.target)).toEqual([
    { path: 'src/a.ts', directoryUri: ROOT },
    { path: 'src/b.ts', directoryUri: SUBDIRECTORY },
  ])
})

test('leaves unknown relative paths unlinked and preserves absolute targets', () => {
  const links = readTerminalPathLinks(logicalLine('src/a.ts:2 /home/dev/other/b.ts:3', []))

  expect(links.map((link) => link.target.path)).toEqual(['/home/dev/other/b.ts'])
})

test('skips a truncated first token when the retained logical line is incomplete', () => {
  const line = { ...logicalLine('ERROR:src/a.ts:2 src/b.ts:3'), complete: false }

  expect(readTerminalPathLinks(line).map((link) => link.text)).toEqual(['src/b.ts:3'])
})

test('recognizes wrapped tokens and diagnostic labels while leaving URLs and versions alone', () => {
  const line = logicalLine(
    'https://example.com/src/a.ts example.com:8080 Mozilla/5.0 node:internal/main:22:3 ERROR:src/a.ts:1, (./src/b.ts:2).',
  )

  expect(readTerminalPathLinks(line).map((link) => link.text)).toEqual([
    'src/a.ts:1',
    './src/b.ts:2',
  ])
})

test('a large unrelated token does not hide a following path', () => {
  const line = logicalLine(`${'a'.repeat(128_000)} ./src/a.ts`)

  expect(readTerminalPathLinks(line).map((link) => link.text)).toEqual(['./src/a.ts'])
})

function logicalLine(
  text: string,
  workingDirectories: readonly TerminalWorkingDirectorySpan[] = [span(0, text.length, ROOT)],
): TerminalLogicalLine {
  return { cells: [], complete: true, firstRow: 0, lastRow: 0, text, workingDirectories }
}

function span(textStart: number, textEnd: number, uri: string): TerminalWorkingDirectorySpan {
  return { directory: { source: 'osc', uri }, textStart, textEnd }
}
