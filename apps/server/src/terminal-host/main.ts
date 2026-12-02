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
  PROTOCOL_VERSION,
  RING_BYTES,
  type ClientControl,
  type Frame,
  type HostControl,
  type HostPaths,
} from './protocol'
import { HostSession, type SessionSubscriber } from './session'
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
/** Unsent bytes one connection may queue; a slower reader is dropped and resumes from its offset. */
export const MAX_QUEUED_BYTES = 4 * RING_BYTES
/** Pause writing replay bursts above this watermark and resume on socket `drain`. */
const REPLAY_HIGH_WATER_BYTES = RING_BYTES

type QueuedFrame =
  | {
      readonly kind: 'output'
      readonly sessionId: number
      readonly offset: number
      readonly bytes: Uint8Array
      readonly liveBytes: number
    }
  | {
      readonly kind: 'control'
      readonly sessionId: number
      readonly bytes: Uint8Array
      readonly liveBytes: number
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
  private readonly queuedFrames: QueuedFrame[] = []
  private readonly queuedBySession = new Map<number, number>()
  private queuedHead = 0
  private queuedLiveBytes = 0
  private replaySessionId: number | null = null
  private waitingForDrain = false
  private stallTimer: ReturnType<typeof setTimeout> | null = null
  private authenticated = false

  constructor(host: TerminalHost, socket: net.Socket) {
    this.host = host
    this.socket = socket
    socket.on('data', (chunk) => this.receive(chunk))
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      this.clearQueue()
      this.host.disconnect(this)
    })
  }

  send(message: HostControl) {
    const encoded = encodeControl(message)
    if (this.replaySessionId !== null) {
      this.enqueueFrame({
        kind: 'control',
        sessionId: this.replaySessionId,
        bytes: encoded,
        liveBytes: 0,
      })
      return
    }
    this.write(encoded)
  }

  close() {
    this.clearQueue()
    this.socket.destroy()
  }

  replay(session: HostSession, deliver: () => void) {
    if (this.socket.destroyed) return
    this.replaySessionId = session.id
    try {
      deliver()
    } finally {
      this.replaySessionId = null
    }
    this.flushReplay()
  }

  output(session: HostSession, offset: number, bytes: Uint8Array) {
    if (this.replaySessionId === session.id) {
      this.enqueueFrame({ kind: 'output', sessionId: session.id, offset, bytes, liveBytes: 0 })
      return
    }
    if (this.hasQueuedForSession(session.id)) {
      this.enqueueLive({
        kind: 'output',
        sessionId: session.id,
        offset,
        bytes,
        liveBytes: bytes.byteLength,
      })
      return
    }
    this.write(encodeOutput(session.id, offset, bytes))
  }

  gap(session: HostSession, from: number, to: number) {
    this.sendSessionControl(session.id, { type: 'gap', session: session.id, from, to })
  }

  exited(session: HostSession, exit: PtyExit) {
    this.sendSessionControl(session.id, {
      type: 'exited',
      session: session.id,
      finalOffset: session.offset,
      exitCode: exit.exitCode,
      signal: exit.signal,
    })
  }

  private sendSessionControl(sessionId: number, message: HostControl) {
    const encoded = encodeControl(message)
    if (this.replaySessionId === sessionId) {
      this.enqueueFrame({ kind: 'control', sessionId, bytes: encoded, liveBytes: 0 })
      return
    }
    if (this.hasQueuedForSession(sessionId)) {
      this.enqueueLive({
        kind: 'control',
        sessionId,
        bytes: encoded,
        liveBytes: encoded.byteLength,
      })
      return
    }
    this.write(encoded)
  }

  private hasQueuedForSession(sessionId: number) {
    return (this.queuedBySession.get(sessionId) ?? 0) > 0
  }

  private enqueueFrame(frame: QueuedFrame) {
    this.queuedFrames.push(frame)
    this.queuedBySession.set(frame.sessionId, (this.queuedBySession.get(frame.sessionId) ?? 0) + 1)
  }

  private enqueueLive(frame: QueuedFrame) {
    if (this.socket.destroyed) return
    this.enqueueFrame(frame)
    this.queuedLiveBytes += frame.liveBytes
    if (this.socket.writableLength + this.queuedLiveBytes > MAX_QUEUED_BYTES) {
      this.socket.destroy()
      return
    }
    this.flushReplay()
  }

  private dequeueFrame(): QueuedFrame {
    const frame = this.queuedFrames[this.queuedHead]!
    this.queuedHead += 1
    this.queuedLiveBytes -= frame.liveBytes
    const remaining = (this.queuedBySession.get(frame.sessionId) ?? 1) - 1
    if (remaining <= 0) this.queuedBySession.delete(frame.sessionId)
    else this.queuedBySession.set(frame.sessionId, remaining)
    if (this.queuedHead === this.queuedFrames.length) {
      this.queuedFrames.length = 0
      this.queuedHead = 0
    } else if (this.queuedHead >= 64) {
      this.queuedFrames.splice(0, this.queuedHead)
      this.queuedHead = 0
    }
    return frame
  }

  private flushReplay() {
    if (this.socket.destroyed) {
      this.clearQueue()
      return
    }
    while (this.queuedHead < this.queuedFrames.length) {
      if (this.socket.writableLength >= REPLAY_HIGH_WATER_BYTES) {
        this.waitForDrain()
        return
      }
      const frame = this.dequeueFrame()
      const encoded =
        frame.kind === 'output'
          ? encodeOutput(frame.sessionId, frame.offset, frame.bytes)
          : frame.bytes
      this.socket.write(encoded)
      if (this.socket.writableLength + this.queuedLiveBytes > MAX_QUEUED_BYTES) {
        this.socket.destroy()
        return
      }
    }
    this.clearDrainWait()
  }

  private readonly onDrain = () => {
    this.clearDrainWait()
    this.flushReplay()
  }

  private waitForDrain() {
    if (this.waitingForDrain) return
    this.waitingForDrain = true
    this.socket.once('drain', this.onDrain)
    this.stallTimer = setTimeout(() => {
      if (this.waitingForDrain && !this.socket.destroyed) this.socket.destroy()
    }, REPLAY_STALL_TIMEOUT_MS)
    this.stallTimer.unref?.()
  }

  private clearDrainWait() {
    if (this.waitingForDrain) {
      this.waitingForDrain = false
      this.socket.off('drain', this.onDrain)
    }
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
  }

  private clearQueue() {
    this.clearDrainWait()
    this.queuedFrames.length = 0
    this.queuedHead = 0
    this.queuedLiveBytes = 0
    this.queuedBySession.clear()
  }

  private write(bytes: Uint8Array) {
    if (this.socket.destroyed) return
    this.socket.write(bytes)
    // Closing unsubscribes this reader, so the output waits in the ring instead of in memory.
    if (this.socket.writableLength + this.queuedLiveBytes > MAX_QUEUED_BYTES) this.socket.destroy()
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
