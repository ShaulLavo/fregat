import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { closeTestApps, createTestServer } from '../../test/server'
import { DEFAULT_ASYNC_QUEUE_CAPACITY } from '../async-queue'
import { NativeWatchHost } from '../fs/native-watch-host'
import { createWorkspacePaths } from '../fs/path'
import { treeWatchSource } from '../fs/tree-watch'
import { FileChangeHub } from '../fs/watch/service'
import { WorkspaceIndexScopes } from '../fs/workspace-index-scopes'
import { fileUriForNativePath } from '../lsp/language'
import { FILE_CHANGED, LspWatchedFiles, type FileEvent } from '../lsp/watched-files'
import { MachineEvents } from '../machines/events'
import { testSettingsOptions } from '../settings/testing'
import { SSE_HEARTBEAT_EVENT, sseResponse, toSse } from '../sse'

const ORIGIN = 'http://localhost:5173'
const decoder = new TextDecoder()
const openListeners: Array<{ stop(closeActiveConnections?: boolean): void }> = []
const tempRoots: string[] = []

function decodeChunk(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return decoder.decode(value)
  return ''
}

async function listenReady(app: ReturnType<typeof createTestServer>['app']) {
  app.listen({ hostname: '127.0.0.1', port: 0 })
  const server = app.server
  if (!server?.port) throw new RangeError('test server did not listen')
  openListeners.push(server)
  const origin = `http://127.0.0.1:${server.port}`
  const probe = await fetch(`${origin}/release`)
  expect(probe.status).toBe(200)
  await probe.body?.cancel()
  return origin
}

afterEach(async () => {
  for (const listener of openListeners.splice(0)) listener.stop(true)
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

  it('returns structured HTTP 4xx before starting an SSE stream on invalid /fs/events and /git/commit-stream requests', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-sse-startup-'))
    tempRoots.push(root)
    const server = createTestServer({
      auth: { allowedOrigins: [ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })
    const base = await listenReady(server.app)

    const invalidWatch = await fetch(`${base}/fs/events?path=../outside`, {
      headers: { origin: ORIGIN },
    })
    expect(invalidWatch.status).toBe(403)
    expect(invalidWatch.headers.get('content-type')).toContain('application/json')
    expect(await invalidWatch.json()).toMatchObject({
      error: { code: 'PATH_OUTSIDE_WORKSPACE' },
    })

    const invalidCommit = await fetch(`${base}/git/commit-stream`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'test', path: '' }),
    })
    expect(invalidCommit.status).toBe(404)
    expect(invalidCommit.headers.get('content-type')).toContain('application/json')
    expect(await invalidCommit.json()).toMatchObject({
      error: { code: 'GIT_REPOSITORY_NOT_FOUND' },
    })

    const outside = await mkdtemp(path.join(tmpdir(), 'platform-clone-outside-'))
    tempRoots.push(outside)
    await symlink(outside, path.join(root, 'escape'))
    const invalidClone = await fetch(`${base}/git/clone-stream`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        destination: 'escape/repo',
        source: 'https://example.invalid/repo.git',
      }),
    })
    expect(invalidClone.status).toBe(403)
    expect(invalidClone.headers.get('content-type')).toContain('application/json')
    expect(await invalidClone.json()).toMatchObject({
      error: { code: 'PATH_OUTSIDE_WORKSPACE' },
    })
  })

  it('ends a stalled listener-backed /fs/events stream on overflow, releases listeners, and resyncs on reconnect', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-sse-watch-'))
    tempRoots.push(root)
    const server = createTestServer({
      auth: { allowedOrigins: [ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })
    const base = await listenReady(server.app)

    const firstStream = await fetch(`${base}/fs/events?path=.`, {
      headers: { origin: ORIGIN },
    })
    expect(firstStream.status).toBe(200)
    expect(firstStream.headers.get('content-type')).toContain('text/event-stream')
    const reader = firstStream.body!.getReader()
    const readyChunk = await reader.read()
    expect(readyChunk.done).toBe(false)
    expect(decodeChunk(readyChunk.value)).toContain('event: ready')

    const activeBeforeBurst = server.services.fs.changes.subscriberCount
    expect(activeBeforeBurst).toBeGreaterThanOrEqual(1)

    // Emit synchronously without awaiting so the hub queue overflows while the HTTP client is stalled.
    for (let i = 0; i <= DEFAULT_ASYNC_QUEUE_CAPACITY + 5; i += 1) {
      server.services.fs.changes.emit({ type: 'changed', path: `file-${i}.txt` })
    }

    // The stalled SSE subscriber detaches; the workspace index watcher reattaches cleanly.
    await expect.poll(() => server.services.fs.changes.subscriberCount).toBe(activeBeforeBurst - 1)
    while (!(await reader.read()).done) {
      // Drain buffered frames until Bun closes the stream on EOF.
    }

    // Reconnecting over the real listener opens a fresh stream and receives `ready` + live updates.
    const reconnect = await fetch(`${base}/fs/events?path=.`, {
      headers: { origin: ORIGIN },
    })
    expect(reconnect.status).toBe(200)
    const reconnectReader = reconnect.body!.getReader()
    const resyncChunk = await reconnectReader.read()
    expect(resyncChunk.done).toBe(false)
    expect(decodeChunk(resyncChunk.value)).toContain('event: ready')

    server.services.fs.changes.emit({ type: 'changed', path: 'after-resync.txt' })
    let receivedAfterResync = ''
    while (!receivedAfterResync.includes('after-resync.txt')) {
      const next = await reconnectReader.read()
      expect(next.done).toBe(false)
      receivedAfterResync += decodeChunk(next.value)
    }
    await reconnectReader.cancel()
    await expect.poll(() => server.services.fs.changes.subscriberCount).toBe(activeBeforeBurst - 1)
  })

  it('releases a listener-backed /settings/events subscriber listener when the client disconnects', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-sse-settings-'))
    tempRoots.push(root)
    const server = createTestServer({
      auth: { allowedOrigins: [ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })
    const base = await listenReady(server.app)

    const controller = new AbortController()
    const streamPromise = fetch(`${base}/settings/events`, {
      headers: { origin: ORIGIN },
      signal: controller.signal,
    })
    await expect.poll(() => server.services.settings.subscriberCount).toBe(1)

    controller.abort()
    await streamPromise.then((res) => res.body?.cancel()).catch(() => undefined)
    await expect.poll(() => server.services.settings.subscriberCount).toBe(0)
  })

  it('reattaches LSP tree-watch subscriptions and emits a root resync after hub queue overflow', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-lsp-watch-overflow-'))
    tempRoots.push(root)
    const paths = createWorkspacePaths(root)
    const hub = new FileChangeHub(paths, { enabled: false, maxQueueSize: 4 })
    const notifications: FileEvent[][] = []
    const watched = new LspWatchedFiles(root, treeWatchSource(hub, paths), (changes) => {
      notifications.push(changes)
    })

    try {
      await watched.register('ts-watch', { watchers: [{ globPattern: '**/*.ts' }] })
      expect(watched.stats.watchCount).toBe(1)

      // Burst exceeds maxQueueSize synchronously, triggering overflow on the watch stream.
      for (let i = 0; i < 20; i += 1) {
        hub.emit({ type: 'changed', path: `burst-${i}.ts` })
      }

      const rootUri = fileUriForNativePath(root)
      await expect
        .poll(() =>
          notifications.some((batch) =>
            batch.some((event) => event.uri === rootUri && event.type === FILE_CHANGED),
          ),
        )
        .toBe(true)

      // Wait until the reattached subscriber is back on the hub, then verify future edits still arrive.
      await expect.poll(() => hub.subscriberCount).toBe(1)
      hub.emit({ type: 'changed', path: 'after-burst.ts' })
      const editedUri = fileUriForNativePath(path.join(root, 'after-burst.ts'))
      await expect
        .poll(() => notifications.some((batch) => batch.some((event) => event.uri === editedUri)))
        .toBe(true)
      expect(watched.stats.errorCount).toBe(0)
    } finally {
      await watched.dispose()
      await hub.close()
    }
  })

  it('reattaches LSP tree-watch and workspace-index scopes after overflow during initial startup before first ready', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-startup-overflow-'))
    tempRoots.push(root)
    const paths = createWorkspacePaths(root)
    const firstWatchStarted = Promise.withResolvers<void>()
    const releaseFirstWatch = Promise.withResolvers<void>()
    let watchCalls = 0
    const gatedNative = new (class extends NativeWatchHost {
      override async watch() {
        watchCalls += 1
        if (watchCalls === 1) {
          firstWatchStarted.resolve()
          await releaseFirstWatch.promise
        }
        return { status: 'attached' as const, attachMs: 1, errors: [], close: () => undefined }
      }
      override close() {}
    })()

    const hub = new FileChangeHub(paths, { enabled: true, maxQueueSize: 4, native: gatedNative })
    const notifications: FileEvent[][] = []
    const watched = new LspWatchedFiles(root, treeWatchSource(hub, paths), (changes) => {
      notifications.push(changes)
    })
    const scopes = new WorkspaceIndexScopes({
      changes: hub,
      excludedAbsolutePaths: [],
      idleMs: () => 60_000,
      limit: () => 4,
      paths,
    })

    try {
      const registering = watched.register('ts-startup', {
        watchers: [{ globPattern: '**/*.ts' }],
      })
      const releaseIndex = scopes.acquire('')
      try {
        await firstWatchStarted.promise
        await expect.poll(() => hub.subscriberCount).toBe(2)

        // Overflow both queues BEFORE the first native watch finishes attaching (before first `ready`).
        for (let i = 0; i < 20; i += 1) {
          hub.emit({ type: 'changed', path: `startup-${i}.ts` })
        }
        expect(hub.subscriberCount).toBe(0)
        releaseFirstWatch.resolve()

        await registering
        await expect.poll(() => hub.subscriberCount).toBe(2)

        const rootUri = fileUriForNativePath(root)
        await expect
          .poll(() =>
            notifications.some((batch) =>
              batch.some((event) => event.uri === rootUri && event.type === FILE_CHANGED),
            ),
          )
          .toBe(true)

        // Both LSP watch and workspace index remain attached and receive subsequent edits.
        const addedPath = path.join(root, 'after-startup-race.ts')
        await writeFile(addedPath, 'export const ok = true\n')
        hub.emit({ type: 'created', path: 'after-startup-race.ts' })

        const editedUri = fileUriForNativePath(addedPath)
        await expect
          .poll(() => notifications.some((batch) => batch.some((event) => event.uri === editedUri)))
          .toBe(true)
        await expect
          .poll(() => scopes.get(root)?.get('after-startup-race.ts') !== undefined)
          .toBe(true)
      } finally {
        releaseIndex()
      }
    } finally {
      await scopes.close()
      await watched.dispose()
      await hub.close()
    }
  })

  it('does not leak workspace index holders when /fs/events is cancelled before its first pull', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-sse-abort-holder-'))
    tempRoots.push(root)
    const server = createTestServer({
      auth: { allowedOrigins: [ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })

    const aborted = await server.app.handle(
      new Request('http://local/fs/events?path=.', {
        headers: { origin: ORIGIN },
        signal: AbortSignal.abort(),
      }),
    )
    await aborted.body?.cancel()

    const totalHolders = server.services.fs
      .info()
      .workspaceIndexes.reduce((sum, scope) => sum + scope.holderCount, 0)
    expect(totalHolders).toBe(0)
  })

  it('handles an oversized initial snapshot in MachineEvents.subscribe without throwing', async () => {
    const events = new MachineEvents()
    const controller = new AbortController()
    const initial = Array.from({ length: DEFAULT_ASYNC_QUEUE_CAPACITY + 1 }, () => ({
      kind: 'state' as const,
      state: { name: 'm', phase: 'idle' as const },
    }))

    const stream = events.subscribe('oversized-initial', initial, controller.signal)
    expect(await stream.next()).toEqual({ done: true, value: undefined })
    expect(events.hasClient('oversized-initial')).toBe(false)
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
