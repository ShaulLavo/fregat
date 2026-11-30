import {
  providerTurnSummary,
  recordChatPipelineInfo,
  recordChatPipelineWarning,
} from '../../observability/chat-pipeline'
import { createInternalError } from '../../observability/structured-errors'
import type { McpSignInFlow } from '../mcp-sign-in'
import type {
  PlatformMcpBinding,
  ProviderAdapterRuntime,
  ProviderApprovalResponseInput,
  ProviderForkStart,
  ProviderRuntimeEvent,
  ProviderTurnInput,
  ProviderTurnSteerInput,
  ProviderUserInputResponseInput,
} from '../types'
import { codexUsageTotals, type ProviderUsageTotals } from '../utils/usage-totals'
import {
  codexLimitNextStep,
  codexUsageUpdate,
  mergeUsageWindows,
  stoppingUsageWindow,
  usageLimitMessage,
} from '../utils/usage-windows'
import {
  configuredMcpOff,
  configuresPlatformMcp,
  listCodexMcpStatus,
  readCodexMcpDefinitions,
  startCodexMcpSignIn,
} from './codex-mcp'
import { emitCodexNotification, rawNotification } from './codex-notifications'
import { PROVIDER_PROBE_TIMEOUT_MS } from './codex-probes'
import {
  CodexAccountRateLimitsUpdatedNotificationSchema,
  type CodexClientRequestResultByMethod,
  type CodexHookMetadata,
  type CodexServerNotificationParamsByMethod,
  type CodexThreadGoal,
  CodexThreadGoalUpdatedNotificationSchema,
  CodexThreadTokenUsageUpdatedNotificationSchema,
  parseCodexServerNotification,
} from './codex-protocol'
import {
  codexItemNotificationContext,
  codexReasoningDeltaContext,
  type CodexReasoningItem,
  isoFromUnixMs,
  isReasoningItem,
  reasoningItemSummary,
  reasoningRuntimeEventId,
} from './codex-reasoning'
import { CodexRequests } from './codex-requests'
import {
  type CodexAppServerRpcClient,
  initializeCodexClient,
  type JsonRpcMessage,
  REQUEST_TIMEOUT_MS,
} from './codex-rpc'
import {
  type CodexModelOptions,
  codexTurnInput,
  openCodexSession,
  turnStartParams,
} from './codex-session-params'
import { CodexChildAgents } from './state/codex-child-agents'
import { SessionContext } from './state/session-context'
import { activeProviderTurn, type ActiveProviderTurn } from './utils/active-turn'
import { hasCodexBackgroundTerminals } from './utils/codex-background-terminals'
import { notificationThreadId, notificationTurnId } from './utils/codex-child-notifications'
import {
  codexGoalCommand,
  type CodexGoalCommand,
  codexGoalReply,
  codexSessionGoal,
} from './utils/codex-goals'
import { canonicalItemType } from './utils/codex-item-type'
import { prepareCodexRewind } from './utils/codex-rewind'
import { readCodexUsageBaseline } from './utils/codex-session'
import { codexMcpServer } from './utils/mcp/codex-status'
import { asRecord, stringField } from './utils/records'
import { noop, runtimeEventId } from './utils/runtime-ids'
import { canonicalTurnId } from './utils/turn-ids'
import {
  DEFAULT_CODEX_PROVIDER_SETTINGS,
  errorMessage as providerErrorMessage,
  type InteractionMode,
  messageIdSchema,
  type ProviderConfiguredHook,
  type ProviderGoalAction,
  type ProviderMcpServer,
  type ProviderUsageWindow,
  type RuntimeMode,
  type SessionId,
  type TurnId,
  turnIdSchema,
} from '@workspace/contracts'
import * as v from 'valibot'

export class CodexAppServerSession extends SessionContext {
  private readonly childAgents: CodexChildAgents
  private readonly canonicalTurnByProviderTurnId = new Map<string, TurnId>()
  private readonly requests: CodexRequests
  private readonly client: CodexAppServerRpcClient
  private readonly providerBindingHandle: string
  private readonly providerConversationMarker: string
  private readonly providerResumeCursor: unknown | null
  private readonly turns = new Map<string, ActiveProviderTurn>()
  private activeProviderTurnId: string | null = null
  private interactionMode: InteractionMode
  private pendingTurn: ActiveProviderTurn | null = null
  private status: ProviderAdapterRuntime['status'] = 'ready'
  /** Latest running token totals per thread, recorded as usage when a root turn ends. */
  private readonly conversationUsage = new Map<string, ProviderUsageTotals>()
  private initialUsage: ProviderUsageTotals | null = null
  private readonly resumedConversationMarker: string | null
  /** This session's view of the plan windows, read back when a turn stops on one. */
  private usageWindows: ProviderUsageWindow[] = []
  private rateLimitReachedType: string | null = null
  /** Servers this thread was opened without. */
  private readonly mcpOff: readonly string[]

  private constructor(input: {
    client: CodexAppServerRpcClient
    cwd: string
    mcpOff: readonly string[]
    emit: (event: ProviderRuntimeEvent) => void
    ephemeral: boolean
    interactionMode: InteractionMode
    model: string
    providerInstanceId: ProviderTurnInput['providerInstanceId']
    providerConversationMarker: string
    providerResumeCursor: unknown | null
    resumedConversationMarker: string | null
    runtimeMode: RuntimeMode
    runtimeEpoch: string
    sessionId: SessionId
  }) {
    super(input)
    this.client = input.client
    this.mcpOff = input.mcpOff
    this.resumedConversationMarker = input.resumedConversationMarker
    this.interactionMode = input.interactionMode
    this.providerBindingHandle = `codex:${input.providerConversationMarker}`
    this.providerConversationMarker = input.providerConversationMarker
    this.providerResumeCursor = input.providerResumeCursor
    this.requests = new CodexRequests(
      this.client,
      {
        providerInstanceId: this.providerInstanceId,
        providerBindingHandle: this.providerBindingHandle,
        runtimeMode: this.runtimeMode,
        sessionId: this.sessionId,
      },
      this.emit,
      (params) => this.childAgents.owner(params),
    )
    this.childAgents = new CodexChildAgents({
      rootThreadId: this.providerConversationMarker,
      canonicalTurn: (providerTurnId) =>
        canonicalTurnId(this.canonicalTurnByProviderTurnId, providerTurnId),
      currentTurn: () =>
        this.pendingTurn?.canonicalTurnId ??
        canonicalTurnId(this.canonicalTurnByProviderTurnId, this.activeProviderTurnId ?? undefined),
      emit: (event) => {
        const { method, params, ...task } = event
        if (method === 'item/completed') this.requests.handleAsyncQuestions(params)
        this.emit({
          ...task,
          createdAt: new Date().toISOString(),
          eventId: runtimeEventId('codex-child-agent'),
          provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
          providerInstanceId: this.providerInstanceId,
          providerBindingHandle: this.providerBindingHandle,
          providerRefs: {
            providerThreadId: notificationThreadId(params),
            providerTurnId: notificationTurnId(params),
            providerItemId: task.itemId,
          },
          raw: rawNotification(method, params),
          runtimeMode: this.runtimeMode,
          sessionId: this.sessionId,
        })
      },
    })
    this.client.onMessage((message) => this.handleMessage(message))
  }

  static async start(input: {
    fork?: ProviderForkStart
    platformMcp?: PlatformMcpBinding
    createClient: (onEnd: (failed: boolean) => void) => CodexAppServerRpcClient
    cwd: string
    emit: (event: ProviderRuntimeEvent) => void
    ephemeral: boolean
    interactionMode: InteractionMode
    mcpOff: readonly string[]
    model: string
    modelOptions: CodexModelOptions
    providerInstanceId: ProviderTurnInput['providerInstanceId']
    providerResumeCursor?: unknown | null
    runtimeMode: RuntimeMode
    runtimeEpoch: string
    sessionId: SessionId
  }) {
    recordChatPipelineInfo('chat.pipeline.codex_session.start', {
      interactionMode: input.interactionMode,
      model: input.model,
      ephemeral: input.ephemeral,
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
    })
    const client = input.createClient((failed) => {
      input.emit({
        createdAt: new Date().toISOString(),
        eventId: runtimeEventId('codex-session-exited'),
        payload: {
          exitKind: failed ? 'error' : 'graceful',
          reason: 'Codex runtime ended.',
          recoverable: true,
        },
        provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
        providerInstanceId: input.providerInstanceId,
        providerBindingHandle: null,
        runtimeMode: input.runtimeMode,
        runtimeEpoch: input.runtimeEpoch,
        sessionId: input.sessionId,
        type: 'runtime.exited',
      })
    })
    try {
      await initializeCodexClient(client)
      const mcpOff = await configuredMcpOff(client, input.cwd, input.mcpOff)
      // A same-named server in the user's config merges into ours and breaks the binding.
      const platformMcp =
        input.platformMcp && !(await configuresPlatformMcp(client, input.cwd))
          ? input.platformMcp
          : undefined
      const response = await openCodexSession(client, { ...input, platformMcp, mcpOff })
      const providerConversationMarker = response.thread.id
      recordChatPipelineInfo('chat.pipeline.codex_session.started', {
        providerConversationMarker,
        sessionId: input.sessionId,
      })

      const session = new CodexAppServerSession({
        client,
        cwd: input.cwd,
        mcpOff: input.mcpOff,
        emit: input.emit,
        ephemeral: input.ephemeral,
        interactionMode: input.interactionMode,
        model: input.model,
        providerInstanceId: input.providerInstanceId,
        providerConversationMarker,
        providerResumeCursor: providerConversationMarker,
        resumedConversationMarker:
          typeof input.providerResumeCursor === 'string' ? providerConversationMarker : null,
        runtimeMode: input.runtimeMode,
        runtimeEpoch: input.runtimeEpoch,
        sessionId: input.sessionId,
      })
      session.emitSessionStarted(input.providerResumeCursor ?? null)
      session.emitConversationStarted()
      if (input.platformMcp && !platformMcp) session.warnPlatformMcpShadowed()
      if (typeof input.providerResumeCursor === 'string')
        void session.readGoal().catch((error: unknown) =>
          recordChatPipelineWarning('chat.pipeline.codex_session.goal_read.failed', {
            error,
            sessionId: input.sessionId,
          }),
        )
      session.initialUsage = await readCodexUsageBaseline({
        model: input.model,
        resumed: typeof input.providerResumeCursor === 'string',
        thread: response.thread,
      })

      return session
    } catch (error) {
      recordChatPipelineWarning('chat.pipeline.codex_session.start.failed', {
        error,
        sessionId: input.sessionId,
      })
      await client.close()
      throw error
    }
  }

  // Within one epoch, collaboration mode can change through the next turn/start.
  matches(input: {
    cwd: string
    ephemeral: boolean
    mcpOff: readonly string[]
    model: string
    runtimeMode: RuntimeMode
    runtimeEpoch: string
  }) {
    if (this.client.isClosed()) return false
    // Per-thread config is read at thread/start and thread/resume only.
    if (this.mcpOff.join('\0') !== input.mcpOff.join('\0')) return false
    if (this.runtimeEpoch !== input.runtimeEpoch) return false
    if (this.cwd !== input.cwd) return false
    if (this.ephemeral !== input.ephemeral) return false
    if (this.model !== input.model) return false

    return this.runtimeMode === input.runtimeMode
  }

  isBusy() {
    return this.pendingTurn !== null || this.activeProviderTurnId !== null
  }

  conversationMarker() {
    return this.providerConversationMarker
  }

  /** Reports whether the live session had to change mode, for the reuse event. */
  reconfigureInteractionMode(interactionMode: InteractionMode) {
    if (this.interactionMode === interactionMode) return false

    this.interactionMode = interactionMode
    return true
  }

  isActive() {
    return !this.client.isClosed() && this.status !== 'stopped'
  }

  async hasBackgroundWork() {
    if (this.isBusy() || this.requests.hasPending() || this.client.hasPendingRequests()) return true
    const live = await hasCodexBackgroundTerminals({
      threadId: this.providerConversationMarker,
      deadline: Date.now() + PROVIDER_PROBE_TIMEOUT_MS,
      read: (params) =>
        this.client.requestRaw(
          'thread/backgroundTerminals/list',
          params,
          PROVIDER_PROBE_TIMEOUT_MS,
        ),
    })
    return live || this.isBusy() || this.requests.hasPending() || this.client.hasPendingRequests()
  }

  snapshot(): ProviderAdapterRuntime {
    return {
      runtimeEpoch: this.runtimeEpoch,
      cwd: this.cwd,
      model: this.model,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle,
      providerConversationMarker: this.providerConversationMarker,
      providerResumeCursor: this.providerResumeCursor,
      runtimeMode: this.runtimeMode,
      status: this.status,
      sessionId: this.sessionId,
    }
  }

  async mcpServers(): Promise<ProviderMcpServer[]> {
    const [statuses, definitions] = await Promise.all([
      listCodexMcpStatus(this.client, this.providerConversationMarker),
      readCodexMcpDefinitions(this.client, this.cwd),
    ])
    return statuses.map((server) => codexMcpServer(server, definitions.get(server.name)))
  }

  async reloadMcpServers() {
    await this.client.request('config/mcpServer/reload', undefined)
  }

  async signInMcpServer(name: string): Promise<McpSignInFlow> {
    return startCodexMcpSignIn(this.client, { name, threadId: this.providerConversationMarker })
  }

  /** A resumed thread keeps its goal; the indicator learns of it before the first turn. */
  async readGoal() {
    const response = await this.client.request('thread/goal/get', {
      threadId: this.providerConversationMarker,
    })
    if (response.goal) this.emitGoal(response.goal)
  }

  /** Resolves with the goal as it stands after the change; null once cleared. */
  async controlGoal(action: ProviderGoalAction): Promise<CodexThreadGoal | null> {
    const threadId = this.providerConversationMarker
    if (action === 'clear') {
      await this.client.request('thread/goal/clear', { threadId })
      this.emitGoal(null)
      return null
    }
    const status = action === 'pause' ? 'paused' : 'active'
    const response = await this.client.request('thread/goal/set', { threadId, status })
    this.emitGoal(response.goal)
    return response.goal
  }

  private emitGoal(goal: CodexThreadGoal | null) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-goal-updated'),
      payload: { goal: goal ? codexSessionGoal(goal) : null },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      type: 'goal.updated',
    })
  }

  private handleGoalNotification(method: string, params: unknown) {
    if (method === 'thread/goal/cleared') {
      if (stringField(asRecord(params), 'threadId') === this.providerConversationMarker)
        this.emitGoal(null)
      return true
    }
    const parsed = v.safeParse(CodexThreadGoalUpdatedNotificationSchema, params)
    if (parsed.success && parsed.output.threadId === this.providerConversationMarker)
      this.emitGoal(parsed.output.goal)
    return true
  }

  async configuredHooks(cwd: string) {
    const response = await this.client.request('hooks/list', { cwds: [cwd] })
    const entries = response.data.filter((entry) => entry.cwd === cwd)
    return {
      errors: entries.flatMap((entry) =>
        entry.errors.map((error) => `${error.path}: ${error.message}`).concat(entry.warnings),
      ),
      hooks: entries.flatMap((entry) => entry.hooks.map(codexConfiguredHook)),
    }
  }

  async prepareRollbackSession(numTurns: number) {
    const commit = await prepareCodexRewind({
      numTurns,
      threadId: this.providerConversationMarker,
      request: (method, params) =>
        this.client.requestRaw(method, params, REQUEST_TIMEOUT_MS, (response) => response),
    })
    return async () => {
      await commit()
      this.status = 'ready'
    }
  }

  async sendTurn({ input, messageId }: { input: ProviderTurnInput; messageId: string }) {
    const goalCommand = input.kind ? null : codexGoalCommand(input.messageText)
    if (goalCommand) return this.sendGoalTurn({ command: goalCommand, input, messageId })
    recordChatPipelineInfo('chat.pipeline.codex_session.send_turn.start', {
      ...providerTurnSummary(input),
      messageId,
      providerBindingHandle: this.providerBindingHandle,
      providerConversationMarker: this.providerConversationMarker,
    })
    const activeTurn = activeProviderTurn({
      canonicalTurnId: input.turnId,
      messageId,
    })
    this.pendingTurn = activeTurn
    void activeTurn.promise.catch(noop)

    this.ingestSession('running', input.turnId)
    if (this.initialUsage) {
      this.conversationUsage.set(this.initialUsage.scope, this.initialUsage)
      this.emitUsageTotals(activeTurn)
      this.initialUsage = null
    }
    try {
      recordChatPipelineInfo('chat.pipeline.codex_session.turn_start_request', {
        providerConversationMarker: this.providerConversationMarker,
        sessionId: this.sessionId,
        turnId: input.turnId,
      })
      if (input.kind === 'compact') {
        // Compaction runs as a native turn; its id arrives on `turn/started`, which
        // attaches the pending turn.
        await this.client.request('thread/compact/start', {
          threadId: this.providerConversationMarker,
        })
        await activeTurn.promise
        return
      }
      const response = await this.client.request(
        'turn/start',
        turnStartParams(this.providerConversationMarker, this.interactionMode, input),
      )
      const providerTurnId = readTurnIdFromTurnResponse(response)
      recordChatPipelineInfo('chat.pipeline.codex_session.turn_start_response', {
        providerConversationMarker: this.providerConversationMarker,
        providerTurnId,
        sessionId: this.sessionId,
        turnId: input.turnId,
      })
      if (activeTurn.settled()) {
        await activeTurn.promise
        return
      }

      this.attachProviderTurn(providerTurnId, activeTurn)
      await this.settleIfTurnAlreadyTerminal(response, providerTurnId)
    } catch (error) {
      if (activeTurn.settled()) {
        await activeTurn.promise
        return
      }

      this.clearPendingTurn(activeTurn)
      this.rejectUnmappedTurn(activeTurn, error)
      recordChatPipelineWarning('chat.pipeline.codex_session.send_turn.failed', {
        error,
        sessionId: this.sessionId,
        turnId: input.turnId,
      })
      this.status = 'error'
      throw error
    }

    await activeTurn.promise
    recordChatPipelineInfo('chat.pipeline.codex_session.send_turn.complete', {
      sessionId: this.sessionId,
      turnId: input.turnId,
    })
  }

  /**
   * `/goal` maps onto the thread goal API. Setting or resuming a goal on an idle thread starts
   * the model's first turn for it, which answers this one; otherwise a short local reply does.
   */
  private async sendGoalTurn({
    command,
    input,
    messageId,
  }: {
    command: CodexGoalCommand
    input: ProviderTurnInput
    messageId: string
  }) {
    const activeTurn = activeProviderTurn({ canonicalTurnId: input.turnId, messageId })
    this.pendingTurn = activeTurn
    void activeTurn.promise.catch(noop)
    this.ingestSession('running', input.turnId)
    const threadId = this.providerConversationMarker
    try {
      let goal: CodexThreadGoal | null = null
      if (command.kind === 'objective') {
        goal = (
          await this.client.request('thread/goal/set', {
            threadId,
            objective: command.objective,
            status: 'active',
          })
        ).goal
        this.emitGoal(goal)
      } else if (command.kind === 'action') {
        goal = await this.controlGoal(command.action)
      } else {
        goal = (await this.client.request('thread/goal/get', { threadId })).goal ?? null
      }
      const startsTurn =
        command.kind === 'objective' || (command.kind === 'action' && command.action === 'resume')
      if (startsTurn)
        await Promise.race([activeTurn.promise.catch(noop), Bun.sleep(GOAL_TURN_WAIT_MS)])
      if (this.pendingTurn === activeTurn && !activeTurn.settled())
        await this.answerLocally(
          activeTurn,
          codexGoalReply(command, goal ? codexSessionGoal(goal) : null),
        )
      await activeTurn.promise
    } catch (error) {
      if (activeTurn.settled()) return activeTurn.promise
      this.clearPendingTurn(activeTurn)
      this.rejectUnmappedTurn(activeTurn, error)
      recordChatPipelineWarning('chat.pipeline.codex_session.goal_turn.failed', {
        command: command.kind,
        error,
        sessionId: this.sessionId,
        turnId: input.turnId,
      })
      throw error
    }
  }

  /** Completes a turn the app-server never ran, with `text` as its reply. */
  private async answerLocally(turn: ActiveProviderTurn, text: string) {
    const providerTurnId = `local:${crypto.randomUUID()}`
    this.attachProviderTurn(providerTurnId, turn)
    const base = {
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
    }
    this.emit({
      ...base,
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-local-turn-started'),
      payload: { model: this.model },
      providerRefs: { providerTurnId },
      type: 'turn.started',
    })
    this.emit({
      createdAt: new Date().toISOString(),
      delta: text,
      eventId: runtimeEventId('codex-local-reply'),
      messageId: turn.messageId,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'assistant.delta',
    })
    await this.completeTurn(providerTurnId, turn)
  }

  async steerTurn(input: ProviderTurnSteerInput) {
    const providerTurnId = this.providerTurnIdForCanonical(input.turnId)
    if (!providerTurnId || !this.turns.has(providerTurnId)) {
      throw createInternalError('Codex steering requires the requested turn to still be running.')
    }
    recordChatPipelineInfo('chat.pipeline.codex_session.steer_request', {
      sessionId: this.sessionId,
      turnId: input.turnId,
      providerTurnId,
      providerThreadId: this.providerConversationMarker,
      textLength: input.messageText.length,
      attachmentCount: input.attachments.length,
    })
    await this.client.request('turn/steer', {
      threadId: this.providerConversationMarker,
      expectedTurnId: providerTurnId,
      input: codexTurnInput(input),
    })
  }

  async interruptTurn(turnId: TurnId | undefined) {
    const targets = this.childAgents.activeTurns()
    const providerTurnId = this.providerTurnIdForCanonical(turnId)
    if (providerTurnId)
      targets.push({ threadId: this.providerConversationMarker, turnId: providerTurnId })
    recordChatPipelineInfo('chat.pipeline.codex_session.interrupt_request', {
      providerTurnId,
      sessionId: this.sessionId,
      turnId,
      targets,
    })
    const results = await Promise.allSettled(
      targets.map((target) => this.client.request('turn/interrupt', target)),
    )
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') continue
      const target = targets[index]
      if (target?.threadId === this.providerConversationMarker) throw result.reason
      recordChatPipelineWarning('chat.pipeline.codex_session.interrupt.child_failed', {
        error: result.reason,
        sessionId: this.sessionId,
        turnId,
        providerThreadId: target?.threadId,
        providerTurnId: target?.turnId,
      })
    }
  }

  async close() {
    recordChatPipelineInfo('chat.pipeline.codex_session.close', {
      providerBindingHandle: this.providerBindingHandle,
      sessionId: this.sessionId,
    })
    this.rejectAllTurns(createInternalError('Codex session stopped.'))
    await this.client.close()
    this.status = 'stopped'
  }

  private emitSessionStarted(providerResumeCursor: unknown | null) {
    this.status = 'ready'
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-session-started'),
      payload: { resume: providerResumeCursor ?? this.providerResumeCursor },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerName: DEFAULT_CODEX_PROVIDER_SETTINGS.displayLabel,
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      type: 'runtime.started',
    })
  }

  private emitConversationStarted() {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-thread-started'),
      payload: { providerConversationMarker: this.providerConversationMarker },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerName: DEFAULT_CODEX_PROVIDER_SETTINGS.displayLabel,
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      type: 'conversation.started',
    })
  }

  respondApproval(input: ProviderApprovalResponseInput) {
    return this.requests.respondApproval(input)
  }

  respondUserInput(input: ProviderUserInputResponseInput) {
    return this.requests.respondUserInput(input)
  }

  private handleMessage(message: JsonRpcMessage) {
    if (!message.method) return
    this.attachNotificationTurn(message.method, message.params)
    const previousDropped = this.childAgents.pendingStats().droppedEvents
    const handling =
      message.id === undefined
        ? this.handleNotification(message)
        : this.requests.handleServerRequest(message)
    void handling.catch((error) => {
      if (message.id !== undefined) {
        this.client.respondError(message.id, -32000, providerErrorMessage(error))
        return
      }
      this.rejectActiveTurn(error)
    })
    const pending = this.childAgents.pendingStats()
    recordChatPipelineInfo('chat.pipeline.codex_session.message', {
      hasId: message.id !== undefined,
      method: message.method,
      providerThreadId: notificationThreadId(message.params),
      providerTurnId: notificationTurnId(message.params),
      canonicalTurnId: this.childAgents.owner(message.params).turnId,
      agentThreadId: this.childAgents.owner(message.params).agent?.threadId,
      route: this.notificationRoute(message.params),
      pendingChildNotifications: pending,
      droppedPendingChildNotifications: pending.droppedEvents - previousDropped,
      sessionId: this.sessionId,
    })
  }

  private attachNotificationTurn(method: string, params: unknown) {
    // Thread snapshots can carry an older turn's id while a new prompt is starting.
    if (method.startsWith('thread/')) return
    if (notificationThreadId(params) !== this.providerConversationMarker) return
    const providerTurnId = notificationTurnId(params)
    if (!providerTurnId) return
    this.attachPendingTurn(providerTurnId)
  }

  private notificationRoute(params: unknown) {
    const threadId = notificationThreadId(params)
    if (!threadId || threadId === this.providerConversationMarker) return 'parent'
    return this.childAgents.isRegistered(threadId) ? 'child' : 'unregistered-child'
  }

  private async handleNotification(message: JsonRpcMessage) {
    if (!message.method) return

    if (this.childAgents.handle(message.method, message.params)) return
    if (message.method === 'item/completed' && this.requests.handleAsyncQuestions(message.params))
      return

    // Awaiting the fallback first lets completed items overtake their preceding text deltas.
    switch (message.method) {
      case 'thread/started':
        this.handleSessionStartedNotification(
          parseCodexServerNotification(message.method, message.params),
        )
        return
      case 'turn/started':
        this.handleTurnStarted(parseCodexServerNotification(message.method, message.params))
        return
      case 'item/agentMessage/delta':
        await this.handleAgentMessageDelta(
          parseCodexServerNotification(message.method, message.params),
        )
        return
      case 'turn/completed':
        await this.handleTurnCompleted(parseCodexServerNotification(message.method, message.params))
        return
      case 'error':
        this.handleErrorNotification(parseCodexServerNotification(message.method, message.params))
        return
    }

    await this.handleManualNotification(message.method, message.params)
  }

  private handleSessionStartedNotification(
    params: CodexServerNotificationParamsByMethod['thread/started'],
  ) {
    const providerConversationMarker = readProviderConversationMarker(params.thread)
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-thread-started-notification'),
      payload: { providerConversationMarker },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerName: DEFAULT_CODEX_PROVIDER_SETTINGS.displayLabel,
      providerBindingHandle: this.providerBindingHandle,
      raw: rawNotification('thread/started', params),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      type: 'conversation.started',
    })
  }

  private async handleManualNotification(method: string, params: unknown) {
    switch (method) {
      case 'thread/tokenUsage/updated':
        return this.handleSessionTokenUsageUpdatedNotification(params)
      case 'thread/goal/updated':
      case 'thread/goal/cleared':
        return this.handleGoalNotification(method, params)
      case 'serverRequest/resolved':
        return this.requests.handleServerRequestResolvedNotification(params)
      case 'account/rateLimits/updated':
        return this.handleAccountRateLimitsUpdatedNotification(params)
      case 'item/started':
        return this.handleItemStartedNotification(params)
      case 'item/completed':
        return this.handleItemCompletedNotification(params)
      case 'item/reasoning/summaryPartAdded':
        return true
      case 'item/reasoning/summaryTextDelta':
        await this.handleReasoningDeltaNotification(params, 'reasoning_summary_text')
        return true
      case 'item/reasoning/textDelta':
        await this.handleReasoningDeltaNotification(params, 'reasoning_text')
        return true
      default:
        return emitCodexNotification(method, params, this.emitNotification, this.model)
    }
  }

  private handleSessionTokenUsageUpdatedNotification(params: unknown) {
    this.rememberConversationUsage(params)
    this.emitRuntimeNotification(
      'conversation.token-usage.updated',
      { usage: tokenUsageSnapshot(params) },
      'thread/tokenUsage/updated',
      params,
    )
    return true
  }

  /** Each thread (the root and every child agent) counts its own running total. */
  private rememberConversationUsage(params: unknown) {
    const parsed = v.safeParse(CodexThreadTokenUsageUpdatedNotificationSchema, params)
    if (!parsed.success) return

    const scope = parsed.output.threadId
    const model = this.childAgents.owner(params).agent?.model ?? this.model
    // A resumed conversation restores its totals from the rollout; child agents start at zero.
    const continues = scope === this.resumedConversationMarker
    const totals = codexUsageTotals(scope, model, continues, parsed.output.tokenUsage.total)
    this.conversationUsage.set(scope, totals)
  }

  private emitUsageTotals(turn: ActiveProviderTurn) {
    if (this.conversationUsage.size === 0) return

    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-usage-totals'),
      payload: { totals: [...this.conversationUsage.values()] },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'usage.totals',
    })
  }

  warnPlatformMcpShadowed() {
    this.emitRuntimeNotification(
      'runtime.warning',
      {
        message:
          "This session runs without Fregat's tools: your Codex config defines its own MCP server named platform.",
      },
      'config/read',
      null,
    )
  }

  private handleAccountRateLimitsUpdatedNotification(params: unknown) {
    const parsed = v.safeParse(CodexAccountRateLimitsUpdatedNotificationSchema, params)
    if (!parsed.success) {
      recordChatPipelineWarning('chat.pipeline.codex_session.rate_limits.unparsed', {
        detail: v.summarize(parsed.issues),
        sessionId: this.sessionId,
      })
      return true
    }

    const { rateLimits } = parsed.output
    const update = codexUsageUpdate(rateLimits)
    this.usageWindows = mergeUsageWindows(this.usageWindows, update.windows)
    if (rateLimits.rateLimitReachedType !== undefined)
      this.rateLimitReachedType = rateLimits.rateLimitReachedType
    this.emitRuntimeNotification(
      'account.rate-limits.updated',
      update,
      'account/rateLimits/updated',
      params,
    )
    return true
  }

  /**
   * OpenAI's sentence for a spent allowance blames credits even when a window simply
   * ran out, so a usage stop says which limit and when it resets instead.
   */
  private failureMessage(error: unknown, fallback: string) {
    if (asRecord(error).codexErrorInfo !== 'usageLimitExceeded') return fallback

    const atMs = Date.now()
    const stop = usageLimitMessage({
      atMs,
      provider: 'Codex',
      window: stoppingUsageWindow(this.usageWindows, atMs),
    })
    return `${stop} ${codexLimitNextStep(this.rateLimitReachedType)}`
  }

  private readonly emitNotification = (
    type: ProviderRuntimeEvent['type'],
    payload: unknown,
    method: string,
    params: unknown,
    options?: { itemId?: string },
  ) => this.emitRuntimeNotification(type, payload, method, params, options)

  private emitRuntimeNotification(
    type: ProviderRuntimeEvent['type'],
    payload: unknown,
    method: string,
    params: unknown,
    options: { itemId?: string; requestId?: string } = {},
  ) {
    const record = asRecord(params)
    const providerTurnId = stringField(record, 'turnId') ?? undefined
    const owner = this.childAgents.owner(params)
    this.emit({
      agent: owner.agent,
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId(`codex-${type}`),
      itemId: options.itemId ?? stringField(record, 'itemId') ?? undefined,
      payload,
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: {
        providerThreadId: notificationThreadId(params),
        providerItemId: options.itemId ?? stringField(record, 'itemId') ?? undefined,
        providerRequestId: options.requestId,
        providerTurnId,
      },
      providerBindingHandle: this.providerBindingHandle,
      raw: rawNotification(method, params),
      requestId: options.requestId,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: owner.turnId,
      type,
    } as ProviderRuntimeEvent)
  }

  private async handleItemStartedNotification(params: unknown) {
    const item = notificationItem(params)
    if (!isReasoningItem(item)) return this.handleGenericItemLifecycle('item.started', params, item)

    const context = codexItemNotificationContext(params, 'startedAtMs')
    if (!context) return true

    const turn = this.turnForProviderTurnId(context.providerTurnId)
    if (!turn) {
      this.recordMissingReasoningTurn(context.providerTurnId, 'item_started')
      return true
    }

    return true
  }

  private async handleItemCompletedNotification(params: unknown) {
    const item = notificationItem(params)
    // Codex reports compaction as an item now; `thread/compacted` is deprecated upstream.
    if (stringField(asRecord(item), 'type') === 'contextCompaction') {
      return emitCodexNotification('thread/compacted', params, this.emitNotification, this.model)
    }
    if (!isReasoningItem(item)) {
      const handled = await this.handleAssistantMessageItemCompleted(params, item)
      if (handled) return true

      return this.handleGenericItemLifecycle('item.completed', params, item)
    }

    const context = codexItemNotificationContext(params, 'completedAtMs')
    if (!context) return true

    const turn = this.turnForProviderTurnId(context.providerTurnId)
    if (!turn) {
      this.recordMissingReasoningTurn(context.providerTurnId, 'item_completed')
      return true
    }

    await this.emitCompletedReasoningItem(context.providerTurnId, item, turn, context.createdAt)
    return true
  }

  private handleGenericItemLifecycle(
    type: 'item.completed' | 'item.started',
    params: unknown,
    item: unknown,
  ) {
    const record = asRecord(item)
    const context = codexItemNotificationContext(
      params,
      type === 'item.started' ? 'startedAtMs' : 'completedAtMs',
    )
    if (!context) return true

    this.emit({
      createdAt: context.createdAt,
      eventId: runtimeEventId(`codex-${type}`),
      itemId: stringField(record, 'id') ?? undefined,
      payload: {
        data: item,
        detail: itemDetail(record),
        itemType: canonicalItemType(stringField(record, 'type')),
        status: itemLifecycleStatus(type, record),
        title: itemTitle(record),
      },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: {
        providerItemId: stringField(record, 'id') ?? undefined,
        providerTurnId: context.providerTurnId,
      },
      providerBindingHandle: this.providerBindingHandle,
      raw: rawNotification(type.replace('.', '/'), params),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: canonicalTurnId(this.canonicalTurnByProviderTurnId, context.providerTurnId),
      type,
    })
    return true
  }

  private async handleAssistantMessageItemCompleted(params: unknown, item: unknown) {
    if (!isAssistantMessageItem(item)) return false

    const context = codexItemNotificationContext(params, 'completedAtMs')
    if (!context) return true

    const turn = this.turnForProviderTurnId(context.providerTurnId)
    if (!turn) {
      recordChatPipelineWarning('chat.pipeline.codex_session.assistant_item.missing_turn', {
        itemId: item.id,
        providerTurnId: context.providerTurnId,
        sessionId: this.sessionId,
      })
      return true
    }

    this.emit({
      createdAt: context.createdAt,
      eventId: runtimeEventId('codex-assistant-item-complete'),
      itemId: item.id,
      payload: {
        detail: item.text,
        itemType: 'assistant_message',
        status: 'completed',
        title: 'Assistant message',
      },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerItemId: item.id, providerTurnId: context.providerTurnId },
      providerBindingHandle: this.providerBindingHandle,
      raw: rawNotification('item/completed', params),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'item.completed',
    })
    return true
  }

  private async handleReasoningDeltaNotification(
    params: unknown,
    streamKind: 'reasoning_summary_text' | 'reasoning_text',
  ) {
    const context = codexReasoningDeltaContext(
      params,
      streamKind === 'reasoning_text' ? 'contentIndex' : 'summaryIndex',
    )
    if (!context) return
    const turn = this.turnForProviderTurnId(context.providerTurnId)
    if (!turn) {
      this.recordMissingReasoningTurn(context.providerTurnId, 'text_delta')
      return
    }
    this.emit({
      createdAt: context.createdAt,
      eventId: runtimeEventId('codex-reasoning-delta'),
      itemId: context.itemId,
      payload: {
        delta: context.delta,
        streamKind,
        ...(streamKind === 'reasoning_text'
          ? { contentIndex: context.contentIndex }
          : { summaryIndex: context.summaryIndex }),
      },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerItemId: context.itemId, providerTurnId: context.providerTurnId },
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'content.delta',
    })
  }

  private async handleAgentMessageDelta(
    params: CodexServerNotificationParamsByMethod['item/agentMessage/delta'],
  ) {
    if (!params.delta || !params.turnId) {
      recordChatPipelineWarning('chat.pipeline.codex_session.delta.ignored', {
        deltaLength: params.delta.length,
        hasProviderTurnId: Boolean(params.turnId),
        sessionId: this.sessionId,
      })
      return
    }

    const turn = this.turnForProviderTurnId(params.turnId)
    if (!turn) {
      recordChatPipelineWarning('chat.pipeline.codex_session.delta.missing_turn', {
        providerTurnId: params.turnId,
        sessionId: this.sessionId,
      })
      return
    }

    recordChatPipelineInfo('chat.pipeline.codex_session.delta.ingest', {
      deltaLength: params.delta.length,
      messageId: turn.messageId,
      providerTurnId: params.turnId,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
    })
    this.emit({
      createdAt: new Date().toISOString(),
      itemId: params.itemId,
      eventId: runtimeEventId('codex-assistant-delta'),
      payload: {
        delta: params.delta,
        streamKind: 'assistant_text',
      },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerItemId: params.itemId, providerTurnId: params.turnId },
      providerBindingHandle: this.providerBindingHandle,
      raw: rawNotification('item/agentMessage/delta', params),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'content.delta',
    })
  }

  private handleTurnStarted(params: CodexServerNotificationParamsByMethod['turn/started']) {
    if (!params.turn.id) {
      recordChatPipelineWarning('chat.pipeline.codex_session.turn_started.ignored', {
        sessionId: this.sessionId,
      })
      return
    }

    recordChatPipelineInfo('chat.pipeline.codex_session.turn_started', {
      providerTurnId: params.turn.id,
      sessionId: this.sessionId,
    })
    this.attachPendingTurn(params.turn.id)
    const known = this.turnForProviderTurnId(params.turn.id)
    // No turn of ours is starting: the app server started this one itself (a goal continuation).
    const adopted = known ? null : this.adoptProviderTurn(params)
    const turn = known ?? adopted
    if (!turn) return

    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-turn-started'),
      payload: { model: this.model, ...(adopted ? { origin: 'provider' as const } : {}) },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerTurnId: params.turn.id },
      providerBindingHandle: this.providerBindingHandle,
      raw: rawNotification('turn/started', params),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'turn.started',
    })
    if (adopted) this.ingestSession('running', adopted.canonicalTurnId)
  }

  private adoptProviderTurn(params: CodexServerNotificationParamsByMethod['turn/started']) {
    if (params.threadId !== this.providerConversationMarker) return null

    const turnId = v.parse(turnIdSchema, `provider:${crypto.randomUUID()}`)
    const turn = activeProviderTurn({
      canonicalTurnId: turnId,
      messageId: v.parse(messageIdSchema, `assistant:${turnId}`),
    })
    void turn.promise.catch(noop)
    this.attachProviderTurn(params.turn.id, turn)
    recordChatPipelineInfo('chat.pipeline.codex_session.provider_turn.adopted', {
      providerTurnId: params.turn.id,
      sessionId: this.sessionId,
      turnId,
    })
    return turn
  }

  private async handleTurnCompleted(
    params: CodexServerNotificationParamsByMethod['turn/completed'],
  ) {
    if (!params.turn.id) {
      recordChatPipelineWarning('chat.pipeline.codex_session.turn_completed.ignored', {
        sessionId: this.sessionId,
      })
      return
    }

    const activeTurn = this.turnForProviderTurnId(params.turn.id)
    if (!activeTurn) {
      recordChatPipelineWarning('chat.pipeline.codex_session.turn_completed.missing_turn', {
        providerTurnId: params.turn.id,
        sessionId: this.sessionId,
      })
      return
    }

    recordChatPipelineInfo('chat.pipeline.codex_session.turn_completed', {
      providerTurnId: params.turn.id,
      status: params.turn.status,
      sessionId: this.sessionId,
      turnId: activeTurn.canonicalTurnId,
    })
    await this.emitReasoningItemsFromTurn(params.turn, activeTurn)
    this.emitUsageTotals(activeTurn)
    if (params.turn.status === 'completed') {
      await this.completeTurn(params.turn.id, activeTurn)
      return
    }
    if (params.turn.status === 'interrupted') {
      this.completeInterruptedTurn(params.turn.id, activeTurn)
      return
    }

    this.rejectTurn(
      params.turn.id,
      activeTurn,
      this.failureMessage(params.turn.error, turnErrorMessage(params.turn)),
    )
  }

  private handleErrorNotification(params: CodexServerNotificationParamsByMethod['error']) {
    const message = this.failureMessage(params.error, errorNotificationMessage(params.error))
    if (params.willRetry) {
      this.emitRuntimeNotification('runtime.warning', { detail: params, message }, 'error', params)
      return
    }

    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-error-notification'),
      payload: { class: 'provider_error', detail: params.error, message },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerBindingHandle: this.providerBindingHandle,
      raw: rawNotification('error', params),
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: canonicalTurnId(this.canonicalTurnByProviderTurnId, params.turnId ?? undefined),
      type: 'runtime.error',
    })
    if (!params.turnId) {
      this.rejectActiveTurn(createInternalError(message))
      return
    }

    const turn = this.turnForProviderTurnId(params.turnId)
    if (turn) this.rejectTurn(params.turnId, turn, message)
  }

  private completeInterruptedTurn(providerTurnId: string, turn: ActiveProviderTurn) {
    if (turn.settled()) return
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-turn-interrupted'),
      payload: { state: 'interrupted' },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerThreadId: this.providerConversationMarker, providerTurnId },
      providerBindingHandle: this.providerBindingHandle,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'turn.completed',
    })
    this.ingestSession('ready', turn.canonicalTurnId)
    this.resolveTurn(providerTurnId, turn)
  }

  private async completeTurn(providerTurnId: string, turn: ActiveProviderTurn) {
    if (turn.settled()) return
    const completedAt = new Date().toISOString()
    recordChatPipelineInfo('chat.pipeline.codex_session.complete_turn', {
      messageId: turn.messageId,
      providerTurnId,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
    })
    this.emit({
      createdAt: completedAt,
      eventId: runtimeEventId('codex-turn-completed'),
      payload: { state: 'completed' },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerTurnId },
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'turn.completed',
    })
    this.emit({
      completedAt,
      eventId: runtimeEventId('codex-assistant-complete'),
      messageId: turn.messageId,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'assistant.complete',
    })
    this.ingestSession('ready', turn.canonicalTurnId)
    this.resolveTurn(providerTurnId, turn)
  }

  private async settleIfTurnAlreadyTerminal(
    response: CodexClientRequestResultByMethod['turn/start'],
    providerTurnId: string,
  ) {
    const activeTurn = this.turns.get(providerTurnId)
    if (!activeTurn) return
    if (response.turn.status === 'inProgress') return
    await this.emitReasoningItemsFromTurn(response.turn, activeTurn)
    if (response.turn.status === 'completed') {
      await this.completeTurn(providerTurnId, activeTurn)
      return
    }
    if (response.turn.status === 'interrupted') {
      this.completeInterruptedTurn(providerTurnId, activeTurn)
      return
    }

    this.rejectTurn(providerTurnId, activeTurn, turnErrorMessage(response.turn))
  }

  private attachProviderTurn(providerTurnId: string, turn: ActiveProviderTurn) {
    const existing = this.turns.get(providerTurnId)
    if (existing === turn) return
    if (existing) return

    this.clearPendingTurn(turn)
    this.activeProviderTurnId = providerTurnId
    this.canonicalTurnByProviderTurnId.set(providerTurnId, turn.canonicalTurnId)
    this.turns.set(providerTurnId, turn)
  }

  private attachPendingTurn(providerTurnId: string) {
    if (this.canonicalTurnByProviderTurnId.has(providerTurnId)) return
    const turn = this.pendingTurn
    if (!turn) return

    this.attachProviderTurn(providerTurnId, turn)
  }

  private turnForProviderTurnId(providerTurnId: string) {
    const turn = this.turns.get(providerTurnId)
    if (turn) return turn

    this.attachPendingTurn(providerTurnId)
    return this.turns.get(providerTurnId)
  }

  private clearPendingTurn(turn: ActiveProviderTurn) {
    if (this.pendingTurn === turn) this.pendingTurn = null
  }

  private ingestSession(status: 'running' | 'ready', turnId: TurnId | null) {
    this.status = status
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-session'),
      payload: { state: status },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerName: DEFAULT_CODEX_PROVIDER_SETTINGS.displayLabel,
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      ...(turnId ? { turnId } : {}),
      type: 'runtime.state.changed',
    })
  }

  private providerTurnIdForCanonical(turnId: TurnId | undefined) {
    if (!turnId) return this.activeProviderTurnId

    for (const [providerTurnId, canonicalTurnId] of this.canonicalTurnByProviderTurnId) {
      if (canonicalTurnId === turnId) return providerTurnId
    }

    return null
  }

  private rejectActiveTurn(error: unknown) {
    const message = providerErrorMessage(error)
    const providerTurnId = this.activeProviderTurnId
    const turn = providerTurnId ? this.turns.get(providerTurnId) : null
    if (providerTurnId && turn) {
      this.rejectTurn(providerTurnId, turn, message)
      return
    }

    if (this.pendingTurn) this.rejectPendingTurn(this.pendingTurn, message)
  }

  private rejectUnmappedTurn(turn: ActiveProviderTurn, error: unknown) {
    if (this.turnsForCanonical(turn.canonicalTurnId).length > 0) return

    turn.reject(createInternalError(providerErrorMessage(error)))
  }

  private rejectAllTurns(error: Error) {
    for (const [providerTurnId, turn] of this.turns) {
      this.turns.delete(providerTurnId)
      turn.reject(error)
    }
    const pendingTurn = this.pendingTurn
    this.pendingTurn = null
    if (pendingTurn) pendingTurn.reject(error)
  }

  private turnsForCanonical(turnId: TurnId) {
    return Array.from(this.canonicalTurnByProviderTurnId.values()).filter(
      (canonicalTurnId) => canonicalTurnId === turnId,
    )
  }

  private rejectTurn(providerTurnId: string, turn: ActiveProviderTurn, message: string) {
    this.turns.delete(providerTurnId)
    // Late tools and child registration still need the completed turn's canonical identity.
    if (this.activeProviderTurnId === providerTurnId) this.activeProviderTurnId = null
    this.failTurn(turn, message, providerTurnId)
  }

  private rejectPendingTurn(turn: ActiveProviderTurn, message: string) {
    this.clearPendingTurn(turn)
    this.failTurn(turn, message)
  }

  private failTurn(turn: ActiveProviderTurn, message: string, providerTurnId?: string) {
    this.status = 'error'
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-turn-failed'),
      payload: { endReason: 'provider-error', errorMessage: message, state: 'failed' },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      ...(providerTurnId !== undefined ? { providerRefs: { providerTurnId } } : {}),
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'turn.completed',
    })
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-runtime-error'),
      payload: { class: 'provider_error', message },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      ...(providerTurnId !== undefined ? { providerRefs: { providerTurnId } } : {}),
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'runtime.error',
    })
    turn.reject(createInternalError(message))
  }

  private resolveTurn(providerTurnId: string, turn: ActiveProviderTurn) {
    this.turns.delete(providerTurnId)
    if (this.activeProviderTurnId === providerTurnId) this.activeProviderTurnId = null
    turn.resolve()
  }

  private async emitCompletedReasoningItem(
    providerTurnId: string,
    item: CodexReasoningItem,
    turn: ActiveProviderTurn,
    createdAt: string,
  ) {
    this.emit({
      createdAt,
      eventId: reasoningRuntimeEventId('complete', providerTurnId, item.id),
      itemId: item.id,
      payload: { itemType: 'reasoning', detail: reasoningItemSummary(item) ?? undefined },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.providerInstanceId,
      providerRefs: { providerItemId: item.id, providerTurnId },
      providerBindingHandle: this.providerBindingHandle,
      runtimeMode: this.runtimeMode,
      sessionId: this.sessionId,
      turnId: turn.canonicalTurnId,
      type: 'item.completed',
    })
  }

  private async emitReasoningItemsFromTurn(
    turnValue: {
      readonly completedAt?: number | null
      readonly id: string
      readonly items: readonly unknown[]
    },
    activeTurn: ActiveProviderTurn,
  ) {
    const createdAt = isoFromUnixMs(turnValue.completedAt) ?? new Date().toISOString()
    for (const item of turnValue.items) {
      if (!isReasoningItem(item)) continue
      await this.emitCompletedReasoningItem(turnValue.id, item, activeTurn, createdAt)
    }
  }

  private recordMissingReasoningTurn(providerTurnId: string, stage: string) {
    recordChatPipelineWarning('chat.pipeline.codex_session.reasoning.missing_turn', {
      providerTurnId,
      stage,
      sessionId: this.sessionId,
    })
  }
}

/** How long a set or resumed goal may take to start its first turn before `/goal` answers itself. */
const GOAL_TURN_WAIT_MS = 5_000

function codexConfiguredHook(hook: CodexHookMetadata): ProviderConfiguredHook {
  return {
    enabled: hook.enabled,
    eventName: hook.eventName,
    handler: codexHookHandler(hook),
    matcher: hook.matcher ?? null,
    sourcePath: hook.sourcePath,
  }
}

function codexHookHandler(hook: CodexHookMetadata) {
  if (hook.handlerType === 'command') return hook.command
  if (hook.handlerType === 'mcpTool') return `${hook.server} · ${hook.tool}`

  return hook.handlerType
}

function readProviderConversationMarker(thread: unknown) {
  return stringField(asRecord(thread), 'id') ?? undefined
}

function readTurnIdFromTurnResponse(response: CodexClientRequestResultByMethod['turn/start']) {
  return response.turn.id
}

function turnErrorMessage(turn: unknown) {
  const record = asRecord(turn)
  const errorMessage = stringField(asRecord(record.error), 'message')
  return errorMessage ?? stringField(record, 'message') ?? 'Codex turn failed.'
}

function errorNotificationMessage(error: unknown) {
  const message = stringField(asRecord(error), 'message')
  return message ?? turnErrorMessage(asRecord(error))
}

function notificationItem(params: unknown) {
  return asRecord(params).item
}

function isAssistantMessageItem(value: unknown): value is { id: string; text: string } {
  const record = asRecord(value)
  if (stringField(record, 'type') !== 'agentMessage') return false
  if (!stringField(record, 'id')) return false

  return typeof record.text === 'string'
}

/**
 * `thread/tokenUsage/updated` is routed by handleManualNotification, which runs before
 * the generated-schema parse, so this is the only place the payload gets validated.
 * Parse it against the generated schema rather than digging at records by hand — the
 * previous hand-rolled version read `params.usage`, but the wire field is `tokenUsage`,
 * so every snapshot resolved to 0 used tokens and was then dropped by
 * tokenUsageActivity in provider-runtime-ingestion.ts.
 */
function tokenUsageSnapshot(params: unknown) {
  const parsed = v.safeParse(CodexThreadTokenUsageUpdatedNotificationSchema, params)
  if (!parsed.success) {
    recordChatPipelineWarning('codex_adapter.token_usage.unparsed', {
      detail: v.summarize(parsed.issues),
    })
    return { usedTokens: 0 }
  }

  const { last, modelContextWindow, total } = parsed.output.tokenUsage

  return {
    cachedInputTokens: last.cachedInputTokens,
    // Codex compacts on its own once the window fills; the gauge reads this to
    // explain a used-token count that drops mid-conversation.
    compactsAutomatically: true,
    inputTokens: last.inputTokens,
    outputTokens: last.outputTokens,
    reasoningOutputTokens: last.reasoningOutputTokens,
    usedTokens: last.totalTokens,
    ...(modelContextWindow === null || modelContextWindow === undefined
      ? {}
      : { maxTokens: modelContextWindow }),
    ...(total.totalTokens > last.totalTokens ? { totalProcessedTokens: total.totalTokens } : {}),
  }
}

function itemLifecycleStatus(
  type: 'item.started' | 'item.completed',
  record: Record<string, unknown>,
) {
  if (type === 'item.started') return 'inProgress'
  if (record.status === 'failed' || record.status === 'declined') return record.status
  return 'completed'
}

function itemTitle(record: Record<string, unknown>) {
  return stringField(record, 'title') ?? stringField(record, 'type') ?? 'Item'
}

function itemDetail(record: Record<string, unknown>) {
  return stringField(record, 'detail') ?? stringField(record, 'text') ?? undefined
}
