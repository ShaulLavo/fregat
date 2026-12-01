import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Elysia } from 'elysia'
import { logHistoryResultSchema } from '@workspace/contracts'
import * as v from 'valibot'

import { LogReaderService } from '../log-reader'
import { observabilityRoutes } from '../routes'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('observability dashboard routes', () => {
  it('reads retained summary, paged history, and raw detail from the filesystem drain', async () => {
    const dir = await fixtureLogDir()
    await writeLogEvents(dir, [
      {
        action: 'fs.read',
        area: 'fs',
        level: 'info',
        source: 'be',
        timestamp: '2026-05-25T10:00:00.000Z',
      },
      {
        action: 'git.status',
        area: 'git',
        durationMs: 900,
        level: 'warn',
        source: 'be',
        timestamp: '2026-05-25T10:01:00.000Z',
      },
    ])
    const app = new Elysia().use(observabilityRoutes({ logs: new LogReaderService({ dir }) }))

    const response = await app.handle(
      request('/_log/dashboard/history?areas=git&sources=be&limit=1&slowMs=500'),
    )
    expect(response.status).toBe(200)
    const page = v.parse(logHistoryResultSchema, await response.json())
    if (page.kind !== 'history') throw new TypeError('Expected dashboard history')
    const detail = await app.handle(
      request(`/_log/dashboard/event?id=${encodeURIComponent(page.events[0].id)}`),
    )

    expect(page.summary).toMatchObject({ slowCount: 1, total: 1, warnCount: 1 })
    expect(page.facets.areas).toEqual([
      { count: 1, value: 'fs' },
      { count: 1, value: 'git' },
    ])
    expect(page.detailsById[page.events[0].id]?.rawJson).toMatchObject({ area: 'git' })
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
      event: { action: 'git.status', level: 'warn' },
      rawJson: { area: 'git' },
    })
  })

  it('streams SSE event, position, and reset frames over /_log/dashboard/live', async () => {
    const dir = await fixtureLogDir()
    let revision = 'owner:0'
    await writeLogEvents(dir, [
      {
        action: 'initial',
        area: 'chat',
        level: 'info',
        source: 'be',
        timestamp: '2026-05-25T10:00:00.000Z',
      },
    ])
    const app = new Elysia().use(
      observabilityRoutes({ logs: new LogReaderService({ dir, revision: () => revision }) }),
    )

    const initialResponse = await app.handle(
      request('/_log/dashboard/history?areas=chat&sources=be'),
    )
    const initial = v.parse(logHistoryResultSchema, await initialResponse.json())
    if (initial.kind !== 'history') throw new TypeError('Expected initial history')

    await appendFile(
      path.join(dir, '2026-05-25.jsonl'),
      JSON.stringify({
        action: 'appended',
        area: 'chat',
        level: 'warn',
        source: 'be',
        timestamp: '2026-05-25T10:01:00.000Z',
      }) + '\n',
    )

    const stop = new AbortController()
    const liveResponse = await app.handle(
      new Request(
        `http://local/_log/dashboard/live?areas=chat&sources=be&pollIntervalMs=20&token=${encodeURIComponent(initial.token)}`,
        { signal: stop.signal },
      ),
    )
    expect(liveResponse.status).toBe(200)
    const reader = liveResponse.body?.getReader()
    if (!reader) throw new TypeError('Expected SSE body')
    const decoder = new TextDecoder()
    let chunks = ''
    try {
      while (!chunks.includes('event: position')) {
        const next = await reader.read()
        if (next.done) break
        chunks += decoder.decode(next.value, { stream: true })
      }
      revision = 'owner:1'
      while (!chunks.includes('event: reset')) {
        const next = await reader.read()
        if (next.done) break
        chunks += decoder.decode(next.value, { stream: true })
      }
    } finally {
      stop.abort()
      await reader.cancel()
    }

    expect(chunks).toContain('event: event')
    expect(chunks).toContain('"action":"appended"')
    expect(chunks).toContain('event: position')
    expect(chunks).toContain('event: reset')
    expect(chunks).toContain('"reason":"history-changed"')
  })
})

async function fixtureLogDir() {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-log-routes-'))
  const dir = path.join(root, 'logs')
  roots.push(root)
  await mkdir(dir, { recursive: true })

  return dir
}

async function writeLogEvents(dir: string, events: readonly Record<string, unknown>[]) {
  await writeFile(
    path.join(dir, '2026-05-25.jsonl'),
    events.map((event) => JSON.stringify(event) + '\n').join(''),
  )
}

function request(pathname: string) {
  return new Request(`http://local${pathname}`)
}
