import { errorMessage, errorStringField, type SessionId } from '@workspace/contracts'
import { createStructuredError } from '../observability/structured-errors'
import type { PlatformDatabase } from '../db/client'
import {
  agentHistoryCleaned,
  deleteAgentHistory,
  GAP_MESSAGE,
  HISTORY_FLUSH_BYTES,
  TerminalHistory,
} from './history'
import { isNonEmptyString as isString } from '@workspace/utils/objects'
import { adaptWebSocket, webSocketQueryValue } from '../utils/websocket'
import { elapsedMs } from '@workspace/utils/timing'
import { terminalAgentLease, type AgentTerminalResolver } from './agent-launch'
import { decodeSessionKey, ownedByAgentSession, terminalSessionKey } from './session-key'
import { terminalSessionErrors } from './session-errors'
import type { TerminalExecutionLease, TerminalLeaseBoundary } from './lease'
import { TerminalModes } from './modes'
import * as v from 'valibot'
import {
  terminalOpenInputSchema,
  sessionIdSchema,
  type TerminalKillInput,
  type TerminalClearInput,
  type TerminalRestartInput,
  type TerminalOpenInput,
  type WorktreeId,
} from '@workspace/contracts'
import { realpathSync } from 'node:fs'
import type { Pty, SpawnPtyOptions } from '@workspace/pty'
import {
  parseTerminalClientMessage,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from '@workspace/contracts'

import {
  authenticateWebSocketData,
  holdWebSocket,
  releaseWebSocket,
  type AuthConfig,
} from '../auth'
import { FsError, isFsError } from '../fs/errors'
import type { WorkspacePaths } from '../fs/path'
import {
  limitText,
  operatorErrorSummary,
  recordProcessInfo,
  recordProcessWarning,
} from '../observability'
import {
  readForegroundProcessName,
  readShellHasCommand,
  type ForegroundProcessReader,
  type ShellCommandReader,
} from './foreground'
import { HostPty, hostPtyFactory, isMissingHostSession, TerminalHostClient } from './host-client'
import { terminalHostErrors, type HostSessionInfo } from '../terminal-host/protocol'
import { isTestProcess, platformHomePath } from '../home'

/** `key` names the shell in the terminal host, which a later server attaches to. */
export type TerminalPtyOptions = Omit<SpawnPtyOptions, 'onData'> & {
  readonly key: string
  readonly onData: (bytes: Uint8Array, offset?: number, epoch?: string) => void
  readonly onGap?: (from: number, to: number, epoch: string) => void
  readonly committedOffset?: (epoch: string) => number
}
export type TerminalPtyFactory = (options: TerminalPtyOptions) => Pty | Promise<Pty>

export type TerminalServiceOptions = {
  database: PlatformDatabase
  env?: NodeJS.ProcessEnv
  foregroundProcess?: ForegroundProcessReader
  /** Whether a shell runs any command; decides which shells count as idle. */
  shellCommand?: ShellCommandReader
  processPollMs?: number
  paths: WorkspacePaths
  resolveWorktree: (worktreeId: WorktreeId) => Promise<string>
  lifecycle: TerminalLeaseBoundary
  ptyFactory?: TerminalPtyFactory
  resolveAgentSession?: AgentTerminalResolver
  /** A lease already adopted at boot for a host session key; null when there is none to adopt. */
  resolveAdoptedLease?: (key: string) => Promise<TerminalExecutionLease | null>
  /** Test-only seam: a real host client already pointed at a throwaway state root. */
  hostClient?: TerminalHostClient
}

type TerminalConnection = {
  key: object
  close: () => void
  send: (message: string | Uint8Array) => void
}

type TerminalExitMessage = Extract<TerminalServerMessage, { type: 'exit' }>
type TerminalIoMessage = Exclude<TerminalClientMessage, { type: 'dispose' }>
type StartupFrame = Extract<TerminalServerMessage, { type: 'output' | 'warning' }>
type LeaseEnd =
  | { kind: 'open' }
  | { kind: 'ending'; completion: Promise<boolean> }
  | { kind: 'retryable'; message: string }
  | { kind: 'ended'; confirmedExit: boolean }

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const TERMINAL_PROCESS_POLL_MS = 1000
const HISTORY_FLUSH_MS = 250
const DRAIN_RETRY_MS = 1_000
const HISTORY_RETRIES = 8

export class TerminalService {
  private readonly database: PlatformDatabase
  private readonly env: NodeJS.ProcessEnv
  private readonly foregroundProcess: ForegroundProcessReader
  private readonly shellCommand: ShellCommandReader
  private readonly processPollMs: number
  private readonly paths: WorkspacePaths
  private readonly resolveWorktree: TerminalServiceOptions['resolveWorktree']
  private readonly resolveAgentSession: AgentTerminalResolver | undefined
  private readonly resolveAdoptedLease: TerminalServiceOptions['resolveAdoptedLease']
  private readonly lifecycle: TerminalLeaseBoundary
  private readonly opening = new WeakSet<object>()
  private readonly starts = new Map<string, Promise<void>>()
  private readonly persistentSessions = new Map<string, TerminalSession>()
  private readonly ptyFactory: TerminalPtyFactory
  private readonly host: TerminalHostClient | null
  private recovery: Promise<void> | null = null
  private readonly drainRetries = new Map<string, ReturnType<typeof setTimeout>>()
  private recoverySnapshot: Promise<readonly HostSessionInfo[] | null> | null = null
  private disposed = false

  constructor({
    database,
    env = process.env,
    foregroundProcess = readForegroundProcessName,
    shellCommand = readShellHasCommand,
    processPollMs = TERMINAL_PROCESS_POLL_MS,
    paths,
    resolveWorktree,
    lifecycle,
    resolveAgentSession,
    resolveAdoptedLease,
    ptyFactory,
    hostClient,
  }: TerminalServiceOptions) {
    this.database = database
    this.env = env
    this.foregroundProcess = foregroundProcess
    this.shellCommand = shellCommand
    this.processPollMs = processPollMs
    this.paths = paths
    this.resolveWorktree = resolveWorktree
    this.lifecycle = lifecycle
    this.resolveAgentSession = resolveAgentSession
    this.resolveAdoptedLease = resolveAdoptedLease
    const pty = terminalPtyFactory(ptyFactory, hostClient)
    this.host = pty.host
    this.ptyFactory = pty.factory
  }

  probeHost() {
    if (!this.host)
      throw terminalHostErrors.HOST_UNREACHABLE({ internal: { reason: 'no-retained-host' } })
    return this.host.probe()
  }

  hostInfo() {
    return this.host?.info() ?? null
  }

  /** Lease adoption and stream recovery share one boot snapshot, including an unreachable host. */
  listHostSessions(): Promise<readonly HostSessionInfo[] | null> {
    if (!this.host) return Promise.resolve(null)
    this.recoverySnapshot ??= this.host.list().catch((error: unknown) => {
      recordProcessWarning('terminal.host.list_failed', {
        area: 'terminal',
        error: operatorErrorSummary(error),
      })
      return null
    })
    return this.recoverySnapshot
  }

  /**
   * Brings back the byte stream for every shell the host kept alive while this process was
   * down. Each host session is either reattached (a matching worktree and adopted lease exist)
   * or killed as an orphan; either way it is handled once.
   */
  reattach() {
    this.recovery ??= this.recoverHostSessions()
    return this.recovery
  }

  private async recoverHostSessions() {
    if (!this.host) return
    const infos = await this.listHostSessions()
    if (!infos) return
    for (const info of infos) await this.recoverSession(info)
  }

  private async recoverSession(info: HostSessionInfo, attempt = 0) {
    try {
      await this.reattachSession(info)
    } catch (error) {
      if (attempt === 0)
        recordProcessWarning('terminal.host.recovery_failed', {
          area: 'terminal',
          key: info.key,
          session: info.session,
          error,
        })
      if (info.exited && attempt < HISTORY_RETRIES) this.retryDrain(info, attempt + 1)
    }
  }

  private retryDrain(info: HostSessionInfo, attempt: number) {
    if (this.disposed || this.drainRetries.has(info.key)) return
    const timer = setTimeout(() => {
      this.drainRetries.delete(info.key)
      if (this.disposed) return
      void this.runExclusive(info.key, () => this.recoverSession(info, attempt))
    }, DRAIN_RETRY_MS)
    timer.unref()
    this.drainRetries.set(info.key, timer)
  }

  private cancelDrain(key: string) {
    const timer = this.drainRetries.get(key)
    if (timer) clearTimeout(timer)
    this.drainRetries.delete(key)
  }

  private async reattachSession(info: HostSessionInfo) {
    const decoded = decodeSessionKey(info.key)
    if (!decoded) return this.orphan(info, 'unreadable-key')
    if (decoded.kind === 'agent') {
      const sessionId = v.safeParse(sessionIdSchema, decoded.sessionId)
      if (sessionId.success && agentHistoryCleaned(this.database, sessionId.output)) return
    }
    const root = await this.resolveWorktree(decoded.worktreeId)
      .then((path) => this.resolveRoot(path))
      .catch(() => null)
    if (!root) return this.orphan(info, 'worktree-missing')
    const lease =
      (await this.resolveAdoptedLease?.(info.key).catch(async (error: unknown) => {
        if (!info.exited) await this.host?.killSession(info.session).catch(() => {})
        throw error
      })) ?? null
    if (info.exited) {
      if (await this.drainExited(info)) await lease?.end()
      return
    }
    if (!lease) return this.orphan(info, 'lease-missing')
    try {
      if (await this.resumeSession(info, decoded, root, lease)) return
    } catch (error) {
      await this.discard(info, lease).catch((cleanupError: unknown) =>
        recordProcessWarning('terminal.host.recovery_cleanup_failed', {
          area: 'terminal',
          key: info.key,
          session: info.session,
          error: cleanupError,
        }),
      )
      throw error
    }
    await this.discard(info, lease)
  }

  private async resumeSession(
    info: HostSessionInfo,
    decoded: { worktreeId: WorktreeId; sessionId: string },
    root: { absolutePath: string; relativePath: string },
    lease: TerminalExecutionLease,
  ) {
    const history = new TerminalHistory(this.database, info.key)
    const session = new TerminalSession({
      history,
      lease,
      cwd: root.absolutePath,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      worktreeId: decoded.worktreeId,
      env: this.env,
      foregroundProcess: this.foregroundProcess,
      processPollMs: this.processPollMs,
      command: undefined,
      key: info.key,
      onDispose: () => this.persistentSessions.delete(info.key),
      ptyFactory: this.ptyFactory,
      rootPath: root.relativePath,
      sessionId: decoded.sessionId,
    })
    if (!(await session.reattach(this.host as TerminalHostClient, info))) return false
    this.persistentSessions.set(info.key, session)
    return true
  }

  private async discard(info: HostSessionInfo, lease: TerminalExecutionLease) {
    await this.host?.killSession(info.session)
    await lease.end()
  }

  private async drainExited(info: HostSessionInfo) {
    if (!this.host) return false
    const history = new TerminalHistory(this.database, info.key)
    if (history.epoch !== null && history.epoch !== info.epoch) return false
    history.beginEpoch(info.epoch)
    const attempt: { failure?: { error: unknown } } = {}
    const pty = await this.host
      .attach({
        key: info.key,
        session: info.session,
        epoch: info.epoch,
        from: history.offset,
        committedOffset: () => history.offset,
        onData: (data, offset, epoch) => {
          if (attempt.failure) return
          try {
            bufferTerminalOutput(history, epoch, offset, data)
          } catch (error) {
            attempt.failure = { error }
          }
        },
        onGap: (from, to, epoch) => history.gap(epoch, from, to),
      })
      .catch((error: unknown) => {
        if (!isMissingHostSession(error)) throw error
        return null
      })
    if (pty) await pty.exited
    if (!pty) history.gap(info.epoch, history.offset, info.offset)
    if (attempt.failure) throw attempt.failure.error
    history.flush(pty?.finalOffset ?? info.offset)
    if (history.offset < (pty?.finalOffset ?? info.offset)) return false
    pty?.acknowledgeDrain(history.offset)
    return true
  }

  private async historyForOpen(key: string) {
    const history = new TerminalHistory(this.database, key)
    if (
      !this.host ||
      history.epoch === null ||
      (history.finalOffset !== null && history.offset >= history.finalOffset)
    )
      return history
    const sessions = await this.host.list().catch(() => [])
    const exited = sessions.find(
      (info) => info.key === key && info.epoch === history.epoch && info.exited,
    )
    if (!exited) return history
    if (!(await this.drainExited(exited))) return history
    this.cancelDrain(key)
    return new TerminalHistory(this.database, key)
  }

  private async orphan(info: HostSessionInfo, reason: string) {
    await this.host?.killSession(info.session)
    recordProcessWarning('terminal.host.orphan_killed', {
      area: 'terminal',
      operation: 'reattach',
      hostPid: this.host?.info()?.pid,
      cgroup: this.host?.info()?.cgroup,
      protocol: this.host?.info()?.version,
      keyCount: 1,
      reason,
      pid: info.pid,
      key: info.key,
    })
  }

  /** Ends a shell no panel is attached to; a mounted panel sends `dispose` over its own socket. */
  kill({ worktreeId, terminalId }: TerminalKillInput) {
    return this.killSession(terminalSessionKey(worktreeId, terminalId))
  }

  private async killSession(key: string) {
    let killed = false
    await this.runExclusive(key, async () => {
      const session = this.persistentSessions.get(key)
      if (!session) {
        new TerminalHistory(this.database, key).clear()
        this.cancelDrain(key)
        return
      }
      await session.dispose({ kill: true, deleteHistory: true })
      this.assertDisposed(key, session)
      killed = true
    })
    return { killed }
  }

  /**
   * Ends a deleted session's own agent terminals and their saved history. Ordinary shells belong
   * to the worktree and outlive any one session, so they stay.
   */
  async closeSessionTerminals(sessionId: SessionId) {
    if (agentHistoryCleaned(this.database, sessionId)) return { closed: 0 }
    // Shells the host kept across a restart are resumed, or their final output saved, by recovery.
    await this.reattach().catch(() => {})
    let closed = await this.killUnrecoveredAgentShells(sessionId)
    // Rescan until empty: an open may register while a disposal awaits. The last scan and the
    // cleanup marker run without an await between them, and later opens refuse on the marker.
    for (let owned = this.agentSessions(sessionId); owned.length > 0;) {
      for (const [key, session] of owned) {
        await this.runExclusive(key, async () => {
          await session.dispose({ kill: true, deleteHistory: true })
          this.assertDisposed(key, session)
        })
        closed++
      }
      owned = this.agentSessions(sessionId)
    }
    deleteAgentHistory(this.database, sessionId)
    return { closed }
  }

  /**
   * Ends the worktree's shells that run no command, keeping their saved output; a shell with a
   * foreground, background or suspended job stays. The one case where a worktree shell does not
   * outlive its sessions: the orchestration calls it once no live session uses the worktree.
   */
  async closeIdleWorktreeShells(worktreeId: WorktreeId) {
    let closed = 0
    for (const [key, session] of [...this.persistentSessions]) {
      const decoded = decodeSessionKey(key)
      if (decoded?.kind !== 'shell' || decoded.worktreeId !== worktreeId) continue
      await this.runExclusive(key, async () => {
        if (this.persistentSessions.get(key) !== session) return
        if (await session.closeIfIdle(this.shellCommand)) closed++
      })
    }
    return { closed }
  }

  // With no boot listing, recovery left every host shell alone; the deleted session's are killed here.
  private async killUnrecoveredAgentShells(sessionId: SessionId) {
    if (!this.host || (await this.listHostSessions())) return 0
    const stray = (await this.host.list()).filter(
      (info) => ownedByAgentSession(info.key, sessionId) && !this.persistentSessions.has(info.key),
    )
    for (const info of stray) await this.host.killSession(info.session)
    return stray.length
  }

  private assertDisposed(key: string, session: TerminalSession) {
    if (this.persistentSessions.get(key) !== session) return
    throw createStructuredError({
      code: 'terminal.CLEANUP_UNCONFIRMED',
      status: 500,
      message: 'The terminal did not close cleanly.',
      why: 'Its shell or saved output could not be cleaned up.',
      fix: 'Reconnect the terminal, then close it again.',
    })
  }

  async clear({ worktreeId, terminalId }: TerminalClearInput) {
    const key = terminalSessionKey(worktreeId, terminalId)
    await this.runExclusive(key, async () => {
      const session = this.persistentSessions.get(key)
      if (session) {
        session.clearHistory()
        return
      }
      const history = new TerminalHistory(this.database, key)
      history.clear(history.epoch === null ? undefined : history.offset)
    })
    return { cleared: true }
  }

  async restart({ worktreeId, terminalId }: TerminalRestartInput) {
    const key = terminalSessionKey(worktreeId, terminalId)
    await this.runExclusive(key, async () => {
      const root = this.resolveRoot(await this.resolveWorktree(worktreeId))
      if (!root)
        throw createStructuredError({
          code: 'terminal.WORKTREE_UNAVAILABLE',
          status: 409,
          message: 'Terminal worktree is unavailable.',
          why: 'The worktree folder cannot be opened.',
          fix: 'Restore the worktree before restarting this terminal.',
        })
      const previous = this.persistentSessions.get(key)
      const attempt = new TerminalRestartAttempt(previous)
      await attempt.run(() => this.createReplacement(key, worktreeId, terminalId, root, previous))
    })
    return { restarted: true }
  }

  private async createReplacement(
    key: string,
    worktreeId: WorktreeId,
    terminalId: string,
    root: { absolutePath: string; relativePath: string },
    previous: TerminalSession | undefined,
  ) {
    const history = new TerminalHistory(this.database, key)
    const execution = await this.sessionExecution(worktreeId, key, undefined)
    try {
      history.clear()
      this.cancelDrain(key)
    } catch (error) {
      await execution.lease.end()
      throw error
    }
    const session = new TerminalSession({
      history,
      lease: execution.lease,
      cwd: root.absolutePath,
      cols: previous?.dimensions.cols ?? DEFAULT_COLS,
      rows: previous?.dimensions.rows ?? DEFAULT_ROWS,
      worktreeId,
      env: execution.env,
      foregroundProcess: this.foregroundProcess,
      processPollMs: this.processPollMs,
      command: execution.command,
      key,
      onDispose: () => this.persistentSessions.delete(key),
      ptyFactory: this.ptyFactory,
      rootPath: root.relativePath,
      sessionId: terminalId,
    })
    this.persistentSessions.set(key, session)
    return session
  }

  private agentSessions(sessionId: SessionId) {
    return [...this.persistentSessions].filter(([key]) => ownedByAgentSession(key, sessionId))
  }

  private runExclusive(key: string, operation: () => Promise<void>) {
    const previous = this.starts.get(key)
    const next = Promise.resolve(this.recovery)
      .catch(() => {})
      .then(() => previous?.catch(() => {}))
      .then(operation)
    this.starts.set(key, next)
    return next.finally(() => {
      if (this.starts.get(key) === next) this.starts.delete(key)
    })
  }

  routes(auth: AuthConfig) {
    return {
      open: (ws: unknown) => this.open(ws, auth),
      message: (ws: unknown, message: unknown) => this.message(ws, message),
      close: (ws: unknown) => this.close(ws),
    }
  }

  /** Detaches every session so its shell keeps running in the host; a user close still kills it. */
  async dispose() {
    this.disposed = true
    for (const timer of this.drainRetries.values()) clearTimeout(timer)
    this.drainRetries.clear()
    await Promise.allSettled([this.recovery].concat(Array.from(this.starts.values())))
    for (const session of this.persistentSessions.values()) session.detachFromHost()
    this.persistentSessions.clear()
    this.host?.close()
  }

  hasWorktreeRuntime(worktreeId: WorktreeId) {
    return [...this.persistentSessions.values()].some(
      (session) => session.worktreeId === worktreeId,
    )
  }

  private async open(ws: unknown, auth: AuthConfig) {
    const socket = terminalWebSocketObject(ws)
    if (!socket) return
    const authError = authenticateWebSocketData(socket.data, auth)
    if (authError) {
      recordProcessWarning('terminal.session.rejected', {
        area: 'terminal',
        errorCode: authError.code,
        operation: 'open',
        outcome: 'auth_failed',
        status: authError.statusCode,
      })
      socket.close(1008, 'unauthorized')
      return
    }

    if (this.disposed || !socket.input) {
      socket.close()
      return
    }
    holdWebSocket(socket.data, auth, () => socket.close(1008, 'device removed'))
    this.opening.add(socket.key)
    const root = await this.resolveWorktree(socket.input.worktreeId)
      .then((worktreePath) => this.resolveRoot(worktreePath))
      .catch((error: unknown) => {
        recordProcessWarning('terminal.session.rejected', {
          area: 'terminal',
          operation: 'open',
          outcome: 'invalid_worktree',
          error,
        })
        return null
      })
    if (!this.opening.has(socket.key)) return
    if (this.disposed) {
      socket.close()
      return
    }
    if (!root) {
      recordProcessWarning('terminal.session.rejected', {
        area: 'terminal',
        operation: 'open',
        outcome: 'invalid_root',
      })
      socket.close(1008, 'invalid-root')
      return
    }

    const connection: TerminalConnection = {
      key: socket.key,
      close: socket.close,
      send: socket.send,
    }
    const sessionId = socket.input.agentSessionId ?? socket.input.terminalId
    const worktreeId = socket.input.worktreeId
    const sessionKey = terminalSessionKey(worktreeId, sessionId, socket.input.agentSessionId)
    const start = this.runExclusive(sessionKey, () =>
      this.openSession({
        sessionKey,
        worktreeId,
        sessionId,
        root,
        socket,
        connection,
      }),
    )
    try {
      await start
    } catch (error) {
      recordProcessWarning('terminal.session.rejected', {
        area: 'terminal',
        operation: 'open',
        outcome: 'start_failed',
        errorCode: errorStringField(error, 'code') ?? null,
        error: errorMessage(error),
      })
      socket.send(JSON.stringify({ type: 'error', message: terminalSpawnErrorMessage(error) }))
      socket.close(1008, 'worktree-unavailable')
    } finally {
      this.opening.delete(socket.key)
    }
  }

  private async openSession({
    sessionKey,
    worktreeId,
    sessionId,
    root,
    socket,
    connection,
  }: {
    sessionKey: string
    worktreeId: WorktreeId
    sessionId: string
    root: { absolutePath: string; relativePath: string }
    socket: NonNullable<ReturnType<typeof terminalWebSocketObject>>
    connection: TerminalConnection
  }) {
    if (this.disposed || !this.opening.has(socket.key)) return
    const existing = this.persistentSessions.get(sessionKey)
    if (existing) {
      socketSessions.set(socket.key, existing)
      existing.attach(connection)
      return
    }

    if (this.disposed) return
    const history = await this.historyForOpen(sessionKey)
    const execution = await this.sessionExecution(
      worktreeId,
      sessionKey,
      socket.input?.agentSessionId,
    )
    const lease = execution.lease
    if (this.disposed || !this.opening.has(socket.key)) {
      await lease.end()
      return
    }
    const agentSessionId = socket.input?.agentSessionId
    if (agentSessionId && agentHistoryCleaned(this.database, agentSessionId)) {
      await lease.end()
      socket.close(1008, 'session-deleted')
      return
    }
    const session = new TerminalSession({
      history,
      lease,
      cwd: root.absolutePath,
      cols: socket.input?.cols ?? DEFAULT_COLS,
      rows: socket.input?.rows ?? DEFAULT_ROWS,
      worktreeId,
      env: execution.env,
      foregroundProcess: this.foregroundProcess,
      processPollMs: this.processPollMs,
      command: execution.command,
      key: sessionKey,
      onDispose: () => this.persistentSessions.delete(sessionKey),
      ptyFactory: this.ptyFactory,
      rootPath: root.relativePath,
      sessionId,
    })
    this.persistentSessions.set(sessionKey, session)
    socketSessions.set(socket.key, session)
    if (await session.start(connection)) {
      await session.activate()
      return
    }

    await session.dispose({ kill: false })
    socketSessions.delete(socket.key)
    socket.close()
  }

  private async sessionExecution(
    worktreeId: WorktreeId,
    key: string,
    sessionId: TerminalOpenInput['agentSessionId'],
  ): Promise<{
    lease: TerminalExecutionLease
    env: NodeJS.ProcessEnv
    command?: readonly [string, ...string[]]
  }> {
    const lease = await this.lifecycle.begin(worktreeId, key)
    if (!sessionId) return { lease, env: this.env }
    try {
      if (!this.resolveAgentSession)
        throw terminalSessionErrors.TERMINAL_UNSUPPORTED({
          internal: { at: 'terminal-service', sessionId, worktreeId, reason: 'no-resolver' },
        })
      const launch = await this.resolveAgentSession({
        sessionId,
        worktreeId,
        terminalLeaseId: lease.terminalLeaseId,
        runtimeEpoch: lease.runtimeEpoch,
      })
      return { lease: terminalAgentLease(lease, launch), env: launch.env, command: launch.command }
    } catch (error) {
      await lease.end()
      throw error
    }
  }

  private message(ws: unknown, message: unknown) {
    const socket = terminalWebSocketObject(ws)
    if (!socket) return

    const session = socketSessions.get(socket.key)
    if (!session) return

    const parsed = parseTerminalClientMessage(message)
    if (!parsed) return
    if (parsed.type === 'dispose') {
      void this.killSession(session.key).catch((error: unknown) =>
        recordProcessWarning('terminal.session.socket_dispose_failed', {
          area: 'terminal',
          key: session.key,
          error: operatorErrorSummary(error),
        }),
      )
      return
    }
    session.handleMessage(parsed)
  }

  private close(ws: unknown) {
    const socket = terminalWebSocketObject(ws)
    if (!socket) return

    this.opening.delete(socket.key)
    releaseWebSocket(socket.data)
    const session = socketSessions.get(socket.key)
    socketSessions.delete(socket.key)
    session?.detach(socket.key)
  }

  private resolveRoot(root: string) {
    try {
      const canonicalPath = realpathSync(root)
      this.paths.assertRealInside(canonicalPath)
      return {
        absolutePath: canonicalPath,
        relativePath: this.paths.toRealRelative(canonicalPath),
      }
    } catch (error) {
      if (isFsError(error)) return null

      throw error
    }
  }
}

class TerminalSession {
  readonly worktreeId: WorktreeId
  private readonly lease: TerminalExecutionLease
  private leaseEnd: LeaseEnd = { kind: 'open' }
  private termination: Promise<boolean> | null = null
  private cols: number
  private rows: number
  private readonly cwd: string
  private readonly env: NodeJS.ProcessEnv
  private readonly foregroundProcess: ForegroundProcessReader
  private readonly processPollMs: number
  private readonly command: readonly [string, ...string[]] | undefined
  readonly key: string
  private readonly onDispose: (session: TerminalSession) => void
  private readonly ptyFactory: TerminalPtyFactory
  private readonly rootPath: string
  private readonly sessionId: string
  private readonly history: TerminalHistory
  private readonly modes = new TerminalModes()
  private readonly connections = new Map<object, TerminalConnection>()
  private viewerCount = 0
  private completion = Promise.resolve(false)
  private processTimer: ReturnType<typeof setTimeout> | null = null
  private processName: string | null = null
  private deleteHistoryOnDispose = false
  private restartOwner: TerminalRestartAttempt | null = null
  private startupReceiver: ((frame: StartupFrame) => void) | null = null
  private errorMessage: string | null = null
  private exitCode: number | null = null
  private exitSignal: NodeJS.Signals | null = null
  // Our own teardown signal exits 129 (SIGHUP) or 137 (SIGKILL); that exit is a close.
  private closeRequested = false
  private inputBytes = 0
  private inputMessageCount = 0
  private openedAt = performance.now()
  private outputBytes = 0
  private outputMessageCount = 0
  private pty: Pty | null = null
  // Output that lands while the spawn is awaited waits until `ready` and the replay are sent.
  private startupOutput: { data: Uint8Array; offset?: number; epoch?: string }[] | null = null
  private liveThrough = 0
  private historyTimer: ReturnType<typeof setTimeout> | null = null
  private historyFailed = false
  private expeditedFlush = false
  private historyRetries = 0
  private hostHistoryUnavailable = false
  private replaying = false
  private historyStopped = false
  private resizeCount = 0
  private serverMessageCount = 0
  private shell: string | null = null

  constructor({
    history,
    lease,
    cwd,
    cols,
    rows,
    worktreeId,
    env,
    foregroundProcess,
    processPollMs,
    command,
    key,
    onDispose,
    ptyFactory,
    rootPath,
    sessionId,
  }: {
    history: TerminalHistory
    lease: TerminalExecutionLease
    cwd: string
    cols: number
    rows: number
    worktreeId: WorktreeId
    env: NodeJS.ProcessEnv
    foregroundProcess: ForegroundProcessReader
    processPollMs: number
    command?: readonly [string, ...string[]]
    key: string
    onDispose: (session: TerminalSession) => void
    ptyFactory: TerminalPtyFactory
    rootPath: string
    sessionId: string
  }) {
    this.history = history
    this.lease = lease
    this.cols = cols
    this.rows = rows
    this.cwd = cwd
    this.worktreeId = worktreeId
    this.env = env
    this.foregroundProcess = foregroundProcess
    this.processPollMs = processPollMs
    this.command = command
    this.key = key
    this.onDispose = onDispose
    this.ptyFactory = ptyFactory
    this.rootPath = rootPath
    this.sessionId = sessionId
  }

  get dimensions() {
    return { cols: this.cols, rows: this.rows }
  }

  get acceptsViewers() {
    return this.leaseEnd.kind === 'open' && this.termination === null && this.exitCode === null
  }

  holdViewersForRestart(owner: TerminalRestartAttempt) {
    this.restartOwner = owner
  }

  async settleAbandonedRestart(owner: TerminalRestartAttempt) {
    if (this.restartOwner !== owner) return
    if (this.exitCode !== null) {
      await this.completion
      this.restartOwner = null
      if (owner.deferredExit) this.emit(owner.deferredExit)
      this.closeConnections()
      return
    }
    this.restartOwner = null
    if (this.leaseEnd.kind === 'retryable') this.reportFinalizationFailure(this.leaseEnd.message)
  }

  transferViewersForRestart() {
    this.restartOwner = null
    const viewers = Array.from(this.connections.values())
    this.connections.clear()
    return viewers
  }

  captureRestartFrames(receiver: ((frame: StartupFrame) => void) | null) {
    this.startupReceiver = receiver
  }

  admitRestartViewers(viewers: readonly TerminalConnection[], frames: readonly StartupFrame[]) {
    for (const connection of viewers) {
      this.setConnection(connection)
      socketSessions.set(connection.key, this)
    }
    this.emit({ type: 'cleared' })
    this.emitReady(false)
    // Keep capturing while sending these frames. A viewer can trigger output while acknowledging ready.
    for (const frame of frames) this.broadcast(frame)
    this.captureRestartFrames(null)
    this.emit({ type: 'replay-complete' })
    this.scheduleProcessPoll()
  }

  async activate() {
    try {
      await this.lease.activate()
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  async start(connection?: TerminalConnection) {
    if (connection) this.setConnection(connection)
    this.startupOutput = []
    const spawnResult = await this.spawnPty()
    const startupOutput = this.startupOutput
    this.startupOutput = null
    if (!spawnResult) return false
    if (!this.acceptsViewers) {
      spawnResult.pty.kill()
      return false
    }

    this.pty = spawnResult.pty
    this.completion = this.watchExit(this.pty)
    try {
      this.startHistory(this.pty instanceof HostPty ? this.pty.epoch : crypto.randomUUID())
    } catch (error) {
      this.stopSavingHistory()
      throw error
    }
    this.shell = spawnResult.shell
    if (connection) {
      const restoredHistory = this.history.hasOutput
      for (const data of this.history.values()) this.send(connection, { type: 'output', data })
      this.emitReady(restoredHistory)
      this.send(connection, { type: 'replay-complete' })
    }
    for (const { data, offset, epoch } of startupOutput) this.handleOutput(data, offset, epoch)
    this.scheduleProcessPoll()
    return true
  }

  private watchExit(pty: Pty) {
    return pty.exited.then(
      ({ exitCode, signal }) => {
        this.exitCode = exitCode
        this.exitSignal = signal
        const exit = { type: 'exit', exitCode } as const
        if (this.restartOwner) this.restartOwner.deferExit(exit)
        else this.emit(exit)
        return this.dispose({ kill: false })
      },
      (error: unknown) => this.handlePtyFailure(error),
    )
  }

  /** Resumes a shell the host kept running while the server was down; nobody is connected yet. */
  async reattach(host: TerminalHostClient, info: HostSessionInfo) {
    this.startHistory(info.epoch)
    const pty = await host
      .attach({
        key: this.key,
        session: info.session,
        epoch: info.epoch,
        from: this.history.offset,
        committedOffset: (epoch) => this.committedOffset(epoch),
        onData: (data, offset, epoch) => this.handleOutput(data, offset, epoch),
        onGap: (from, to, epoch) => this.handleGap(from, to, epoch),
      })
      .catch(() => null)
    if (!pty) return false

    this.pty = pty
    this.shell = this.command?.[0] ?? terminalShellCandidates(this.env)[0] ?? 'shell'
    this.completion = this.watchExit(pty)
    return true
  }

  /** Drops this server's connection to the host without touching the lease or the shell. */
  detachFromHost() {
    this.cancelProcessPoll()
    try {
      this.history.flush()
    } catch (error) {
      this.reportHistoryFailure(error)
    }
    this.stopSavingHistory()
    this.closeConnections()
  }

  attach(connection: TerminalConnection) {
    if (this.leaseEnd.kind === 'retryable') {
      this.setConnection(connection)
      void this.dispose({ kill: false })
      return
    }
    if (!this.acceptsViewers) {
      connection.close()
      return
    }

    this.setConnection(connection)
    if (this.shell !== null)
      this.send(connection, {
        type: 'ready',
        cwd: this.cwd,
        shell: this.shell,
        restoredHistory: false,
      })
    const cutoff = this.liveThrough
    for (const data of this.history.values()) this.send(connection, { type: 'output', data })
    if (this.history.pendingOffset < cutoff)
      this.send(connection, { type: 'output', data: GAP_MESSAGE })
    this.send(connection, { type: 'replay-complete' })
    if (this.processName !== null)
      this.send(connection, { type: 'process', name: this.processName })
    if (this.pty instanceof HostPty) this.pty.redraw(this.modes.inBandResize)
    this.scheduleProcessPoll()
  }

  detach(key: object) {
    if (!this.connections.delete(key) || this.connections.size > 0) return
    this.cancelProcessPoll()
  }

  // Polled only while someone is watching: a detached shell has no title to keep fresh.
  private scheduleProcessPoll() {
    if (this.processTimer || !this.pty || this.connections.size === 0) return

    this.processTimer = setTimeout(() => {
      this.processTimer = null
      void this.pollProcess()
    }, this.processPollMs)
    this.processTimer.unref?.()
  }

  /**
   * Kills the shell when it runs no command and nothing was typed or printed while that was
   * checked: a command started during the check may miss the process table, but its input or
   * echo lands. Its saved output stays.
   */
  async closeIfIdle(shellCommand: ShellCommandReader) {
    const pty = this.pty
    if (!pty || !this.acceptsViewers) return false
    const mark = this.activityMark()
    if (await shellCommand(pty.pid)) return false
    if (this.pty !== pty || !this.acceptsViewers) return false
    if (this.activityMark() !== mark) return false
    await this.dispose({ kill: true })
    return true
  }

  // Both counters only grow, so the sum changes when either does.
  private activityMark() {
    return this.inputMessageCount + this.outputMessageCount
  }

  private async pollProcess() {
    const pty = this.pty
    if (!pty || !this.acceptsViewers) return

    const name = await this.foregroundProcess(pty.pid)
    if (this.pty !== pty || !this.acceptsViewers) return
    if (name !== this.processName) {
      this.processName = name
      this.emit({ type: 'process', name })
    }
    this.scheduleProcessPoll()
  }

  private cancelProcessPoll() {
    if (this.processTimer) clearTimeout(this.processTimer)
    this.processTimer = null
  }

  clearHistory() {
    this.history.clear(this.liveThrough)
    this.historyFailed = false
    this.historyRetries = 0
    this.emit({ type: 'cleared' })
  }

  handleMessage(parsed: TerminalIoMessage) {
    if (!this.acceptsViewers || !this.pty) return
    this.recordClientMessage(parsed)

    try {
      if (parsed.type === 'resize') {
        this.cols = parsed.cols
        this.rows = parsed.rows
      }
      handleTerminalClientMessage(this.pty, parsed)
      if (parsed.type === 'resize') this.reportResize(parsed.cols, parsed.rows)
    } catch (error) {
      recordProcessWarning('terminal.session.input_failed', {
        area: 'terminal',
        worktreeId: this.worktreeId,
        sessionId: this.sessionId,
        operation: parsed.type,
        error,
      })
      this.emit({ type: 'warning', message: terminalSpawnErrorMessage(error) })
    }
  }

  dispose(options: { kill?: boolean; deleteHistory?: boolean } = {}): Promise<boolean> {
    this.deleteHistoryOnDispose ||= options.deleteHistory === true
    if (options.kill ?? true) {
      if (this.termination) return this.termination
      if (this.pty && this.acceptsViewers) return this.requestTermination()
    }
    return this.endLease()
  }

  private endLease(): Promise<boolean> {
    const state = this.leaseEnd
    if (state.kind === 'ending') return state.completion
    if (state.kind === 'ended') return Promise.resolve(state.confirmedExit)
    const completion = Promise.resolve()
      .then(() => this.finishHistory())
      .then(() => this.lease.end())
      .then(() => {
        if (this.deleteHistoryOnDispose) this.history.clear()
        if (!this.restartOwner) this.closeExitedViewers(state.kind === 'retryable')
        this.finishLease(true)
        return true
      })
      .catch((error: unknown) => {
        const message = `${terminalSpawnErrorMessage(error)} Reopen this terminal to copy the conversation again.`
        this.leaseEnd = { kind: 'retryable', message }
        this.errorMessage = message
        if (!this.restartOwner) this.reportFinalizationFailure(message)
        recordProcessWarning('terminal.session.end_failed', {
          area: 'terminal',
          worktreeId: this.worktreeId,
          error,
        })
        return false
      })
    this.leaseEnd = { kind: 'ending', completion }
    return completion
  }

  private finishLease(confirmedExit: boolean) {
    this.stopSavingHistory()
    this.leaseEnd = { kind: 'ended', confirmedExit }
    this.recordSession()
    this.onDispose(this)
  }

  private closeExitedViewers(retrying: boolean) {
    if (retrying) this.emit({ type: 'exit', exitCode: this.exitCode })
    this.closeConnections()
  }

  private reportFinalizationFailure(message: string) {
    this.emit({ type: 'error', message })
    this.closeConnections()
  }

  private requestTermination() {
    const pending = Promise.resolve()
      .then(() => this.lease.terminate())
      .then(() => {
        if (this.exitCode === null) {
          this.closeRequested = true
          this.pty?.kill()
        }
        return this.completion
      })
      .catch((error: unknown) => {
        this.emit({ type: 'warning', message: terminalSpawnErrorMessage(error) })
        recordProcessWarning('terminal.session.termination_failed', {
          area: 'terminal',
          worktreeId: this.worktreeId,
          error,
        })
        return false
      })
      .finally(() => {
        this.termination = null
        if (this.acceptsViewers) this.scheduleProcessPoll()
      })
    this.termination = pending
    return pending
  }

  private handlePtyFailure(error: unknown) {
    recordProcessWarning('terminal.session.ownership_unconfirmed', {
      area: 'terminal',
      worktreeId: this.worktreeId,
      sessionId: this.sessionId,
      pid: this.pty?.pid,
      error,
    })
    if (errorStringField(error, 'code') === terminalHostErrors.HOST_UNREACHABLE.code)
      return this.releaseUnknown(error)
    this.leaseEnd = { kind: 'ended', confirmedExit: false }
    this.emit({ type: 'error', message: 'The terminal did not close cleanly.' })
    this.closeConnections()
    return false
  }

  /** The host is out of reach and the shell may live on: the lease records that, and a reopen starts fresh. */
  private releaseUnknown(error: unknown) {
    this.cancelProcessPoll()
    this.history.interrupt()
    try {
      this.history.flush()
    } catch (error) {
      this.reportHistoryFailure(error)
    }
    this.emit({ type: 'error', message: terminalSpawnErrorMessage(error) })
    this.closeConnections()
    const completion = this.lease
      .markUnknown()
      .catch((markError: unknown) =>
        recordProcessWarning('terminal.session.end_failed', {
          area: 'terminal',
          worktreeId: this.worktreeId,
          error: markError,
        }),
      )
      .then(() => {
        this.finishLease(false)
        return false
      })
    this.leaseEnd = { kind: 'ending', completion }
    return completion
  }

  private emitReady(restoredHistory: boolean) {
    if (this.shell === null) return

    this.emit({ type: 'ready', cwd: this.cwd, shell: this.shell, restoredHistory })
  }

  private setConnection(connection: TerminalConnection) {
    this.connections.set(connection.key, connection)
    this.viewerCount = Math.max(this.viewerCount, this.connections.size)
  }

  private startHistory(epoch: string) {
    const previous = this.history.epoch
    if (previous !== null && previous !== epoch) {
      const finalOffset = this.history.finalOffset
      if (finalOffset === null) this.history.interrupt()
      else this.history.gap(previous, this.history.pendingOffset, finalOffset)
    }
    this.history.beginEpoch(epoch)
    this.liveThrough = this.history.offset
  }

  private committedOffset(epoch: string) {
    return this.history.epoch === epoch ? this.history.offset : 0
  }

  private handleOutput(data: Uint8Array, offset = this.liveThrough, epoch?: string) {
    if (this.startupOutput) {
      this.startupOutput.push({ data, offset: epoch === undefined ? undefined : offset, epoch })
      return
    }
    const currentEpoch = this.history.epoch
    if (
      this.historyStopped ||
      currentEpoch === null ||
      (epoch !== undefined && epoch !== currentEpoch)
    )
      return
    this.deliverBytes(data, offset)
    try {
      this.bufferOutput(data, offset, currentEpoch)
    } catch (error) {
      this.reportHistoryFailure(error)
      if (!(this.pty instanceof HostPty)) this.keepLocalSuffix(currentEpoch, offset, data)
    }
    this.scheduleHistory()
  }

  private deliverBytes(data: Uint8Array, offset: number) {
    const skip = Math.max(0, this.liveThrough - offset)
    if (skip >= data.byteLength) return
    const visible = data.subarray(skip)
    this.liveThrough = offset + data.byteLength
    this.historyRetries = 0
    this.modes.write(visible)
    this.emit({ type: 'output', data: visible })
  }

  private bufferOutput(data: Uint8Array, offset: number, epoch: string) {
    if (!this.historyFailed) {
      bufferTerminalOutput(this.history, epoch, offset, data)
      return
    }
    const consumed = this.history.append(epoch, offset, data)
    if (consumed < data.byteLength && !(this.pty instanceof HostPty))
      this.keepLocalSuffix(epoch, offset, data)
  }

  private keepLocalSuffix(epoch: string, offset: number, data: Uint8Array) {
    const skip = Math.max(0, data.byteLength - HISTORY_FLUSH_BYTES)
    this.history.discardPending()
    this.history.gap(epoch, this.history.offset, offset + skip)
    this.history.append(epoch, offset + skip, data.subarray(skip))
  }

  private handleGap(from: number, to: number, epoch: string) {
    if (this.historyStopped || this.history.epoch !== epoch) return
    this.history.gap(epoch, from, to)
    if (to > this.liveThrough) {
      this.liveThrough = to
      this.emit({ type: 'output', data: GAP_MESSAGE })
    }
    this.scheduleHistory()
  }

  private scheduleHistory() {
    if (this.historyStopped) return
    const expedited = this.history.pendingBytes >= HISTORY_FLUSH_BYTES && !this.historyFailed
    if (this.historyTimer && (!expedited || this.expeditedFlush)) return
    if (this.historyTimer) clearTimeout(this.historyTimer)
    this.expeditedFlush = expedited
    this.historyTimer = setTimeout(() => this.saveHistory(), expedited ? 0 : HISTORY_FLUSH_MS)
    this.historyTimer.unref()
  }

  private saveHistory() {
    this.historyTimer = null
    this.expeditedFlush = false
    const pty = this.pty
    try {
      const beforeOffset = this.history.offset
      const recovered = this.historyFailed
      this.history.flush(pty instanceof HostPty ? pty.finalOffset : undefined)
      this.historyFailed = false
      if (recovered || this.history.offset > beforeOffset) this.historyRetries = 0
      if (recovered)
        recordProcessInfo('terminal.session.history_saved', {
          area: 'terminal',
          worktreeId: this.worktreeId,
          sessionId: this.sessionId,
          offset: this.history.offset,
        })
      if (pty instanceof HostPty && this.needsReplay(pty)) {
        this.requestHistoryReplay(pty)
        return
      }
      if (this.leaseEnd.kind === 'retryable' && this.exitCode !== null)
        void this.dispose({ kill: false })
    } catch (error) {
      this.reportHistoryFailure(error)
      this.retryHistory()
    }
  }

  private needsReplay(pty: HostPty) {
    return (
      !this.hostHistoryUnavailable && this.history.offset < (pty.finalOffset ?? this.liveThrough)
    )
  }

  private requestHistoryReplay(pty: HostPty) {
    if (this.replaying) return
    this.replaying = true
    void pty
      .replay()
      .then((retained) => {
        if (retained || this.historyStopped) return
        this.hostHistoryUnavailable = true
        if (pty.finalOffset === null) this.history.interrupt()
        else this.history.gap(pty.epoch, this.history.pendingOffset, pty.finalOffset)
      })
      .catch((error: unknown) => this.reportHistoryFailure(error))
      .finally(() => {
        this.replaying = false
        this.retryHistory()
      })
  }

  private retryHistory() {
    if (this.historyRetries >= HISTORY_RETRIES) return
    this.historyRetries += 1
    this.scheduleHistory()
  }

  private finishHistory() {
    if (!this.pty || this.historyStopped) return
    const pty = this.pty
    const finalOffset = pty instanceof HostPty ? pty.finalOffset : this.liveThrough
    if (finalOffset === null) this.history.interrupt()
    try {
      this.history.flush(finalOffset)
    } catch (error) {
      this.reportHistoryFailure(error)
      this.scheduleHistory()
      throw error
    }
    if (pty instanceof HostPty) pty.acknowledgeDrain(this.history.offset)
    if (finalOffset === null || this.history.offset >= finalOffset) return
    this.scheduleHistory()
    throw createStructuredError({
      code: 'terminal.HISTORY_DRAIN_PENDING',
      status: 503,
      message: 'Terminal history is still being saved.',
      why: 'The shell exited before the server saved all of its output.',
      fix: 'Reconnect the terminal to finish saving its output.',
      internal: { committedOffset: this.history.offset, finalOffset },
    })
  }

  private stopSavingHistory() {
    this.historyStopped = true
    this.expeditedFlush = false
    if (this.historyTimer) clearTimeout(this.historyTimer)
    this.historyTimer = null
  }

  private reportHistoryFailure(error: unknown) {
    if (this.historyFailed) return
    this.historyFailed = true
    recordProcessWarning('terminal.session.history_failed', {
      area: 'terminal',
      worktreeId: this.worktreeId,
      sessionId: this.sessionId,
      error,
    })
    this.emit({ type: 'warning', message: 'Terminal output could not be saved for reconnect.' })
  }

  private closeConnections() {
    const connections = [...this.connections.values()]
    this.connections.clear()
    for (const connection of connections) connection.close()
  }

  private reportResize(cols: number, rows: number) {
    if (this.modes.inBandResize) this.pty?.write(`\x1b[48;${rows};${cols};0;0t`)
  }

  private async spawnPty() {
    const candidates: readonly (readonly [string, ...string[]])[] = this.command
      ? [this.command]
      : terminalShellCandidates(this.env).map((shell) => [shell])
    let lastError: unknown = null

    for (const command of candidates) {
      const result = await this.trySpawnPty(command)
      if (result.pty) return result

      lastError = result.error
    }

    this.emit({
      message: this.recordSpawnError(lastError),
      type: 'error',
    })
    return null
  }

  private async trySpawnPty(command: readonly [string, ...string[]]) {
    const shell = command[0]
    try {
      return {
        pty: await this.ptyFactory({
          key: this.key,
          cols: this.cols,
          cwd: this.cwd,
          env: terminalEnv(this.env),
          rows: this.rows,
          command,
          onData: (data, offset, epoch) => this.handleOutput(data, offset, epoch),
          onGap: (from, to, epoch) => this.handleGap(from, to, epoch),
          committedOffset: (epoch) => this.committedOffset(epoch),
        }),
        shell,
      }
    } catch (error) {
      return { error, pty: null, shell }
    }
  }

  private emit(message: TerminalServerMessage) {
    this.recordServerMessage(message)
    if (this.startupReceiver && (message.type === 'output' || message.type === 'warning')) {
      this.startupReceiver(message)
      return
    }
    this.broadcast(message)
  }

  private broadcast(message: TerminalServerMessage) {
    for (const connection of this.connections.values()) this.send(connection, message)
  }

  private send(connection: TerminalConnection, message: TerminalServerMessage) {
    try {
      // Elysia passes Buffer through; a plain Uint8Array would become JSON.
      const frame =
        message.type === 'output'
          ? Buffer.from(message.data.buffer, message.data.byteOffset, message.data.byteLength)
          : JSON.stringify(message)
      connection.send(frame)
    } catch (error) {
      recordProcessWarning('terminal.session.send_failed', {
        area: 'terminal',
        worktreeId: this.worktreeId,
        sessionId: this.sessionId,
        error,
      })
      this.detach(connection.key)
    }
  }

  private recordClientMessage(message: TerminalIoMessage) {
    if (message.type === 'input') {
      this.inputBytes += message.data.byteLength
      this.inputMessageCount += 1
      return
    }

    this.resizeCount += 1
  }

  private recordServerMessage(message: TerminalServerMessage) {
    this.serverMessageCount += 1
    if (message.type === 'output') {
      this.outputBytes += message.data.byteLength
      this.outputMessageCount += 1
      return
    }
    if (message.type === 'error') this.errorMessage = message.message
  }

  private recordSpawnError(error: unknown) {
    const message = terminalSpawnErrorMessage(error)
    this.errorMessage = message
    return message
  }

  private recordSession() {
    const outcome = terminalOutcome(this.exitCode, this.errorMessage, this.closeRequested)
    const context = {
      area: 'terminal',
      durationMs: elapsedMs(this.openedAt),
      errorMessage: this.errorMessage ? limitText(this.errorMessage, 500) : undefined,
      exitCode: this.exitCode,
      signal: this.exitSignal,
      pid: this.pty?.pid,
      inputBytes: this.inputBytes,
      inputMessageCount: this.inputMessageCount,
      operation: 'session',
      outcome,
      outputBytes: this.outputBytes,
      outputMessageCount: this.outputMessageCount,
      resizeCount: this.resizeCount,
      peakViewerCount: this.viewerCount,
      rootPath: this.rootPath,
      serverMessageCount: this.serverMessageCount,
      sessionId: this.sessionId,
      shell: this.shell,
    }

    if (outcome === 'failed' || outcome === 'error') {
      recordProcessWarning('terminal.session', context)
      return
    }

    recordProcessInfo('terminal.session', context)
  }
}

function bufferTerminalOutput(
  history: TerminalHistory,
  epoch: string,
  offset: number,
  data: Uint8Array,
) {
  let consumed = 0
  while (consumed < data.length) {
    consumed += history.append(epoch, offset + consumed, data.subarray(consumed))
    if (consumed === data.length || history.pendingBytes < HISTORY_FLUSH_BYTES) return
    history.flush()
  }
}

class TerminalRestartAttempt {
  private readonly original: TerminalSession | undefined
  private readonly startup: StartupFrame[] = []
  private exit: TerminalExitMessage | null = null

  constructor(original: TerminalSession | undefined) {
    this.original = original
  }

  get deferredExit() {
    return this.exit
  }

  deferExit(exit: TerminalExitMessage) {
    this.exit = exit
  }

  async run(createReplacement: () => Promise<TerminalSession>) {
    this.original?.holdViewersForRestart(this)
    try {
      if ((await this.original?.dispose()) === false)
        throw createStructuredError({
          code: 'terminal.RESTART_UNCONFIRMED',
          status: 500,
          message: 'Terminal restart could not finish.',
          why: 'The old shell or its saved output could not be cleaned up.',
          fix: 'Reconnect the terminal, then restart it again.',
        })
      await this.startReplacement(await createReplacement())
    } finally {
      await this.original?.settleAbandonedRestart(this)
    }
  }

  private async startReplacement(replacement: TerminalSession) {
    replacement.captureRestartFrames((frame) => this.startup.push(frame))
    try {
      const started = await replacement.start().catch(async (error: unknown) => {
        await replacement.dispose()
        throw error
      })
      if (started) await replacement.activate()
      else await replacement.dispose({ kill: false })
      if (!replacement.acceptsViewers)
        throw createStructuredError({
          code: 'terminal.RESTART_FAILED',
          status: 500,
          message: 'Could not start the replacement terminal.',
          why: 'The replacement shell did not stay open.',
          fix: 'Check the configured shell and reconnect the terminal.',
        })
      replacement.admitRestartViewers(
        this.original?.transferViewersForRestart() ?? [],
        this.startup,
      )
    } finally {
      replacement.captureRestartFrames(null)
      this.startup.length = 0
    }
  }
}

const socketSessions = new WeakMap<object, TerminalSession>()

// Shells live in the state root's terminal host; tests inject a factory or a client instead.
function terminalPtyFactory(
  injected: TerminalPtyFactory | undefined,
  hostClient: TerminalHostClient | undefined,
) {
  if (injected) return { host: null, factory: injected }
  if (hostClient) return { host: hostClient, factory: hostPtyFactory(hostClient) }
  // No host at all here: listing or spawning would launch one on the developer's real state home.
  if (isTestProcess() && !process.env.PLATFORM_HOME) return { host: null, factory: refuseTestHost }
  const host = new TerminalHostClient({ stateRoot: platformHomePath() })
  return { host, factory: hostPtyFactory(host) }
}

const refuseTestHost: TerminalPtyFactory = () => {
  throw createStructuredError({
    code: 'terminal.TEST_HOST_NOT_INJECTED',
    status: 500,
    message: 'A test process reached the default terminal host.',
    why: "The default host serves the developer's real state home and would run test shells beside theirs.",
    fix: 'Inject `ptyFactory` in the test, or point PLATFORM_HOME at a temporary directory.',
  })
}

type TerminalWebSocket = {
  close(code?: number, reason?: string): unknown
  data: unknown
  key: object
  input: TerminalOpenInput | null
  send(message: string | Uint8Array): unknown
}

function terminalWebSocketObject(value: unknown): TerminalWebSocket | null {
  const socket = adaptWebSocket(value)
  if (!socket) return null
  return {
    ...socket,
    input: openInputFromWebSocketData(socket.data),
  }
}

function openInputFromWebSocketData(data: unknown): TerminalOpenInput | null {
  const result = v.safeParse(terminalOpenInputSchema, {
    worktreeId: webSocketQueryValue(data, 'worktreeId'),
    terminalId: webSocketQueryValue(data, 'terminalId'),
    agentSessionId: webSocketQueryValue(data, 'agentSessionId') ?? undefined,
    cols: optionalQueryNumber(data, 'cols'),
    rows: optionalQueryNumber(data, 'rows'),
  })
  return result.success ? result.output : null
}

function optionalQueryNumber(data: unknown, key: string) {
  const value = webSocketQueryValue(data, key)
  return value === null ? undefined : Number(value)
}

function handleTerminalClientMessage(ptyProcess: Pty, message: TerminalIoMessage) {
  if (message.type === 'input') {
    ptyProcess.write(message.data)
    return
  }
  ptyProcess.resize(message.cols, message.rows)
}

function terminalShellCandidates(env: NodeJS.ProcessEnv) {
  if (process.platform === 'win32') {
    return uniqueShells([env.SHELL, env.COMSPEC, 'powershell.exe', 'cmd.exe'])
  }

  return uniqueShells([env.SHELL, 'bash', 'sh'])
}

function uniqueShells(shells: Array<string | undefined>) {
  return Array.from(new Set(shells.map((shell) => shell?.trim()).filter(isString)))
}

function terminalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    COLORTERM: env.COLORTERM ?? 'truecolor',
    TERM: 'xterm-256color',
  }
}

// Keeps its own fallback: contracts' `errorMessage` would print `[object Object]` in the terminal.
function terminalSpawnErrorMessage(error: unknown) {
  if (error instanceof FsError) return error.message
  if (error instanceof Error) return error.message

  return 'failed to start terminal'
}

function terminalOutcome(
  exitCode: number | null,
  errorMessage: string | null,
  closeRequested: boolean,
) {
  if (errorMessage) return 'error'
  if (closeRequested) return 'closed'
  if (exitCode === 0) return 'exited'
  if (typeof exitCode === 'number') return 'failed'

  return 'closed'
}
