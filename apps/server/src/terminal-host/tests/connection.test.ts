import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { HostConnection, MAX_QUEUED_BYTES } from '../main'
import { FrameDecoder, RING_BYTES, type Frame } from '../protocol'
import { HostSession } from '../session'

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
  const payload = escapeDenseBytes(RING_BYTES)
  const liveTail = new TextEncoder().encode('LIVE_AFTER_REPLAY\n')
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
