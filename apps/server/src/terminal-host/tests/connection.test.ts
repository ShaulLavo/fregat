import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { TerminalHostClient } from '../../terminal/host-client'
import { HostConnection, MAX_QUEUED_BYTES } from '../main'
import { FrameDecoder, hostPaths, RING_BYTES, type Frame } from '../protocol'
import { HostSession } from '../session'
import { createTestTerminalHost } from './fixture'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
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

function escapeDenseHostSession(id: number, payload: Uint8Array) {
  let onData!: (bytes: Uint8Array) => void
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
        exited: new Promise(() => {}),
        [Symbol.asyncDispose]: async () => {},
      }
    },
  })
  for (let offset = 0; offset < payload.byteLength; offset += 16 * 1024) {
    onData(payload.subarray(offset, Math.min(payload.byteLength, offset + 16 * 1024)))
  }
  return { session, feed: onData }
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
  const sessions = Array.from({ length: 6 }, (_, index) =>
    escapeDenseHostSession(index + 1, payload),
  )

  for (const { session } of sessions) {
    session.attach(connection, 0, {
      onAttached: (summary) =>
        connection.send({
          type: 'attached',
          ...summary,
          request: session.id,
          key: session.key,
          session: session.id,
          epoch: session.epoch,
          pid: session.pid,
        }),
    })
  }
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

test('charges encoded headers against MAX_QUEUED_BYTES for live frames and does not pin evicted chunks on paused replay', async () => {
  const { client, hostSide: socket } = await pausedPair()
  const disconnected: HostConnection[] = []
  const host = { disconnect: (connection: HostConnection) => disconnected.push(connection) }
  const connection = new HostConnection(
    host as unknown as ConstructorParameters<typeof HostConnection>[0],
    socket,
  )
  const payload = escapeDenseBytes(RING_BYTES)
  const replaying = escapeDenseHostSession(1, payload)

  replaying.session.attach(connection, 0, {
    onAttached: (summary) =>
      connection.send({
        type: 'attached',
        ...summary,
        request: 1,
        key: replaying.session.key,
        session: replaying.session.id,
        epoch: replaying.session.epoch,
        pid: replaying.session.pid,
      }),
  })
  // Overflow the replaying session's ring twice while paused: cursors hold no snapshots and socket stays capped.
  for (let round = 0; round < 2; round += 1) {
    for (let offset = 0; offset < payload.byteLength; offset += 16 * 1024) {
      replaying.feed(payload.subarray(offset, Math.min(payload.byteLength, offset + 16 * 1024)))
    }
  }
  expect(socket.destroyed).toBe(false)
  expect(socket.writableLength).toBeLessThan(MAX_QUEUED_BYTES)

  // Live 1-byte frames on another session each encode to 18 bytes on the wire and trip MAX_QUEUED_BYTES well before 4 MiB of payload.
  const liveSession = { id: 2 } as HostSession
  const oneByte = new Uint8Array([0x78])
  let liveFrames = 0
  while (!socket.destroyed && liveFrames < 300_000) {
    connection.output(liveSession, liveFrames, oneByte)
    liveFrames += 1
  }

  expect(socket.destroyed).toBe(true)
  expect(liveFrames).toBeLessThan(MAX_QUEUED_BYTES / 10)
  await expect.poll(() => disconnected).toEqual([connection])
  client.destroy()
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
