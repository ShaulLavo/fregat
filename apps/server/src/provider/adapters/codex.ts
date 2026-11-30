import { defaultAttachmentsDir } from '../../attachments/store'
import {
  providerTurnSummary,
  recordChatPipelineInfo,
  recordChatPipelineWarning,
} from '../../observability/chat-pipeline'
import { createInternalError } from '../../observability/structured-errors'
import { isNotInstalledError, mcpConfigErrors, sessionIdentityErrors } from '../structured-errors'
import type {
  ProviderAdapter,
  ProviderCommandCatalogInput,
  ProviderCommandCatalogResult,
  ProviderForkInput,
  ProviderForkStart,
  ProviderMcpConfigAccess,
  ProviderMcpWrite,
  ProviderRuntimeStartInput,
  ProviderSessionDiscoveryInput,
  ProviderSessionHistoryInput,
  ProviderTurnInput,
  ProviderTurnSteerInput,
} from '../types'
import { discoveryInputSchema } from '../utils/discovery-metadata'
import { codexRolloutUsage, isCodexUsageLine } from '../utils/imported-usage'
import { readJsonLines } from '../utils/json-lines'
import { sessionHistoryInputSchema } from '../utils/session-history'
import type { ProviderUsageProbe } from '../utils/usage-windows'
import { listCodexMcpStatus, readCodexConfig, startCodexMcpSignIn } from './codex-mcp'
import {
  CODEX_USAGE_TIMEOUT_MS,
  codexResetAccountKey,
  inspectCodexHistory,
  listCodexSessions,
  probeCodexCommandCatalog,
  probeCodexProvider,
  PROVIDER_PROBE_TIMEOUT_MS,
  readCodexUsage,
  unavailableCodexSnapshot,
} from './codex-probes'
import {
  CodexAppServerRpcClient,
  codexBinary,
  initializeCodexClient,
  isAnsweredRpcError,
  REQUEST_TIMEOUT_MS,
} from './codex-rpc'
import { CodexAppServerSession } from './codex-session'
import { codexModelOptions } from './codex-session-params'
import { RuntimeAdapter } from './state/runtime-adapter'
import { resolveCodexAttachments } from './utils/codex-attachments'
import {
  codexDiscoveredSession,
  codexHistoryMessages,
  codexHistoryResponseSchema,
  codexRolloutPathSchema,
} from './utils/codex-history'
import { DEFAULT_CODEX_MODEL, normalizeCodexModel } from './utils/codex-models'
import { codexTurnExists } from './utils/codex-rewind'
import {
  CODEX_MCP_SCOPES,
  codexMcpConfigServers,
  codexMcpDefinition,
  codexMcpTable,
  isCodexConfigConflict,
  layerServers,
  requireCodexScope,
  userLayer,
} from './utils/mcp/codex-config'
import { noop } from './utils/runtime-ids'
import { reopenWithMcpOff, sessionInputFromTurn } from './utils/session-input'
import { normalizeWorkspaceCwd } from './utils/workspace-cwd'
import {
  DEFAULT_CODEX_PROVIDER_SETTINGS,
  DEFAULT_INTERACTION_MODE,
  errorMessage as providerErrorMessage,
  messageIdSchema,
  type ProviderGoalAction,
  type ProviderInstanceId,
  type ProviderInstanceSettings,
  providerResetCreditOutcomeSchema,
  type ProviderSnapshot,
  type SessionId,
  type TurnId,
} from '@workspace/contracts'
import * as v from 'valibot'

/** Matches the sign-in attempt's own five minutes. */

export const CODEX_ADAPTER_CAPABILITIES = {
  conversationRollback: true,
  listCommands: true,
  sessionModelSwitch: 'in-session',
} satisfies ProviderAdapter['capabilities']

/**
 * Per-instance identity and spawn env. Defaults reproduce the single built-in
 * `codex` instance; the driver passes a distinct id and a `CODEX_HOME`-carrying
 * env for every configured account.
 */
export type CodexAdapterOptions = {
  attachmentsDir?: string
  displayLabel?: string
  enabled?: boolean
  env?: NodeJS.ProcessEnv
  providerInstanceId?: ProviderInstanceId
}

export class CodexProviderAdapter
  extends RuntimeAdapter<CodexAppServerSession>
  implements ProviderAdapter
{
  readonly operationTimeoutMs = REQUEST_TIMEOUT_MS
  readonly adapterKey: ProviderInstanceId
  readonly capabilities = CODEX_ADAPTER_CAPABILITIES
  readonly driverKind = DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind
  readonly defaultModel = DEFAULT_CODEX_MODEL
  private readonly attachmentsDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly clients = new Map<SessionId, CodexAppServerRpcClient>()
  /** What each live session started from, so a changed off list can reopen its thread. */
  private readonly startInputs = new Map<SessionId, ProviderRuntimeStartInput>()
  private readonly settings: ProviderInstanceSettings

  constructor(options: CodexAdapterOptions = {}) {
    super('Codex', 'thread')
    this.attachmentsDir = options.attachmentsDir ?? defaultAttachmentsDir()
    this.adapterKey =
      options.providerInstanceId ?? DEFAULT_CODEX_PROVIDER_SETTINGS.providerInstanceId
    this.env = options.env ?? process.env
    this.settings = {
      ...DEFAULT_CODEX_PROVIDER_SETTINGS,
      displayLabel: options.displayLabel ?? DEFAULT_CODEX_PROVIDER_SETTINGS.displayLabel,
      enabled: options.enabled ?? DEFAULT_CODEX_PROVIDER_SETTINGS.enabled,
      providerInstanceId: this.adapterKey,
    }
  }

  async executablePath() {
    const binary = codexBinary(this.env)
    return Bun.which(binary, { PATH: this.env.PATH ?? '' }) ?? binary
  }

  discoverSessions(input: ProviderSessionDiscoveryInput) {
    const request = v.parse(discoveryInputSchema, input)
    return inspectCodexHistory(this.env, async (client) => {
      const rows = await listCodexSessions(client, request)
      return rows.map(codexDiscoveredSession)
    })
  }

  readSessionHistory(input: ProviderSessionHistoryInput) {
    const request = v.parse(sessionHistoryInputSchema, input)
    return inspectCodexHistory(this.env, async (client) => {
      const { thread } = await client.requestRaw(
        'thread/read',
        {
          threadId: request.sessionId,
          includeTurns: true,
        },
        REQUEST_TIMEOUT_MS,
        (response) => v.parse(codexHistoryResponseSchema, response),
      )
      if (thread.id !== request.sessionId)
        throw createInternalError('Codex returned a different conversation identity.')
      if (normalizeWorkspaceCwd(thread.cwd) !== normalizeWorkspaceCwd(request.cwd))
        throw createInternalError(
          'The Codex conversation belongs to a different working directory.',
        )
      return codexHistoryMessages(thread)
    })
  }

  async prepareFork(input: ProviderForkInput): Promise<ProviderForkStart> {
    const exists = await inspectCodexHistory(this.env, (client) =>
      codexTurnExists({
        conversationId: input.conversationId,
        turnId: input.providerTurnId,
        request: (method, params) =>
          client.requestRaw(method, params, REQUEST_TIMEOUT_MS, (response) => response),
      }),
    )
    if (!exists)
      throw sessionIdentityErrors.FORK_POINT_UNAVAILABLE({
        internal: { conversationId: input.conversationId, turnId: input.providerTurnId },
      })
    return { boundaryId: input.providerTurnId, conversationId: input.conversationId }
  }

  /** Reads the rollout file itself: token counts never reach `thread/read`. */
  readSessionUsage(input: ProviderSessionHistoryInput) {
    const request = v.parse(sessionHistoryInputSchema, input)
    return inspectCodexHistory(this.env, async (client) => {
      const { thread } = await client.requestRaw(
        'thread/read',
        { threadId: request.sessionId, includeTurns: false },
        REQUEST_TIMEOUT_MS,
        (response) => v.parse(codexRolloutPathSchema, response),
      )
      if (thread.id !== request.sessionId || !thread.path) return []
      if (normalizeWorkspaceCwd(thread.cwd) !== normalizeWorkspaceCwd(request.cwd)) return []

      return codexRolloutUsage(await readJsonLines(thread.path, isCodexUsageLine))
    })
  }

  async consumeResetCredit(input: {
    idempotencyKey: string
    accountKey: string
    creditId: string
  }) {
    return inspectCodexHistory(this.env, async (client) => {
      const { account } = await client.request('account/read', {}, PROVIDER_PROBE_TIMEOUT_MS)
      if (account?.type !== 'chatgpt')
        throw sessionIdentityErrors.RESET_CREDIT_REJECTED({
          reason: 'Reset credits require a signed-in Codex account.',
        })
      const usage = await client.request(
        'account/rateLimits/read',
        undefined,
        CODEX_USAGE_TIMEOUT_MS,
      )
      if (!usage.accountId || codexResetAccountKey(usage.accountId) !== input.accountKey)
        throw sessionIdentityErrors.RESET_CREDIT_REJECTED({
          reason: 'The signed-in Codex account changed before the reset.',
        })
      const response = await client
        .request(
          'account/rateLimitResetCredit/consume',
          { idempotencyKey: input.idempotencyKey, creditId: input.creditId },
          CODEX_USAGE_TIMEOUT_MS,
        )
        .catch((error: unknown) => {
          if (!isAnsweredRpcError(error)) throw error
          throw sessionIdentityErrors.RESET_CREDIT_REJECTED({
            reason: `Codex declined the reset credit: ${error.message}`,
          })
        })
      return v.parse(providerResetCreditOutcomeSchema, response.outcome)
    })
  }

  async readUsage(): Promise<ProviderUsageProbe> {
    return inspectCodexHistory(this.env, readCodexUsage)
  }

  async snapshot(): Promise<ProviderSnapshot> {
    const checkedAt = new Date().toISOString()
    recordChatPipelineInfo('chat.pipeline.codex_adapter.snapshot.start', {
      providerInstanceId: this.adapterKey,
    })

    try {
      const probe = await probeCodexProvider(this.env)
      recordChatPipelineInfo('chat.pipeline.codex_adapter.snapshot.complete', {
        installed: true,
        modelCount: probe.models.length,
        providerInstanceId: this.adapterKey,
        status: probe.status,
        version: probe.version,
      })

      return {
        ...this.settings,
        auth: probe.auth,
        checkedAt,
        installed: true,
        models: probe.models,
        status: probe.status,
        version: probe.version,
        ...(probe.message ? { message: probe.message } : {}),
      }
    } catch (error) {
      if (isNotInstalledError(error)) return unavailableCodexSnapshot(checkedAt, this.settings)

      recordChatPipelineWarning('chat.pipeline.codex_adapter.snapshot.failed', {
        error,
        providerInstanceId: this.adapterKey,
      })
      return {
        ...this.settings,
        auth: { status: 'unknown' },
        checkedAt,
        installed: true,
        message: providerErrorMessage(error),
        models: [],
        status: 'error',
        version: null,
      }
    }
  }

  /**
   * Skills only. `skills/list` is the app-server's own catalog and covers
   * user, repo, and system scopes in one answer.
   *
   * `commands` is empty because Codex has nothing to list, not because this
   * skipped the read: the app-server exposes no prompt or command listing
   * method, and the CLI's `/` menu is a fixed table of TUI actions (`/vim`,
   * `/pets`, `/quit`) that mean nothing outside its own terminal.
   */
  async listCommands({ cwd }: ProviderCommandCatalogInput): Promise<ProviderCommandCatalogResult> {
    return probeCodexCommandCatalog(this.env, cwd)
  }

  /** Adapter-local inspection, not part of the driver SPI. */
  async listActiveRuntimes() {
    return Array.from(this.sessions.values())
      .filter((session) => session.isActive())
      .map((session) => session.snapshot())
  }

  async hasRuntime({ sessionId }: { sessionId: SessionId }) {
    return this.clients.get(sessionId)?.hasProcess() ?? false
  }

  async prepareRollbackSession({
    numTurns,
    sessionId,
  }: {
    numTurns: number
    sessionId: SessionId
  }) {
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      throw createInternalError('Codex thread rollback requires numTurns to be an integer >= 1.')
    }

    return this.requireSession(sessionId, 'thread/revert').prepareRollbackSession(numTurns)
  }

  async mcpServers({ sessionId }: { sessionId: SessionId }) {
    return (await this.activeSession(sessionId)?.mcpServers()) ?? null
  }

  /** Codex reloads every server from config; there is no per-server reconnect. */
  async reconnectMcpServer({ sessionId }: { name: string; sessionId: SessionId }) {
    await this.requireSession(sessionId, 'config/mcpServer/reload').reloadMcpServers()
  }

  async signInMcpServer({ name, sessionId }: { name: string; sessionId: SessionId }) {
    return this.requireSession(sessionId, 'mcpServer/oauth/login').signInMcpServer(name)
  }

  readonly mcpConfig: ProviderMcpConfigAccess = {
    scopes: CODEX_MCP_SCOPES,
    list: ({ folder }) => this.listConfiguredMcpServers(folder),
    add: ({ definition, ...input }) =>
      this.writeMcpServer(input, (servers) => {
        if (input.name in servers)
          throw mcpConfigErrors.MCP_NAME_TAKEN({
            internal: { name: input.name, scope: input.scope },
          })
        return codexMcpTable(definition)
      }),
    remove: (input) =>
      this.writeMcpServer(input, (servers) => {
        if (input.name in servers) return null
        throw mcpConfigErrors.MCP_SERVER_NOT_FOUND({
          internal: { name: input.name, scope: input.scope, defined: false },
        })
      }),
    read: ({ folder, name, scope }) => {
      requireCodexScope(scope)
      return inspectCodexHistory(this.env, async (client) =>
        codexMcpDefinition(await readCodexConfig(client, folder), name),
      )
    },
    signIn: ({ folder, name }) => this.signInOutsideSession(folder, name),
  }

  /** Its own app-server, kept until the sign-in settles: the redirect lands on its loopback. */
  private async signInOutsideSession(folder: string, name: string) {
    const client = CodexAppServerRpcClient.start(this.env, folder)
    try {
      await initializeCodexClient(client)
      const flow = await startCodexMcpSignIn(client, { name, threadId: null })
      void flow.done.catch(noop).finally(() => void client.close())
      return {
        ...flow,
        cancel: () => {
          flow.cancel()
          void client.close()
        },
      }
    } catch (error) {
      await client.close()
      throw error
    }
  }

  private async listConfiguredMcpServers(folder: string) {
    try {
      return await inspectCodexHistory(this.env, async (client) => {
        const [statuses, config] = await Promise.all([
          listCodexMcpStatus(client, null),
          readCodexConfig(client, folder),
        ])
        return codexMcpConfigServers(statuses, config)
      })
    } catch (error) {
      throw mcpConfigErrors.MCP_PROBE_FAILED({
        cause: error instanceof Error ? error : undefined,
        internal: { provider: 'codex' },
      })
    }
  }

  /** One `config/batchWrite` against the version just read, then every live session reloads. */
  private async writeMcpServer(
    input: ProviderMcpWrite,
    table: (servers: Record<string, unknown>) => unknown,
  ) {
    requireCodexScope(input.scope)
    await inspectCodexHistory(this.env, async (client) => {
      const layer = userLayer(await readCodexConfig(client, input.folder))
      const value = table(layerServers(layer))
      await client
        .request('config/batchWrite', {
          edits: [{ keyPath: `mcp_servers.${input.name}`, mergeStrategy: 'replace', value }],
          expectedVersion: layer?.version ?? null,
          reloadUserConfig: true,
        })
        .catch((error: unknown) => {
          if (isCodexConfigConflict(error))
            throw mcpConfigErrors.MCP_CONFIG_CHANGED({
              cause: error instanceof Error ? error : undefined,
              internal: { name: input.name },
            })
          throw mcpConfigErrors.MCP_WRITE_FAILED({
            cause: error instanceof Error ? error : undefined,
            internal: { command: 'config/batchWrite', name: input.name },
          })
        })
    })
    await this.reloadLiveMcpServers()
  }

  /** Each session has its own app-server, which reads `config.toml` only on reload. */
  private async reloadLiveMcpServers() {
    for (const [sessionId, session] of this.sessions) {
      if (!session.isActive()) continue
      await session.reloadMcpServers().catch((error: unknown) => {
        recordChatPipelineWarning('chat.pipeline.codex_adapter.mcp_reload.failed', {
          error,
          sessionId,
        })
      })
    }
  }

  /** Per-thread config applies at thread/resume, so an idle session reopens its thread now. */
  async applyMcpSessionOff({ off, sessionId }: { off: readonly string[]; sessionId: SessionId }) {
    await reopenWithMcpOff({
      off,
      reopen: (start, session) =>
        this.ensureRuntimeSession({ ...start, providerResumeCursor: session.conversationMarker() }),
      session: this.activeSession(sessionId),
      sessionId,
      startInputs: this.startInputs,
    })
  }

  async controlGoal({ action, sessionId }: { action: ProviderGoalAction; sessionId: SessionId }) {
    await this.requireSession(sessionId, 'thread/goal/set').controlGoal(action)
  }

  async configuredHooks({ cwd, sessionId }: { cwd: string; sessionId: SessionId }) {
    return (await this.activeSession(sessionId)?.configuredHooks(cwd)) ?? null
  }

  private activeSession(sessionId: SessionId) {
    const session = this.sessions.get(sessionId)
    return session?.isActive() ? session : null
  }

  async sendTurn(input: ProviderTurnInput) {
    recordChatPipelineInfo('chat.pipeline.codex_adapter.start_turn.start', {
      ...providerTurnSummary(input),
    })
    const session = await this.ensureRuntimeSession(sessionInputFromTurn(input))
    await session.sendTurn({
      input: {
        ...input,
        attachments: await resolveCodexAttachments(
          input.attachments,
          input.attachmentsDir ?? this.attachmentsDir,
        ),
      },
      messageId: v.parse(messageIdSchema, `assistant:${input.turnId}`),
    })
    recordChatPipelineInfo('chat.pipeline.codex_adapter.start_turn.complete', {
      ...providerTurnSummary(input),
    })
  }

  async steerTurn(input: ProviderTurnSteerInput) {
    await this.requireSession(input.sessionId, 'turn/steer').steerTurn({
      ...input,
      attachments: await resolveCodexAttachments(
        input.attachments,
        input.attachmentsDir ?? this.attachmentsDir,
      ),
    })
  }

  async interruptTurn({ sessionId, turnId }: { sessionId: SessionId; turnId?: TurnId }) {
    recordChatPipelineInfo('chat.pipeline.codex_adapter.interrupt', { sessionId, turnId })
    await this.sessions.get(sessionId)?.interruptTurn(turnId)
  }

  async hasBackgroundWork({ sessionId }: { sessionId: SessionId }) {
    const session = this.sessions.get(sessionId)
    return session?.isActive() ? session.hasBackgroundWork() : false
  }

  async stopRuntime({ sessionId }: { sessionId: SessionId }) {
    recordChatPipelineInfo('chat.pipeline.codex_adapter.stop', { sessionId })
    const session = this.sessions.get(sessionId)
    const client = this.clients.get(sessionId)
    if (session) await session.close()
    else await client?.close()
    if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
    if (this.clients.get(sessionId) === client) this.clients.delete(sessionId)
    this.startInputs.delete(sessionId)
  }

  async stopAll() {
    recordChatPipelineInfo('chat.pipeline.codex_adapter.stop_all', {
      sessionCount: this.clients.size,
    })
    for (const sessionId of this.clients.keys()) await this.stopRuntime({ sessionId })
  }

  protected async ensureRuntimeSession(input: ProviderRuntimeStartInput) {
    const existing = this.sessions.get(input.sessionId)
    const cwd = normalizeWorkspaceCwd(input.cwd)
    const model = normalizeCodexModel(input.modelSelection.model)
    const interactionMode = input.interactionMode ?? DEFAULT_INTERACTION_MODE
    const modelOptions = codexModelOptions(input)
    const ephemeral = input.ephemeral ?? false
    const mcpOff = (input.mcpOff ?? []).toSorted()
    this.startInputs.set(input.sessionId, input)
    if (
      existing?.matches({
        cwd,
        ephemeral,
        mcpOff,
        model,
        runtimeMode: input.runtimeMode,
        runtimeEpoch: input.runtimeEpoch,
      })
    ) {
      recordChatPipelineInfo('chat.pipeline.codex_adapter.session.reuse', {
        interactionMode,
        model,
        reconfigured: existing.reconfigureInteractionMode(interactionMode),
        runtimeMode: input.runtimeMode,
        runtimeEpoch: input.runtimeEpoch,
        sessionId: input.sessionId,
      })
      return existing
    }

    if (existing) {
      recordChatPipelineInfo('chat.pipeline.codex_adapter.session.replace', {
        interactionMode,
        model,
        runtimeMode: input.runtimeMode,
        runtimeEpoch: input.runtimeEpoch,
        sessionId: input.sessionId,
      })
      await existing.close()
      this.sessions.delete(input.sessionId)
      this.clients.delete(input.sessionId)
    }

    recordChatPipelineInfo('chat.pipeline.codex_adapter.session.start', {
      interactionMode,
      model,
      providerInstanceId: input.providerInstanceId,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
    })
    const session = await CodexAppServerSession.start({
      createClient: (onEnd) => {
        const client = CodexAppServerRpcClient.start(this.env, cwd, onEnd)
        this.clients.set(input.sessionId, client)
        return client
      },
      cwd,
      emit: (event) => this.events.publish(event),
      ephemeral,
      interactionMode,
      mcpOff,
      model,
      modelOptions,
      providerInstanceId: input.providerInstanceId,
      providerResumeCursor: input.providerResumeCursor,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
      ...(input.fork ? { fork: input.fork } : {}),
      ...(input.platformMcp ? { platformMcp: input.platformMcp } : {}),
    })
    this.sessions.set(input.sessionId, session)
    recordChatPipelineInfo('chat.pipeline.codex_adapter.session.started', {
      interactionMode,
      model,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
    })

    return session
  }
}
