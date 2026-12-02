import {
  Ecma48SequenceTracker,
  errorMessage,
  errorStringField,
  parsePersistedParserState,
  serializeGroundParserState,
  type SessionId,
} from '@workspace/contracts'
import {
  disableWebSocketMessages,
  enforceWebSocketPayloadLimit,
  TERMINAL_WS_PAYLOAD_LIMIT,
} from '../request-limits'
import { createStructuredError } from '../observability/structured-errors'
import type { PlatformDatabase } from '../db/client'
import {
  agentHistoryCleaned,
  bufferGroundTerminalOutput,
  deleteAgentHistory,
  TerminalHistory,
} from './history'
import { adaptWebSocket, webSocketQueryValue } from '../utils/websocket'
import { terminalAgentLease, type AgentTerminalResolver } from './agent-launch'
import { decodeSessionKey, ownedByAgentSession, terminalSessionKey } from './session-key'
import { terminalSessionErrors } from './session-errors'
import type { TerminalExecutionLease, TerminalLeaseBoundary } from './lease'
import * as v from 'valibot'
import {
  parseTerminalClientMessage,
  terminalOpenInputSchema,
  sessionIdSchema,
  type TerminalKillInput,
  type TerminalClearInput,
  type TerminalRestartInput,
  type TerminalOpenInput,
  type WorktreeId,
} from '@workspace/contracts'
import { realpathSync } from 'node:fs'

import {
  authenticateWebSocketData,
  holdWebSocket,
  releaseWebSocket,
  type AuthConfig,
} from '../auth'
import { isFsError } from '../fs/errors'
import type { WorkspacePaths } from '../fs/path'
import { operatorErrorSummary, recordProcessWarning } from '../observability'
import {
  readForegroundProcessName,
  readShellHasCommand,
  type ForegroundProcessReader,
  type ShellCommandReader,
} from './foreground'
import {
  hostPtyFactory,
  isMissingHostSession,
  TerminalHostClient,
  type TerminalPtyFactory,
} from './host-client'
import {
  HISTORY_RETRIES,
  TerminalRestartAttempt,
  TerminalSession,
  terminalSpawnErrorMessage,
  type TerminalConnection,
} from './session'
import { terminalHostErrors, type HostSessionInfo } from '../terminal-host/protocol'
import { isTestProcess, platformHomePath } from '../home'

export type { TerminalPtyFactory }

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
  /** Test-only seam: override the mid-sequence deferred admission timeout (default 50ms). */
  admissionTimeoutMs?: number
}

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const TERMINAL_PROCESS_POLL_MS = 1000
const DRAIN_RETRY_MS = 1_000

export class TerminalService {
  private readonly database: PlatformDatabase
  private readonly env: NodeJS.ProcessEnv
  private readonly foregroundProcess: ForegroundProcessReader
  private readonly shellCommand: ShellCommandReader
  private readonly processPollMs: number
  private readonly admissionTimeoutMs: number | undefined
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
  private ptyGeneration = 0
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
    admissionTimeoutMs,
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
    this.admissionTimeoutMs = admissionTimeoutMs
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
    if (info.exited) {
      await this.drainExited(info)
      return
    }
    const lease =
      (await this.resolveAdoptedLease?.(info.key).catch(async (error: unknown) => {
        await this.host?.killSession(info.session).catch(() => {})
        throw error
      })) ?? null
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
      generation: ++this.ptyGeneration,
      admissionTimeoutMs: this.admissionTimeoutMs,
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
    history.beginEpoch(info.epoch, info.session)
    const tracker = new Ecma48SequenceTracker()
    const persisted = parsePersistedParserState(history.parserStateJson)
    const trusted = persisted !== null && history.hostSession === info.session
    if (trusted) tracker.restore(persisted)
    else history.clearParserState(info.session)
    let awaitingGround = !trusted
    const attempt: { failure?: { error: unknown } } = {}
    const pty = await this.host
      .attach({
        key: info.key,
        session: info.session,
        epoch: info.epoch,
        from: history.offset,
        requireGround: !trusted,
        requiresGround: () => awaitingGround,
        committedOffset: () => history.offset,
        onData: (data, offset, epoch) => {
          if (attempt.failure) return
          try {
            awaitingGround = false
            bufferGroundTerminalOutput(history, tracker, epoch, offset, data, info.session)
          } catch (error) {
            attempt.failure = { error }
          }
        },
        onGap: (from, to, epoch) => {
          awaitingGround = false
          tracker.reset(true)
          history.gap(epoch, from, to)
          history.setCheckpoint(info.session, serializeGroundParserState(false))
        },
      })
      .catch((error: unknown) => {
        if (!isMissingHostSession(error)) throw error
        return null
      })
    try {
      if (pty) await pty.exited
      if (!pty) {
        tracker.reset(true)
        history.gap(info.epoch, history.offset, info.offset)
        history.setCheckpoint(info.session, serializeGroundParserState(false))
      } else if (awaitingGround && pty.atGround) {
        awaitingGround = false
        history.setCheckpoint(info.session, serializeGroundParserState(tracker.inBandResize))
      }
      if (attempt.failure) throw attempt.failure.error
      history.flush(pty?.finalOffset ?? info.offset)
      if (history.offset < (pty?.finalOffset ?? info.offset)) return false
      pty?.acknowledgeDrain(history.offset)
      return true
    } finally {
      pty?.detach()
    }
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
    for (const [key, session] of Array.from(this.persistentSessions)) {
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
      const attempt = new TerminalRestartAttempt(previous, (connectionKey, session) => {
        socketSessions.set(connectionKey, session)
      })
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
      generation: ++this.ptyGeneration,
      admissionTimeoutMs: this.admissionTimeoutMs,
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
    enforceWebSocketPayloadLimit(ws, TERMINAL_WS_PAYLOAD_LIMIT)
    const socket = terminalWebSocketObject(ws)
    if (!socket) return
    const authError = authenticateWebSocketData(socket.data, auth)
    if (authError) {
      disableWebSocketMessages(ws)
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
      existing.attach(connection, { claimReply: socket.input?.claimReply })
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
      generation: ++this.ptyGeneration,
      admissionTimeoutMs: this.admissionTimeoutMs,
    })
    this.persistentSessions.set(sessionKey, session)
    socketSessions.set(socket.key, session)
    try {
      if (await session.start(connection)) {
        await session.activate()
        return
      }
      await session.dispose({ kill: false })
    } catch (error) {
      session.detach(socket.key)
      socketSessions.delete(socket.key)
      await session.dispose({ kill: true }).catch(() => {})
      if (this.persistentSessions.get(sessionKey) === session)
        this.persistentSessions.delete(sessionKey)
      throw error
    }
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
    claimReply: optionalQueryBoolean(data, 'claimReply'),
  })
  return result.success ? result.output : null
}

function optionalQueryNumber(data: unknown, key: string) {
  const value = webSocketQueryValue(data, key)
  return value === null ? undefined : Number(value)
}

function optionalQueryBoolean(data: unknown, key: string) {
  const value = webSocketQueryValue(data, key)
  if (value === null) return undefined
  if (value === '1' || value === 'true') return true
  if (value === '0' || value === 'false') return false
  return undefined
}
