import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  type FSWatcher,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished } from 'vitest'

import { createTestTerminalHost } from './fixture'
import { ensureSocketDirectory, ensureToken, hostPaths, RING_BYTES } from '../protocol'

const hosts: Awaited<ReturnType<typeof createTestTerminalHost>>[] = []
const children: Bun.Subprocess[] = []
const watchers: FSWatcher[] = []
const roots: string[] = []

afterEach(async () => {
  for (const watcher of watchers.splice(0)) watcher.close()
  const launched = children.splice(0)
  for (const child of launched) child.kill('SIGKILL')
  try {
    const exited = Promise.all(launched.map((child) => child.exited)).then(() => 'exited')
    expect(await Promise.race([exited, Bun.sleep(5_000).then(() => 'timed out')])).toBe('exited')
    await Promise.all(hosts.splice(0).map((host) => host.close()))
  } finally {
    for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
  }
})

async function testHost() {
  const host = await createTestTerminalHost()
  hosts.push(host)
  return host
}

const LOOP = [
  '/bin/sh',
  '-c',
  'i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 0.05; done',
] as const

it('keeps a shell running across a client reconnect, with contiguous offsets and the same pid', async () => {
  const host = await testHost()
  const received: { offset: number; length: number }[] = []
  const first = await host.client.spawn({
    key: 'loop',
    command: LOOP,
    onData: (bytes) => received.push({ offset: 0, length: bytes.byteLength }),
  })
  await expect.poll(() => received.length).toBeGreaterThan(2)
  const resumeAt = first.offset
  host.client.close()

  const chunks: { offset: number; length: number }[] = []
  const again = await host.connect().attach({
    key: 'loop',
    from: resumeAt,
    onData: (bytes, offset) => chunks.push({ offset, length: bytes.byteLength }),
  })

  expect(again.pid).toBe(first.pid)
  await expect.poll(() => chunks.length).toBeGreaterThan(2)
  expect(chunks[0]?.offset).toBe(resumeAt)
  for (let index = 1; index < chunks.length; index++) {
    const previous = chunks[index - 1]!
    expect(chunks[index]?.offset).toBe(previous.offset + previous.length)
  }
})

it('sends both redraw dimensions to a foreground program across a server detach', async () => {
  const host = await testHost()
  let output = ''
  const pty = await host.client.spawn({
    key: 'redraw',
    command: ['/bin/sh', '-c', 'stty raw -echo; printf ready; exec cat'],
    cols: 92,
    rows: 31,
    onData: (bytes) => {
      output += Buffer.from(bytes).toString()
    },
  })
  await expect.poll(() => output).toContain('ready')
  const from = pty.offset
  pty.redraw(true)
  host.client.close()

  let replay = ''
  await host.connect().attach({
    key: pty.key,
    from,
    onData: (bytes) => {
      replay += Buffer.from(bytes).toString()
    },
  })
  await expect.poll(() => replay).toBe('\x1b[48;31;93;0;0t\x1b[48;31;92;0;0t')
})

it('reports one gap when the ring dropped output while no client was attached', async () => {
  const host = await testHost()
  // Well past the ring while detached: 3 MiB of output.
  const burst = [
    '/bin/sh',
    '-c',
    'sleep 0.3; head -c 3145728 /dev/zero | tr "\\0" x; sleep 30',
  ] as const
  await host.client.spawn({ key: 'burst', command: burst, onData: () => {} })
  host.client.close()
  await Bun.sleep(1_500)

  const gaps: { from: number; to: number }[] = []
  const pty = await host.connect().attach({
    key: 'burst',
    from: 0,
    onData: () => {},
    onGap: (from, to) => gaps.push({ from, to }),
  })

  await expect.poll(() => pty.offset).toBeGreaterThanOrEqual(3 * 1024 * 1024)
  expect(gaps).toHaveLength(1)
  expect(gaps[0]?.from).toBe(0)
  expect(gaps[0]!.to).toBeGreaterThanOrEqual(3 * 1024 * 1024 - RING_BYTES)
})

it('refuses a client that holds a different token', async () => {
  const host = await testHost()
  await host.client.host()
  host.client.close()
  writeFileSync(host.paths.token, 'not-the-host-token')

  await expect(host.connect().host()).rejects.toMatchObject({ code: 'terminal.HOST_REFUSED' })
})

it('refuses adoption when the manifest identifies a reused pid', async () => {
  const host = await testHost()
  const hello = await host.client.host()
  host.client.close()
  const original = readFileSync(host.paths.manifest, 'utf8')
  writeFileSync(host.paths.manifest, JSON.stringify({ hostPid: hello.pid, processStart: 'stale' }))
  try {
    await expect(host.connect().host()).rejects.toMatchObject({
      code: 'terminal.HOST_UNREACHABLE',
      internal: { reason: 'host-identity-mismatch' },
    })
    expect(host.hosts[0]?.exitCode).toBeNull()
  } finally {
    writeFileSync(host.paths.manifest, original)
  }
})

it('exits after its last client leaves when there are no live sessions', async () => {
  const host = await createTestTerminalHost({ idleMs: 50 })
  hosts.push(host)
  await host.client.host()
  host.client.close()
  await expect.poll(() => host.hosts[0]?.exitCode).toBe(0)
})

it('concurrent clients adopt one host for the same state root', async () => {
  const host = await testHost()
  const clients = [host.client].concat(Array.from({ length: 9 }, () => host.connect()))
  const greetings = await Promise.all(clients.map((client) => client.host()))
  const pid = greetings[0]!.pid
  expect(greetings.every((hello) => hello.pid === pid)).toBe(true)
  const competitors = host.hosts.filter((child) => child.pid !== pid)
  expect(await Promise.all(competitors.map((child) => child.exited))).toEqual(
    competitors.map(() => 0),
  )
})

it('retains an exited shell across attach and replacement until its drain is acknowledged', async () => {
  const host = await testHost()
  const original = await host.client.spawn({
    key: 'replace',
    command: ['/bin/sh', '-c', 'printf retained'],
    onData: () => {},
  })
  await original.exited
  const finalOffset = original.finalOffset
  expect(finalOffset).toBe(Buffer.byteLength('retained'))
  original.acknowledgeDrain(0)

  host.client.close()
  const client = host.connect()
  const live = await client.spawn({ key: 'replace', command: LOOP, onData: () => {} })
  expect(await client.list()).toMatchObject([
    { session: original.session, epoch: original.epoch, exited: true },
    { session: live.session, epoch: live.epoch, exited: false },
  ])
  let replay = ''
  const retired = await client.attach({
    key: original.key,
    session: original.session,
    epoch: original.epoch,
    from: 0,
    onData: (bytes) => {
      replay += Buffer.from(bytes).toString()
    },
  })
  await retired.exited
  expect(replay).toBe('retained')
  expect(await client.list()).toHaveLength(2)
  retired.acknowledgeDrain(Buffer.byteLength(replay))
  retired.acknowledgeDrain(Buffer.byteLength(replay))
  await expect
    .poll(() => client.list())
    .toMatchObject([{ session: live.session, epoch: live.epoch, exited: false }])
  expect(await client.list()).toHaveLength(1)
})

it('evicts the oldest unacknowledged exit after the retained ring limit', async () => {
  const host = await testHost()
  const seen: number[] = []
  for (let index = 0; index < 33; index += 1) {
    const pty = await host.client.spawn({
      key: `retained-${index}`,
      command: ['/bin/sh', '-c', 'printf retained'],
      onData: () => {},
    })
    await pty.exited
    seen.push(pty.session)
  }
  const retained = await host.client.list()
  expect(retained.map((info) => info.session)).toEqual(seen.slice(1))
})

it('retries a socket closed during the shutdown handshake and launches the next host', async () => {
  const host = await testHost()
  mkdirSync(host.paths.directory, { recursive: true })
  const stopping = net.createServer((socket) => {
    socket.destroy()
    stopping.close()
  })
  await new Promise<void>((resolve) => stopping.listen(host.paths.socket, resolve))
  try {
    const hello = await host.client.host()
    expect(hello.pid).toBe(host.hosts[0]?.pid)
    expect(await host.client.list()).toEqual([])
  } finally {
    stopping.close()
  }
})

it('keeps the running shell for a key when its replacement fails to spawn', async () => {
  const host = await testHost()
  const live = await host.client.spawn({ key: 'kept', command: LOOP, onData: () => {} })

  await expect(
    host.client.spawn({ key: 'kept', command: ['/nonexistent/shell'], onData: () => {} }),
  ).rejects.toMatchObject({ code: 'terminal.HOST_REQUEST_FAILED' })

  await Bun.sleep(100)
  expect(await host.client.list()).toMatchObject([{ key: 'kept', pid: live.pid, exited: false }])
})

it('reports a shell as exited when its host dies and a fresh host no longer lists it', async () => {
  const host = await testHost()
  const pty = await host.client.spawn({ key: 'orphaned', command: LOOP, onData: () => {} })
  host.hosts[0]?.kill('SIGKILL')

  await expect(pty.exited).resolves.toEqual({ exitCode: 1, signal: null })
  expect(host.hosts).toHaveLength(2)
})

// Two launchers can race; the loser may start after the isolated server's entire directory is gone.
it.each(['host', 'stalled child'] as const)(
  'a removed state root stays absent after %s startup',
  async (kind) => {
    const root = mkdtempSync(path.join(tmpdir(), 'platform-pty-removed-'))
    roots.push(root)
    const directory = path.join(root, 'server')
    const stateRoot = path.join(directory, 'home')
    mkdirSync(stateRoot, { recursive: true })
    rmSync(directory, { recursive: true })
    const { XDG_RUNTIME_DIR: _runtime, ...inherited } = process.env
    const env = {
      ...inherited,
      OBSERVABILITY_ENABLED: 'true',
      OBSERVABILITY_CONSOLE: 'false',
      OBSERVABILITY_POSTHOG_ENABLED: 'false',
      OBSERVABILITY_DIR: path.join(directory, 'logs'),
    }
    const watcher = watch(root)
    watchers.push(watcher)
    let watcherClosed = false
    watcher.on('close', () => {
      watcherClosed = true
    })
    const recreated = new Promise<string>((resolve) =>
      watcher.on('change', (_event, name) => {
        if (name === 'server') resolve('recreated the directory')
      }),
    )
    const command =
      kind === 'host'
        ? [path.join(import.meta.dirname, '../main.ts'), `--state-root=${stateRoot}`]
        : ['-e', 'setInterval(() => {}, 1000)']
    const child = Bun.spawn([process.execPath].concat(command), {
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    children.push(child)
    onTestFinished(async () => {
      await expect.poll(() => watcherClosed).toBe(true)
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
      expect(existsSync(root)).toBe(false)
    })
    const outcome = await Promise.race([
      child.exited.then((code) => `exited ${code}`),
      recreated,
      Bun.sleep(kind === 'host' ? 5_000 : 50).then(() => 'timed out'),
    ])
    expect(outcome).toBe(kind === 'host' ? 'exited 0' : 'timed out')
    expect(existsSync(directory)).toBe(false)
    if (kind === 'stalled child') {
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()
    }

    const paths = hostPaths(stateRoot, env)
    expect(() => ensureToken(paths)).toThrow()
    expect(() => ensureSocketDirectory(paths)).toThrow()
    expect(existsSync(directory)).toBe(false)
  },
)

it('replaces a retained pre-v3 host holding the shared state-root lock during rolling upgrade', async () => {
  const host = await testHost()
  mkdirSync(host.paths.directory, { recursive: true })
  const v2Socket = path.join(host.paths.directory, 'v2.sock')
  const lockHolder = Bun.spawn(
    [
      process.execPath,
      '-e',
      [
        "import { Database } from 'bun:sqlite';",
        "import net from 'node:net';",
        "const db = new Database(process.argv[1] + '/host-lock.sqlite', { create: true });",
        "db.exec('BEGIN EXCLUSIVE');",
        'const server = net.createServer();',
        "server.listen(process.argv[2], () => console.log('READY'));",
        "process.on('SIGTERM', () => { server.close(); db.close(); process.exit(0); });",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      host.paths.directory,
      v2Socket,
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  )
  children.push(lockHolder)
  const reader = lockHolder.stdout.getReader()
  const chunk = await reader.read()
  reader.releaseLock()
  expect(new TextDecoder().decode(chunk.value)).toContain('READY')

  const { processStart } = await import('../identity')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    host.paths.manifest,
    JSON.stringify({
      hostPid: lockHolder.pid,
      processStart: processStart(lockHolder.pid),
      sessions: [],
    }),
  )

  const hello = await host.client.host()
  expect(hello.version).toBe(3)
  expect(existsSync(host.paths.socket)).toBe(true)
  expect(existsSync(v2Socket)).toBe(false)
  expect(await lockHolder.exited).toBe(0)
})

it('keeps UTF-8 scalars intact at the ring head when evicting split multi-byte text records', async () => {
  const { HostSession } = await import('../session')
  const { RING_BYTES } = await import('../protocol')
  const received: Uint8Array[] = []
  let onData: ((bytes: Uint8Array) => void) | null = null
  const controlled = new HostSession({
    id: 2,
    key: 'utf8-ring-2',
    epoch: 'ep2',
    command: ['/bin/sh'],
    cwd: '/tmp',
    env: {},
    cols: 80,
    rows: 24,
    onExit: () => {},
    spawn: (opts) => {
      onData = opts.onData
      return {
        pid: 12346,
        write: () => {},
        resize: () => {},
        kill: () => {},
        exited: new Promise(() => {}),
        [Symbol.asyncDispose]: async () => {},
      }
    },
  })
  // Split € (0xE2 0x82 0xAC) across two PTY reads, then fill enough to evict the first record.
  onData!(new Uint8Array([0x41, 0xe2]))
  onData!(new Uint8Array([0x82, 0xac, 0x42, 0x43]))
  onData!(new Uint8Array(RING_BYTES - 4).fill(0x78))

  const replayed = controlled.attach(
    {
      output: (_s, _offset, bytes) => received.push(bytes.slice()),
      gap: () => {},
      exited: () => {},
    },
    0,
    { requireGround: true },
  )
  expect(replayed.atGround).toBe(true)
  expect(received.length).toBeGreaterThan(0)
  const firstByte = received[0]![0]!
  expect(firstByte & 0xc0).not.toBe(0x80)
  expect(
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(received)).startsWith('BC'),
  ).toBe(true)
})

function repeatedPattern(pattern: Uint8Array, totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes)
  for (let offset = 0; offset < totalBytes; offset += pattern.byteLength) {
    const count = Math.min(pattern.byteLength, totalBytes - offset)
    out.set(pattern.subarray(0, count), offset)
  }
  return out
}

async function controlledHostSession(key: string) {
  const { HostSession } = await import('../session')
  let onData: ((bytes: Uint8Array) => void) | null = null
  const session = new HostSession({
    id: 7,
    key,
    epoch: `ep:${key}`,
    command: ['/bin/sh'],
    cwd: '/tmp',
    env: {},
    cols: 80,
    rows: 24,
    onExit: () => {},
    spawn: (opts) => {
      onData = opts.onData
      return {
        pid: 12347,
        write: () => {},
        resize: () => {},
        kill: () => {},
        exited: new Promise(() => {}),
        [Symbol.asyncDispose]: async () => {},
      }
    },
  })
  return { session, feed: onData! }
}

it('bounds retained heap, frame count, and wire size for escape-dense rings while preserving Ground-aligned byte-identical replay', async () => {
  const { encodeOutput, RING_BYTES } = await import('../protocol')
  const { MAX_QUEUED_BYTES } = await import('../main')
  const unit = new TextEncoder().encode('\x1b[38;5;12mx')
  const payload = repeatedPattern(unit, RING_BYTES + 4096)

  Bun.gc(true)
  const heapBefore = process.memoryUsage().heapUsed
  const { session, feed } = await controlledHostSession('escape-dense-ring')
  for (let offset = 0; offset < payload.byteLength; offset += 16 * 1024) {
    feed(payload.subarray(offset, Math.min(payload.byteLength, offset + 16 * 1024)))
  }
  Bun.gc(true)
  const heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore

  const frames: Array<{ offset: number; bytes: Uint8Array }> = []
  const gaps: Array<{ from: number; to: number }> = []
  let wireBytes = 0
  let maxFrameBytes = 0
  const summary = session.attach(
    {
      output: (s, offset, bytes) => {
        const frame = encodeOutput(s.id, offset, bytes)
        wireBytes += frame.byteLength
        if (frame.byteLength > maxFrameBytes) maxFrameBytes = frame.byteLength
        frames.push({ offset, bytes: bytes.slice() })
      },
      gap: (_s, from, to) => gaps.push({ from, to }),
      exited: () => {},
    },
    0,
    { requireGround: true },
  )

  expect(summary.atGround).toBe(true)
  expect(heapDeltaBytes).toBeLessThan(6 * RING_BYTES)
  expect(frames.length).toBeGreaterThan(0)
  expect(frames.length).toBeLessThanOrEqual(64)
  expect(maxFrameBytes).toBeLessThanOrEqual(64 * 1024 + 64)
  expect(wireBytes).toBeLessThan(MAX_QUEUED_BYTES)
  expect(wireBytes).toBeLessThan(RING_BYTES + 4096)

  expect(gaps).toHaveLength(1)
  const replayStart = gaps[0]!.to
  const replayed = Buffer.concat(frames.map((frame) => frame.bytes))
  expect(replayed.equals(Buffer.from(payload.subarray(replayStart)))).toBe(true)
  expect(replayed[0] === 0x1b || replayed[0] === 0x78).toBe(true)
  for (let index = 1; index < frames.length; index += 1) {
    const previous = frames[index - 1]!
    expect(frames[index]!.offset).toBe(previous.offset + previous.bytes.byteLength)
  }

  const midSequenceOffset = replayStart + (replayed[0] === 0x1b ? 5 : 6)
  const midFrames: Array<{ offset: number; bytes: Uint8Array }> = []
  const midGaps: Array<{ from: number; to: number }> = []
  const midSummary = session.attach(
    {
      output: (_s, offset, bytes) => midFrames.push({ offset, bytes: bytes.slice() }),
      gap: (_s, from, to) => midGaps.push({ from, to }),
      exited: () => {},
    },
    midSequenceOffset,
    { requireGround: true },
  )
  expect(midSummary.atGround).toBe(true)
  expect(midGaps).toEqual([{ from: midSequenceOffset, to: midSequenceOffset + 5 }])
  expect(
    Buffer.concat(midFrames.map((frame) => frame.bytes)).equals(
      Buffer.from(payload.subarray(midSequenceOffset + 5)),
    ),
  ).toBe(true)
})

it('bounds retained chunk count and backing buffer bytes under gap-isolated output after warmup', async () => {
  const { session, feed } = await controlledHostSession('gap-spam-ring')
  feed(new Uint8Array(64 * 1024).fill(0x61))

  const cancelledWithByte = new TextEncoder().encode('\x1b[1\x18x')
  for (let count = 0; count < 400; count += 1) feed(cancelledWithByte)

  const backingBuffers = new Set<ArrayBufferLike>()
  let frameCount = 0
  let gapCount = 0
  let payloadBytes = 0
  const summary = session.attach(
    {
      output: (_s, _offset, bytes) => {
        frameCount += 1
        payloadBytes += bytes.byteLength
        backingBuffers.add(bytes.buffer)
      },
      gap: () => {
        gapCount += 1
      },
      exited: () => {},
    },
    0,
    { requireGround: true },
  )
  let totalBackingBytes = 0
  for (const buffer of backingBuffers) totalBackingBytes += buffer.byteLength

  expect(summary.atGround).toBe(true)
  expect(frameCount).toBeLessThanOrEqual(256)
  expect(gapCount).toBeLessThanOrEqual(257)
  expect(payloadBytes).toBe(256)
  expect(totalBackingBytes).toBeLessThanOrEqual(4 * 1024)
})

function reachableRingBackingBytes(session: unknown) {
  const ring = (
    session as {
      ring: { chunks: Array<{ buffer?: Uint8Array } | undefined>; head: number }
    }
  ).ring
  const allBuffers = new Set<ArrayBufferLike>()
  const retiredBuffers = new Set<ArrayBufferLike>()
  for (let i = 0; i < ring.chunks.length; i += 1) {
    const slot = ring.chunks[i]
    if (!slot?.buffer) continue
    allBuffers.add(slot.buffer.buffer)
    if (i < ring.head) retiredBuffers.add(slot.buffer.buffer)
  }
  let totalBytes = 0
  for (const buf of allBuffers) totalBytes += buf.byteLength
  let retiredBytes = 0
  for (const buf of retiredBuffers) retiredBytes += buf.byteLength
  return { totalBytes, retiredBytes }
}

it('releases evicted ring slots and compacts oversized tail clips so reachable backing bytes stay bounded', async () => {
  const { RING_BYTES } = await import('../protocol')
  const { session: manySession, feed: feedMany } = await controlledHostSession('evicted-slots-ring')
  const chunkSize = 128 * 1024
  const expectedTailChunks: Buffer[] = []
  for (let i = 0; i < 120; i += 1) {
    const chunk = Buffer.alloc(chunkSize, 0x30 + (i % 64))
    if (i >= 112) expectedTailChunks.push(chunk)
    feedMany(chunk)
  }

  const manyBacking = reachableRingBackingBytes(manySession)
  expect(manyBacking.retiredBytes).toBe(0)
  expect(manyBacking.totalBytes).toBeLessThanOrEqual(RING_BYTES)

  const manyFrames: Array<{ offset: number; bytes: Uint8Array }> = []
  const manyGaps: Array<{ from: number; to: number }> = []
  const manySummary = manySession.attach(
    {
      output: (_s, offset, bytes) => manyFrames.push({ offset, bytes: bytes.slice() }),
      gap: (_s, from, to) => manyGaps.push({ from, to }),
      exited: () => {},
    },
    0,
    { requireGround: true },
  )
  const expectedManyStart = 120 * chunkSize - RING_BYTES
  expect(manySummary.atGround).toBe(true)
  expect(manyGaps).toEqual([{ from: 0, to: expectedManyStart }])
  expect(manyFrames.every((frame) => frame.bytes.byteLength <= 64 * 1024)).toBe(true)
  expect(manyFrames[0]!.offset).toBe(expectedManyStart)
  for (let i = 1; i < manyFrames.length; i += 1) {
    const prev = manyFrames[i - 1]!
    expect(manyFrames[i]!.offset).toBe(prev.offset + prev.bytes.byteLength)
  }
  expect(
    Buffer.concat(manyFrames.map((f) => f.bytes)).equals(Buffer.concat(expectedTailChunks)),
  ).toBe(true)

  const { session: bigSession, feed: feedBig } = await controlledHostSession('oversized-tail-ring')
  const eightMiB = Buffer.alloc(8 * RING_BYTES)
  for (let stripe = 0; stripe < 128; stripe += 1) {
    eightMiB.fill(0x41 + (stripe % 26), stripe * 64 * 1024, (stripe + 1) * 64 * 1024)
  }
  feedBig(eightMiB)

  const bigBacking = reachableRingBackingBytes(bigSession)
  expect(bigBacking.retiredBytes).toBe(0)
  expect(bigBacking.totalBytes).toBeLessThanOrEqual(RING_BYTES)

  const bigFrames: Array<{ offset: number; bytes: Uint8Array }> = []
  const bigGaps: Array<{ from: number; to: number }> = []
  const bigSummary = bigSession.attach(
    {
      output: (_s, offset, bytes) => bigFrames.push({ offset, bytes: bytes.slice() }),
      gap: (_s, from, to) => bigGaps.push({ from, to }),
      exited: () => {},
    },
    0,
    { requireGround: true },
  )
  expect(bigSummary.atGround).toBe(true)
  expect(bigGaps).toEqual([{ from: 0, to: 7 * RING_BYTES }])
  expect(bigFrames).toHaveLength(16)
  expect(bigFrames.every((frame) => frame.bytes.byteLength === 64 * 1024)).toBe(true)
  expect(bigFrames[0]!.offset).toBe(7 * RING_BYTES)
  expect(
    Buffer.concat(bigFrames.map((f) => f.bytes)).equals(eightMiB.subarray(7 * RING_BYTES)),
  ).toBe(true)
})
