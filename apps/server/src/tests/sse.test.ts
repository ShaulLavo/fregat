import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { closeTestApps, createTestServer } from '../../test/server'
import { DEFAULT_ASYNC_QUEUE_CAPACITY } from '../async-queue'
import { MachineEvents } from '../machines/events'
import { testSettingsOptions } from '../settings/testing'
import { SSE_HEARTBEAT_EVENT, sseResponse, toSse } from '../sse'

const ORIGIN = 'http://localhost:5173'
const decoder = new TextDecoder()
const tempRoots: string[] = []

function decodeChunk(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return decoder.decode(value)
  return ''
}

afterEach(async () => {
  await closeTestApps()
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

describe('sse helpers', () => {
  it('emits heartbeat events while waiting for source events', async () => {
    const blocked = createBlockedEvents()
    const stream = toSse(blocked.events, {
      event: () => 'message',
      heartbeatMs: 1,
    })

    const next = stream.next()
    await blocked.started
    const heartbeat = await next

    expect(heartbeat.value).toMatchObject({
      data: null,
      event: SSE_HEARTBEAT_EVENT,
    })
    blocked.release()
    await Promise.resolve()

    const source = await stream.next()

    expect(source.value).toMatchObject({
      data: { value: 1 },
      event: 'message',
    })
    expect(await stream.next()).toMatchObject({ done: true })
  })

  it('emits source events before heartbeat when data is ready', async () => {
    const stream = toSse(singleEvent(), {
      event: () => 'message',
      heartbeatMs: 1000,
    })

    const next = await stream.next()

    expect(next.value).toMatchObject({
      data: { value: 1 },
      event: 'message',
    })
    await stream.return(undefined)
  })

  it('emits heartbeats without pulls and tears down a stalled writer so listeners are released', async () => {
    const events = new MachineEvents()
    let cleanedUp = false
    let notifyCleanup: () => void = () => undefined
    const cleaned = new Promise<void>((resolve) => {
      notifyCleanup = resolve
    })

    async function* subscribedSource(signal: AbortSignal) {
      try {
        yield* events.subscribe('stalled-idle', [], signal)
      } finally {
        cleanedUp = true
        notifyCleanup()
      }
    }

    const response = sseResponse(
      (signal) => toSse(subscribedSource(signal), { event: () => 'machine' }),
      undefined,
      { heartbeatMs: 20, maxStalledHeartbeats: 1 },
    )

    // Never call reader.read() while waiting: heartbeat must fire independently and detect the stall.
    await cleaned
    expect(cleanedUp).toBe(true)
    expect(events.hasClient('stalled-idle')).toBe(false)

    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(decoder.decode(first.value)).toContain(`event: ${SSE_HEARTBEAT_EVENT}`)
    expect((await reader.read()).done).toBe(true)
  })

  it('keeps an active reader connected across multiple heartbeat intervals', async () => {
    const events = new MachineEvents()
    const controller = new AbortController()
    const response = sseResponse(
      (signal) => toSse(events.subscribe('active-reader', [], signal), { event: () => 'machine' }),
      controller.signal,
      { heartbeatMs: 15, maxStalledHeartbeats: 1 },
    )
    const reader = response.body!.getReader()

    for (let count = 0; count < 3; count += 1) {
      const chunk = await reader.read()
      expect(chunk.done).toBe(false)
      expect(decoder.decode(chunk.value)).toContain(`event: ${SSE_HEARTBEAT_EVENT}`)
    }

    expect(events.hasClient('active-reader')).toBe(true)
    controller.abort()
    expect((await reader.read()).done).toBe(true)
    expect(events.hasClient('active-reader')).toBe(false)
  })

  it('releases a stalled subscriber listener when queued events overflow the queue bound', async () => {
    const events = new MachineEvents()
    const controller = new AbortController()
    const response = sseResponse(
      (signal) =>
        toSse(
          events.subscribe(
            'stalled-client',
            [{ kind: 'state', state: { name: 'm', phase: 'idle' } }],
            signal,
          ),
          {
            event: () => 'machine',
          },
        ),
      controller.signal,
    )
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(events.hasClient('stalled-client')).toBe(true)

    for (let i = 0; i <= DEFAULT_ASYNC_QUEUE_CAPACITY + 5; i += 1) {
      events.publish({ kind: 'state', state: { name: 'm', phase: 'idle' } })
    }

    expect(events.hasClient('stalled-client')).toBe(false)
    // Drain the one in-flight frame pulled before overflow; the stream ends cleanly for client resync.
    let done = false
    for (let i = 0; i < 4; i += 1) {
      const next = await reader.read()
      if (next.done) {
        done = true
        break
      }
    }
    expect(done).toBe(true)
    controller.abort()
  })

  it('ends a stalled /fs/events SSE stream on burst overflow, releases hub listeners, and resyncs on reconnect', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-sse-watch-'))
    tempRoots.push(root)
    const server = createTestServer({
      auth: { allowedOrigins: [ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })

    const firstStream = await server.app.handle(
      new Request('http://local/fs/events?path=.', {
        headers: { origin: ORIGIN },
      }),
    )
    expect(firstStream.status).toBe(200)
    const reader = firstStream.body!.getReader()
    const readyChunk = await reader.read()
    expect(readyChunk.done).toBe(false)
    expect(decodeChunk(readyChunk.value)).toContain('event: ready')
    const activeBeforeBurst = server.services.fs.changes.subscriberCount
    expect(activeBeforeBurst).toBeGreaterThanOrEqual(1)

    for (let i = 0; i <= DEFAULT_ASYNC_QUEUE_CAPACITY + 5; i += 1) {
      server.services.fs.changes.emit({ type: 'changed', path: `file-${i}.txt` })
      if (i % 500 === 0) await Bun.sleep(0)
    }

    expect(server.services.fs.changes.subscriberCount).toBe(activeBeforeBurst - 1)

    let closed = false
    for (let i = 0; i < 4; i += 1) {
      const next = await reader.read()
      if (next.done) {
        closed = true
        break
      }
    }
    expect(closed).toBe(true)
    expect(server.services.fs.changes.subscriberCount).toBe(activeBeforeBurst - 1)

    // Reconnecting opens a fresh stream and delivers a fresh `ready` resync frame.
    const reconnect = await server.app.handle(
      new Request('http://local/fs/events?path=.', {
        headers: { origin: ORIGIN },
      }),
    )
    expect(reconnect.status).toBe(200)
    const reconnectReader = reconnect.body!.getReader()
    const resyncChunk = await reconnectReader.read()
    expect(resyncChunk.done).toBe(false)
    expect(decodeChunk(resyncChunk.value)).toContain('event: ready')
    await reconnectReader.cancel()
  })

  it('releases a /settings/events subscriber listener immediately when cancelled', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-sse-settings-'))
    tempRoots.push(root)
    const server = createTestServer({
      auth: { allowedOrigins: [ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })

    const stream = await server.app.handle(
      new Request('http://local/settings/events', {
        headers: { origin: ORIGIN },
      }),
    )
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    expect(server.services.settings.subscriberCount).toBe(1)

    await reader.cancel()
    await Bun.sleep(10)
    expect(server.services.settings.subscriberCount).toBe(0)
  })
})

function createBlockedEvents() {
  let release: () => void = () => undefined
  let markStarted: () => void = () => undefined
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })

  async function* events(): AsyncGenerator<{ value: number }> {
    await new Promise<void>((resolve) => {
      release = resolve
      markStarted()
    })
    yield { value: 1 }
  }

  return { events: events(), release: () => release(), started }
}

async function* singleEvent() {
  yield { value: 1 }
}
