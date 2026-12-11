import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { PtyExit } from '@workspace/pty'
import { afterEach, expect, test } from 'vitest'

import { TerminalHostClient } from '../../terminal/host-client'
import { HostConnection, MAX_QUEUED_BYTES } from '../main'
import { FrameDecoder, hostPaths, outputFrameByteLength, RING_BYTES, type Frame } from '../protocol'
import { HostSession } from '../session'
import { createTestTerminalHost } from './fixture'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

// A real socket pair whose client end starts paused so the host's outbound queue grows.
async function pausedPair() {
  const directory = await mkdtemp(path.join(tmpdir(), 'platform-host-connection-'))
  const socketPath = path.join(directory, 'host.sock')
  const accepted = Promise.withResolvers<net.Socket>()
  const server = net.createServer((socket) => accepted.resolve(socket))
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  const client = net.connect(socketPath)
  client.pause()
  const hostSide = await accepted.promise
  cleanups.push(async () => {
    client.destroy()
    hostSide.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  })
  return { client, hostSide }
}

function mockHostSession(id: number, payload: Uint8Array, options?: { readonly exited?: PtyExit }) {
  let onData!: (bytes: Uint8Array) => void
  const exited = Promise.withResolvers<PtyExit>()
  const session = new HostSession({
    id,
    epoch: `ep:${id}`,
    key: `term:${id}`,
    command: ['/bin/sh'],
    cwd: '/tmp',
    env: {},
    cols: 80,
    rows: 24,
    onExit: () => {},
    spawn: (opts) => {
      onData = opts.onData
      return {
        pid: 20_000 + id,
        write: () => {},
        resize: () => {},
        kill: () => {},
        exited: exited.promise,
        [Symbol.asyncDispose]: async () => {},
      }
    },
  })
  for (let offset = 0; offset < payload.byteLength; offset += 16 * 1024) {
    onData(payload.subarray(offset, Math.min(payload.byteLength, offset + 16 * 1024)))
  }
  if (options?.exited) exited.resolve(options.exited)
  return { session, feed: onData, finish: exited.resolve }
}

function attachOnConnection(
  connection: HostConnection,
  session: HostSession,
  request: number,
  options?: { readonly from?: number; readonly requireGround?: boolean },
) {
  return session.attach(connection, options?.from ?? 0, {
    requireGround: options?.requireGround,
    onAttached: (summary) =>
      connection.send({
        type: 'attached',
        ...summary,
        request,
        key: session.key,
        session: session.id,
        epoch: session.epoch,
        pid: session.pid,
      }),
  })
}

function escapeDenseBytes(totalBytes: number): Uint8Array {
  const unit = new TextEncoder().encode('\x1b[38;5;12mx')
  const out = new Uint8Array(totalBytes)
  for (let offset = 0; offset < totalBytes; offset += unit.byteLength) {
    const count = Math.min(unit.byteLength, totalBytes - offset)
    out.set(unit.subarray(0, count), offset)
  }
  return out
}

function createThrottledRelay(
  listenPath: string,
  upstreamPath: string,
  sliceBytes: number,
  intervalMs: number,
) {
  const sockets = new Set<net.Socket>()
  const timers = new Set<ReturnType<typeof setInterval>>()
  const server = net.createServer((clientSide) => {
    const upstream = net.connect(upstreamPath)
    sockets.add(clientSide)
    sockets.add(upstream)
    let pending: Buffer = Buffer.alloc(0)
    const pump = setInterval(() => {
      if (clientSide.destroyed || pending.byteLength === 0) return
      const take = Math.min(sliceBytes, pending.byteLength)
      clientSide.write(pending.subarray(0, take))
      pending = pending.subarray(take)
      if (pending.byteLength === 0 && !upstream.destroyed) upstream.resume()
    }, intervalMs)
    timers.add(pump)
    clientSide.on('data', (chunk) => {
      if (!upstream.destroyed) upstream.write(chunk)
    })
    upstream.on('data', (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)])
      upstream.pause()
    })
    const cleanupPair = () => {
      clearInterval(pump)
      timers.delete(pump)
      clientSide.destroy()
      upstream.destroy()
    }
    clientSide.on('close', cleanupPair)
    clientSide.on('error', cleanupPair)
    upstream.on('close', cleanupPair)
    upstream.on('error', cleanupPair)
  })
  return {
    async start() {
      await new Promise<void>((resolve) => server.listen(listenPath, resolve))
    },
    async close() {
      for (const timer of timers) clearInterval(timer)
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test('drops a connection whose reader stalls instead of queueing output without bound', async () => {
  const { hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )
  const session = { id: 1 } as HostSession
  const chunk = new Uint8Array(64 * 1024)

  let offset = 0
  while (!socket.destroyed && offset < 4 * MAX_QUEUED_BYTES) {
    connection.output(session, offset, chunk)
    offset += chunk.byteLength
  }

  expect(socket.destroyed).toBe(true)
  // The kernel's socket buffer absorbs some output before the queue starts to grow.
  expect(offset).toBeLessThan(2 * MAX_QUEUED_BYTES)
  await expect.poll(() => disconnected).toEqual([connection])
})

test('paces concurrent full escape-dense ring replays over drain without destroying the shared connection', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )
  const liveTail = new TextEncoder().encode('LIVE_AFTER_REPLAY\n')
  const payload = escapeDenseBytes(RING_BYTES - liveTail.byteLength)
  const sessions = Array.from({ length: 6 }, (_, index) => mockHostSession(index + 1, payload))

  for (const { session } of sessions) attachOnConnection(connection, session, session.id)
  for (const { feed } of sessions) feed(liveTail)

  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])
  expect(socket.writableLength).toBeLessThan(MAX_QUEUED_BYTES)

  const decoder = new FrameDecoder()
  const attachedOrder: number[] = []
  const outputs = new Map<number, Array<{ offset: number; bytes: Uint8Array }>>()
  client.on('data', (chunk) => {
    for (const frame of decoder.push(chunk)) recordFrame(frame, attachedOrder, outputs)
  })
  client.resume()

  const expected = Buffer.concat([payload, liveTail])
  await expect
    .poll(() => {
      if (attachedOrder.length !== sessions.length) return false
      return sessions.every(({ session }) => {
        const list = outputs.get(session.id) ?? []
        return list.reduce((sum, item) => sum + item.bytes.byteLength, 0) === expected.byteLength
      })
    })
    .toBe(true)

  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])
  expect(attachedOrder).toEqual([1, 2, 3, 4, 5, 6])
  for (const { session } of sessions) {
    const list = outputs.get(session.id)!
    expect(list.length).toBeLessThanOrEqual(65)
    expect(list[0]!.offset).toBe(0)
    for (let index = 1; index < list.length; index += 1) {
      const previous = list[index - 1]!
      expect(list[index]!.offset).toBe(previous.offset + previous.bytes.byteLength)
    }
    expect(Buffer.concat(list.map((item) => item.bytes)).equals(expected)).toBe(true)
  }
})

test('delivers raw post-attach live bytes including cancelled escape sequences without gaps while replay is paused', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )
  const plainSeed = Buffer.alloc(768 * 1024, 0x61)
  const { session, feed } = mockHostSession(1, plainSeed)
  attachOnConnection(connection, session, 1, { requireGround: true })

  // A cancelled CSI sequence followed by visible text: GroundRing drops the cancelled bytes,
  // but live post-attach delivery must preserve all 13 raw bytes contiguously with zero gaps.
  const cancelledLive = new TextEncoder().encode('\x1b[1\r\n\x18VISIBLE')
  expect(cancelledLive.byteLength).toBe(13)
  feed(cancelledLive)

  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])

  const decoder = new FrameDecoder()
  const gaps: Array<{ from: number; to: number }> = []
  const chunks: Array<{ offset: number; bytes: Uint8Array }> = []
  client.on('data', (chunk) => {
    for (const frame of decoder.push(chunk)) recordOutputOrGap(frame, chunks, gaps)
  })
  client.resume()

  const expected = Buffer.concat([plainSeed, cancelledLive])
  await expect
    .poll(() => chunks.reduce((sum, item) => sum + item.bytes.byteLength, 0))
    .toBe(expected.byteLength)

  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])
  expect(gaps).toEqual([])
  expect(chunks[0]!.offset).toBe(0)
  for (let index = 1; index < chunks.length; index += 1) {
    const previous = chunks[index - 1]!
    expect(chunks[index]!.offset).toBe(previous.offset + previous.bytes.byteLength)
  }
  const actual = Buffer.concat(chunks.map((item) => item.bytes))
  expect(actual.equals(expected)).toBe(true)
  expect(actual.subarray(plainSeed.byteLength).equals(Buffer.from(cancelledLive))).toBe(true)
})

test('charges encoded wire headers against MAX_QUEUED_BYTES for live frames queued behind a pending replay', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )
  const payload = escapeDenseBytes(RING_BYTES)
  const replaying = mockHostSession(1, payload)
  attachOnConnection(connection, replaying.session, 1)

  expect(socket.destroyed).toBe(false)
  expect(socket.writableLength).toBeLessThan(MAX_QUEUED_BYTES)

  // Queue 1-byte live frames on the session that HAS a pending replay: each encodes to 18 wire
  // bytes and trips MAX_QUEUED_BYTES well before 4 MiB of payload bytes.
  const oneByte = new Uint8Array([0x78])
  let liveFrames = 0
  while (!socket.destroyed && liveFrames < 300_000) {
    replaying.feed(oneByte)
    liveFrames += 1
  }

  expect(socket.destroyed).toBe(true)
  expect(liveFrames).toBeLessThan(MAX_QUEUED_BYTES / 10)
  await expect.poll(() => disconnected).toEqual([connection])
  client.destroy()
})

test('keeps bounded zero-copy replay snapshots intact across ring eviction and replaces them on re-attach', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )
  const seed = Buffer.alloc(768 * 1024, 0x41)
  const live = Buffer.alloc(RING_BYTES, 0x42)
  const replaying = mockHostSession(1, seed)

  // Re-attaching replaces the pending snapshot instead of stacking duplicates.
  attachOnConnection(connection, replaying.session, 1)
  attachOnConnection(connection, replaying.session, 2)

  // Evict the original seed from the ring while staying under MAX_QUEUED_BYTES.
  for (let offset = 0; offset < live.byteLength; offset += 64 * 1024) {
    replaying.feed(live.subarray(offset, offset + 64 * 1024))
  }
  expect(socket.destroyed).toBe(false)

  const decoder = new FrameDecoder()
  const outputs: Array<{ offset: number; bytes: Uint8Array }> = []
  let attachedCount = 0
  client.on('data', (chunk) => {
    for (const frame of decoder.push(chunk)) {
      if (frame.type === 'output')
        outputs.push({ offset: frame.offset, bytes: frame.bytes.slice() })
      else if (frame.type === 'control' && (frame.message as { type?: string }).type === 'attached')
        attachedCount += 1
    }
  })
  client.resume()

  const expected = Buffer.concat([seed, live])
  await expect
    .poll(() => {
      const fromSecondAttach = outputs.filter((item) => item.offset >= 0)
      return (
        attachedCount === 2 &&
        fromSecondAttach.reduce((sum, item) => sum + item.bytes.byteLength, 0) >=
          expected.byteLength
      )
    })
    .toBe(true)

  // Take the replay stream starting from the last offset-0 frame (after the re-attach replaced the queue).
  const lastZeroIndex = outputs.findLastIndex((item) => item.offset === 0)
  expect(lastZeroIndex).toBeGreaterThanOrEqual(0)
  const reattached = outputs.slice(lastZeroIndex)
  expect(Buffer.concat(reattached.map((item) => item.bytes)).equals(expected)).toBe(true)
  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])
})

test('rotates sessions round-robin so a quiet exited shell finishes while a busy shell keeps producing', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )
  const busySeed = Buffer.alloc(RING_BYTES, 0x62)
  const busy = mockHostSession(1, busySeed)
  const quietPayload = new TextEncoder().encode('QUIET_DONE')
  const quiet = mockHostSession(2, quietPayload, { exited: { exitCode: 0, signal: null } })
  // Wait one microtask so quiet's resolved exited promise marks `session.exit`.
  await Promise.resolve()
  expect(quiet.session.exit).toEqual({ exitCode: 0, signal: null })

  attachOnConnection(connection, busy.session, 1)
  // Guarantee socket backpressure is active before attaching the quiet session regardless of kernel SO_SNDBUF.
  const burst = Buffer.alloc(512 * 1024, 0x63)
  while (socket.listenerCount('drain') === 0) busy.feed(burst)
  attachOnConnection(connection, quiet.session, 2)

  let busyDrainFeeds = 0
  let quietExited = false
  let busyBytesAtQuietExit = -1
  let busyBytesReceived = 0
  const quietChunks: Uint8Array[] = []

  // Feed 512 KiB into the busy shell before every drain resume while the quiet session is still pending.
  socket.prependListener('drain', () => {
    if (quietExited || busyDrainFeeds >= 4) return
    busyDrainFeeds += 1
    busy.feed(burst)
  })

  const decoder = new FrameDecoder()
  const onFrame = (frame: Frame) => {
    if (frame.type === 'output') {
      if (frame.session === 1) busyBytesReceived += frame.bytes.byteLength
      else if (frame.session === 2) quietChunks.push(frame.bytes.slice())
      return
    }
    if (frame.type !== 'control') return
    const msg = frame.message as { type?: string; session?: number }
    if (msg.type === 'exited' && msg.session === 2) {
      quietExited = true
      busyBytesAtQuietExit = busyBytesReceived
    }
  }
  client.on('data', (chunk) => {
    for (const frame of decoder.push(chunk)) onFrame(frame)
  })
  client.resume()

  await expect.poll(() => quietExited).toBe(true)
  expect(Buffer.concat(quietChunks).equals(Buffer.from(quietPayload))).toBe(true)
  expect(busyDrainFeeds).toBeGreaterThanOrEqual(1)
  // Quiet shell completed before 768 KiB of busy output (rather than waiting for the busy shell's backlog).
  expect(busyBytesAtQuietExit).toBeLessThan(768 * 1024)
  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])
})

test('resumes a paused replay filled to the exact MAX_QUEUED_BYTES budget without disconnecting or losing bytes', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )

  // Seed with 28 x 16 KiB + 11 x 49 KiB plain reads matching the reviewer's exact reproduction.
  const { session, feed } = mockHostSession(1, new Uint8Array(0))
  const expectedParts: Uint8Array[] = []
  for (let i = 0; i < 28; i += 1) {
    const chunk = Buffer.alloc(16 * 1024, 0x41 + (i % 26))
    expectedParts.push(chunk)
    feed(chunk)
  }
  for (let i = 0; i < 11; i += 1) {
    const chunk = Buffer.alloc(49 * 1024, 0x61 + (i % 26))
    expectedParts.push(chunk)
    feed(chunk)
  }

  attachOnConnection(connection, session, 1)
  expect(socket.destroyed).toBe(false)
  expect(socket.listenerCount('drain')).toBe(1)

  // Fill the remaining connection budget to the exact encoded byte with post-attach live frames.
  let remainingWire = MAX_QUEUED_BYTES - socket.writableLength
  expect(remainingWire).toBeGreaterThan(0)
  let fillByte = 0x30
  while (remainingWire > 0) {
    const maxFrameWire = outputFrameByteLength(64 * 1024)
    const minFrameWire = outputFrameByteLength(1)
    let payloadBytes: number
    if (remainingWire <= maxFrameWire) {
      payloadBytes = remainingWire - (minFrameWire - 1)
    } else if (remainingWire - maxFrameWire < minFrameWire) {
      payloadBytes = 32 * 1024
    } else {
      payloadBytes = 64 * 1024
    }
    const chunk = Buffer.alloc(payloadBytes, fillByte)
    fillByte = fillByte === 0x39 ? 0x30 : fillByte + 1
    expectedParts.push(chunk)
    feed(chunk)
    remainingWire -= outputFrameByteLength(payloadBytes)
  }

  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])

  const expected = Buffer.concat(expectedParts)
  const decoder = new FrameDecoder()
  const received: Array<{ offset: number; bytes: Uint8Array }> = []
  client.on('data', (chunk) => {
    for (const frame of decoder.push(chunk)) {
      if (frame.type === 'output') {
        received.push({ offset: frame.offset, bytes: frame.bytes.slice() })
      }
    }
  })
  client.resume()

  await expect
    .poll(() => received.reduce((sum, item) => sum + item.bytes.byteLength, 0), { timeout: 10_000 })
    .toBe(expected.byteLength)

  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])
  expect(received[0]!.offset).toBe(0)
  for (let index = 1; index < received.length; index += 1) {
    const previous = received[index - 1]!
    expect(received[index]!.offset).toBe(previous.offset + previous.bytes.byteLength)
  }
  expect(Buffer.concat(received.map((item) => item.bytes)).equals(expected)).toBe(true)
})

test('closes a genuinely stalled drain wait and removes the drain listener', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
    { stallTimeoutMs: 60 },
  )
  const seed = Buffer.alloc(RING_BYTES, 0x73)
  const session = mockHostSession(1, seed)
  attachOnConnection(connection, session.session, 1)
  const extra = Buffer.alloc(256 * 1024, 0x74)
  while (socket.listenerCount('drain') === 0) session.feed(extra)

  expect(socket.listenerCount('drain')).toBe(1)
  expect(socket.destroyed).toBe(false)

  await expect.poll(() => socket.destroyed, { timeout: 2_000 }).toBe(true)
  expect(socket.listenerCount('drain')).toBe(0)
  await expect.poll(() => disconnected).toEqual([connection])
  client.destroy()
})

test('keeps a drain-paused connection open across multiple stall intervals while the reader makes write progress', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const stallTimeoutMs = 120
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
    { stallTimeoutMs },
  )
  const seed = Buffer.alloc(RING_BYTES, 0x70)
  const replaying = mockHostSession(1, seed)
  attachOnConnection(connection, replaying.session, 1)
  const extra = Buffer.alloc(256 * 1024, 0x71)
  while (socket.listenerCount('drain') === 0) replaying.feed(extra)

  // Keep socket.writableLength nonempty (~0.5-1.5 MiB, well below MAX_QUEUED_BYTES) via another
  // session's traffic while the reader steadily drains bytes across > 3 stall intervals with zero
  // `drain` events.
  const padding = 'p'.repeat(64 * 1024)
  while (socket.writableLength < 512 * 1024) {
    connection.send({ type: 'error', code: 'keep-nonempty', message: padding })
  }
  const initialFlushed = socket.bytesWritten - socket.writableLength
  let drainEvents = 0
  const onDrain = () => {
    drainEvents += 1
  }
  socket.on('drain', onDrain)
  cleanups.push(async () => {
    socket.off('drain', onDrain)
  })
  let minWritableDuringProgress = socket.writableLength
  const drainPump = setInterval(() => {
    if (socket.destroyed) return
    client.read(16 * 1024)
    if (socket.writableLength < 1536 * 1024) {
      for (let i = 0; i < 4; i += 1) {
        connection.send({ type: 'error', code: 'keep-nonempty', message: padding })
      }
    }
    minWritableDuringProgress = Math.min(minWritableDuringProgress, socket.writableLength)
  }, 25)
  cleanups.push(async () => clearInterval(drainPump))

  await Bun.sleep(Math.ceil(stallTimeoutMs * 3.5))
  clearInterval(drainPump)

  const finalFlushed = socket.bytesWritten - socket.writableLength
  expect(finalFlushed).toBeGreaterThan(initialFlushed)
  expect(minWritableDuringProgress).toBeGreaterThan(0)
  expect(drainEvents).toBe(0)
  expect(socket.writableLength).toBeGreaterThan(0)
  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])

  // Resume client fully and verify the connection drains cleanly with no leaked drain listener.
  socket.off('drain', onDrain)
  client.on('data', () => {})
  client.resume()
  await expect.poll(() => socket.listenerCount('drain'), { timeout: 5_000 }).toBe(0)
  expect(socket.destroyed).toBe(false)
  expect(disconnected).toEqual([])
})

test('acknowledges concurrent attaches immediately to the real host client under slow incremental socket drain', async () => {
  const host = await createTestTerminalHost()
  cleanups.push(() => host.close())

  const unit = '\x1b[38;5;12mx'
  const count = Math.floor(RING_BYTES / unit.length)
  const expectedPayload = Buffer.from(unit.repeat(count))
  const producer = [
    process.execPath,
    '-e',
    `process.stdout.write(${JSON.stringify(unit)}.repeat(${count})); setInterval(() => {}, 10_000)`,
  ] as const

  const spawned = await Promise.all(
    Array.from({ length: 4 }, (_, index) =>
      host.client.spawn({
        key: `slow-drain-${index}`,
        command: producer,
        onData: () => {},
      }),
    ),
  )
  await expect
    .poll(() => spawned.every((pty) => pty.offset >= expectedPayload.byteLength), {
      timeout: 10_000,
    })
    .toBe(true)
  host.client.close()

  const proxyRunDir = await mkdtemp(path.join(tmpdir(), 'platform-host-proxy-'))
  cleanups.push(() => rm(proxyRunDir, { recursive: true, force: true }))
  const proxyEnv = { ...process.env, XDG_RUNTIME_DIR: proxyRunDir }
  const proxyPaths = hostPaths(host.stateRoot, proxyEnv)
  await mkdir(proxyPaths.directory, { recursive: true })
  await copyFile(host.paths.manifest, proxyPaths.manifest)

  // 64 KiB every 20ms: 4 MiB replay takes ~1,280ms (> 500ms requestTimeoutMs), while immediate acks arrive in ~80ms.
  const relay = createThrottledRelay(proxyPaths.socket, host.paths.socket, 64 * 1024, 20)
  await relay.start()
  cleanups.push(() => relay.close())

  const slowClient = new TerminalHostClient({
    stateRoot: host.stateRoot,
    env: proxyEnv,
    requestTimeoutMs: 500,
  })
  cleanups.push(async () => slowClient.close())

  const received = new Map<string, Uint8Array[]>()
  const attached = await Promise.all(
    spawned.map((pty) => {
      const chunks: Uint8Array[] = []
      received.set(pty.key, chunks)
      return slowClient.attach({
        key: pty.key,
        session: pty.session,
        epoch: pty.epoch,
        from: 0,
        onData: (bytes) => chunks.push(bytes.slice()),
      })
    }),
  )

  expect(attached).toHaveLength(4)
  await expect
    .poll(
      () =>
        spawned.every((pty) => {
          const total = (received.get(pty.key) ?? []).reduce((sum, b) => sum + b.byteLength, 0)
          return total >= expectedPayload.byteLength
        }),
      { timeout: 10_000 },
    )
    .toBe(true)
  for (const pty of spawned) {
    const actual = Buffer.concat(received.get(pty.key)!)
    expect(actual.subarray(0, expectedPayload.byteLength).equals(expectedPayload)).toBe(true)
  }
})

function recordOutputOrGap(
  frame: Frame,
  chunks: Array<{ offset: number; bytes: Uint8Array }>,
  gaps: Array<{ from: number; to: number }>,
) {
  if (frame.type === 'output') {
    chunks.push({ offset: frame.offset, bytes: frame.bytes.slice() })
    return
  }
  if (frame.type !== 'control') return
  const msg = frame.message as { type?: string; from?: number; to?: number }
  if (msg.type === 'gap' && typeof msg.from === 'number' && typeof msg.to === 'number') {
    gaps.push({ from: msg.from, to: msg.to })
  }
}

function recordFrame(
  frame: Frame,
  attachedOrder: number[],
  outputs: Map<number, Array<{ offset: number; bytes: Uint8Array }>>,
) {
  if (frame.type === 'control') {
    const message = frame.message as { type?: string; session?: number }
    if (message.type === 'attached' && typeof message.session === 'number') {
      attachedOrder.push(message.session)
      expect(outputs.has(message.session)).toBe(false)
    }
    return
  }
  if (frame.type !== 'output') return
  const list = outputs.get(frame.session) ?? []
  list.push({ offset: frame.offset, bytes: frame.bytes.slice() })
  outputs.set(frame.session, list)
}
