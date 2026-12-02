import {
  Ecma48SequenceTracker,
  encodeTerminalServerMessage,
  errorStringField,
  parsePersistedParserState,
  serializeGroundParserState,
  type TerminalClientMessage,
  type TerminalServerMessage,
  type WorktreeId,
} from '@workspace/contracts'
import type { Pty } from '@workspace/pty'
import { isNonEmptyString as isString } from '@workspace/utils/objects'
import { elapsedMs } from '@workspace/utils/timing'

import { FsError } from '../fs/errors'
import { limitText, recordProcessInfo, recordProcessWarning } from '../observability'
import { createStructuredError } from '../observability/structured-errors'
import { terminalHostErrors, type HostSessionInfo } from '../terminal-host/protocol'
import type { ForegroundProcessReader, ShellCommandReader } from './foreground'
import {
  bufferGroundTerminalOutput,
  GAP_MESSAGE,
  HISTORY_FLUSH_BYTES,
  type TerminalHistory,
} from './history'
import { HostPty, type TerminalHostClient, type TerminalPtyFactory } from './host-client'
import type { TerminalExecutionLease } from './lease'
import { TerminalModes } from './modes'

export type TerminalConnection = {
  key: object
  close: () => void
  send: (message: string | Uint8Array) => void
}

export type TerminalAttachOptions = {
  readonly claimReply?: boolean
}

export type TerminalRestartTransfer = {
  readonly viewers: readonly TerminalConnection[]
  readonly replyOwner: TerminalConnection | null
}

type DeferredAdmission = {
  readonly connection: TerminalConnection
  readonly timer: ReturnType<typeof setTimeout>
}

type TerminalExitMessage = Extract<TerminalServerMessage, { type: 'exit' }>
type TerminalIoMessage = Exclude<TerminalClientMessage, { type: 'dispose' }>
type StartupFrame = Extract<TerminalServerMessage, { type: 'output' | 'warning' }>
type LeaseEnd =
  | { kind: 'open' }
  | { kind: 'ending'; completion: Promise<boolean> }
  | { kind: 'retryable'; message: string }
  | { kind: 'ended'; confirmedExit: boolean }

const HISTORY_FLUSH_MS = 250
const DEFAULT_ADMISSION_TIMEOUT_MS = 50
const CAN_PREFIX = Buffer.from([0x18])
export const HISTORY_RETRIES = 8

export class TerminalSession {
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
  private readonly generation: number
  private readonly admissionTimeoutMs: number
  private readonly history: TerminalHistory
  private readonly modes = new TerminalModes()
  private readonly historyTracker = new Ecma48SequenceTracker()
  private readonly connections = new Map<object, TerminalConnection>()
  private readonly deferredAdmissions = new Map<object, DeferredAdmission>()
  private readonly awaitingSequenceGround = new Set<TerminalConnection>()
  private readonly pendingClearViewers = new Set<TerminalConnection>()
  private replyOwner: TerminalConnection | null = null
  private pendingReplyOwner: TerminalConnection | null = null
  private hostSessionId: number | null = null
  private awaitingHostGround = false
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
  private hostBacked = false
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
    generation = 1,
    admissionTimeoutMs = DEFAULT_ADMISSION_TIMEOUT_MS,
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
    generation?: number
    admissionTimeoutMs?: number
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
    this.generation = generation
    this.admissionTimeoutMs = admissionTimeoutMs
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

  transferViewersForRestart(): TerminalRestartTransfer {
    this.restartOwner = null
    const viewers = Array.from(this.connections.values())
    for (const entry of this.deferredAdmissions.values()) {
      clearTimeout(entry.timer)
      viewers.push(entry.connection)
    }
    const candidate = this.pendingReplyOwner ?? this.replyOwner
    const replyOwner = candidate && viewers.includes(candidate) ? candidate : null
    this.connections.clear()
    this.deferredAdmissions.clear()
    this.awaitingSequenceGround.clear()
    this.pendingClearViewers.clear()
    this.replyOwner = null
    this.pendingReplyOwner = null
    return { viewers, replyOwner }
  }

  captureRestartFrames(receiver: ((frame: StartupFrame) => void) | null) {
    this.startupReceiver = receiver
  }

  admitRestartViewers(
    transfer: TerminalRestartTransfer,
    frames: readonly StartupFrame[],
    onAdoptViewer: (connectionKey: object, session: TerminalSession) => void,
  ) {
    for (const connection of transfer.viewers) {
      this.setConnection(connection)
      onAdoptViewer(connection.key, this)
    }
    const preferred = transfer.replyOwner
    this.replyOwner =
      preferred && this.connections.has(preferred.key) ? preferred : (transfer.viewers[0] ?? null)
    this.emit({ type: 'cleared' })
    this.emitReady(false)
    this.emit({ type: 'replay-complete' })
    // Keep capturing while sending these frames. A viewer can trigger output while acknowledging ready.
    for (const frame of frames) this.broadcast(frame)
    this.captureRestartFrames(null)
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
    if (connection) {
      this.setConnection(connection)
      this.replyOwner = connection
    }
    this.startupOutput = []
    const spawnResult = await this.spawnPty()
    const startupOutput = this.startupOutput
    this.startupOutput = null
    if (!spawnResult) return false
    if (!this.acceptsViewers) {
      spawnResult.pty.kill()
      if (spawnResult.pty instanceof HostPty) spawnResult.pty.detach()
      return false
    }

    this.pty = spawnResult.pty
    this.hostBacked = this.pty instanceof HostPty
    this.hostSessionId = this.pty instanceof HostPty ? this.pty.session : null
    this.completion = this.watchExit(this.pty)
    try {
      this.startHistory(
        this.pty instanceof HostPty ? this.pty.epoch : crypto.randomUUID(),
        this.hostSessionId,
      )
    } catch (error) {
      this.stopSavingHistory()
      throw error
    }
    this.modes.resetToGround(true)
    this.historyTracker.reset(true)
    if (this.hostBacked) {
      this.history.setCheckpoint(this.hostSessionId, serializeGroundParserState(false))
    }
    this.shell = spawnResult.shell
    if (connection) {
      const restoredHistory = this.history.hasOutput
      this.emitReady(restoredHistory)
      for (const data of this.history.values()) this.send(connection, { type: 'replay', data })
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
    this.hostBacked = true
    this.hostSessionId = info.session
    this.startHistory(info.epoch, info.session)
    const persisted = parsePersistedParserState(this.history.parserStateJson)
    const trusted = persisted !== null && this.history.hostSession === info.session
    if (trusted) {
      this.modes.restore(persisted)
      this.historyTracker.restore(persisted)
      this.awaitingHostGround = false
    } else {
      this.modes.resetToGround(true)
      this.historyTracker.reset(true)
      this.history.clearParserState(info.session)
      this.awaitingHostGround = true
    }
    const pty = await host
      .attach({
        key: this.key,
        session: info.session,
        epoch: info.epoch,
        from: this.history.offset,
        requireGround: !trusted,
        requiresGround: () => this.awaitingHostGround,
        committedOffset: (epoch) => this.committedOffset(epoch),
        onData: (data, offset, epoch) => this.handleOutput(data, offset, epoch),
        onGap: (from, to, epoch) => this.handleGap(from, to, epoch),
      })
      .catch(() => null)
    if (!pty) return false

    this.pty = pty
    this.shell = this.command?.[0] ?? terminalShellCandidates(this.env)[0] ?? 'shell'
    if (!trusted && pty.atGround && this.awaitingHostGround) {
      this.awaitingHostGround = false
      this.history.commitTrustedGround(info.session, this.modes.inBandResize)
    }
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

  attach(connection: TerminalConnection, options?: TerminalAttachOptions) {
    if (this.leaseEnd.kind === 'retryable') {
      this.historyRetries = 0
      this.setConnection(connection)
      void this.dispose({ kill: false })
      return
    }
    if (!this.acceptsViewers) {
      connection.close()
      return
    }

    const claimReply = options?.claimReply === true
    if (this.modes.atGround) {
      if (claimReply || this.replyOwner === null) this.replyOwner = connection
      this.admitNow(connection, false)
      return
    }
    if (claimReply) this.pendingReplyOwner = connection
    if (this.modes.overflowed) {
      this.awaitingSequenceGround.add(connection)
      this.admitNow(connection, false)
      return
    }
    const timer = setTimeout(() => {
      const pending = this.deferredAdmissions.get(connection.key)
      if (!pending || pending.connection !== connection) return
      this.deferredAdmissions.delete(connection.key)
      if (!this.acceptsViewers) {
        connection.close()
        return
      }
      this.awaitingSequenceGround.add(connection)
      this.admitNow(connection, false)
    }, this.admissionTimeoutMs)
    timer.unref?.()
    this.deferredAdmissions.set(connection.key, { connection, timer })
  }

  private admitNow(
    connection: TerminalConnection,
    restoredHistory: boolean,
    cutoff = this.liveThrough,
  ) {
    this.setConnection(connection)
    if (this.shell !== null) {
      this.send(connection, {
        type: 'ready',
        generation: this.generation,
        cwd: this.cwd,
        shell: this.shell,
        restoredHistory,
      })
    }
    for (const data of this.history.values()) this.send(connection, { type: 'replay', data })
    if (this.history.pendingOffset < cutoff)
      this.send(connection, { type: 'replay', data: GAP_MESSAGE })
    this.send(connection, { type: 'replay-complete' })
    if (this.processName !== null)
      this.send(connection, { type: 'process', name: this.processName })
    if (this.pty instanceof HostPty) this.pty.redraw(this.modes.inBandResize)
    if (
      this.historyRetries >= HISTORY_RETRIES &&
      (this.historyFailed || (this.pty instanceof HostPty && this.needsReplay(this.pty)))
    ) {
      this.historyRetries = 0
      this.scheduleHistory()
    }
    this.scheduleProcessPoll()
  }

  detach(key: object) {
    const deferred = this.deferredAdmissions.get(key)
    if (deferred) {
      clearTimeout(deferred.timer)
      this.deferredAdmissions.delete(key)
      if (this.pendingReplyOwner === deferred.connection) this.pendingReplyOwner = null
      return
    }
    const connection = this.connections.get(key)
    if (!connection) return
    this.connections.delete(key)
    this.awaitingSequenceGround.delete(connection)
    this.pendingClearViewers.delete(connection)
    if (this.pendingReplyOwner === connection) this.pendingReplyOwner = null
    if (this.replyOwner === connection) {
      // Delay reply-owner promotion until Ground when disconnecting mid-sequence so an admitted
      // observer finishes the in-flight sequence through its observer filter before taking ownership.
      this.replyOwner = this.modes.atGround ? this.firstEligibleReplyOwner() : null
    }
    if (this.connections.size === 0 && this.deferredAdmissions.size === 0) this.cancelProcessPoll()
  }

  private isConnected(connection: TerminalConnection) {
    return this.connections.has(connection.key) || this.deferredAdmissions.has(connection.key)
  }

  private firstEligibleReplyOwner(): TerminalConnection | null {
    for (const connection of this.connections.values()) {
      if (!this.awaitingSequenceGround.has(connection)) return connection
    }
    return null
  }

  private firstConnectedViewer(): TerminalConnection | null {
    for (const connection of this.connections.values()) return connection
    for (const entry of this.deferredAdmissions.values()) return entry.connection
    return null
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
    this.history.clear(this.liveThrough, {
      hostSession: this.hostSessionId,
      parserStateJson: this.awaitingHostGround ? null : this.modes.serializeJson(),
    })
    if (this.awaitingHostGround) this.historyTracker.reset(true)
    else this.historyTracker.restore(this.modes.serialize())
    this.historyFailed = false
    this.historyRetries = 0
    if (this.modes.atGround) {
      this.emit({ type: 'cleared' })
      return
    }
    for (const connection of this.connections.values()) {
      this.pendingClearViewers.add(connection)
    }
  }

  handleMessage(parsed: TerminalIoMessage) {
    if (!this.acceptsViewers || !this.pty) return
    if (parsed.type === 'reply' && parsed.generation !== this.generation) return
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
    if (state.kind === 'retryable') this.historyRetries = 0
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
    if (this.pty instanceof HostPty) this.pty.detach()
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
    } catch (flushError) {
      this.reportHistoryFailure(flushError)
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

    this.emit({
      type: 'ready',
      generation: this.generation,
      cwd: this.cwd,
      shell: this.shell,
      restoredHistory,
    })
  }

  private setConnection(connection: TerminalConnection) {
    this.connections.set(connection.key, connection)
    this.viewerCount = Math.max(this.viewerCount, this.connections.size)
  }

  private startHistory(epoch: string, hostSession: number | null) {
    const previous = this.history.epoch
    if (previous !== null && previous !== epoch) {
      const finalOffset = this.history.finalOffset
      if (finalOffset === null) this.history.interrupt()
      else this.history.gap(previous, this.history.pendingOffset, finalOffset)
    }
    this.history.beginEpoch(epoch, hostSession)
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
    const skip = Math.max(0, this.liveThrough - offset)
    if (skip >= data.byteLength) {
      this.bufferSlice(data, offset, currentEpoch)
      this.scheduleHistory()
      return
    }
    if (skip > 0) this.bufferSlice(data.subarray(0, skip), offset, currentEpoch)
    const visible = data.subarray(skip)
    const baseOffset = offset + skip
    this.liveThrough = offset + data.byteLength
    this.historyRetries = 0
    const confirmedFromDegraded = this.awaitingHostGround
    this.awaitingHostGround = false
    this.deliverLiveSlice(visible, baseOffset, currentEpoch)
    if (confirmedFromDegraded) {
      try {
        this.history.flush()
      } catch (error) {
        this.reportHistoryFailure(error)
      }
    }
    this.scheduleHistory()
  }

  private hasPendingGroundTransition() {
    return (
      this.deferredAdmissions.size > 0 ||
      this.awaitingSequenceGround.size > 0 ||
      this.pendingClearViewers.size > 0 ||
      this.pendingReplyOwner !== null ||
      this.replyOwner === null
    )
  }

  private deliverLiveSlice(visible: Uint8Array, baseOffset: number, currentEpoch: string) {
    if (visible.byteLength === 0) return
    if (this.modes.atGround || !this.hasPendingGroundTransition()) {
      this.modes.write(visible)
      this.bufferSlice(visible, baseOffset, currentEpoch)
      this.emit({ type: 'output', data: visible, replyEligible: false })
      return
    }
    const split = this.modes.splitAtGround(visible)
    if (!split) {
      const wasOverflowed = this.modes.overflowed
      this.modes.write(visible)
      this.bufferSlice(visible, baseOffset, currentEpoch)
      this.emit({ type: 'output', data: visible, replyEligible: false })
      if (!wasOverflowed && this.modes.overflowed) this.admitDeferredOnOverflow()
      return
    }
    this.completeGroundTransition(split.suffix, split.postBoundary, baseOffset, currentEpoch)
  }

  private completeGroundTransition(
    suffix: Uint8Array,
    postBoundary: Uint8Array,
    baseOffset: number,
    currentEpoch: string,
  ) {
    const groundOffset = baseOffset + suffix.byteLength
    const completedSequences: Uint8Array[] = []
    this.modes.write(suffix, (record) => {
      if (record.isSequence) completedSequences.push(record.bytes)
    })
    // Step 1: commit completed sequence (or advance offset on overflow) and deliver suffix to existing viewers.
    this.bufferSlice(suffix, baseOffset, currentEpoch)
    this.emit({ type: 'output', data: suffix, replyEligible: false })

    // Step 2: flush deferred clear to all admitted pre-clear viewers once.
    this.flushPendingClearViewers()

    // Step 3: deliver completed <= 64 KiB sequence(s) as 0x00 frame(s) to awaitingSequenceGround viewers.
    if (completedSequences.length > 0) {
      const payload =
        completedSequences.length === 1 ? completedSequences[0]! : Buffer.concat(completedSequences)
      for (const viewer of this.awaitingSequenceGround) {
        if (this.connections.has(viewer.key)) {
          this.send(viewer, { type: 'output', data: payload, replyEligible: false })
        }
      }
    }
    this.awaitingSequenceGround.clear()

    // Step 4: promote replyOwner once.
    this.promoteReplyOwnerAtGround()

    // Step 5: admit every remaining connected socket in deferredAdmissions.
    const deferred = Array.from(this.deferredAdmissions.values())
    this.deferredAdmissions.clear()
    for (const entry of deferred) {
      clearTimeout(entry.timer)
      this.admitNow(entry.connection, false, groundOffset)
    }

    // Step 6: process postBoundary through the normal live path at Ground.
    if (postBoundary.byteLength > 0) this.deliverLiveSlice(postBoundary, groundOffset, currentEpoch)
  }

  private admitDeferredOnOverflow() {
    const deferred = Array.from(this.deferredAdmissions.values())
    this.deferredAdmissions.clear()
    for (const entry of deferred) {
      clearTimeout(entry.timer)
      if (!this.acceptsViewers) {
        entry.connection.close()
        continue
      }
      this.awaitingSequenceGround.add(entry.connection)
      this.admitNow(entry.connection, false)
    }
  }

  private flushPendingClearViewers() {
    if (this.pendingClearViewers.size === 0) return
    for (const viewer of this.pendingClearViewers) {
      if (this.connections.has(viewer.key)) this.send(viewer, { type: 'cleared' })
    }
    this.pendingClearViewers.clear()
  }

  private promoteReplyOwnerAtGround() {
    if (this.pendingReplyOwner && this.isConnected(this.pendingReplyOwner)) {
      this.replyOwner = this.pendingReplyOwner
      this.pendingReplyOwner = null
      return
    }
    this.pendingReplyOwner = null
    if (!this.replyOwner || !this.isConnected(this.replyOwner)) {
      this.replyOwner = this.firstConnectedViewer()
    }
  }

  private bufferSlice(data: Uint8Array, offset: number, epoch: string) {
    try {
      const consumed = bufferGroundTerminalOutput(
        this.history,
        this.historyTracker,
        epoch,
        offset,
        data,
        this.hostSessionId,
        !this.historyFailed,
      )
      if (consumed < data.byteLength && !this.hostBacked) {
        this.keepLocalSuffix(epoch, offset, data)
      }
    } catch (error) {
      this.reportHistoryFailure(error)
      if (!this.hostBacked) this.keepLocalSuffix(epoch, offset, data)
    }
  }

  private restoreHistoryTrackerFromCommitted() {
    const persisted = parsePersistedParserState(this.history.parserStateJson)
    if (persisted) this.historyTracker.restore(persisted)
    else this.historyTracker.reset(true)
  }

  private keepLocalSuffix(epoch: string, offset: number, data: Uint8Array) {
    this.history.discardPending()
    this.historyTracker.reset(true)
    this.history.gap(epoch, this.history.offset, offset + data.byteLength)
    this.history.setCheckpoint(this.hostSessionId, null)
  }

  private handleGap(from: number, to: number, epoch: string) {
    if (this.historyStopped || this.history.epoch !== epoch) return
    this.flushPendingClearViewers()
    const wasMidSequence = !this.modes.atGround
    const confirmedFromDegraded = this.awaitingHostGround
    this.modes.resetToGround(true)
    this.historyTracker.reset(true)
    this.awaitingHostGround = false
    this.history.gap(epoch, from, to)
    this.history.setCheckpoint(this.hostSessionId, serializeGroundParserState(false))
    if (to > this.liveThrough) {
      this.liveThrough = to
      const gapData = wasMidSequence ? Buffer.concat([CAN_PREFIX, GAP_MESSAGE]) : GAP_MESSAGE
      for (const connection of this.connections.values()) {
        const frame = this.awaitingSequenceGround.has(connection) ? GAP_MESSAGE : gapData
        this.send(connection, { type: 'output', data: frame, replyEligible: false })
      }
      this.awaitingSequenceGround.clear()
      this.promoteReplyOwnerAtGround()
      const deferred = Array.from(this.deferredAdmissions.values())
      this.deferredAdmissions.clear()
      for (const entry of deferred) {
        clearTimeout(entry.timer)
        this.admitNow(entry.connection, false)
      }
    }
    if (confirmedFromDegraded) {
      try {
        this.history.flush()
      } catch (error) {
        this.reportHistoryFailure(error)
      }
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
      const hadPending = this.history.hasPending
      const recovered = this.historyFailed
      this.history.flush(pty instanceof HostPty ? pty.finalOffset : undefined)
      const needsReplay = pty instanceof HostPty && this.needsReplay(pty)
      if (hadPending || !needsReplay) this.historyFailed = false
      if (this.history.offset > beforeOffset || (recovered && hadPending)) this.historyRetries = 0
      if (recovered && (hadPending || !needsReplay))
        recordProcessInfo('terminal.session.history_saved', {
          area: 'terminal',
          worktreeId: this.worktreeId,
          sessionId: this.sessionId,
          offset: this.history.offset,
        })
      if (needsReplay) {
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
    this.history.discardPending()
    this.restoreHistoryTrackerFromCommitted()
    let scheduleFlush = false
    void pty
      .replay()
      .then((retained) => {
        if (this.historyStopped) return
        if (retained) {
          scheduleFlush = true
          return
        }
        this.hostHistoryUnavailable = true
        if (pty.finalOffset === null) this.history.interrupt()
        else this.history.gap(pty.epoch, this.history.pendingOffset, pty.finalOffset)
        this.historyRetries = 0
        scheduleFlush = true
      })
      .catch((error: unknown) => this.reportHistoryFailure(error))
      .finally(() => {
        this.replaying = false
        if (scheduleFlush) this.scheduleHistory()
        else this.retryHistory()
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
    const connections = Array.from(this.connections.values())
    for (const entry of this.deferredAdmissions.values()) {
      clearTimeout(entry.timer)
      connections.push(entry.connection)
    }
    this.connections.clear()
    this.deferredAdmissions.clear()
    this.awaitingSequenceGround.clear()
    this.pendingClearViewers.clear()
    this.replyOwner = null
    this.pendingReplyOwner = null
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
    if (message.type === 'output') {
      for (const connection of this.connections.values()) {
        if (this.awaitingSequenceGround.has(connection)) continue
        this.send(connection, {
          type: 'output',
          data: message.data,
          replyEligible: connection === this.replyOwner,
        })
      }
      return
    }
    for (const connection of this.connections.values()) this.send(connection, message)
    if (message.type !== 'exit' && message.type !== 'error') return
    for (const entry of this.deferredAdmissions.values()) {
      clearTimeout(entry.timer)
      this.send(entry.connection, message)
    }
  }

  private send(connection: TerminalConnection, message: TerminalServerMessage) {
    try {
      // Elysia passes Buffer through; a plain Uint8Array would become JSON.
      const encoded = encodeTerminalServerMessage(message)
      const frame =
        encoded instanceof Uint8Array
          ? Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength)
          : encoded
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
    if (message.type === 'input' || message.type === 'reply') {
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

export class TerminalRestartAttempt {
  private readonly original: TerminalSession | undefined
  private readonly adoptViewer: (connectionKey: object, session: TerminalSession) => void
  private readonly startup: StartupFrame[] = []
  private exit: TerminalExitMessage | null = null

  constructor(
    original: TerminalSession | undefined,
    adoptViewer: (connectionKey: object, session: TerminalSession) => void,
  ) {
    this.original = original
    this.adoptViewer = adoptViewer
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
        this.original?.transferViewersForRestart() ?? { viewers: [], replyOwner: null },
        this.startup,
        this.adoptViewer,
      )
    } finally {
      replacement.captureRestartFrames(null)
      this.startup.length = 0
    }
  }
}

function handleTerminalClientMessage(ptyProcess: Pty, message: TerminalIoMessage) {
  if (message.type === 'input' || message.type === 'reply') {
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
export function terminalSpawnErrorMessage(error: unknown) {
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
