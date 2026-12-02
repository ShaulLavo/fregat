import { timingSafeEqual } from 'node:crypto'
import { chmodSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { parseArgs } from 'node:util'
import type { PtyExit } from '@workspace/pty'
import { errorStringField } from '@workspace/contracts'
import * as v from 'valibot'

import {
  clientControlSchema,
  encodeControl,
  encodeOutput,
  ensureSocketDirectory,
  ensureToken,
  FrameDecoder,
  HOST_CAPABILITIES,
  HOST_CONNECT_TIMEOUT_MS,
  hostPaths,
  outputFrameByteLength,
  PROTOCOL_VERSION,
  RING_BYTES,
  type ClientControl,
  type Frame,
  type HostControl,
  type HostPaths,
} from './protocol'
import {
  HostSession,
  REPLAY_FRAME_BYTES,
  type ReplayEvent,
  type SessionSubscriber,
} from './session'
import { processStart, stopOutdatedTerminalHostForPaths } from './identity'
import { acquireHostLock } from './lock'
import { readReleaseInfoSync, releaseFileFor } from '../web/release'
import {
  flushObservability,
  initializeObservability,
  recordProcessInfo,
} from '../observability/runtime'

const DEFAULT_IDLE_MS = 30_000
const SHUTDOWN_GRACE_MS = 2_000
const RETAINED_EXITS = 32
const REPLAY_STALL_TIMEOUT_MS = 15_000
/** Unsent encoded bytes one connection may queue (socket buffer + deferred post-attach live frames). */
export const MAX_QUEUED_BYTES = 4 * RING_BYTES
/** Pause flushing queued session frames above this encoded watermark and resume on socket `drain`. */
const REPLAY_HIGH_WATER_BYTES = 256 * 1024
/** Max encoded wire size of a single bounded replay frame (<= 64 KiB payload + frame header). */
const MAX_REPLAY_FRAME_WIRE_BYTES = outputFrameByteLength(REPLAY_FRAME_BYTES)

type QueuedEvent =
  | {
      readonly kind: 'output'
      readonly offset: number
      readonly bytes: Uint8Array
      readonly wireBytes: number
      readonly live: boolean
    }
  | {
      readonly kind: 'control'
      readonly bytes: Uint8Array
      readonly wireBytes: number
      readonly live: boolean
    }

type SessionQueue = {
  readonly sessionId: number
  readonly events: Array<QueuedEvent | undefined>
  head: number
  liveWireBytes: number
  replayEvents: number
}

type SpawnControl = Extract<ClientControl, { type: 'spawn' }>
/** Why a launched host serves nothing and leaves. */
type Standdown = 'state-root-gone' | 'lock-held' | 'socket-answers'
type AttachControl = Extract<ClientControl, { type: 'attach' }>

/** Owns every PTY for one state root, so shells outlive the server that asked for them. */
class TerminalHost {
  private readonly sessions = new Map<number, HostSession>()
  private readonly byKey = new Map<string, HostSession>()
  private readonly exits = new Set<HostSession>()
  private readonly epoch = crypto.randomUUID()
  private readonly clients = new Set<HostConnection>()
  private readonly startedAt = new Date().toISOString()
  private readonly cgroup = readCgroup()
  private readonly build = readReleaseInfoSync(releaseFileFor(import.meta.dirname))
  private readonly paths: HostPaths
  private readonly token: Buffer
  private readonly idleMs: number
  private server: net.Server | null = null
  private lock: ReturnType<typeof acquireHostLock> = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private nextSession = 1
  private stopping = false
  private greeted = false

  constructor(paths: HostPaths, token: string, idleMs: number) {
    this.paths = paths
    this.token = Buffer.from(token)
    this.idleMs = idleMs
  }

  async listen(): Promise<Standdown | 'listening'> {
    ensureSocketDirectory(this.paths)
    this.lock = acquireHostLock(this.paths.directory)
    if (!this.lock && (await stopOutdatedTerminalHostForPaths(this.paths))) {
      this.lock = acquireHostLock(this.paths.directory)
    }
    if (!this.lock) return 'lock-held'
    if (await socketAnswers(this.paths.socket)) {
      this.lock.close()
      this.lock = null
      return 'socket-answers'
    }
    rmSync(this.paths.socket, { force: true })
    this.writeManifest()
    const server = net.createServer((socket) => this.accept(socket))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.paths.socket, () => resolve())
    })
    chmodSync(this.paths.socket, 0o600)
    this.server = server
    this.checkIdle()
    return 'listening'
  }

  hello(connection: HostConnection, token: string, version: number): HostControl {
    if (!this.tokenMatches(token))
      return { type: 'refused', reason: 'token', version: PROTOCOL_VERSION }
    if (version !== PROTOCOL_VERSION)
      return { type: 'refused', reason: 'version', version: PROTOCOL_VERSION }
    this.greeted = true
    this.clients.add(connection)
    this.checkIdle()
    return {
      type: 'hello',
      version: PROTOCOL_VERSION,
      capabilities: [...HOST_CAPABILITIES],
      pid: process.pid,
      cgroup: this.cgroup,
      startedAt: this.startedAt,
      build: this.build,
    }
  }

  spawn(connection: HostConnection, control: SpawnControl): HostControl {
    const [program, ...args] = control.command
    if (program === undefined)
      return { type: 'error', request: control.request, code: 'invalid', message: 'No command.' }
    const previous = this.byKey.get(control.key)
    // Built first: a spawn that throws leaves the key's current shell running.
    const id = this.nextSession++
    const session = new HostSession({
      id,
      epoch: `${this.epoch}:${id}`,
      key: control.key,
      command: [program, ...args],
      cwd: control.cwd,
      env: control.env,
      cols: control.cols,
      rows: control.rows,
      onExit: (ended) => this.ended(ended),
    })
    // A key names one shell: a spawn for a key that still has one replaces it.
    if (previous && !previous.exit) previous.pty.kill()
    this.sessions.set(session.id, session)
    this.byKey.set(session.key, session)
    session.subscribe(connection)
    this.writeManifest()
    this.checkIdle()
    return {
      type: 'spawned',
      request: control.request,
      key: session.key,
      session: session.id,
      epoch: session.epoch,
      pid: session.pid,
    }
  }

  attach(connection: HostConnection, control: AttachControl) {
    const session =
      control.session === undefined
        ? this.byKey.get(control.key)
        : this.sessions.get(control.session)
    if (
      !session ||
      session.key !== control.key ||
      (control.epoch && session.epoch !== control.epoch)
    ) {
      connection.send({
        type: 'error',
        request: control.request,
        code: 'unknown-key',
        message: 'No terminal with that key.',
      })
      return
    }
    session.attach(connection, control.from, {
      requireGround: control.requireGround === true,
      onAttached: (summary) =>
        connection.send({
          type: 'attached',
          ...summary,
          request: control.request,
          key: session.key,
          session: session.id,
          epoch: session.epoch,
          pid: session.pid,
        }),
    })
  }

  drained(id: number, epoch: string, offset: number) {
    const session = this.sessions.get(id)
    if (!session?.exit || session.epoch !== epoch || offset < session.offset) return
    this.forget(session)
  }

  session(id: number) {
    return this.sessions.get(id)
  }

  kill(id: number, signal?: NodeJS.Signals) {
    const session = this.sessions.get(id)
    if (!session || session.exit) return
    session.pty.kill(signal)
  }

  list() {
    return [...this.sessions.values()].map((session) => session.info())
  }

  disconnect(connection: HostConnection) {
    this.clients.delete(connection)
    for (const session of this.sessions.values()) session.unsubscribe(connection)
    this.checkIdle()
  }

  async shutdown() {
    if (this.stopping) return
    this.stopping = true
    const live = [...this.sessions.values()].filter((session) => !session.exit)
    for (const session of live) session.pty.kill()
    const exits = Promise.allSettled(live.map((session) => session.pty.exited))
    await Promise.race([exits, Bun.sleep(SHUTDOWN_GRACE_MS)])
    for (const client of this.clients) client.close()
    this.server?.close()
    rmSync(this.paths.socket, { force: true })
    // Keep identity and the lock until exit: teardown must observe this PID, and a new host must wait.
    process.exit(0)
  }

  private ended(session: HostSession) {
    this.exits.add(session)
    const oldest = this.exits.values().next().value
    if (this.exits.size > RETAINED_EXITS && oldest) this.forget(oldest)
    this.writeManifest()
    this.checkIdle()
  }

  private forget(session: HostSession) {
    this.sessions.delete(session.id)
    this.exits.delete(session)
    if (this.byKey.get(session.key) === session) this.byKey.delete(session.key)
  }

  private checkIdle() {
    const live = [...this.sessions.values()].some((session) => !session.exit)
    if (live || this.clients.size > 0) {
      if (this.idleTimer) clearTimeout(this.idleTimer)
      this.idleTimer = null
      return
    }
    // Before the first hello the launcher may still be polling; leaving sooner strands it.
    const wait = this.greeted ? this.idleMs : Math.max(this.idleMs, HOST_CONNECT_TIMEOUT_MS)
    this.idleTimer ??= setTimeout(() => void this.shutdown(), wait)
  }

  private tokenMatches(token: string) {
    const offered = Buffer.from(token)
    return offered.byteLength === this.token.byteLength && timingSafeEqual(offered, this.token)
  }

  private accept(socket: net.Socket) {
    if (this.stopping) {
      socket.destroy()
      return
    }
    new HostConnection(this, socket)
  }

  // Beside the socket, so a server that cannot speak this protocol can still name the shells.
  private writeManifest() {
    if (this.stopping) return
    const live = [...this.sessions.values()].filter((session) => !session.exit)
    const entries = live.map(({ key, pid, startedAt }) => ({ key, pid, startedAt }))
    const staging = `${this.paths.manifest}.${process.pid}`
    writeFileSync(
      staging,
      `${JSON.stringify({ hostPid: process.pid, processStart: processStart(process.pid), protocolVersion: PROTOCOL_VERSION, sessions: entries })}\n`,
      {
        mode: 0o600,
      },
    )
    renameSync(staging, this.paths.manifest)
  }
}

export class HostConnection implements SessionSubscriber {
  private readonly host: TerminalHost
  private readonly socket: net.Socket
  private readonly decoder = new FrameDecoder()
  // Insertion order serves as the round-robin queue across sessions with pending replay/live frames.
  private readonly queues = new Map<number, SessionQueue>()
  private readonly stallTimeoutMs: number
  private deferredLiveBytes = 0
  private deferredReplayEvents = 0
  private waitingForDrain = false
  private lastFlushedBytes = 0
  private stallTimer: ReturnType<typeof setInterval> | null = null
  private authenticated = false

  constructor(host: TerminalHost, socket: net.Socket, options?: { stallTimeoutMs?: number }) {
    this.host = host
    this.socket = socket
    this.stallTimeoutMs = options?.stallTimeoutMs ?? REPLAY_STALL_TIMEOUT_MS
    socket.on('data', (chunk) => this.receive(chunk))
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      this.clearQueues()
      this.host.disconnect(this)
    })
  }

  send(message: HostControl) {
    this.write(encodeControl(message))
  }

  close() {
    this.clearQueues()
    this.socket.destroy()
  }

  startReplay(session: HostSession, events: readonly ReplayEvent[]) {
    if (this.socket.destroyed) return
    const previous = this.queues.get(session.id)
    if (previous) {
      this.deferredLiveBytes -= previous.liveWireBytes
      this.deferredReplayEvents -= previous.replayEvents
      this.queues.delete(session.id)
    }
    if (events.length === 0) return
    const queued = events.map((event) => toQueuedReplayEvent(session, event))
    this.deferredReplayEvents += queued.length
    this.queues.set(session.id, {
      sessionId: session.id,
      events: queued,
      head: 0,
      liveWireBytes: 0,
      replayEvents: queued.length,
    })
    if (this.deferredLiveBytes + this.replayReserveBytes() > MAX_QUEUED_BYTES) {
      this.destroySocket()
      return
    }
    this.flushQueues()
  }

  output(session: HostSession, offset: number, bytes: Uint8Array) {
    if (this.socket.destroyed || bytes.byteLength === 0) return
    const queue = this.queueForLive(session.id)
    if (!queue) {
      this.write(encodeOutput(session.id, offset, bytes))
      return
    }
    for (let pos = 0; pos < bytes.byteLength; pos += REPLAY_FRAME_BYTES) {
      const end = Math.min(bytes.byteLength, pos + REPLAY_FRAME_BYTES)
      const slice = pos === 0 && end === bytes.byteLength ? bytes : bytes.subarray(pos, end)
      const ok = this.pushLive(queue, {
        kind: 'output',
        offset: offset + pos,
        bytes: slice,
        wireBytes: outputFrameByteLength(slice.byteLength),
        live: true,
      })
      if (!ok) return
    }
    this.flushQueues()
  }

  gap(session: HostSession, from: number, to: number) {
    this.deliverSessionControl(session.id, { type: 'gap', session: session.id, from, to })
  }

  exited(session: HostSession, exit: PtyExit) {
    this.deliverSessionControl(session.id, {
      type: 'exited',
      session: session.id,
      finalOffset: session.offset,
      exitCode: exit.exitCode,
      signal: exit.signal,
    })
  }

  private queueForLive(sessionId: number): SessionQueue | undefined {
    const existing = this.queues.get(sessionId)
    if (existing) return existing
    if (
      this.queues.size === 0 &&
      !this.waitingForDrain &&
      this.socket.writableLength < REPLAY_HIGH_WATER_BYTES
    ) {
      return undefined
    }
    const created: SessionQueue = {
      sessionId,
      events: [],
      head: 0,
      liveWireBytes: 0,
      replayEvents: 0,
    }
    this.queues.set(sessionId, created)
    return created
  }

  private deliverSessionControl(sessionId: number, message: HostControl) {
    if (this.socket.destroyed) return
    const encoded = encodeControl(message)
    const queue = this.queueForLive(sessionId)
    if (!queue) {
      this.write(encoded)
      return
    }
    const ok = this.pushLive(queue, {
      kind: 'control',
      bytes: encoded,
      wireBytes: encoded.byteLength,
      live: true,
    })
    if (ok) this.flushQueues()
  }

  private pushLive(queue: SessionQueue, event: QueuedEvent): boolean {
    if (this.socket.destroyed) return false
    queue.events.push(event)
    queue.liveWireBytes += event.wireBytes
    this.deferredLiveBytes += event.wireBytes
    const reserve = this.deferredReplayEvents > 0 ? this.replayReserveBytes() : 0
    if (
      this.socket.writableLength + this.deferredLiveBytes > MAX_QUEUED_BYTES ||
      this.deferredLiveBytes + reserve > MAX_QUEUED_BYTES
    ) {
      this.destroySocket()
      return false
    }
    return true
  }

  // Guarantees any replay frame fits once writableLength drains to writableHighWaterMark (so drain always fires).
  private replayReserveBytes() {
    return MAX_REPLAY_FRAME_WIRE_BYTES + Math.max(this.socket.writableHighWaterMark, 16 * 1024)
  }

  private shiftEvent(queue: SessionQueue): QueuedEvent {
    const event = queue.events[queue.head]!
    queue.events[queue.head] = undefined
    queue.head += 1
    if (event.live) {
      queue.liveWireBytes -= event.wireBytes
      this.deferredLiveBytes -= event.wireBytes
    } else {
      queue.replayEvents -= 1
      this.deferredReplayEvents -= 1
    }
    if (queue.head === queue.events.length) {
      queue.events.length = 0
      queue.head = 0
    } else if (queue.head >= 64 && queue.head * 2 >= queue.events.length) {
      queue.events.splice(0, queue.head)
      queue.head = 0
    }
    return event
  }

  private flushQueues() {
    if (this.socket.destroyed) {
      this.clearQueues()
      return
    }
    while (this.queues.size > 0) {
      if (this.socket.writableLength >= REPLAY_HIGH_WATER_BYTES) {
        this.waitForDrain()
        return
      }
      const queue = this.queues.values().next().value!
      const next = queue.events[queue.head]!
      const nextCost = next.live ? 0 : next.wireBytes
      if (this.socket.writableLength + this.deferredLiveBytes + nextCost > MAX_QUEUED_BYTES) {
        this.waitForDrain()
        return
      }
      const event = this.shiftEvent(queue)
      // Rotate after each bounded frame (<= 64 KiB) so a busy shell never starves other sessions.
      this.queues.delete(queue.sessionId)
      if (queue.head < queue.events.length) this.queues.set(queue.sessionId, queue)
      const encoded =
        event.kind === 'output'
          ? encodeOutput(queue.sessionId, event.offset, event.bytes)
          : event.bytes
      this.write(encoded)
      if (this.socket.destroyed) {
        this.clearQueues()
        return
      }
    }
    this.clearDrainWait()
  }

  private readonly onDrain = () => {
    this.clearDrainWait()
    this.flushQueues()
  }

  private flushedBytes() {
    return this.socket.bytesWritten - this.socket.writableLength
  }

  private waitForDrain() {
    if (this.waitingForDrain) return
    this.waitingForDrain = true
    this.lastFlushedBytes = this.flushedBytes()
    this.socket.once('drain', this.onDrain)
    this.stallTimer = setInterval(() => this.checkDrainProgress(), this.stallTimeoutMs)
    this.stallTimer.unref?.()
  }

  private checkDrainProgress() {
    if (!this.waitingForDrain || this.socket.destroyed) return
    const flushed = this.flushedBytes()
    if (flushed <= this.lastFlushedBytes) {
      this.destroySocket()
      return
    }
    this.lastFlushedBytes = flushed
    if (this.socket.writableLength < REPLAY_HIGH_WATER_BYTES) this.flushQueues()
  }

  private clearDrainWait() {
    if (this.waitingForDrain) {
      this.waitingForDrain = false
      this.socket.off('drain', this.onDrain)
    }
    if (this.stallTimer) {
      clearInterval(this.stallTimer)
      this.stallTimer = null
    }
  }

  private clearQueues() {
    this.clearDrainWait()
    this.queues.clear()
    this.deferredLiveBytes = 0
    this.deferredReplayEvents = 0
  }

  private destroySocket() {
    this.clearQueues()
    this.socket.destroy()
  }

  private write(bytes: Uint8Array) {
    if (this.socket.destroyed) return
    this.socket.write(bytes)
    // Closing unsubscribes this reader, so the output waits in the ring instead of in memory.
    if (this.socket.writableLength + this.deferredLiveBytes > MAX_QUEUED_BYTES) {
      this.destroySocket()
    }
  }

  private receive(chunk: Uint8Array | string) {
    try {
      for (const frame of this.decoder.push(chunk)) this.handle(frame)
    } catch (error) {
      this.send({ type: 'error', code: 'protocol', message: errorText(error) })
      this.socket.end()
    }
  }

  private handle(frame: Frame) {
    if (frame.type === 'output') return
    if (frame.type === 'input') {
      if (this.authenticated) this.host.session(frame.session)?.pty.write(frame.bytes)
      return
    }
    const parsed = v.safeParse(clientControlSchema, frame.message)
    if (!parsed.success) {
      this.send({ type: 'error', code: 'invalid', message: 'Unreadable control message.' })
      return
    }
    this.control(parsed.output)
  }

  private control(control: ClientControl) {
    if (control.type === 'hello') return this.hello(control)
    if (!this.authenticated) {
      this.socket.end()
      return
    }
    try {
      this.command(control)
    } catch (error) {
      const request = 'request' in control ? control.request : undefined
      this.send({ type: 'error', request, code: errorCode(error), message: errorText(error) })
    }
  }

  private hello(control: Extract<ClientControl, { type: 'hello' }>) {
    const reply = this.host.hello(this, control.token, control.version)
    this.send(reply)
    if (reply.type === 'refused') {
      this.socket.end()
      return
    }
    this.authenticated = true
  }

  private command(control: Exclude<ClientControl, { type: 'hello' }>) {
    if (control.type === 'spawn') return this.send(this.host.spawn(this, control))
    if (control.type === 'attach') return this.host.attach(this, control)
    if (control.type === 'drained')
      return this.host.drained(control.session, control.epoch, control.offset)
    if (control.type === 'list')
      return this.send({ type: 'list', request: control.request, sessions: this.host.list() })
    if (control.type === 'shutdown') return void this.host.shutdown()
    if (control.type === 'kill') return this.host.kill(control.session, control.signal)

    const session = this.host.session(control.session)
    if (!session || session.exit) return
    if (control.type === 'resize') return session.resize(control.cols, control.rows)
    if (control.type === 'redraw') return session.redraw(control.inBandResize)
    process.kill(session.pid, control.signal)
  }
}

function toQueuedReplayEvent(session: HostSession, event: ReplayEvent): QueuedEvent {
  if (event.kind === 'output') {
    return {
      kind: 'output',
      offset: event.offset,
      bytes: event.bytes,
      wireBytes: outputFrameByteLength(event.bytes.byteLength),
      live: false,
    }
  }
  const message: HostControl =
    event.kind === 'gap'
      ? { type: 'gap', session: session.id, from: event.from, to: event.to }
      : {
          type: 'exited',
          session: session.id,
          finalOffset: session.offset,
          exitCode: event.exit.exitCode,
          signal: event.exit.signal,
        }
  const encoded = encodeControl(message)
  return { kind: 'control', bytes: encoded, wireBytes: encoded.byteLength, live: false }
}

function socketAnswers(socketPath: string) {
  return new Promise<boolean>((resolve) => {
    const probe = net.connect(socketPath)
    probe.once('connect', () => {
      probe.destroy()
      resolve(true)
    })
    probe.once('error', () => resolve(false))
  })
}

function readCgroup() {
  if (process.platform !== 'linux') return null
  try {
    return readFileSync('/proc/self/cgroup', 'utf8').trim()
  } catch {
    return null
  }
}

function errorCode(error: unknown) {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
  return 'failed'
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Terminal host operation failed.'
}

function hostArguments() {
  const { values } = parseArgs({
    options: { 'state-root': { type: 'string' }, 'idle-ms': { type: 'string' } },
  })
  const stateRoot = values['state-root']
  if (!stateRoot) return null
  const idleMs = Number(values['idle-ms'] ?? DEFAULT_IDLE_MS)
  return { stateRoot, idleMs: Number.isFinite(idleMs) && idleMs >= 0 ? idleMs : DEFAULT_IDLE_MS }
}

async function main() {
  const options = hostArguments()
  if (!options) process.exit(2)
  initializeObservability(process.env, readReleaseInfoSync(releaseFileFor(import.meta.dirname)))
  process.title = 'platform-pty-host'
  const outcome = await start(options.stateRoot, options.idleMs)
  if (outcome === 'listening') return
  // The inherited file drain recreates its log directory, which may belong to the removed home.
  if (outcome === 'state-root-gone') process.exit(0)
  recordProcessInfo('terminal.host.standdown', { area: 'terminal', reason: outcome })
  await flushObservability()
  process.exit(0)
}

async function start(stateRoot: string, idleMs: number): Promise<Standdown | 'listening'> {
  // A racing launcher's loser can start after its home was removed; the home's owner creates it.
  if (!stateRootExists(stateRoot)) return 'state-root-gone'
  try {
    const paths = hostPaths(stateRoot)
    const host = new TerminalHost(paths, ensureToken(paths), idleMs)
    const outcome = await host.listen()
    if (outcome !== 'listening') return outcome
    process.on('SIGHUP', () => {})
    process.once('SIGTERM', () => void host.shutdown())
    process.once('SIGINT', () => void host.shutdown())
    return outcome
  } catch (error) {
    // The home can vanish between the check and the token, socket directory or lock it holds.
    if (!stateRootExists(stateRoot)) return 'state-root-gone'
    throw error
  }
}

// Only a missing root is gone: any other stat failure leaves the host to fail on its own terms.
function stateRootExists(stateRoot: string) {
  try {
    statSync(stateRoot)
    return true
  } catch (error) {
    return errorStringField(error, 'code') !== 'ENOENT'
  }
}

if (import.meta.main) await main()
