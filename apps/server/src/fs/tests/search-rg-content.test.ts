import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { textFileVersion } from '../io/version'
import { createWorkspacePaths } from '../path'
import { captureCandidateFiles, captureFileMatches, type CaptureBudget } from '../search/capture'
import { searchWithFallback } from '../search/fallback'
import {
  contentCaptureRgArgs,
  createFindContext,
  DiskWorkspaceSearchProvider,
  type SearchStreamEvent,
} from '../search/query'
import { parseRgMatchLine } from '../search/rg-parser'

const roots: string[] = []
const rgExecutable = Bun.which('rg')

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

// These provider regressions require the real rg executable, which CI installs.
describe.skipIf(!rgExecutable)('ripgrep content events (requires rg)', () => {
  it('returns a short valid UTF-8 control through the rg provider', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'control.txt'), 'plain needle\n')

    const event = rgMatchEvent(root, 'control.txt')
    expect(event?.data.lines).toEqual({ text: 'plain needle\n' })

    const events = await search(root)
    expect(contentMatches(events)).toEqual([
      expect.objectContaining({ column: 7, endColumn: 13, preview: 'plain needle' }),
    ])
    expectCompleteRgSearch(events, 1, 1)
  })

  it('keeps all results when rg returns invalid UTF-8 content as base64 bytes', async () => {
    const root = await fixtureRoot()
    const bytes = Buffer.concat([
      Buffer.from('prefix '),
      Buffer.from([0xff]),
      Buffer.from(' needle and needle\r\nlast needle\n'),
    ])
    await writeFile(path.join(root, 'content.txt'), bytes)
    await writeFile(path.join(root, 'control.txt'), 'plain needle\n')

    const event = rgMatchEvent(root, 'content.txt')
    expect(event?.data.lines).toEqual({ bytes: bytes.subarray(0, 28).toString('base64') })
    expect(event?.data.submatches).toMatchObject([
      { start: 9, end: 15 },
      { start: 20, end: 26 },
    ])

    const events = await search(root)
    expect(contentMatches(events)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'control.txt',
          column: 7,
          endColumn: 13,
          preview: 'plain needle',
        }),
        expect.objectContaining({
          path: 'content.txt',
          line: 1,
          column: 10,
          endColumn: 16,
          preview: 'prefix � needle and needle',
        }),
        expect.objectContaining({
          path: 'content.txt',
          line: 1,
          column: 21,
          endColumn: 27,
          preview: 'prefix � needle and needle',
        }),
        expect.objectContaining({
          path: 'content.txt',
          line: 2,
          column: 6,
          endColumn: 12,
          preview: 'last needle',
        }),
      ]),
    )
    expectCompleteRgSearch(events, 4, 2)
  })

  it('uses original byte offsets after multibyte Unicode and malformed content', async () => {
    const root = await fixtureRoot()
    await writeFile(
      path.join(root, 'unicode.txt'),
      Buffer.concat([
        Buffer.from('é 😀 '),
        Buffer.from([0xe2, 0x82]),
        Buffer.from(' needle é needle\n'),
      ]),
    )

    const event = rgMatchEvent(root, 'unicode.txt')
    expect(event?.data.lines).toHaveProperty('bytes')
    expect(event?.data.submatches).toMatchObject([
      { start: 11, end: 17 },
      { start: 21, end: 27 },
    ])

    const events = await search(root)
    expect(contentMatches(events)).toEqual([
      expect.objectContaining({
        column: 8,
        endColumn: 14,
        preview: 'é 😀 � needle é needle',
        previewStartColumn: 0,
      }),
      expect.objectContaining({
        column: 17,
        endColumn: 23,
        preview: 'é 😀 � needle é needle',
        previewStartColumn: 0,
      }),
    ])
    expectCompleteRgSearch(events, 2, 1)
  })

  it('keeps zero-offset and supplementary Unicode ranges in byte-backed lines', async () => {
    const root = await fixtureRoot()
    await writeFile(
      path.join(root, 'unicode.txt'),
      Buffer.concat([Buffer.from('needle é '), Buffer.from([0xff]), Buffer.from(' 😀 needle\n')]),
    )

    const events = await search(root)
    expect(contentMatches(events)).toEqual([
      expect.objectContaining({ column: 1, endColumn: 7, preview: 'needle é � 😀 needle' }),
      expect.objectContaining({ column: 15, endColumn: 21, preview: 'needle é � 😀 needle' }),
    ])
    expectCompleteRgSearch(events, 2, 1)

    const emojiEvents = await search(root, '😀')
    expect(contentMatches(emojiEvents)).toEqual([
      expect.objectContaining({ column: 12, endColumn: 14, preview: 'needle é � 😀 needle' }),
    ])
    expectCompleteRgSearch(emojiEvents, 1, 1)
  })

  it('anchors bounded previews around byte-backed matches on long lines', async () => {
    const root = await fixtureRoot()
    await writeFile(
      path.join(root, 'long.txt'),
      Buffer.concat([
        Buffer.from('é 😀 '),
        Buffer.from([0xff]),
        Buffer.from(`${'x '.repeat(160)}needle\n`),
      ]),
    )

    const events = await search(root)
    const matches = contentMatches(events)
    expect(matches).toEqual([
      expect.objectContaining({
        column: 327,
        endColumn: 333,
        preview: expect.stringContaining('needle'),
      }),
    ])
    const { preview = '', column = 0, endColumn = 0, previewStartColumn = 0 } = matches[0] ?? {}
    expect(preview.length).toBeLessThanOrEqual(240)
    expect(preview.slice(column - 1 - previewStartColumn, endColumn - 1 - previewStartColumn)).toBe(
      'needle',
    )
    expectCompleteRgSearch(events, 1, 1)
  })

  it('captures exact disk provenance, preserves BOM/CRLF/Unicode, and skips binary/lossy/UTF-16 files', async () => {
    const root = await fixtureRoot()
    const validBytes = Buffer.from('\uFEFF😀 needle\r\nsecond needle\r\n', 'utf8')
    const invalidUtf8 = Buffer.concat([
      Buffer.from('bad '),
      Buffer.from([0xff]),
      Buffer.from(' needle\n'),
    ])
    const binaryBytes = Buffer.from([0x00, 0x01, 0x02, 0x00, ...Buffer.from('needle')])
    const utf16leBytes = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('needle\n', 'utf16le'),
    ])

    await writeFile(path.join(root, 'valid.txt'), validBytes)
    await writeFile(path.join(root, 'invalid-utf8.txt'), invalidUtf8)
    await writeFile(path.join(root, 'binary.bin'), binaryBytes)
    await writeFile(path.join(root, 'utf16.txt'), utf16leBytes)

    const rgEvents = await captureSearch(root, { query: 'needle' })
    const rgMatches = contentMatches(rgEvents)
    expect(rgMatches).toEqual([
      expect.objectContaining({
        column: 4,
        endColumn: 10,
        line: 1,
        path: 'valid.txt',
        provenance: { kind: 'disk', version: textFileVersion(validBytes) },
      }),
      expect.objectContaining({
        column: 8,
        endColumn: 14,
        line: 2,
        path: 'valid.txt',
        provenance: { kind: 'disk', version: textFileVersion(validBytes) },
      }),
    ])
    expectCompleteRgSearch(rgEvents, 2, 1)

    // Verify native vs fallback parity on the exact same fixture.
    const fallbackContext = await createFindContext(createWorkspacePaths(root), {
      capture: true,
      includeContent: true,
      includeNames: false,
      limit: 20,
      maxContentBytes: 1_000_000,
      path: '',
      query: 'needle',
    })
    const fallbackMatches = await Array.fromAsync(searchWithFallback(fallbackContext))
    expect(
      fallbackMatches.map(({ column, endColumn, line, path: filePath, provenance }) => ({
        column,
        endColumn,
        line,
        path: filePath,
        provenance,
      })),
    ).toEqual(
      rgMatches.map(({ column, endColumn, line, path: filePath, provenance }) => ({
        column,
        endColumn,
        line,
        path: filePath,
        provenance,
      })),
    )
  })

  it('uses conservative prefilter args when provable and native --files enumeration otherwise', async () => {
    const base = {
      capture: true,
      includeContent: true,
      includeNames: false,
      limit: 20,
      maxContentBytes: 1_000_000,
      path: '',
    } as const

    const literalArgs = contentCaptureRgArgs({
      options: { ...base, matchMode: 'literal', query: 'needle', wholeWord: true },
      query: 'needle',
      rootSearchPath: '.',
    })
    expect(literalArgs).toContain('--files-with-matches')
    expect(literalArgs).toContain('--fixed-strings')
    expect(literalArgs).not.toContain('--word-regexp')

    const safeRegexArgs = contentCaptureRgArgs({
      options: { ...base, matchMode: 'regex', query: 'use(\\w+)' },
      query: 'use(\\w+)',
      rootSearchPath: '.',
    })
    expect(safeRegexArgs).toContain('--files-with-matches')
    expect(safeRegexArgs).toContain('--engine')

    const nonConservativeArgs = contentCaptureRgArgs({
      options: { ...base, matchMode: 'regex', query: 'needle\\s+here' },
      query: 'needle\\s+here',
      rootSearchPath: '.',
    })
    expect(nonConservativeArgs).toContain('--files')
    expect(nonConservativeArgs).not.toContain('--files-with-matches')

    const root = await fixtureRoot()
    const bomSpaceBytes = Buffer.from('needle\uFEFFhere\n', 'utf8')
    await writeFile(path.join(root, 'bom-space.txt'), bomSpaceBytes)

    // JS \s matches \uFEFF while rg \s does not; --files enumeration guarantees capture finds it.
    const events = await captureSearch(root, { matchMode: 'regex', query: 'needle\\s+here' })
    expect(contentMatches(events)).toEqual([
      expect.objectContaining({
        column: 1,
        endColumn: 12,
        line: 1,
        path: 'bom-space.txt',
        provenance: { kind: 'disk', version: textFileVersion(bomSpaceBytes) },
      }),
    ])

    // Rust-only inline flag regex has different semantics from JS RegExp and is ineligible.
    const ineligible = await captureSearch(root, { matchMode: 'regex', query: '(?i)needle' })
    expect(contentMatches(ineligible)).toEqual([])
  })

  it('routes Rust-divergent regex character classes and huge quantifiers to --files with fallback parity', async () => {
    const base = {
      capture: true,
      includeContent: true,
      includeNames: false,
      limit: 20,
      maxContentBytes: 1_000_000,
      path: '',
      matchMode: 'regex',
    } as const

    for (const query of [
      '[a&&b]',
      '[]|foo',
      '[a~~b]',
      '[!--]',
      'a{100000}',
      'foo|(?:\\w{99}){99}',
    ]) {
      const args = contentCaptureRgArgs({ options: { ...base, query }, query, rootSearchPath: '.' })
      expect(args).toContain('--files')
      expect(args).toContain('--null')
      expect(args).not.toContain('--files-with-matches')
    }

    const root = await fixtureRoot()
    const bytes = Buffer.from('a & b foo\n', 'utf8')
    await writeFile(path.join(root, 'sample.txt'), bytes)

    for (const query of ['[a&&b]', '[]|foo', 'foo|(?:\\w{99}){99}']) {
      const rgEvents = await captureSearch(root, { matchMode: 'regex', query })
      expect(rgEvents.filter((event) => event.type === 'warning')).toEqual([])
      const rgMatches = contentMatches(rgEvents)

      const fallbackContext = await createFindContext(createWorkspacePaths(root), {
        ...base,
        query,
      })
      const fallbackMatches = await Array.fromAsync(searchWithFallback(fallbackContext))

      expect(rgMatches.length).toBeGreaterThan(0)
      expect(
        rgMatches.map(({ column, endColumn, line, path: filePath, provenance }) => ({
          column,
          endColumn,
          line,
          path: filePath,
          provenance,
        })),
      ).toEqual(
        fallbackMatches.map(({ column, endColumn, line, path: filePath, provenance }) => ({
          column,
          endColumn,
          line,
          path: filePath,
          provenance,
        })),
      )
    }
  })

  it('captures filenames containing newlines via NUL-delimited ripgrep paths and excludes lone CR files', async () => {
    const root = await fixtureRoot()
    const newlineBytes = Buffer.from('needle\n', 'utf8')
    const loneCrBytes = Buffer.from('prefix\rneedle', 'utf8')
    const crlfBytes = Buffer.from('prefix\r\nneedle\r\n', 'utf8')
    const newlineName = 'newline\nname.txt'
    await writeFile(path.join(root, newlineName), newlineBytes)
    await writeFile(path.join(root, 'lone-cr.txt'), loneCrBytes)
    await writeFile(path.join(root, 'crlf.txt'), crlfBytes)

    // Both prefilter (`--files-with-matches --null`) and `--files --null` modes must find newline filenames
    // and treat lone-CR files as ineligible, matching fallback.
    for (const options of [
      { matchMode: 'literal' as const, query: 'needle' },
      { matchMode: 'regex' as const, query: '[]|needle' },
    ]) {
      const rgEvents = await captureSearch(root, options)
      expect(rgEvents.filter((event) => event.type === 'warning')).toEqual([])
      const rgMatches = contentMatches(rgEvents).toSorted((l, r) => l.path.localeCompare(r.path))
      expect(rgMatches).toEqual([
        expect.objectContaining({
          column: 1,
          endColumn: 7,
          line: 2,
          path: 'crlf.txt',
          provenance: { kind: 'disk', version: textFileVersion(crlfBytes) },
        }),
        expect.objectContaining({
          column: 1,
          endColumn: 7,
          line: 1,
          path: newlineName,
          provenance: { kind: 'disk', version: textFileVersion(newlineBytes) },
        }),
      ])

      const fallbackContext = await createFindContext(createWorkspacePaths(root), {
        capture: true,
        includeContent: true,
        includeNames: false,
        limit: 20,
        matchMode: options.matchMode,
        maxContentBytes: 1_000_000,
        path: '',
        query: options.query,
      })
      const fallbackMatches = (await Array.fromAsync(searchWithFallback(fallbackContext))).toSorted(
        (l, r) => l.path.localeCompare(r.path),
      )
      expect(fallbackMatches.map((m) => m.path)).toEqual(['crlf.txt', newlineName])
    }
  })

  it('bounds total collected spans across concurrent capture workers by the shared result budget', async () => {
    const root = await fixtureRoot()
    const fileNames = Array.from({ length: 12 }, (_, index) => `file-${index}.txt`)
    const body = `${'needle '.repeat(20)}\n`
    await Promise.all(fileNames.map((name) => writeFile(path.join(root, name), body)))

    const paths = createWorkspacePaths(root)
    const limit = 5
    const context = await createFindContext(paths, {
      capture: true,
      includeContent: true,
      includeNames: false,
      limit,
      matchMode: 'literal',
      maxContentBytes: 1_000_000,
      path: '',
      query: 'needle',
    })

    let totalCollectedSpans = 0
    const originalLineMatches = context.matcher.lineMatches
    context.matcher = {
      ...context.matcher,
      lineMatches(line, maxMatches) {
        const matches = originalLineMatches(line, maxMatches)
        totalCollectedSpans += matches.length
        return matches
      },
    }

    const yielded = await Array.fromAsync(
      captureCandidateFiles({
        candidates: async function* () {
          for (const name of fileNames) yield name
        },
        context,
        paths,
      }),
    )

    expect(yielded).toHaveLength(limit + 1)
    expect(totalCollectedSpans).toBeLessThanOrEqual(limit + 1)
  })

  it('captures intact siblings after a vanished candidate refunds its reserved budget', async () => {
    for (const delaySibling of [false, true]) {
      const root = await fixtureRoot()
      const vanishingPath = path.join(root, 'vanishing.txt')
      const intactBytes = Buffer.from('needle\n', 'utf8')
      await writeFile(vanishingPath, 'needle needle\n')
      await writeFile(path.join(root, 'intact.txt'), intactBytes)

      const paths = createWorkspacePaths(root)
      const context = await createFindContext(paths, {
        capture: true,
        includeContent: true,
        includeNames: false,
        limit: 1,
        matchMode: 'literal',
        maxContentBytes: 1_000_000,
        path: '',
        query: 'needle',
      })

      let deletedVanishing = false
      const originalLineMatches = context.matcher.lineMatches
      context.matcher = {
        ...context.matcher,
        lineMatches(line, maxMatches) {
          const matches = originalLineMatches(line, maxMatches)
          if (!deletedVanishing && line === 'needle needle') {
            deletedVanishing = true
            // Remove after bytes are read and spans are collected, before `captureEntryKind` stats it.
            rmSync(vanishingPath)
          }
          return matches
        },
      }

      const yielded = await Array.fromAsync(
        captureCandidateFiles({
          candidates: async function* () {
            yield 'vanishing.txt'
            if (delaySibling) await new Promise((resolve) => setTimeout(resolve, 10))
            yield 'intact.txt'
          },
          context,
          paths,
        }),
      )

      expect(deletedVanishing).toBe(true)
      expect(yielded).toEqual([
        expect.objectContaining({
          column: 1,
          endColumn: 7,
          line: 1,
          path: 'intact.txt',
          provenance: { kind: 'disk', version: textFileVersion(intactBytes) },
        }),
      ])
    }
  })

  it('keeps woken sibling workers waiting when another woken worker re-reserves and refunds', async () => {
    const root = await fixtureRoot()
    const vanishingBytes = Buffer.from('needle needle needle vanishing\n', 'utf8')
    const intactBytes = Buffer.from('needle needle\n', 'utf8')
    await Promise.all([
      writeFile(path.join(root, 'vanishing.txt'), vanishingBytes),
      writeFile(path.join(root, 'intact.txt'), intactBytes),
    ])

    const paths = createWorkspacePaths(root)
    const context = await createFindContext(paths, {
      capture: true,
      includeContent: true,
      includeNames: false,
      limit: 2,
      matchMode: 'literal',
      maxContentBytes: 1_000_000,
      path: '',
      query: 'needle',
    })
    const vanishingReserved = Promise.withResolvers<void>()
    const vanishingStatGate = Promise.withResolvers<null>()
    const firstWaiterRegistered = Promise.withResolvers<void>()
    const bothSiblingsWaiting = Promise.withResolvers<void>()
    const intactRequeued = Promise.withResolvers<void>()
    context.statCache.set('vanishing.txt', vanishingStatGate.promise)

    let sawBothSiblings = false
    let intactWaitedAfterVanishingReserve = false
    const waiters = new Set<() => void>()
    const addWaiter = waiters.add.bind(waiters)
    waiters.add = (wake) => {
      const result = addWaiter(wake)
      if (!sawBothSiblings && waiters.size === 1) {
        firstWaiterRegistered.resolve()
      } else if (!sawBothSiblings && waiters.size === 2) {
        sawBothSiblings = true
        bothSiblingsWaiting.resolve()
      } else if (sawBothSiblings && waiters.size === 1) {
        intactWaitedAfterVanishingReserve = true
        intactRequeued.resolve()
      }
      return result
    }
    const budget: CaptureBudget = {
      committedFiles: 0,
      committedMatches: 0,
      maxFiles: 100,
      maxMatches: 2,
      pendingReservations: 0,
      remainingFiles: 100,
      remainingMatches: 2,
      waiters,
    }

    let vanishingReservedRan = false
    const originalLineMatches = context.matcher.lineMatches
    context.matcher = {
      ...context.matcher,
      lineMatches(line, maxMatches) {
        const matches = originalLineMatches(line, maxMatches)
        if (line === 'needle needle needle vanishing') {
          vanishingReservedRan = true
          vanishingReserved.resolve()
        }
        return matches
      },
    }

    // Let vanishing.txt pass the pre-read check, then hold the budget so it parks as waiter #1
    // at the post-read reservation wait.
    const vanishingPromise = captureFileMatches({
      budget,
      context,
      maxMatches: 2,
      paths,
      relativePath: 'vanishing.txt',
    })
    await Promise.resolve()
    budget.remainingMatches = 0
    budget.pendingReservations = 1
    await firstWaiterRegistered.promise

    // Now let intact.txt pass the pre-read check too, then hold the budget so it parks as
    // waiter #2 strictly behind vanishing.txt at the post-read reservation wait.
    budget.remainingMatches = 2
    budget.pendingReservations = 0
    const intactPromise = captureFileMatches({
      budget,
      context,
      maxMatches: 2,
      paths,
      relativePath: 'intact.txt',
    })
    await Promise.resolve()
    budget.remainingMatches = 0
    budget.pendingReservations = 1
    await bothSiblingsWaiting.promise

    // Simulate the earlier holder refunding all 2 matches and waking both post-read waiters.
    budget.remainingMatches = 2
    budget.pendingReservations = 0
    const queuedWakes = Array.from(waiters)
    waiters.clear()
    for (const wake of queuedWakes) wake()

    await Promise.race([vanishingReserved.promise, intactPromise])
    await Promise.race([intactRequeued.promise, intactPromise])
    vanishingStatGate.resolve(null)

    const [vanishingMatches, intactMatches] = await Promise.all([vanishingPromise, intactPromise])
    expect(vanishingMatches).toEqual([])
    expect(vanishingReservedRan).toBe(true)
    expect(intactWaitedAfterVanishingReserve).toBe(true)
    expect(intactMatches).toEqual([
      expect.objectContaining({
        column: 1,
        endColumn: 7,
        line: 1,
        path: 'intact.txt',
        provenance: { kind: 'disk', version: textFileVersion(intactBytes) },
      }),
      expect.objectContaining({
        column: 8,
        endColumn: 14,
        line: 1,
        path: 'intact.txt',
        provenance: { kind: 'disk', version: textFileVersion(intactBytes) },
      }),
    ])
  })

  it.skipIf(!rgExecutable)(
    'falls back to rg --files when a long ripgrep regex parse error header falls before the stderr tail',
    async () => {
      const root = await fixtureRoot()
      const fileBytes = Buffer.from('foo\n')
      await writeFile(path.join(root, 'foo.txt'), fileBytes)
      const deeplyNested = `foo|${'('.repeat(260)}x${')'.repeat(260)}`

      const events = await captureSearch(root, { matchMode: 'regex', query: deeplyNested })
      expect(events.filter((event) => event.type === 'warning')).toEqual([])
      expect(contentMatches(events)).toEqual([
        expect.objectContaining({
          column: 1,
          endColumn: 4,
          line: 1,
          path: 'foo.txt',
          provenance: { kind: 'disk', version: textFileVersion(fileBytes) },
        }),
      ])
    },
  )
})

async function fixtureRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-search-rg-content-'))
  roots.push(root)
  return root
}

function rgMatchEvent(root: string, filename: string) {
  if (!rgExecutable) return null

  const result = spawnSync(
    rgExecutable,
    ['--json', '--no-config', '--fixed-strings', 'needle', filename],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 5_000,
    },
  )
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(0)
  return result.stdout
    .split('\n')
    .map(parseRgMatchLine)
    .find((event) => event !== null)
}

function search(root: string, query = 'needle') {
  const provider = new DiskWorkspaceSearchProvider(createWorkspacePaths(root))
  return Array.fromAsync(
    provider.search({
      includeContent: true,
      includeNames: false,
      limit: 20,
      maxContentBytes: 1_000_000,
      path: '',
      query,
    }),
  )
}

function captureSearch(
  root: string,
  options: {
    caseSensitive?: boolean
    matchMode?: 'literal' | 'regex'
    query: string
    wholeWord?: boolean
  },
) {
  const provider = new DiskWorkspaceSearchProvider(createWorkspacePaths(root))
  return Array.fromAsync(
    provider.search({
      capture: true,
      caseSensitive: options.caseSensitive,
      includeContent: true,
      includeNames: false,
      limit: 20,
      matchMode: options.matchMode ?? 'literal',
      maxContentBytes: 1_000_000,
      path: '',
      query: options.query,
      wholeWord: options.wholeWord,
    }),
  )
}

function contentMatches(events: readonly SearchStreamEvent[]) {
  return events.flatMap((event) => (event.type === 'match' ? [event.match] : []))
}

function expectCompleteRgSearch(
  events: readonly SearchStreamEvent[],
  count: number,
  fileCount: number,
) {
  expect(events.filter((event) => event.type === 'warning')).toEqual([])
  expect(events.at(-1)).toMatchObject({
    type: 'done',
    count,
    fileCount,
    truncated: false,
    measurement: { providerSources: ['rg'] },
  })
}
