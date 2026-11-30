import { attachmentFilePath, readAttachmentBytes } from '../../attachments/store'
import type { AgentDiagnosticsSource } from '../../lsp/agent-diagnostics'
import { platformReadTools } from '../../mcp/tool-names'
import {
  providerTurnSummary,
  recordChatPipelineInfo,
  recordChatPipelineWarning,
} from '../../observability/chat-pipeline'
import { createInternalError } from '../../observability/structured-errors'
import { requestGone, sessionIdentityErrors } from '../structured-errors'
import type {
  PlatformMcpBinding,
  ProviderAdapterRuntime,
  ProviderApprovalResponseInput,
  ProviderRuntimeEvent,
  ProviderTurnInput,
  ProviderUserInputResponseInput,
} from '../types'
import { claudeUsageTotals } from '../utils/usage-totals'
import {
  claudeBlocksTurn,
  claudeEventWindow,
  claudeUsageUpdate,
  usageLimitMessage,
} from '../utils/usage-windows'
import {
  claudeItemType,
  type ClaudeRuntimeEventPayload,
  type ClaudeSystemMessageOf,
  claudeToolSummary,
} from './claude-messages'
import { CLAUDE_INIT_TIMEOUT_MS, type ClaudeCreateQuery, withClaudeTimeout } from './claude-probes'
import { ProviderProcessLifetime } from './process-lifetime'
import { SessionContext } from './state/session-context'
import { activeProviderTurn, type ActiveProviderTurn } from './utils/active-turn'
import { type ApprovalOffer, offeredOptions, offeredResponse } from './utils/approval-offers'
import { claudeDiagnosticsHooks } from './utils/claude-diagnostics-hooks'
import { nativeClaudeUsageTransport } from './utils/claude-native-usage'
import { claudeApprovalOffers, claudePermissionUpdateCount } from './utils/claude-permissions'
import { type ClaudeForkOptions, claudeQueryOptions } from './utils/claude-query-options'
import {
  claudePromptText,
  type ClaudeReasoning,
  claudeReasoningKey,
} from './utils/claude-reasoning'
import {
  claudeImageMediaType,
  claudeUnsupportedAttachments,
  claudeUserMessage,
  type ResolvedAttachment,
} from './utils/claude-turn-input'
import { claudeUserInputAnswers, claudeUserInputQuestions } from './utils/claude-user-input'
import type { SessionOffMcp } from './utils/mcp/claude-project'
import {
  claudeMcpServer,
  ClaudeMcpStatusWatch,
  gatedProjectMcpServer,
  sessionOffPlaceholder,
  sessionOffServer,
} from './utils/mcp/claude-status'
import { asRecord, numberField, stringField } from './utils/records'
import { noop, runtimeEventId } from './utils/runtime-ids'
import type {
  CanUseTool,
  HookCallback,
  Options,
  PermissionResult,
  Query,
  SDKActiveGoalMessage,
  SDKControlGetContextUsageResponse,
  SDKMessage,
  SDKRateLimitEvent,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import {
  type ApprovalRequestId,
  approvalRequestIdSchema,
  DEFAULT_CLAUDE_PROVIDER_SETTINGS,
  errorMessage as providerErrorMessage,
  type InteractionMode,
  messageIdSchema,
  type ProviderApprovalOption,
  type ProviderMcpServer,
  type ProviderTurnOrigin,
  type RuntimeMode,
  type SessionId,
  type TurnEndReason,
  type TurnId,
  turnIdSchema,
  type UserInputQuestions,
} from '@workspace/contracts'
import { spawn } from 'node:child_process'
import * as v from 'valibot'

import { ClaudeMessages } from './claude-messages'

export class ClaudeAgentSession extends SessionContext {
  private readonly messages = new ClaudeMessages(
    this.sessionId,
    (type, payload, message, options) =>
      this.emitRuntimeNotification(type, payload, message, options),
    () => this.activeTurn !== null,
    () => this.activeProviderTurnId ?? this.sessionId,
    () => this.noteTaskNotification(),
  )
  private readonly abortController = new AbortController()
  private readonly attachmentsDir: string
  private readonly interactionMode: InteractionMode
  private readonly pendingApprovals = new Map<ApprovalRequestId, PendingClaudeApproval>()
  private readonly pendingUserInputs = new Map<ApprovalRequestId, PendingClaudeUserInput>()
  private readonly prompt = new ClaudePromptQueue()
  private readonly reasoning: ClaudeReasoning
  private readonly reasoningKey: string
  private providerConversationMarker: string | null = null
  private activeProviderTurnId: string | null = null
  private activeTurn: ActiveProviderTurn | null = null
  /** Set while the running turn is one the harness started; null for the owner's own turn. */
  private activeOrigin: ProviderTurnOrigin | null = null
  /** The owner's prompt, queued in the harness behind a harness turn until its lifecycle starts. */
  private pendingTurn: PendingClaudeTurn | null = null
  /** The owner's running turn, pushed and queued (`command_lifecycle`), but not yet started. */
  private activeAwaitingStart = false
  /** A harness turn ran ahead of the owner's queued prompt; its `result` is not the owner's. */
  private foreignResultsBeforeStart = 0
  /** What the next harness turn is about, learned before it starts. */
  private nextHarnessOrigin: ProviderTurnOrigin | null = null
  /** This CLI reports `command_lifecycle`, so an owner turn is running only once its own frame says so. */
  private lifecycleReported = false
  private platformMcpName: string | null = null
  private query: Query | null = null
  private pumpCompletion: Promise<void> | null = null
  private streamEnded = true
  private readonly processes: ProviderProcessLifetime[] = []
  private status: ProviderAdapterRuntime['status'] = 'starting'
  /** `type:resetsAt` of the limit stops this turn has already announced. */
  private readonly announcedLimitStops = new Set<string>()
  private readonly nativeUsageTransport: boolean
  private nativeUsageWithoutApiKey = false
  private readonly scopedUsageModel: () => string | null
  private readonly resumed: boolean
  /** Project servers this session started with turned off, awaiting the owner's approval. */
  private readonly unapprovedProjectMcp: readonly string[]
  /** Servers the owner turned off for this session, kept off by flag settings at CLI start. */
  private readonly mcpOff: readonly string[]
  private readonly mcpStatusWatch = new ClaudeMcpStatusWatch()
  private conversationStarted: boolean

  private constructor(input: {
    attachmentsDir: string
    cwd: string
    emit: (event: ProviderRuntimeEvent) => void
    ephemeral: boolean
    env: NodeJS.ProcessEnv
    interactionMode: InteractionMode
    model: string
    providerInstanceId: ProviderTurnInput['providerInstanceId']
    reasoning: ClaudeReasoning
    runtimeMode: RuntimeMode
    resumeExisting?: boolean
    runtimeEpoch: string
    scopedUsageModel: () => string | null
    sessionId: SessionId
    sessionOffMcp: SessionOffMcp
    unapprovedProjectMcp: readonly string[]
  }) {
    super(input)
    this.nativeUsageTransport = nativeClaudeUsageTransport(input.env)
    this.resumed = input.resumeExisting === true
    this.conversationStarted = this.resumed
    this.unapprovedProjectMcp = input.unapprovedProjectMcp
    this.mcpOff = input.sessionOffMcp.all
    this.attachmentsDir = input.attachmentsDir
    this.scopedUsageModel = input.scopedUsageModel
    this.interactionMode = input.interactionMode
    this.reasoning = input.reasoning
    this.reasoningKey = claudeReasoningKey(input.reasoning)
  }

  // Streaming input withholds init until the first prompt; adopt the caller's UUID before it.
  static async start(input: {
    agent?: string
    fork?: ClaudeForkOptions
    onCreated: (session: ClaudeAgentSession) => void
    platformMcp?: PlatformMcpBinding
    agentDiagnostics: AgentDiagnosticsSource | null
    attachmentsDir: string
    createQuery: ClaudeCreateQuery
    cwd: string
    emit: (event: ProviderRuntimeEvent) => void
    env: NodeJS.ProcessEnv
    ephemeral: boolean
    executablePath: string
    interactionMode: InteractionMode
    model: string
    outputSchema?: Record<string, unknown>
    providerInstanceId: ProviderTurnInput['providerInstanceId']
    reasoning: ClaudeReasoning
    resumeExisting?: boolean
    runtimeMode: RuntimeMode
    runtimeEpoch: string
    scopedUsageModel: () => string | null
    sessionId: SessionId
    sessionOffMcp: SessionOffMcp
    unapprovedProjectMcp: readonly string[]
  }) {
    recordChatPipelineInfo('chat.pipeline.claude_session.start', {
      interactionMode: input.interactionMode,
      model: input.model,
      ephemeral: input.ephemeral,
      providerInstanceId: input.providerInstanceId,
      reasoning: input.reasoning,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
    })
    // Resuming keeps the id the CLI already persisted; otherwise we name the new
    // conversation ourselves. `claudeQueryOptions` drops one of the two.
    const sessionId = input.sessionId
    const session = new ClaudeAgentSession({ ...input, sessionId })
    input.onCreated(session)
    const options = claudeQueryOptions({
      abortController: session.abortController,
      canUseTool: session.canUseTool(),
      cwd: input.cwd,
      ...(input.ephemeral ? {} : { hooks: sessionHooks(session, input.agentDiagnostics) }),
      env: input.env,
      executablePath: input.executablePath,
      ...(input.agent ? { agent: input.agent } : {}),
      fork: input.fork,
      persistSession: input.ephemeral ? false : undefined,
      ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      interactionMode: input.interactionMode,
      model: input.model,
      reasoning: input.reasoning,
      resumeExisting: input.resumeExisting,
      runtimeMode: input.runtimeMode,
      sessionId,
      sessionOffMcpServers: input.sessionOffMcp,
      unapprovedProjectMcpServers: [...input.unapprovedProjectMcp],
    })

    try {
      const query = input.createQuery({
        options: {
          ...options,
          spawnClaudeCodeProcess: (spawnOptions) => session.spawnProcess(spawnOptions),
        },
        prompt: session.prompt,
      })
      session.attach(query)
      // Proves the CLI actually launched and finished its local init IPC. It
      // costs no turn and needs no prompt, unlike the `init` message.
      await withClaudeTimeout(
        query.initializationResult(),
        CLAUDE_INIT_TIMEOUT_MS,
        'Claude session start timed out.',
      )
      if (input.platformMcp) {
        const name = `platform_${crypto.randomUUID().replaceAll('-', '')}`
        // The SDK serializes initial mcpServers into argv and its spawn debug log.
        await withClaudeTimeout(
          query
            .setMcpServers({
              [name]: {
                alwaysLoad: true,
                headers: { Authorization: `Bearer ${input.platformMcp.token}` },
                type: 'http',
                url: input.platformMcp.url,
              },
            })
            .then(
              (result) => {
                if (Object.keys(result.errors).length > 0 || !result.added.includes(name))
                  throw createInternalError('Fregat MCP connection failed.')
              },
              () => {
                throw createInternalError('Fregat MCP connection failed.')
              },
            ),
          CLAUDE_INIT_TIMEOUT_MS,
          'Fregat MCP connection timed out.',
        )
        session.platformMcpName = name
      }
      session.status = 'ready'
    } catch (error) {
      recordChatPipelineWarning('chat.pipeline.claude_session.start.failed', {
        error,
        sessionId: input.sessionId,
      })
      await session.close()
      throw error
    }

    recordChatPipelineInfo('chat.pipeline.claude_session.started', {
      providerBindingHandle: session.providerBindingHandle(),
      sessionId: input.sessionId,
    })
    session.emitSessionStarted()
    session.emitConversationStarted()

    return session
  }

  matches(input: {
    cwd: string
    runtimeEpoch: string
    ephemeral: boolean
    interactionMode: InteractionMode
    mcpOff: readonly string[]
    model: string
    reasoningKey: string
    runtimeMode: RuntimeMode
    unapprovedProjectMcp: readonly string[]
  }) {
    if (!this.isActive()) return false
    // The gate is a spawn-time setting: an approval (or a new .mcp.json server) needs a new CLI.
    if (this.unapprovedProjectMcp.join('\0') !== input.unapprovedProjectMcp.join('\0')) return false
    if (this.mcpOff.join('\0') !== input.mcpOff.join('\0')) return false
    if (this.runtimeEpoch !== input.runtimeEpoch) return false
    if (this.cwd !== input.cwd) return false
    if (this.ephemeral !== input.ephemeral) return false
    if (this.interactionMode !== input.interactionMode) return false
    if (this.model !== input.model) return false
    if (this.reasoningKey !== input.reasoningKey) return false

    return this.runtimeMode === input.runtimeMode
  }

  isActive() {
    return this.status !== 'stopped' && !this.abortController.signal.aborted
  }

  snapshot(): ProviderAdapterRuntime {
    return {
      runtimeEpoch: this.runtimeEpoch,
      cwd: this.cwd,
      model: this.model,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle(),
      providerConversationMarker: this.providerConversationMarker ?? this.sessionId,
      providerResumeCursor: null,
      runtimeMode: this.runtimeMode,
      status: this.status,
      sessionId: this.sessionId,
    }
  }

  /**
   * One owner turn at a time, enforced. `SDKResultMessage` carries no turn identifier, so a
   * result settles whichever turn is running; the prompt's uuid and its `command_lifecycle`
   * frames say which one that is. A turn the harness starts on its own (a wakeup, a finished
   * background task) runs as its own turn, and a prompt sent during it waits for its own start.
   */
  async sendTurn({ input, messageId }: { input: ProviderTurnInput; messageId: string }) {
    if ((this.activeTurn && this.activeOrigin === null) || this.pendingTurn) {
      throw createInternalError(
        `Claude session for session ${this.sessionId} already has a turn in flight.`,
      )
    }
    if (!this.isActive()) {
      throw createInternalError(`Claude session for session ${this.sessionId} is not active.`)
    }

    recordChatPipelineInfo('chat.pipeline.claude_session.send_turn.start', {
      ...providerTurnSummary(input),
      messageId,
      providerBindingHandle: this.providerBindingHandle(),
    })
    this.conversationStarted = true
    const turn = activeProviderTurn({ canonicalTurnId: input.turnId, messageId })
    // Minted locally and stamped on the prompt: `command_lifecycle` frames report
    // it as queued, started and completed, which is how this turn is told apart
    // from a turn the harness starts on its own (a wakeup, a finished task).
    const providerTurnId = crypto.randomUUID()
    void turn.promise.catch(noop)
    // Behind a harness turn the prompt waits in the harness queue; it starts when its lifecycle does.
    const queued = this.activeTurn !== null
    if (queued) this.pendingTurn = { providerTurnId, turn }
    if (!queued) this.beginOwnTurn(turn, providerTurnId)

    try {
      const resolved = await this.resolveAttachments(input)
      // `ultrathink` reaches the model here, in the text — it is a prompt
      // keyword, and `claudeReasoning` already kept it out of `Options.effort`.
      const messageText = claudePromptText(input.messageText, this.reasoning)
      this.prompt.push({ ...claudeUserMessage({ messageText, resolved }), uuid: providerTurnId })
      if (!queued) this.emitTurnStarted(providerTurnId)
    } catch (error) {
      recordChatPipelineWarning('chat.pipeline.claude_session.send_turn.failed', {
        error,
        sessionId: this.sessionId,
        turnId: input.turnId,
      })
      if (this.pendingTurn?.turn === turn) this.pendingTurn = null
      this.rejectTurn(turn, providerErrorMessage(error))
      throw error
    }

    await turn.promise
    recordChatPipelineInfo('chat.pipeline.claude_session.send_turn.complete', {
      sessionId: this.sessionId,
      turnId: input.turnId,
    })
  }

  private beginOwnTurn(turn: ActiveProviderTurn, providerTurnId: string) {
    this.activeTurn = turn
    this.activeOrigin = null
    this.activeProviderTurnId = providerTurnId
    // A wakeup can fire between this push and the CLI reading it; until the prompt's own
    // `started`, any turn that runs is someone else's.
    this.activeAwaitingStart = this.lifecycleReported
    this.foreignResultsBeforeStart = 0
    this.nextHarnessOrigin = null
    this.announcedLimitStops.clear()
    this.ingestSession('running', turn.canonicalTurnId)
  }

  /** The owner's queued prompt reached the front of the harness queue. */
  private startPendingTurn() {
    const pending = this.pendingTurn
    if (!pending) return
    this.pendingTurn = null
    if (this.activeTurn) {
      recordChatPipelineWarning('chat.pipeline.claude_session.pending_turn.started_over_active', {
        activeTurnId: this.activeTurn.canonicalTurnId,
        sessionId: this.sessionId,
        turnId: pending.turn.canonicalTurnId,
      })
      this.clearActiveTurn(this.activeTurn)
    }
    this.beginOwnTurn(pending.turn, pending.providerTurnId)
    this.emitTurnStarted(pending.providerTurnId)
  }

  /** A turn no prompt of ours asked for; it gets its own turn id so its reply and result land on it. */
  private adoptHarnessTurn(origin: ProviderTurnOrigin, providerTurnId: string) {
    const turnId = v.parse(turnIdSchema, `provider:${crypto.randomUUID()}`)
    const turn = activeProviderTurn({
      canonicalTurnId: turnId,
      messageId: v.parse(messageIdSchema, `assistant:${turnId}`),
    })
    void turn.promise.catch(noop)
    this.activeTurn = turn
    this.activeOrigin = origin
    this.activeProviderTurnId = providerTurnId
    this.activeAwaitingStart = false
    this.nextHarnessOrigin = null
    this.announcedLimitStops.clear()
    recordChatPipelineInfo('chat.pipeline.claude_session.harness_turn.adopted', {
      origin,
      sessionId: this.sessionId,
      turnId,
    })
    this.emitTurnStarted(providerTurnId, origin)
    this.ingestSession('running', turnId)
  }

  /**
   * `command_lifecycle` is not in the SDK's message union, so it is read by shape.
   * `started` with a uuid we never pushed is a wakeup or cron firing.
   */
  private handleCommandLifecycle(commandUuid: string, state: string) {
    this.lifecycleReported = true
    if (state === 'queued') {
      if (this.activeProviderTurnId === commandUuid && this.activeOrigin === null) {
        this.activeAwaitingStart = true
      }
      return
    }
    if (state === 'cancelled') {
      this.cancelPendingTurn(commandUuid)
      return
    }
    if (state !== 'started') return
    if (this.pendingTurn?.providerTurnId === commandUuid) {
      this.startPendingTurn()
      return
    }
    if (this.activeProviderTurnId === commandUuid) {
      this.activeAwaitingStart = false
      return
    }
    if (!this.activeTurn) {
      this.adoptHarnessTurn(this.nextHarnessOrigin ?? 'scheduled', commandUuid)
      return
    }
    // The harness ran its own turn ahead of the owner's queued prompt: that turn's output
    // lands on the owner's turn, and its result must not close it.
    if (this.activeOrigin === null && this.activeAwaitingStart) this.foreignResultsBeforeStart += 1
  }

  private cancelPendingTurn(commandUuid: string) {
    const pending = this.pendingTurn
    if (pending?.providerTurnId !== commandUuid) return

    this.pendingTurn = null
    this.emitTurnCompleted(pending.turn, new Date().toISOString(), { state: 'interrupted' })
    pending.turn.resolve()
  }

  async mcpServers(): Promise<ProviderMcpServer[] | null> {
    if (!this.query) return null

    const servers: ProviderMcpServer[] = (await this.query.mcpServerStatus()).map((server) =>
      sessionOffServer(claudeMcpServer(server, this.awaitsApproval(server.name)), this.mcpOff),
    )
    const listed = new Set(servers.map((server) => server.name))
    const gated = this.unapprovedProjectMcp
      .filter((name) => !listed.has(name))
      .map(gatedProjectMcpServer)
    const off = this.mcpOff
      .filter((name) => !listed.has(name) && !this.unapprovedProjectMcp.includes(name))
      .map(sessionOffPlaceholder)
    return servers.concat(gated, off)
  }

  /** Claude has no status stream: read it at `init` and each turn end, and warn on a new failure. */
  private async reportMcpStatus(message: SDKMessage) {
    try {
      const servers = await this.mcpServers()
      if (!servers) return

      for (const server of this.mcpStatusWatch.changed(servers)) {
        this.emitRuntimeNotification(
          'mcp.status.updated',
          { status: { error: server.error, name: server.name, status: server.status } },
          message,
        )
      }
    } catch (error) {
      recordChatPipelineWarning('chat.pipeline.claude_session.mcp_status.failed', {
        error,
        sessionId: this.sessionId,
      })
    }
  }

  awaitsApproval(name: string) {
    return this.unapprovedProjectMcp.includes(name)
  }

  isBusy() {
    return this.activeTurn !== null || this.pendingTurn !== null
  }

  hasConversation() {
    return this.conversationStarted
  }

  async reconnectMcpServer(name: string) {
    if (!this.query)
      throw sessionIdentityErrors.SESSION_NOT_RUNNING({ internal: { sessionId: this.sessionId } })

    await this.query.reconnectMcpServer(name)
  }

  async stopBackgroundTask(taskId: string) {
    if (!this.query)
      throw sessionIdentityErrors.SESSION_NOT_RUNNING({
        internal: { sessionId: this.sessionId },
      })

    await this.query.stopTask(taskId)
  }

  async interruptTurn(turnId: TurnId | undefined) {
    const turn = this.activeTurn
    if (!turn) {
      recordChatPipelineWarning('chat.pipeline.claude_session.interrupt.no_active_turn', {
        sessionId: this.sessionId,
        turnId,
      })
      return
    }
    if (turnId && turn.canonicalTurnId !== turnId) {
      recordChatPipelineWarning('chat.pipeline.claude_session.interrupt.turn_mismatch', {
        activeTurnId: turn.canonicalTurnId,
        sessionId: this.sessionId,
        turnId,
      })
      return
    }

    recordChatPipelineInfo('chat.pipeline.claude_session.interrupt_request', {
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
    })
    await this.query?.interrupt()
  }

  async respondApproval(input: ProviderApprovalResponseInput) {
    const pending = this.pendingApprovals.get(input.requestId)
    if (!pending) throw requestGone('approval', input.requestId)

    const result = offeredResponse(pending.offers, input.decision, input.requestId)
    this.pendingApprovals.delete(input.requestId)
    const updates = result.behavior === 'allow' ? (result.updatedPermissions ?? []) : []
    recordChatPipelineInfo('chat.pipeline.claude_session.approval.resolved', {
      decision: input.decision,
      destinations: [...new Set(updates.map((update) => update.destination))],
      requestId: input.requestId,
      ruleCount: claudePermissionUpdateCount(updates),
      sessionId: this.sessionId,
      toolName: pending.toolName,
    })
    pending.resolve(result)
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-request-resolved'),
      payload: {
        decision: input.decision,
        requestType: claudeApprovalRequestType(pending.toolName),
        resolution: { decision: input.decision },
      },
      ...this.requestResolutionContext(input.requestId),
      type: 'request.resolved',
    })
  }

  hasProcess() {
    return this.processes.some((process) => process.isAlive()) || !this.streamEnded
  }

  /** Every Stop names the session's crons, wake-ups and loops, harness-started turns included. */
  stopHook(): HookCallback {
    return async (input) => {
      if (input.hook_event_name !== 'Stop') return {}
      const schedules = (input.session_crons ?? []).map((cron) => ({
        id: cron.id,
        prompt: cron.prompt,
        recurring: cron.recurring,
        schedule: cron.schedule,
      }))
      this.emit({
        createdAt: new Date().toISOString(),
        eventId: runtimeEventId('claude-schedules-updated'),
        payload: { schedules },
        provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
        providerInstanceId: this.providerInstanceId,
        providerBindingHandle: this.providerBindingHandle(),
        runtimeMode: this.runtimeMode,
        sessionId: this.sessionId,
        ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
        type: 'schedules.updated',
      })
      return {}
    }
  }

  /** `/goal` reports after each check; null once the condition is met or cleared. */
  private emitGoal(message: SDKActiveGoalMessage) {
    const value = message.value
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-goal-updated'),
      payload: {
        goal: value
          ? {
              objective: value.condition,
              status: 'active',
              tokenBudget: null,
              tokensUsed: null,
              timeUsedSeconds: Math.max(0, Math.round((Date.now() - value.set_at) / 1000)),
              iterations: value.iterations,
              lastReason: value.last_reason ?? null,
            }
          : null,
      },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
      type: 'goal.updated',
    })
  }

  async close() {
    recordChatPipelineInfo('chat.pipeline.claude_session.close', {
      providerBindingHandle: this.providerBindingHandle(),
      sessionId: this.sessionId,
    })
    this.prompt.close()
    this.rejectAllTurns(createInternalError('Claude session stopped.'))
    this.abortController.abort()
    this.query?.close()
    await Promise.all(this.processes.map((process) => process.close()))
    if (this.pumpCompletion)
      await withClaudeTimeout(this.pumpCompletion, 5_000, 'Claude query exit was not acknowledged.')
    this.status = 'stopped'
  }

  private spawnProcess(options: Parameters<NonNullable<Options['spawnClaudeCodeProcess']>>[0]) {
    const process = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.cwd ? { ...options.env, PWD: options.cwd } : options.env,
      signal: options.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.processes.push(new ProviderProcessLifetime(process))
    return process
  }

  private providerBindingHandle() {
    return `claude:${this.sessionId}`
  }

  private attach(query: Query) {
    this.query = query
    this.streamEnded = false
    this.pumpCompletion = this.pump(query)
  }

  private async pump(query: Query) {
    try {
      for await (const message of query) {
        this.handleMessage(message)
      }
      this.handleStreamClosed(null)
    } catch (error) {
      this.handleStreamClosed(error)
    }
  }

  private handleStreamClosed(error: unknown) {
    this.streamEnded = true
    const message = error ? providerErrorMessage(error) : 'Claude session ended.'
    if (error) {
      recordChatPipelineWarning('chat.pipeline.claude_session.stream.failed', {
        error,
        sessionId: this.sessionId,
      })
    }
    if (this.status !== 'stopped') this.emitSessionExited(message, Boolean(error))
    this.status = 'stopped'
    this.prompt.close()
    this.rejectAllTurns(createInternalError(message))
  }

  // The SDK yields `active_goal` although its message union leaves it out.
  private handleMessage(message: SDKMessage | SDKActiveGoalMessage) {
    if (message.type === 'active_goal') {
      this.emitGoal(message)
      return
    }
    const record = asRecord(message)
    if (stringField(record, 'type') === 'command_lifecycle') {
      const commandUuid = stringField(record, 'command_uuid')
      const state = stringField(record, 'state')
      if (commandUuid && state) this.handleCommandLifecycle(commandUuid, state)
      return
    }
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') this.handleInitMessage(message)
        else this.messages.handleSystemMessage(message)
        return
      case 'stream_event':
        this.messages.handleStreamEvent(message)
        return
      case 'assistant':
        this.messages.handleAssistantMessage(message)
        return
      case 'user':
        this.messages.handleUserMessage(message)
        return
      case 'result':
        this.handleResultMessage(message)
        return
      case 'tool_progress':
        this.emitRuntimeNotification(
          'tool.progress',
          {
            elapsedSeconds: message.elapsed_time_seconds,
            toolName: message.tool_name,
            toolUseId: message.tool_use_id,
          },
          message,
        )
        return
      case 'tool_use_summary':
        this.emitRuntimeNotification(
          'tool.summary',
          {
            precedingToolUseIds: message.preceding_tool_use_ids,
            summary: message.summary,
          },
          message,
        )
        return
      case 'auth_status':
        this.emitRuntimeNotification(
          'auth.status',
          {
            error: message.error,
            isAuthenticating: message.isAuthenticating,
            output: message.output,
          },
          message,
        )
        return
      case 'rate_limit_event':
        this.handleRateLimitEvent(message)
        return
      // `/clear`: the CLI opened a fresh conversation inside the same session,
      // so the provider session id changes under us — codex's `session/started`.
      case 'conversation_reset':
        this.providerConversationMarker = message.new_conversation_id
        this.emitRuntimeNotification(
          'conversation.started',
          { providerConversationMarker: message.new_conversation_id },
          message,
        )
        return
      case 'prompt_suggestion':
        this.messages.dropMessage(message, 'no composer suggestion surface')
        return
      default:
        // Exhaustiveness guard: every member of the SDK union is handled above,
        // so a new SDK release adding one fails THIS typecheck rather than
        // reaching the runtime fallback. The fallback still catches wire-only
        // messages the published types do not declare.
        message satisfies never
        this.messages.recordUnmappedMessage(message)
    }
  }

  /**
   * Arrives DURING the first turn, not at start: the CLI withholds it until a
   * prompt is pushed. So this confirms the session id we minted rather than
   * being the place it is born, and it must not knock a running turn's status
   * back to 'ready'.
   */
  private handleInitMessage(message: ClaudeSystemMessageOf<'init'>) {
    this.confirmSessionId(message.session_id)
    // Current OAuth, bearer and cloud sessions all report none; transport evidence narrows it.
    this.nativeUsageWithoutApiKey = message.apiKeySource === 'none'
    // Every turn opens with `init`. With nothing running it is the owner's queued prompt (a CLI
    // without lifecycle frames) or a turn the harness started, such as a task notification.
    if (!this.activeTurn && this.pendingTurn) this.startPendingTurn()
    if (!this.activeTurn) this.adoptHarnessTurn(this.nextHarnessOrigin ?? 'provider', message.uuid)

    this.emitRuntimeNotification('runtime.configured', { config: asRecord(message) }, message)
    void this.reportMcpStatus(message)
  }

  private confirmSessionId(sessionId: string) {
    if (sessionId === this.sessionId) return

    const error = sessionIdentityErrors.SESSION_IDENTITY_MISMATCH({
      internal: { observed: sessionId, expected: this.sessionId },
    })
    this.abortController.abort(error)
    this.prompt.close()
    this.rejectAllTurns(error)
    throw error
  }

  private noteTaskNotification() {
    // A harness turn can run before our queued prompt begins.
    if (!this.activeTurn) this.nextHarnessOrigin = 'task'
    if (this.activeOrigin === null && this.activeAwaitingStart) this.foreignResultsBeforeStart += 1
  }

  private handleResultMessage(message: Extract<SDKMessage, { type: 'result' }>) {
    this.emitRuntimeNotification(
      'conversation.token-usage.updated',
      { usage: claudeTokenUsage(message.usage) },
      message,
    )
    // Totals reset on `/clear`, which opens a new conversation id, so that id scopes them.
    this.emitRuntimeNotification(
      'usage.totals',
      {
        totals: claudeUsageTotals(
          this.providerConversationMarker ?? this.sessionId,
          // A resumed conversation carries its saved totals until `/clear` opens a new one.
          this.resumed && this.providerConversationMarker === null,
          message.modelUsage ?? {},
        ),
      },
      message,
    )
    void this.emitContextUsage(message)
    void this.reportMcpStatus(message)

    const turn = this.activeTurn
    if (!turn) {
      recordChatPipelineWarning('chat.pipeline.claude_session.result.no_active_turn', {
        subtype: message.subtype,
        sessionId: this.sessionId,
      })
      return
    }
    if (this.activeAwaitingStart && this.foreignResultsBeforeStart > 0) {
      this.foreignResultsBeforeStart -= 1
      recordChatPipelineInfo('chat.pipeline.claude_session.result.harness_turn_before_prompt', {
        sessionId: this.sessionId,
        turnId: turn.canonicalTurnId,
      })
      return
    }
    if (message.subtype === 'success') {
      if (message.structured_output !== undefined)
        this.emitRuntimeNotification(
          'turn.structured-output',
          { value: message.structured_output },
          message,
        )
      this.completeTurn(turn, message.usage, claudeSuccessEndReason(message))
      return
    }
    // An interrupt is a user action, not a failure: it must RESOLVE the turn,
    // exactly as codex resolves a turn whose status came back 'interrupted'.
    if (isInterruptedClaudeResult(message)) {
      this.interruptTurnResult(turn, message.usage)
      return
    }

    this.rejectTurn(turn, claudeResultErrorMessage(message), claudeFailureEndReason(message))
  }

  private completeTurn(turn: ActiveProviderTurn, usage: unknown, endReason?: TurnEndReason) {
    const completedAt = new Date().toISOString()
    recordChatPipelineInfo('chat.pipeline.claude_session.complete_turn', {
      messageId: turn.messageId,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
    })
    this.emitTurnCompleted(turn, completedAt, {
      state: 'completed',
      usage,
      ...(endReason ? { endReason } : {}),
    })
    this.emit({
      completedAt,
      eventId: runtimeEventId('claude-assistant-complete'),
      messageId: turn.messageId,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'assistant.complete',
    })
    // Bound to the turn that ended: a harness turn the log never took must not settle another.
    this.ingestSession('ready', turn.canonicalTurnId)
    this.resolveTurn(turn)
  }

  private interruptTurnResult(turn: ActiveProviderTurn, usage: unknown) {
    recordChatPipelineInfo('chat.pipeline.claude_session.interrupt_turn', {
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
    })
    this.emitTurnCompleted(turn, new Date().toISOString(), { state: 'interrupted', usage })
    this.ingestSession('ready', turn.canonicalTurnId)
    this.resolveTurn(turn)
  }

  private rejectTurn(
    turn: ActiveProviderTurn,
    message: string,
    endReason: TurnEndReason = 'provider-error',
  ) {
    this.status = 'error'
    this.emitTurnCompleted(turn, new Date().toISOString(), {
      endReason,
      errorMessage: message,
      state: 'failed',
    })
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-runtime-error'),
      payload: { class: 'provider_error', message },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'runtime.error',
    })
    this.clearActiveTurn(turn)
    turn.reject(createInternalError(message))
  }

  private resolveTurn(turn: ActiveProviderTurn) {
    this.clearActiveTurn(turn)
    turn.resolve()
  }

  private clearActiveTurn(turn: ActiveProviderTurn) {
    if (this.activeTurn !== turn) return

    this.activeTurn = null
    this.activeOrigin = null
    this.activeProviderTurnId = null
    this.activeAwaitingStart = false
    this.foreignResultsBeforeStart = 0
    this.messages.clearTurnTools()
  }

  private rejectAllTurns(error: Error) {
    const pending = this.pendingTurn
    this.pendingTurn = null
    pending?.turn.reject(error)
    const turn = this.activeTurn
    if (!turn) return

    this.clearActiveTurn(turn)
    turn.reject(error)
  }

  private async resolveAttachments(input: ProviderTurnInput): Promise<ResolvedAttachment[]> {
    const resolved: ResolvedAttachment[] = []
    for (const attachment of input.attachments) {
      const attachmentsDir = input.attachmentsDir ?? this.attachmentsDir
      if (attachment.type === 'file') {
        const filePath = attachmentFilePath({ attachment, attachmentsDir })
        if (!filePath || !(await Bun.file(filePath).exists()))
          throw createInternalError('Attached file is unavailable.')
        resolved.push({ attachment, path: filePath })
        continue
      }
      const bytes = await readAttachmentBytes({ attachment, attachmentsDir })
      if (bytes) {
        resolved.push({ attachment, bytes })
        continue
      }
      // No blob came back, and the two reasons need different words. An image
      // outside Claude's allowlist has nothing on disk BY CONSTRUCTION — the
      // store refuses to persist those — so it is carried through byte-less and
      // named by `claudeUnsupportedAttachments`, which is the same rule
      // `claudeUserMessage` uses to drop it. Anything else really is a lost file.
      if (isUnsupportedClaudeImage(attachment.mimeType, attachment.type)) {
        resolved.push({ attachment, bytes: EMPTY_ATTACHMENT_BYTES })
        continue
      }

      // A pruned or hand-deleted blob degrades to "image dropped", never to a
      // failed turn — the user's text still has to reach the model.
      recordChatPipelineWarning('chat.pipeline.claude_session.attachment.missing', {
        attachmentId: attachment.id,
        sessionId: this.sessionId,
        turnId: input.turnId,
      })
      this.emitRuntimeWarning(`Attachment ${attachment.name} is missing and was not sent.`)
    }
    this.warnUnsupportedAttachments(resolved)

    return resolved
  }

  private warnUnsupportedAttachments(resolved: readonly ResolvedAttachment[]) {
    const unsupported = claudeUnsupportedAttachments(resolved)
    if (unsupported.length === 0) return

    const names = unsupported.map((attachment) => attachment.name).join(', ')
    recordChatPipelineWarning('chat.pipeline.claude_session.attachment.unsupported', {
      count: unsupported.length,
      sessionId: this.sessionId,
    })
    this.emitRuntimeWarning(
      `Claude does not accept these image types, so they were dropped: ${names}.`,
    )
  }

  private canUseTool(): CanUseTool {
    return (toolName, toolInput, options) => this.handleToolPermission(toolName, toolInput, options)
  }

  /**
   * ORDER IS THE CONTRACT. `AskUserQuestion` and `ExitPlanMode` are not
   * permission questions at all — they are how the SDK hands us a clarifying
   * question and a finished plan — so they are answered here in EVERY runtime
   * mode. Short-circuiting full-access first would swallow both exactly where
   * most sessions run, leaving plan mode with no plan to approve.
   */
  private handleToolPermission(
    toolName: string,
    toolInput: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    if (toolName === 'AskUserQuestion') return this.requestUserInput(toolInput, options)
    if (toolName === 'ExitPlanMode') return Promise.resolve(this.captureProposedPlan(toolInput))
    // Every other tool is pre-approved in full-access. The callback still runs
    // there because plan mode overrides `bypassPermissions` with `plan`.
    if (this.runtimeMode === 'full-access') {
      return Promise.resolve({ behavior: 'allow', updatedInput: toolInput })
    }
    // HTTP servers installed by setMcpServers report dynamic provenance; the name is per runtime.
    if (
      this.isActive() &&
      this.platformMcpName !== null &&
      options.mcpServer?.source === 'dynamic' &&
      options.mcpServer.name === this.platformMcpName &&
      Object.values(platformReadTools).some(
        (tool) => toolName === `mcp__${this.platformMcpName}__${tool}`,
      )
    )
      return Promise.resolve({ behavior: 'allow', updatedInput: toolInput })

    return this.requestApproval(toolName, toolInput, options)
  }

  /**
   * The plan is captured, never executed: the SDK would otherwise leave plan
   * mode on its own and start editing. Denying parks the turn on the proposal,
   * which is the whole point of plan mode.
   */
  private captureProposedPlan(toolInput: Record<string, unknown>): PermissionResult {
    const planMarkdown = claudeExitPlanMarkdown(toolInput)
    recordChatPipelineInfo('chat.pipeline.claude_session.proposed_plan.captured', {
      interactionMode: this.interactionMode,
      planLength: planMarkdown?.length ?? 0,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: this.activeTurn?.canonicalTurnId,
    })
    if (planMarkdown) this.emitProposedPlan(planMarkdown)

    return {
      behavior: 'deny',
      message:
        'The client captured your proposed plan. Stop here and wait for the user to accept it or ask for changes.',
    }
  }

  private emitProposedPlan(planMarkdown: string) {
    const createdAt = new Date().toISOString()
    this.emit({
      createdAt,
      eventId: runtimeEventId('claude-proposed-plan'),
      planMarkdown,
      sessionId: this.sessionId,
      turnId: this.activeTurn?.canonicalTurnId ?? null,
      type: 'proposed-plan.upsert',
      updatedAt: createdAt,
    })
  }

  /**
   * `AskUserQuestion` blocks the tool call until the user answers, so the
   * pending entry holds the SDK's `resolve` the same way an approval does — the
   * answers come back through `respondUserInput` as this tool's result.
   */
  private requestUserInput(
    toolInput: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const questions = claudeUserInputQuestions(toolInput)
    recordChatPipelineInfo('chat.pipeline.claude_session.user_input.requested', {
      questionCount: questions.length,
      sessionId: this.sessionId,
      turnId: this.activeTurn?.canonicalTurnId,
    })
    // Nothing renderable means nothing to answer; denying tells Claude to ask in
    // prose instead of leaving the turn parked on a panel that cannot open.
    if (questions.length === 0) {
      return Promise.resolve({
        behavior: 'deny',
        message: 'No answerable question was provided, so nothing was asked. Ask in prose instead.',
      })
    }

    const requestId = v.parse(approvalRequestIdSchema, `claude:${crypto.randomUUID()}`)
    return new Promise<PermissionResult>((resolve) => {
      this.pendingUserInputs.set(requestId, { resolve, toolInput })
      options.signal.addEventListener('abort', () => this.abortUserInput(requestId), { once: true })
      this.emitUserInputRequested(requestId, questions, toolInput, options.toolUseID)
    })
  }

  async respondUserInput(input: ProviderUserInputResponseInput) {
    const pending = this.pendingUserInputs.get(input.requestId)
    if (!pending) throw requestGone('user-input', input.requestId)

    this.pendingUserInputs.delete(input.requestId)
    // The SDK reads the answers off `updatedInput`, keyed by question text, and
    // wants the questions echoed back beside them.
    pending.resolve({
      behavior: 'allow',
      updatedInput: {
        answers: claudeUserInputAnswers(input.answers),
        questions: pending.toolInput.questions,
      },
    })
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-user-input-resolved'),
      payload: { answers: input.answers },
      ...this.requestResolutionContext(input.requestId),
      type: 'user-input.resolved',
    })
  }

  private requestResolutionContext(requestId: ApprovalRequestId) {
    return {
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle(),
      requestId,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
    }
  }

  private abortUserInput(requestId: ApprovalRequestId) {
    const pending = this.pendingUserInputs.get(requestId)
    if (!pending) return

    this.pendingUserInputs.delete(requestId)
    pending.resolve({ behavior: 'deny', message: 'The question was cancelled by the user.' })
  }

  private emitUserInputRequested(
    requestId: ApprovalRequestId,
    questions: UserInputQuestions,
    toolInput: Record<string, unknown>,
    toolUseId: string | undefined,
  ) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-user-input-requested'),
      ...(toolUseId ? { itemId: toolUseId } : {}),
      payload: { questions },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: {
        ...(toolUseId ? { providerItemId: toolUseId } : {}),
        providerRequestId: requestId,
        ...(this.activeProviderTurnId ? { providerTurnId: this.activeProviderTurnId } : {}),
      },
      providerBindingHandle: this.providerBindingHandle(),
      raw: {
        method: 'canUseTool/AskUserQuestion',
        payload: toolInput,
        source: 'claude.sdk.permission',
      },
      requestId,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
      type: 'user-input.requested',
    })
  }

  private requestApproval(
    toolName: string,
    toolInput: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const requestId = v.parse(approvalRequestIdSchema, `claude:${crypto.randomUUID()}`)

    const offers = claudeApprovalOffers(options, toolInput)

    return new Promise<PermissionResult>((resolve) => {
      this.pendingApprovals.set(requestId, { offers, resolve, toolName })
      options.signal.addEventListener('abort', () => this.abortApproval(requestId), { once: true })
      this.emitApprovalOpened(requestId, toolName, toolInput, {
        defaultToNo: options.defaultToNo === true,
        options: offeredOptions(offers),
      })
    })
  }

  private abortApproval(requestId: ApprovalRequestId) {
    const pending = this.pendingApprovals.get(requestId)
    if (!pending) return

    this.pendingApprovals.delete(requestId)
    pending.resolve({ behavior: 'deny', message: 'Claude tool approval was aborted.' })
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-request-ended'),
      payload: { requestType: claudeApprovalRequestType(pending.toolName), resolution: 'ended' },
      ...this.requestResolutionContext(requestId),
      type: 'request.resolved',
    })
  }

  private emitApprovalOpened(
    requestId: ApprovalRequestId,
    toolName: string,
    toolInput: Record<string, unknown>,
    choices: { defaultToNo: boolean; options: readonly ProviderApprovalOption[] },
  ) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-request-opened'),
      payload: {
        args: toolInput,
        detail: claudeToolSummary(toolName, toolInput),
        ...choices,
        requestType: claudeApprovalRequestType(toolName),
      },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: {
        providerRequestId: requestId,
        ...(this.activeProviderTurnId ? { providerTurnId: this.activeProviderTurnId } : {}),
      },
      providerBindingHandle: this.providerBindingHandle(),
      raw: {
        method: `canUseTool/${toolName}`,
        payload: toolInput,
        source: 'claude.sdk.permission',
      },
      requestId,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
      type: 'request.opened',
    })
  }

  private emitSessionStarted() {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-session-started'),
      payload: {},
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerName: DEFAULT_CLAUDE_PROVIDER_SETTINGS.displayLabel,
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      type: 'runtime.started',
    })
  }

  private emitConversationStarted() {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-session-started'),
      payload: { providerConversationMarker: this.sessionId },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerName: DEFAULT_CLAUDE_PROVIDER_SETTINGS.displayLabel,
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      type: 'conversation.started',
    })
  }

  private emitSessionExited(reason: string, failed: boolean) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-session-exited'),
      payload: { exitKind: failed ? 'error' : 'graceful', reason, recoverable: true },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      type: 'runtime.exited',
    })
  }

  private emitTurnStarted(providerTurnId: string, origin?: ProviderTurnOrigin) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-turn-started'),
      payload: { model: this.model, ...(origin ? { origin } : {}) },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerTurnId },
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
      type: 'turn.started',
    })
  }

  private emitTurnCompleted(
    turn: ActiveProviderTurn,
    createdAt: string,
    payload: {
      endReason?: TurnEndReason
      errorMessage?: string
      state: 'completed' | 'failed' | 'interrupted'
      usage?: unknown
    },
  ) {
    this.emit({
      createdAt,
      eventId: runtimeEventId('claude-turn-completed'),
      payload,
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      ...(this.activeProviderTurnId
        ? { providerRefs: { providerTurnId: this.activeProviderTurnId } }
        : {}),
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'turn.completed',
    })
  }

  private emitRuntimeWarning(message: string) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-runtime-warning'),
      payload: { message },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
      type: 'runtime.warning',
    })
  }

  private ingestSession(status: 'running' | 'ready', turnId: TurnId | null) {
    this.status = status
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('claude-session'),
      payload: { state: status },
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerName: DEFAULT_CLAUDE_PROVIDER_SETTINGS.displayLabel,
      providerBindingHandle: this.providerBindingHandle(),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(turnId ? { turnId } : {}),
      type: 'runtime.state.changed',
    })
  }

  /**
   * Codex's `emitRuntimeNotification` envelope, with the Claude raw source.
   * Generic in `type` so every mapping below is checked against the payload the
   * event union actually declares — an untyped `payload: unknown` would let a
   * 28-subtype mapping table drift silently.
   */
  /**
   * A result message reports the tokens that turn cost, not how full the window is —
   * it carries no window size at all, so the context gauge has nothing to divide by.
   * `getContextUsage` is the only source of that number, and it is a control request:
   * asynchronous, streaming-input only, and unavailable once the session is gone.
   * So the per-turn usage goes out immediately and this follows when it can.
   */
  private async emitContextUsage(message: SDKMessage) {
    const query = this.query
    if (!query) return

    try {
      const context = await query.getContextUsage()
      this.emitRuntimeNotification(
        'conversation.token-usage.updated',
        { usage: claudeContextUsage(context) },
        message,
      )
    } catch (error) {
      recordChatPipelineWarning('chat.pipeline.claude_session.context_usage.failed', {
        error,
        sessionId: this.sessionId,
      })
    }
  }

  private handleRateLimitEvent(message: SDKRateLimitEvent) {
    const info = message.rate_limit_info
    const scopedModel = this.scopedUsageModel()
    // A gateway or external key can emit this frame without observing the native home’s account.
    if (this.nativeUsageTransport && this.nativeUsageWithoutApiKey)
      this.emitRuntimeNotification(
        'account.rate-limits.updated',
        claudeUsageUpdate(info, scopedModel),
        message,
      )
    if (!claudeBlocksTurn(info) || !this.activeTurn) return

    // The SDK parks a rejected turn without a word; say why, once per window and reset.
    const key = `${info.rateLimitType ?? 'unknown'}:${info.resetsAt ?? ''}`
    if (this.announcedLimitStops.has(key)) return

    this.announcedLimitStops.add(key)
    const window = claudeEventWindow(info.rateLimitType, scopedModel)
    const resetsAt = typeof info.resetsAt === 'number' ? new Date(info.resetsAt * 1000) : null
    const text = usageLimitMessage({
      atMs: Date.now(),
      provider: 'Claude',
      window: window ? { label: window.label, resetsAt: resetsAt?.toISOString() ?? null } : null,
    })
    this.emitRuntimeNotification('runtime.warning', { detail: info, message: text }, message)
  }

  private emitRuntimeNotification<Type extends ProviderRuntimeEvent['type']>(
    type: Type,
    payload: ClaudeRuntimeEventPayload<Type>,
    message: SDKMessage,
    options: { itemId?: string } = {},
  ) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId(`claude-${type}`),
      ...(options.itemId ? { itemId: options.itemId } : {}),
      payload,
      provider: DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: {
        ...(options.itemId ? { providerItemId: options.itemId } : {}),
        ...(this.activeProviderTurnId ? { providerTurnId: this.activeProviderTurnId } : {}),
      },
      providerBindingHandle: this.providerBindingHandle(),
      raw: { messageType: message.type, payload: message, source: 'claude.sdk.message' },
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.canonicalTurnId } : {}),
      type,
    } as ProviderRuntimeEvent)
  }
}

/** Placeholder payload for an attachment that is guaranteed to be dropped. */
const EMPTY_ATTACHMENT_BYTES = new Uint8Array(0)

type PendingClaudeApproval = {
  offers: readonly ApprovalOffer<PermissionResult>[]
  resolve: (result: PermissionResult) => void
  toolName: string
}

/** `toolInput` is kept because the SDK wants the questions echoed back beside the answers. */
type PendingClaudeUserInput = {
  resolve: (result: PermissionResult) => void
  toolInput: Record<string, unknown>
}

type PendingClaudeTurn = {
  providerTurnId: string
  turn: ActiveProviderTurn
}

/**
 * Streaming-input prompt channel. `query()` accepts a plain string, but doing so
 * disables `interrupt()` and `setModel()` with no error — so the prompt is
 * always this queue.
 */
class ClaudePromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = []
  private readonly waiters: Array<() => void> = []
  private closed = false

  push(message: SDKUserMessage) {
    if (this.closed) throw createInternalError('Claude prompt queue is closed.')

    this.queue.push(message)
    this.waiters.shift()?.()
  }

  close() {
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.()
    }
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      const next = this.queue.shift()
      if (next) {
        yield next
        continue
      }
      if (this.closed) return

      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
      })
    }
  }
}

function isUnsupportedClaudeImage(mimeType: string, attachmentType: string) {
  if (attachmentType !== 'image') return false

  return claudeImageMediaType(mimeType) === null
}

/**
 * Everything the SDK can ask about goes through `canUseTool`, so the tool name
 * is the only signal for what the approval is really about. Anything we cannot
 * place stays `dynamic_tool_call_approval`, which ingestion maps to the generic
 * tool kind rather than dropping.
 */
function claudeApprovalRequestType(toolName: string) {
  const itemType = claudeItemType(toolName)
  if (itemType === 'command_execution') return 'command_execution_approval'
  if (itemType === 'file_change') return 'file_change_approval'
  if (itemType === 'image_view') return 'file_read_approval'
  if (itemType === 'mcp_tool_call') return 'mcp_tool_call_approval'

  return 'dynamic_tool_call_approval'
}

/**
 * `ExitPlanModeInput` is declared open (`[k: string]: unknown`) by the SDK, so
 * the markdown is read defensively off `plan` rather than typed.
 */
function claudeExitPlanMarkdown(toolInput: Record<string, unknown>) {
  return stringField(toolInput, 'plan')?.trim() ?? null
}

/**
 * The result message sums every API call of the turn, so on a multi-call turn it
 * overstates occupancy: it is an estimate until `getContextUsage` reports.
 */
function claudeTokenUsage(usage: unknown) {
  const record = asRecord(usage)
  const inputTokens = numberField(record, 'input_tokens')
  const outputTokens = numberField(record, 'output_tokens')
  const cacheWriteTokens = numberField(record, 'cache_creation_input_tokens')
  const cachedInputTokens = numberField(record, 'cache_read_input_tokens')
  const reasoningOutputTokens = numberField(
    asRecord(record.output_tokens_details),
    'thinking_tokens',
  )
  const usedTokens =
    (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheWriteTokens ?? 0) + (cachedInputTokens ?? 0)

  return {
    estimated: true,
    usedTokens,
    ...(inputTokens === null ? {} : { inputTokens }),
    ...(cachedInputTokens === null ? {} : { cachedInputTokens }),
    ...(cacheWriteTokens === null ? {} : { cacheWriteTokens }),
    ...(outputTokens === null ? {} : { outputTokens }),
    ...(reasoningOutputTokens === null ? {} : { reasoningOutputTokens }),
  }
}

/**
 * `maxTokens` includes the compaction reserve when the CLI keeps one (the
 * `buffer` category), so the usable window is the rest. Classified on `kind`,
 * never on the English name.
 */
function claudeContextUsage(context: SDKControlGetContextUsageResponse) {
  const reserveTokens = context.categories
    .filter((category) => category.kind === 'buffer')
    .reduce((sum, category) => sum + category.tokens, 0)
  return {
    compactsAutomatically: true,
    maxTokens: Math.max(1, context.maxTokens - reserveTokens),
    ...(reserveTokens > 0 ? { reserveTokens } : {}),
    segments: context.categories
      .filter((category) => category.kind === 'used' || category.kind === 'deferred')
      .filter((category) => category.tokens > 0)
      .map((category) => ({ kind: category.kind, name: category.name, tokens: category.tokens })),
    usedTokens: context.totalTokens,
  }
}

/** The CLI stamps aborts: mid-tool-call is `aborted_tools`, mid-stream `aborted_streaming`. */
function isInterruptedClaudeResult(message: Extract<SDKMessage, { type: 'result' }>) {
  return (
    message.terminal_reason === 'aborted_tools' || message.terminal_reason === 'aborted_streaming'
  )
}

/** A turn that finished but was cut short: the answer is complete as far as it goes. */
function claudeSuccessEndReason(
  message: Extract<SDKMessage, { type: 'result' }>,
): TurnEndReason | undefined {
  if (message.is_error) return 'provider-error'
  if (message.stop_reason === 'max_tokens') return 'output-limit'
  if (message.stop_reason === 'refusal') return 'refusal'

  return undefined
}

function claudeFailureEndReason(message: Extract<SDKMessage, { type: 'result' }>): TurnEndReason {
  if (message.subtype === 'error_max_turns') return 'turn-limit'
  if (message.terminal_reason === 'max_turns') return 'turn-limit'
  if (message.stop_reason === 'refusal') return 'refusal'

  return 'provider-error'
}

function claudeResultErrors(message: Extract<SDKMessage, { type: 'result' }>) {
  if (!('errors' in message)) return []

  return Array.isArray(message.errors) ? message.errors : []
}

function claudeResultErrorMessage(message: Extract<SDKMessage, { type: 'result' }>) {
  // `[ede_diagnostic] ...` entries are CLI-internal telemetry — never the banner.
  const userFacing = claudeResultErrors(message).find(
    (error) => typeof error === 'string' && !error.startsWith('[ede_diagnostic]'),
  )

  return userFacing ?? `Claude turn failed (${message.subtype}).`
}

/** Every Platform session reports its schedules; edits get their errors back when a reader exists. */
function sessionHooks(
  session: ClaudeAgentSession,
  diagnostics: AgentDiagnosticsSource | null,
): Options['hooks'] {
  return {
    ...(diagnostics ? claudeDiagnosticsHooks(diagnostics) : {}),
    Stop: [{ hooks: [session.stopHook()] }],
  }
}
