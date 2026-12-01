import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  flushObservability,
  initializeObservabilityRuntime,
  logFileRevision,
  recordObservabilityInfo,
  resetObservabilityForTests,
} from '@workspace/observability'

import { captureLogFiles, coversLogPosition, readLogFile } from '../log-files'
import type { LogHistoryResult } from '@workspace/contracts'
import { LogReaderService, normalizeLogEvent } from '../log-reader'

const roots: string[] = []

afterEach(async () => {
  await resetObservabilityForTests()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('log file positions', () => {
  it('captures complete lines and resumes at byte offsets through a split UTF-8 record', async () => {
    const dir = await fixtureLogDir()
    const file = path.join(dir, '2026-05-25.jsonl')
    const first = JSON.stringify({ value: 'é' }) + '\n'
    const second = JSON.stringify({ value: 'x'.repeat(64 * 1024) + '😀' }) + '\n'
    const encoded = Buffer.from(second)
    await writeFile(file, Buffer.concat([Buffer.from(first), encoded.subarray(0, -5)]))
    const [before] = await captureLogFiles(dir, {})
    expect(before.end).toBe(Buffer.byteLength(first))
    expect(await Array.fromAsync(readLogFile(dir, before, 0))).toEqual([
      {
        generation: before.generation,
        start: 0,
        end: Buffer.byteLength(first),
        text: first.trimEnd(),
      },
    ])

    await appendFile(file, encoded.subarray(-5))
    const [after] = await captureLogFiles(dir, {}, { previous: [before] })
    expect(coversLogPosition(after, before)).toBe(true)
    expect(await Array.fromAsync(readLogFile(dir, after, before.end))).toEqual([
      {
        generation: before.generation,
        start: before.end,
        end: before.end + encoded.length,
        text: second.trimEnd(),
      },
    ])
  })

  it('detects replacement at the same pathname and retains the identity of a rotated file', async () => {
    const dir = await fixtureLogDir()
    const file = path.join(dir, '2026-05-25.jsonl')
    await writeFile(file, '{"value":1}\n')
    const [initial] = await captureLogFiles(dir, {})
    await rename(file, path.join(dir, '2026-05-25.1.jsonl'))
    await writeFile(file, '{"value":2}\n')
    const [current, rotated] = await captureLogFiles(dir, {})
    expect(coversLogPosition(current, initial)).toBe(false)
    expect(coversLogPosition(rotated, initial)).toBe(true)
    await expect(Array.fromAsync(readLogFile(dir, initial, 0))).rejects.toMatchObject({
      code: 'logs.FILE_POSITION_CHANGED',
    })

    await truncate(path.join(dir, rotated.name), 0)
    await expect(Array.fromAsync(readLogFile(dir, rotated, 0))).rejects.toMatchObject({
      code: 'logs.FILE_POSITION_CHANGED',
    })
  })

  it('observes cancellation between records', async () => {
    const dir = await fixtureLogDir()
    await writeFile(path.join(dir, '2026-05-25.jsonl'), '{}\n{}\n')
    const [position] = await captureLogFiles(dir, {})
    const stop = new AbortController()
    const records = readLogFile(dir, position, 0, stop.signal)
    expect((await records.next()).done).toBe(false)
    stop.abort()
    await expect(records.next()).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('log history', () => {
  it('freezes tied records for pagination and admits backdated live writes at the file frontier', async () => {
    const dir = await fixtureLogDir()
    const timestamp = '2026-05-25T10:00:00.000Z'
    const initial = { level: 'info', area: 'chat', source: 'be', timestamp, durationMs: 20 }
    const filters = { areas: ['chat'], sources: ['be'] }
    const file = path.join(dir, '2026-05-25.jsonl')
    await writeLogEvents(dir, [
      initial,
      initial,
      { ...initial, area: 'fs', source: 'client', durationMs: 40 },
    ])
    const logs = new LogReaderService({ dir })
    const first = await logs.history({ ...filters, limit: 1 })
    expect(first.kind).toBe('history')
    if (first.kind !== 'history' || !first.nextCursor) throw new TypeError('Expected a second page')
    expect(first.summary).toMatchObject({ total: 2, durationP95Ms: 20 })
    expect(first.facets).toEqual({
      areas: [
        { value: 'chat', count: 2 },
        { value: 'fs', count: 1 },
      ],
      sources: [
        { value: 'be', count: 2 },
        { value: 'client', count: 1 },
      ],
    })

    const appended = { ...initial, timestamp: '2026-05-25T09:00:00.000Z', action: 'append' }
    await appendFile(file, JSON.stringify(appended) + '\n')
    await writeFile(
      path.join(dir, '2026-05-25.1.jsonl'),
      JSON.stringify({ ...initial, action: 'rotate' }) + '\n',
    )
    const second = await logs.history({
      ...filters,
      token: first.token,
      cursor: first.nextCursor,
      limit: 1,
    })
    expect(second.kind).toBe('history')
    if (second.kind !== 'history') throw new TypeError('Expected an intact history view')
    expect(second.summary).toEqual(first.summary)
    expect(second.events[0]?.id).not.toBe(first.events[0]?.id)
    expect(second.nextCursor).toBeNull()

    const stop = new AbortController()
    const stream = logs.live({ ...filters, token: first.token, signal: stop.signal })
    try {
      const items = await Promise.all([stream.next(), stream.next(), stream.next()])
      expect(items[0]?.value).toMatchObject({ kind: 'event', event: { action: 'append' } })
      expect(items[1]?.value).toMatchObject({ kind: 'event', event: { action: 'rotate' } })
      const position = items[2]?.value
      expect(position).toMatchObject({ kind: 'position' })
      if (position?.kind !== 'position') throw new TypeError('Expected a live position')
      await appendFile(file, JSON.stringify({ ...initial, action: 'after-drop' }) + '\n')
      const resumed = logs.live({ ...filters, token: position.token, signal: stop.signal })
      try {
        expect((await resumed.next()).value).toMatchObject({
          kind: 'event',
          event: { action: 'after-drop' },
        })
      } finally {
        await resumed.return(undefined)
      }
    } finally {
      stop.abort()
      await stream.return(undefined)
    }
  })

  it('resets live after a file drain loses a rotation between polls', async () => {
    const dir = await fixtureLogDir()
    let revision = 'owner:0'
    const logs = new LogReaderService({ dir, revision: () => revision })
    await writeLogEvents(dir, [{ timestamp: '2026-05-25T10:00:00.000Z', level: 'info' }])
    const page = await logs.history()
    if (page.kind !== 'history') throw new TypeError('Expected the log baseline')
    revision = 'owner:1'
    const stream = logs.live({ token: page.token })
    try {
      expect((await stream.next()).value).toEqual({ kind: 'reset', reason: 'history-changed' })
    } finally {
      await stream.return(undefined)
    }
    await expect(logs.history({ token: page.token })).resolves.toEqual({
      kind: 'reset',
      reason: 'history-changed',
    })
  })

  it('checkpoints large live batches and resumes cleanly across a mid-batch disconnect and rotation', async () => {
    const dir = await fixtureLogDir()
    const baseMs = Date.parse('2026-05-25T10:00:00.000Z')
    const file = logFilePath(dir)
    await writeLogEvents(dir, [
      {
        action: 'seed',
        area: 'chat',
        level: 'info',
        source: 'be',
        timestamp: new Date(baseMs).toISOString(),
      },
    ])
    const logs = new LogReaderService({ dir })
    const initial = requireHistory(await logs.history({ areas: ['chat'] }))

    // Rotate the initial file and burst 140 events across the new file so multiple live checkpoints emit.
    await rename(file, path.join(dir, '2026-05-25.1.jsonl'))
    const burst = Array.from({ length: 140 }, (_, index) => ({
      action: `burst.${index}`,
      area: 'chat',
      level: 'info',
      source: 'be',
      timestamp: new Date(baseMs + (index + 1) * 100).toISOString(),
    }))
    await writeFile(file, burst.map((event) => JSON.stringify(event) + '\n').join(''))

    const firstStop = new AbortController()
    const firstStream = logs.live({
      areas: ['chat'],
      pollIntervalMs: 25,
      signal: firstStop.signal,
      token: initial.token,
    })
    const firstPass = await readLiveUntilDrop(firstStream, firstStop, 75)

    expect(firstPass.checkpointToken).toBeTruthy()
    expect(firstPass.received.slice(0, 64)).toEqual(burst.slice(0, 64).map((event) => event.action))

    // Keep only the committed prefix (first 64) as a real client does, then resume from checkpointToken.
    const committed = firstPass.received.slice(0, 64)
    const resumeStop = new AbortController()
    const resumed = logs.live({
      areas: ['chat'],
      pollIntervalMs: 25,
      signal: resumeStop.signal,
      token: firstPass.checkpointToken!,
    })
    await readLiveUntilCount(resumed, resumeStop, committed, burst.length)

    expect(committed).toEqual(burst.map((event) => event.action))
  })

  it('signals history-changed through the real writer maxFiles cap retention', async () => {
    const dir = await fixtureLogDir()
    initializeObservabilityRuntime({
      env: {
        NODE_ENV: 'production',
        OBSERVABILITY_BATCH_SIZE: '1',
        OBSERVABILITY_CONSOLE: 'false',
        OBSERVABILITY_DIR: dir,
        OBSERVABILITY_ENABLED: 'true',
        OBSERVABILITY_MAX_FILES: '2',
        OBSERVABILITY_MAX_SIZE_BYTES: '1',
      },
      source: 'be',
    })
    recordObservabilityInfo('writer.first')
    await flushObservability()

    const logs = new LogReaderService({ dir })
    const initialRevision = logFileRevision(dir)
    const baseline = requireHistory(await logs.history())
    expect(baseline.events.some((event) => event.action === 'writer.first')).toBe(true)

    for (let index = 0; index < 3; index += 1) {
      recordObservabilityInfo(`writer.rotate.${index}`)
      await flushObservability()
    }

    expect((await readdir(dir)).filter((name) => name.endsWith('.jsonl'))).toHaveLength(2)
    expect(logFileRevision(dir)).not.toBe(initialRevision)
    await expect(logs.history({ token: baseline.token })).resolves.toEqual({
      kind: 'reset',
      reason: 'history-changed',
    })
    const stream = logs.live({ token: baseline.token })
    try {
      expect((await stream.next()).value).toEqual({ kind: 'reset', reason: 'history-changed' })
    } finally {
      await stream.return(undefined)
    }
  })

  it('resets on truncation, deleted files, and mismatched filter scopes, and checks filters on detail reads', async () => {
    const dir = await fixtureLogDir()
    await writeLogEvents(dir, [
      {
        action: 'detail.visible',
        area: 'chat',
        level: 'info',
        source: 'be',
        timestamp: '2026-05-25T10:00:00.000Z',
      },
    ])
    const logs = new LogReaderService({ dir })
    const baseline = requireHistory(await logs.history({ areas: ['chat'] }))
    const id = baseline.events[0]!.id

    await expect(logs.history({ token: baseline.token, areas: ['fs'] })).resolves.toEqual({
      kind: 'reset',
      reason: 'expired',
    })
    const mismatchedLive = logs.live({ token: baseline.token, areas: ['fs'] })
    try {
      expect((await mismatchedLive.next()).value).toEqual({ kind: 'reset', reason: 'expired' })
    } finally {
      await mismatchedLive.return(undefined)
    }

    // Fresh reader proves uncached physical lookup and filter enforcement.
    const coldReader = new LogReaderService({ dir })
    expect((await coldReader.event(id, { areas: ['chat'] }))?.event.action).toBe('detail.visible')
    expect(await coldReader.event(id, { areas: ['fs'] })).toBeNull()

    await truncate(logFilePath(dir), 0)
    await expect(logs.history({ token: baseline.token, areas: ['chat'] })).resolves.toEqual({
      kind: 'reset',
      reason: 'history-changed',
    })
  })

  it('isolates live resume tokens per stream under token pressure while expiring evicted tokens', async () => {
    const dir = await fixtureLogDir()
    const baseMs = Date.parse('2026-05-25T10:00:00.000Z')
    const file = logFilePath(dir)
    await writeLogEvents(dir, [
      {
        action: 'seed',
        area: 'quiet',
        level: 'info',
        source: 'be',
        timestamp: new Date(baseMs).toISOString(),
      },
    ])
    const logs = new LogReaderService({ dir })
    const quietView = requireHistory(await logs.history({ areas: ['quiet'] }))
    const busyView = requireHistory(await logs.history({ areas: ['busy'] }))

    // Advance the quiet stream by one position token.
    await appendFile(
      file,
      JSON.stringify({
        action: 'quiet.first',
        area: 'quiet',
        level: 'info',
        source: 'be',
        timestamp: new Date(baseMs + 100).toISOString(),
      }) + '\n',
    )
    const quietPosition = await nextLivePosition(logs, { areas: ['quiet'], token: quietView.token })

    // Drive the busy stream past its per-stream position cap (8) by emitting 12 checkpoints.
    const busyTokens: string[] = []
    let busyCursor = busyView.token
    for (let batch = 0; batch < 12; batch += 1) {
      await appendFile(
        file,
        JSON.stringify({
          action: `busy.${batch}`,
          area: 'busy',
          level: 'info',
          source: 'be',
          timestamp: new Date(baseMs + 1_000 + batch * 100).toISOString(),
        }) + '\n',
      )
      busyCursor = await nextLivePosition(logs, { areas: ['busy'], token: busyCursor })
      busyTokens.push(busyCursor)
    }

    // Quiet stream's older token must remain valid despite busy stream churn.
    await appendFile(
      file,
      JSON.stringify({
        action: 'quiet.second',
        area: 'quiet',
        level: 'info',
        source: 'be',
        timestamp: new Date(baseMs + 5_000).toISOString(),
      }) + '\n',
    )
    const quietResumed = await nextLiveEventAction(logs, { areas: ['quiet'], token: quietPosition })
    expect(quietResumed).toBe('quiet.second')

    // Busy stream's evicted earliest token must return a typed expired reset.
    const expiredBusy = logs.live({ areas: ['busy'], token: busyTokens[0]! })
    try {
      expect((await expiredBusy.next()).value).toEqual({ kind: 'reset', reason: 'expired' })
    } finally {
      await expiredBusy.return(undefined)
    }
  })

  it('handles out-of-range numeric, missing, and invalid timestamps deterministically across frozen pages', async () => {
    const dir = await fixtureLogDir()
    const validMs = Date.parse('2026-05-25T10:00:00.000Z')
    await writeLogEvents(dir, [
      { action: 'missing-ts', level: 'info' },
      { action: 'invalid-ts', level: 'info', timestamp: 'not-a-timestamp' },
      { action: 'overflow-num', level: 'warn', timestamp: 1e20 },
      { action: 'underflow-num', level: 'error', timestamp: -1e20 },
      { action: 'numeric-ts', level: 'info', timestamp: validMs },
      { action: 'iso-ts', level: 'info', timestamp: '2026-05-25T10:05:00.000Z' },
    ])
    const logs = new LogReaderService({ dir })

    const page1 = requireHistory(await logs.history({ limit: 2 }))
    expect(page1.summary.total).toBe(6)
    expect(page1.summary.timeline).toHaveLength(48)
    expect(page1.events.map((event) => event.action)).toEqual(['iso-ts', 'numeric-ts'])

    // Wait so wall clock advances; malformed records must keep deterministic epoch ordering across pages.
    await new Promise((resolve) => setTimeout(resolve, 15))
    const collected = page1.events.map((event) => event.action)
    let cursor = page1.nextCursor
    while (cursor) {
      const next = requireHistory(await logs.history({ token: page1.token, cursor, limit: 2 }))
      collected.push(...next.events.map((event) => event.action))
      cursor = next.nextCursor
    }
    expect(collected).toEqual([
      'iso-ts',
      'numeric-ts',
      'underflow-num',
      'overflow-num',
      'invalid-ts',
      'missing-ts',
    ])

    // Bounded since/until excludes malformed timestamps while matching valid numeric timestamps.
    const bounded = requireHistory(
      await logs.history({
        since: '2026-05-25T09:59:00.000Z',
        until: '2026-05-25T10:01:00.000Z',
      }),
    )
    expect(bounded.events.map((event) => event.action)).toEqual(['numeric-ts'])
  })

  it('evicts the oldest history view past the bounded view cap', async () => {
    const dir = await fixtureLogDir()
    await writeLogEvents(dir, [
      { action: 'first', level: 'info', timestamp: '2026-05-25T10:00:00.000Z' },
      { action: 'second', level: 'info', timestamp: '2026-05-25T10:01:00.000Z' },
    ])
    const logs = new LogReaderService({ dir })
    const oldest = requireHistory(await logs.history({ limit: 1 }))
    let latest = oldest
    for (let index = 0; index < 64; index += 1) {
      latest = requireHistory(await logs.history({ limit: 1 }))
    }

    await expect(
      logs.history({ token: oldest.token, cursor: oldest.nextCursor!, limit: 1 }),
    ).resolves.toEqual({ kind: 'reset', reason: 'expired' })
    const nextLatest = requireHistory(
      await logs.history({ token: latest.token, cursor: latest.nextCursor!, limit: 1 }),
    )
    expect(nextLatest.events.map((event) => event.action)).toEqual(['first'])
  })

  it('matches exact summary, facets, and 48-bucket timeline with and without since', async () => {
    const dir = await fixtureLogDir()
    const base = Date.parse('2026-05-25T10:00:00.000Z')
    await writeLogEvents(dir, [
      {
        action: 'a',
        area: 'chat',
        source: 'be',
        level: 'info',
        durationMs: 100,
        timestamp: new Date(base).toISOString(),
      },
      {
        action: 'b',
        area: 'chat',
        source: 'be',
        level: 'warn',
        durationMs: 600,
        timestamp: new Date(base + 30_000).toISOString(),
      },
      {
        action: 'c',
        area: 'chat',
        source: 'be',
        level: 'error',
        durationMs: 1_200,
        timestamp: new Date(base + 60_000).toISOString(),
      },
      {
        action: 'd',
        area: 'fs',
        source: 'client',
        level: 'info',
        durationMs: 50,
        timestamp: new Date(base + 15_000).toISOString(),
      },
    ])
    const logs = new LogReaderService({ dir })

    const unbounded = requireHistory(
      await logs.history({ areas: ['chat'], sources: ['be'], slowMs: 500 }),
    )
    expect(unbounded.summary).toMatchObject({
      total: 3,
      errorCount: 1,
      warnCount: 1,
      slowCount: 2,
      durationP95Ms: 1_200,
      firstTimestamp: new Date(base).toISOString(),
      lastTimestamp: new Date(base + 60_000).toISOString(),
    })
    expect(unbounded.summary.timeline).toHaveLength(48)
    expect(unbounded.summary.timeline.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(3)
    expect(unbounded.summary.timeline.reduce((sum, bucket) => sum + bucket.error, 0)).toBe(1)
    expect(unbounded.summary.timeline.reduce((sum, bucket) => sum + bucket.warn, 0)).toBe(1)
    expect(unbounded.summary.timeline.reduce((sum, bucket) => sum + bucket.slow, 0)).toBe(2)
    expect(unbounded.facets).toEqual({
      areas: [
        { value: 'chat', count: 3 },
        { value: 'fs', count: 1 },
      ],
      sources: [
        { value: 'be', count: 3 },
        { value: 'client', count: 1 },
      ],
    })

    const bounded = requireHistory(
      await logs.history({
        areas: ['chat'],
        sources: ['be'],
        since: new Date(base).toISOString(),
        until: new Date(base + 60_000).toISOString(),
        slowMs: 500,
      }),
    )
    expect(bounded.summary.timeline).toHaveLength(48)
    expect(bounded.summary.timeline.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(3)
    expect(bounded.summary.durationP95Ms).toBe(1_200)
    expect(bounded.facets).toEqual(unbounded.facets)
  })
})

describe('log reader', () => {
  it('normalizes wide event fields', () => {
    const event = normalizeLogEvent({
      action: 'fs.read',
      area: 'fs',
      duration: '1.25s',
      environment: 'test',
      level: 'warn',
      path: '/fs/read',
      requestId: 'request-1',
      service: 'platform',
      source: 'be',
      timestamp: '2026-05-25T10:00:00.000Z',
    })
    expect(event.fields).toMatchObject({
      action: 'fs.read',
      area: 'fs',
      durationMs: 1_250,
      level: 'warn',
      requestId: 'request-1',
      source: 'be',
    })
  })

  it('summarizes and pages retained log events with filters', async () => {
    const dir = await fixtureLogDir()
    await writeLogEvents(dir, [
      {
        action: 'fs.read',
        area: 'fs',
        durationMs: 12,
        level: 'info',
        source: 'be',
        timestamp: '2026-05-25T10:00:00.000Z',
      },
      {
        action: 'client.error',
        area: 'client-error-taxonomy',
        error: { code: 'RENDER_FAILED', message: 'Render failed', name: 'Error' },
        level: 'error',
        source: 'fe',
        timestamp: '2026-05-25T10:01:00.000Z',
      },
      {
        action: 'git.status',
        area: 'git',
        duration: '750ms',
        level: 'warn',
        source: 'be',
        timestamp: '2026-05-25T10:02:00.000Z',
      },
    ])
    const logs = new LogReaderService({ dir })

    const page = requireHistory(
      await logs.history({
        search: 'git',
        levels: ['warn'],
        since: '2026-05-25T09:59:00.000Z',
        slowMs: 500,
        limit: 1,
      }),
    )

    expect(page.summary).toMatchObject({
      errorCount: 0,
      slowCount: 1,
      total: 1,
      warnCount: 1,
    })
    expect(page.summary.areas).toContainEqual({ count: 1, value: 'git' })
    expect(page.events).toHaveLength(1)
    expect(page.events[0]).toMatchObject({ action: 'git.status', level: 'warn' })
    expect(page.detailsById[page.events[0].id]?.rawJson).toMatchObject({ area: 'git' })
    expect(page.nextCursor).toBe(null)
  })

  it('returns raw JSON details by stable id', async () => {
    const dir = await fixtureLogDir()
    await writeLogEvents(dir, [
      {
        action: 'orchestration.session_stream.error',
        area: 'orchestration',
        level: 'warn',
        sessionId: '00000000-0000-4000-8000-000000000001',
        timestamp: '2026-05-25T10:03:00.000Z',
      },
    ])
    const logs = new LogReaderService({ dir })
    const page = requireHistory(await logs.history())
    const detail = await logs.event(page.events[0].id)

    expect(detail?.event.sessionId).toBe('00000000-0000-4000-8000-000000000001')
    expect(detail?.rawJson).toMatchObject({
      action: 'orchestration.session_stream.error',
      sessionId: '00000000-0000-4000-8000-000000000001',
    })
  })

  it('serves raw details from recently read history without another filesystem hit', async () => {
    const dir = await fixtureLogDir()
    await writeLogEvents(dir, [
      {
        action: 'cached.detail',
        area: 'logs',
        level: 'info',
        source: 'be',
        timestamp: '2026-05-25T10:03:00.000Z',
      },
    ])
    const logs = new LogReaderService({ dir })
    const page = requireHistory(await logs.history())

    await rm(logFilePath(dir))

    const detail = await logs.event(page.events[0].id)

    expect(detail?.rawJson).toMatchObject({
      action: 'cached.detail',
      area: 'logs',
    })
    // Filtered-out cached details must short-circuit without falling back to disk.
    expect(await logs.event(page.events[0].id, { areas: ['other'] })).toBeNull()
  })

  it('skips malformed retained JSONL lines', async () => {
    const dir = await fixtureLogDir()
    await writeFile(
      logFilePath(dir),
      [
        JSON.stringify({
          action: 'valid.first',
          level: 'info',
          timestamp: '2026-05-25T10:04:00.000Z',
        }),
        'not json',
        JSON.stringify({
          action: 'valid.second',
          level: 'warn',
          timestamp: '2026-05-25T10:05:00.000Z',
        }),
      ].join('\n'),
    )
    const logs = new LogReaderService({ dir })

    const partial = requireHistory(await logs.history())
    expect(partial.events.map((event) => event.action)).toEqual(['valid.first'])
    await appendFile(logFilePath(dir), '\n')
    const result = requireHistory(await logs.history())

    expect(result.summary.total).toBe(2)
    expect(result.events.map((event) => event.action)).toEqual(['valid.second', 'valid.first'])
  })
})

async function nextLivePosition(
  logs: LogReaderService,
  input: { areas?: string[]; token: string },
) {
  const stop = new AbortController()
  const stream = logs.live({ ...input, pollIntervalMs: 10, signal: stop.signal })
  try {
    for await (const item of stream) {
      if (item.kind === 'position') return item.token
    }
    throw new TypeError('Expected a live position token')
  } finally {
    stop.abort()
    await stream.return(undefined)
  }
}

async function nextLiveEventAction(
  logs: LogReaderService,
  input: { areas?: string[]; token: string },
) {
  const stop = new AbortController()
  const stream = logs.live({ ...input, pollIntervalMs: 10, signal: stop.signal })
  try {
    for await (const item of stream) {
      if (item.kind === 'event') return item.event.action
    }
    throw new TypeError('Expected a live event')
  } finally {
    stop.abort()
    await stream.return(undefined)
  }
}

function requireHistory(result: LogHistoryResult) {
  if (result.kind === 'reset') throw new TypeError('Expected a log history page')
  return result
}

async function readLiveUntilDrop(
  stream: AsyncGenerator<{ kind: string; event?: { action: string | null }; token?: string }>,
  stop: AbortController,
  dropAfter: number,
) {
  const received: string[] = []
  let checkpointToken: string | null = null
  try {
    for await (const item of stream) {
      if (item.kind === 'position') checkpointToken ??= item.token ?? null
      if (item.kind !== 'event') continue
      received.push(item.event?.action ?? '')
      if (checkpointToken && received.length === dropAfter) break
    }
  } finally {
    stop.abort()
    await stream.return(undefined)
  }
  return { checkpointToken, received }
}

async function readLiveUntilCount(
  stream: AsyncGenerator<{ kind: string; event?: { action: string | null } }>,
  stop: AbortController,
  actions: string[],
  expectedCount: number,
) {
  try {
    for await (const item of stream) {
      if (item.kind === 'event') actions.push(item.event?.action ?? '')
      if (item.kind === 'position' && actions.length === expectedCount) break
    }
  } finally {
    stop.abort()
    await stream.return(undefined)
  }
}

async function fixtureLogDir() {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-log-reader-'))
  const dir = path.join(root, 'logs')
  roots.push(root)
  await mkdir(dir, { recursive: true })

  return dir
}

async function writeLogEvents(dir: string, events: readonly Record<string, unknown>[]) {
  await writeFile(logFilePath(dir), events.map((event) => JSON.stringify(event) + '\n').join(''))
}

function logFilePath(dir: string) {
  return path.join(dir, '2026-05-25.jsonl')
}
