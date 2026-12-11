import { defaultAttachmentsDir } from '../../attachments/store'
import type { AgentDiagnosticsSource } from '../../lsp/agent-diagnostics'
import {
  providerTurnSummary,
  recordChatPipelineInfo,
  recordChatPipelineWarning,
} from '../../observability/chat-pipeline'
import { createInternalError, isEvlogError } from '../../observability/structured-errors'
import {
  type ClaudeDiscoveryRunner,
  type ClaudeHistoryRunner,
  discoverClaudeSessions,
  readClaudeSessionHistory,
  readClaudeSessionUsage,
} from '../claude-discovery'
import { isNotInstalledError, sessionIdentityErrors } from '../structured-errors'
import type {
  ProviderAdapter,
  ProviderCommandCatalogInput,
  ProviderForkInput,
  ProviderForkStart,
  ProviderMcpConfigAccess,
  ProviderRuntimeStartInput,
  ProviderSessionDiscoveryInput,
  ProviderSessionHistoryInput,
  ProviderSignInInput,
  ProviderTurnInput,
} from '../types'
import { claudeUsageProbe, type ProviderUsageProbe } from '../utils/usage-windows'
import {
  type ClaudeCreateQuery,
  type ClaudeInitialization,
  defaultClaudeCreateQuery,
  probeClaudeCommandCatalog,
  probeClaudeInitialization,
  probeClaudeMcpStatus,
  probeClaudeUsage,
} from './claude-probes'
import { ClaudeAgentSession } from './claude-session'
import { RuntimeAdapter } from './state/runtime-adapter'
import {
  ClaudeAuthRunner,
  type ClaudeAuthState,
  type ClaudeLoginAttempt,
} from './utils/claude-auth'
import { type ClaudeExecutable, resolveClaudeExecutable } from './utils/claude-executable'
import { claudeForkPoint } from './utils/claude-fork'
import { DEFAULT_CLAUDE_MODEL, claudeCatalog, type ClaudeCatalog } from './utils/claude-models'
import { claudeModelId } from './utils/claude-query-options'
import { claudeReasoning, claudeReasoningKey } from './utils/claude-reasoning'
import {
  type ClaudeMcpCli,
  claudeMcpConfigAccess,
  defaultClaudeMcpCli,
} from './utils/mcp/claude-config'
import {
  approveProjectMcpServer,
  defaultProjectMcpApprovalsPath,
  splitSessionOffMcp,
  unapprovedProjectMcpServers,
} from './utils/mcp/claude-project'
import {
  type ClaudeMcpLoginSpawn,
  defaultClaudeMcpLoginSpawn,
  startClaudeMcpSignIn,
} from './utils/mcp/claude-sign-in'
import { asRecord, stringField } from './utils/records'
import { reopenWithMcpOff, sessionInputFromTurn } from './utils/session-input'
import { normalizeWorkspaceCwd } from './utils/workspace-cwd'
import {
  DEFAULT_CLAUDE_PROVIDER_SETTINGS,
  DEFAULT_INTERACTION_MODE,
  errorMessage as providerErrorMessage,
  messageIdSchema,
  type ProviderInstanceId,
  type ProviderInstanceSettings,
  type ProviderSnapshot,
  type SessionId,
  sessionIdSchema,
  type TurnId,
} from '@workspace/contracts'
import * as v from 'valibot'

export const CLAUDE_ADAPTER_CAPABILITIES = {
  conversationRollback: false,
  listCommands: true,
  // Honest: `Query.setModel()` exists, and our prompt is a streaming
  // AsyncIterable, which is the only mode where that method works.
  sessionModelSwitch: 'in-session',
  signIn: true,
} satisfies ProviderAdapter['capabilities']

const CLAUDE_SIGNED_OUT_MESSAGE =
  'Claude Code is not signed in. Sign in from the provider menu, or run `claude auth login`.'

export type ClaudeAdapterOptions = {
  /** Reads the errors an agent's edit introduced; sessions then feed them back through hooks. */
  agentDiagnostics?: AgentDiagnosticsSource
  discoveryRunner?: ClaudeDiscoveryRunner
  historyRunner?: ClaudeHistoryRunner
  attachmentsDir?: string
  auth?: ClaudeAuthRunner
  /** Settings-level CLI path; empty resolves the installed or bundled `claude`. */
  binaryPath?: string
  createQuery?: ClaudeCreateQuery
  displayLabel?: string
  /** Where approved project MCP servers are recorded; the Platform state home by default. */
  projectMcpApprovalsFile?: string
  /** Runs `claude mcp …`; replaced in tests so no real CLI edits a real config. */
  mcpCli?: ClaudeMcpCli
  /** Runs `claude mcp login` in a terminal; replaced in tests. */
  mcpLoginSpawn?: ClaudeMcpLoginSpawn
  enabled?: boolean
  /**
   * Per-instance spawn env. Isolation rides on `CLAUDE_CONFIG_DIR`, never on
   * `HOME` — see `claudeQueryOptions` for why.
   */
  env?: NodeJS.ProcessEnv
  providerInstanceId?: ProviderInstanceId
  /** Replaces executable resolution, which runs `claude --version`. */
  resolveExecutable?: () => Promise<ClaudeExecutable>
}

export class ClaudeProviderAdapter
  extends RuntimeAdapter<ClaudeAgentSession>
  implements ProviderAdapter
{
  readonly operationTimeoutMs = 30_000
  readonly adapterKey: ProviderInstanceId
  readonly capabilities = CLAUDE_ADAPTER_CAPABILITIES
  readonly driverKind = DEFAULT_CLAUDE_PROVIDER_SETTINGS.driverKind
  readonly defaultModel = DEFAULT_CLAUDE_MODEL
  private readonly agentDiagnostics: AgentDiagnosticsSource | null
  private readonly attachmentsDir: string
  private readonly auth: ClaudeAuthRunner
  private readonly createQuery: ClaudeCreateQuery
  private readonly discoveryRunner: ClaudeDiscoveryRunner | undefined
  private readonly historyRunner: ClaudeHistoryRunner | undefined
  private readonly env: NodeJS.ProcessEnv
  private readonly settings: ProviderInstanceSettings
  private readonly resolveExecutable: () => Promise<ClaudeExecutable>
  /** One resolution per instance; a `binaryPath` change recreates the instance. */
  private executablePromise: Promise<ClaudeExecutable> | null = null
  /** The newest non-empty catalog; sessions read capabilities from it. */
  private catalog: ClaudeCatalog | null = null
  private initializationProbe: Promise<ClaudeInitialization> | null = null
  /** The overage-included bucket's model, learned from `get_usage`; the stream never names it. */
  private scopedUsageModel: string | null = null
  /** What each live session started from, so approving a project server can restart it. */
  private readonly startInputs = new Map<SessionId, ProviderRuntimeStartInput>()
  private readonly projectMcpApprovalsFile: string
  readonly mcpConfig: ProviderMcpConfigAccess
  private readonly mcpLoginSpawn: ClaudeMcpLoginSpawn

  /**
   * `createQuery` is the seam every test depends on: without it each test spawns
   * the real `claude` binary and talks to a real account. It covers `snapshot()`
   * as well as `sendTurn` — the capability probe is the call that spawns a
   * process, so injecting only the turn path would leave the binary reachable.
   * `auth` is the same idea for the CLI-level `claude auth …` commands, where an
   * un-injected `signIn` would open a real browser window.
   */
  constructor(options: ClaudeAdapterOptions = {}) {
    super('Claude', 'session')
    this.adapterKey =
      options.providerInstanceId ?? DEFAULT_CLAUDE_PROVIDER_SETTINGS.providerInstanceId
    this.agentDiagnostics = options.agentDiagnostics ?? null
    this.attachmentsDir = options.attachmentsDir ?? defaultAttachmentsDir()
    this.env = options.env ?? process.env
    const env = this.env
    this.resolveExecutable =
      options.resolveExecutable ??
      (() => resolveClaudeExecutable({ binaryPath: options.binaryPath, env }))
    this.auth =
      options.auth ?? new ClaudeAuthRunner({ command: () => this.executablePath(), env: this.env })
    this.createQuery = options.createQuery ?? defaultClaudeCreateQuery
    this.projectMcpApprovalsFile =
      options.projectMcpApprovalsFile ?? defaultProjectMcpApprovalsPath()
    this.mcpLoginSpawn =
      options.mcpLoginSpawn ?? defaultClaudeMcpLoginSpawn(() => this.executablePath(), env)
    this.mcpConfig = claudeMcpConfigAccess({
      approvalsFile: this.projectMcpApprovalsFile,
      cli: options.mcpCli ?? defaultClaudeMcpCli(() => this.executablePath(), env),
      env,
      loginSpawn: this.mcpLoginSpawn,
      probe: async (folder, unapproved) =>
        probeClaudeMcpStatus({
          createQuery: this.createQuery,
          env,
          executablePath: await this.executablePath(),
          folder,
          unapproved,
        }),
    })
    this.discoveryRunner = options.discoveryRunner
    this.historyRunner = options.historyRunner
    this.settings = {
      ...DEFAULT_CLAUDE_PROVIDER_SETTINGS,
      displayLabel: options.displayLabel ?? DEFAULT_CLAUDE_PROVIDER_SETTINGS.displayLabel,
      enabled: options.enabled ?? DEFAULT_CLAUDE_PROVIDER_SETTINGS.enabled,
      providerInstanceId: this.adapterKey,
    }
  }

  async snapshot(): Promise<ProviderSnapshot> {
    const checkedAt = new Date().toISOString()
    recordChatPipelineInfo('chat.pipeline.claude_adapter.snapshot.start')

    try {
      const executable = await this.executable()
      const { catalog, state } = await this.readAuthState()
      recordChatPipelineInfo('chat.pipeline.claude_adapter.snapshot.complete', {
        authStatus: state.auth.status,
        cliVersion: executable.version,
        defaultFallback: catalog.defaultFallback,
        defaultModel: catalog.defaultModel,
        executableSource: executable.source,
        installed: true,
        modelCount: catalog.models.length,
        status: state.status,
      })

      return {
        ...this.settings,
        auth: state.auth,
        checkedAt,
        installed: true,
        models: catalog.models,
        status: state.status,
        supportsSignIn: true,
        version: executable.version,
        ...(state.message ? { message: state.message } : {}),
      }
    } catch (error) {
      if (isNotInstalledError(error)) return unavailableClaudeSnapshot(checkedAt, this.settings)

      recordChatPipelineWarning('chat.pipeline.claude_adapter.snapshot.failed', {
        error,
        providerInstanceId: this.adapterKey,
      })
      return {
        ...this.settings,
        auth: { status: 'unknown' },
        checkedAt,
        installed: true,
        message: claudeSnapshotErrorMessage(error),
        models: [],
        status: 'error',
        supportsSignIn: true,
        version: null,
      }
    }
  }

  async authStatus() {
    const { state } = await this.readAuthState()
    return state.auth
  }

  /** The CLI every spawn of this instance runs, terminal resume included. */
  async executablePath() {
    const executable = await this.executable()
    return executable.path
  }

  forgetExecutable() {
    this.executablePromise = null
  }

  /**
   * Reuses the capability probe: the same never-yielding prompt that reads
   * account state also carries the command list, and the skill list is one more
   * control request on the already-running CLI. No turn is spent either way.
   */
  async listCommands({ cwd }: ProviderCommandCatalogInput) {
    return probeClaudeCommandCatalog(
      this.createQuery,
      this.env,
      await this.executablePath(),
      cwd ? normalizeWorkspaceCwd(cwd) : undefined,
    )
  }

  async readUsage(): Promise<ProviderUsageProbe> {
    const response = await probeClaudeUsage(this.createQuery, this.env, await this.executablePath())
    const { probe, scopedModel } = claudeUsageProbe(response)
    if (probe.kind === 'reading') this.scopedUsageModel = scopedModel

    return probe
  }

  async signIn(input: ProviderSignInInput) {
    const attempt = this.auth.startLogin(input)
    recordChatPipelineInfo('chat.pipeline.claude_adapter.sign_in.start', {
      attemptId: attempt.attemptId,
      method: input.method,
      state: attempt.state,
    })

    return this.withInstanceId(attempt)
  }

  async signInAttempt({ attemptId }: { attemptId: string }) {
    const attempt = this.auth.attempt(attemptId)
    return attempt ? this.withInstanceId(attempt) : null
  }

  async cancelSignIn({ attemptId }: { attemptId: string }) {
    const attempt = this.auth.cancel(attemptId)
    return attempt ? this.withInstanceId(attempt) : null
  }

  async signOut() {
    await this.auth.signOut()
    recordChatPipelineInfo('chat.pipeline.claude_adapter.sign_out.complete')
  }

  private withInstanceId(attempt: ClaudeLoginAttempt) {
    return { ...attempt, providerInstanceId: this.adapterKey }
  }

  /**
   * `claude auth status --json` is the authoritative signal; the SDK account
   * only supplies display detail (email, subscription tier) and is the fallback
   * when the CLI read itself is unreadable.
   */
  private async readAuthState() {
    const [cli, initialization] = await Promise.all([
      this.auth.status(),
      this.probeInitialization(),
    ])

    return {
      catalog: initialization.catalog,
      state: claudeAuthState(cli, initialization.account),
    }
  }

  private executable() {
    this.executablePromise ??= this.resolveExecutable().catch((error: unknown) => {
      // A configured binary installed later must not need a restart to be found.
      this.executablePromise = null
      throw error
    })

    return this.executablePromise
  }

  /** Shared by concurrent callers, so a session start rides the snapshot's probe. */
  private probeInitialization() {
    this.initializationProbe ??= this.readInitialization().finally(() => {
      this.initializationProbe = null
    })

    return this.initializationProbe
  }

  private async readInitialization(): Promise<ClaudeInitialization> {
    const initialization = await probeClaudeInitialization(
      this.createQuery,
      this.env,
      await this.executablePath(),
    )
    const catalog = claudeCatalog(initialization.models)
    if (catalog.models.length > 0) this.catalog = catalog

    return { account: initialization.account, catalog }
  }

  private async currentCatalog() {
    if (this.catalog) return this.catalog

    const initialization = await this.probeInitialization()
    return initialization.catalog
  }

  /** Adapter-local inspection, not part of the driver SPI. */
  async listActiveRuntimes() {
    return Array.from(this.sessions.values())
      .filter((session) => session.isActive())
      .map((session) => session.snapshot())
  }

  discoverSessions(request: ProviderSessionDiscoveryInput) {
    return discoverClaudeSessions({ request, env: this.env, runner: this.discoveryRunner })
  }

  readSessionHistory(request: ProviderSessionHistoryInput) {
    return readClaudeSessionHistory({ request, env: this.env, runner: this.historyRunner })
  }

  readSessionUsage(request: ProviderSessionHistoryInput) {
    return readClaudeSessionUsage({ request, env: this.env, runner: this.historyRunner })
  }

  async hasRuntime({ sessionId }: { sessionId: SessionId }) {
    return this.sessions.get(sessionId)?.hasProcess() ?? false
  }

  async prepareRollbackSession(): Promise<never> {
    throw createInternalError('Claude prepareRollbackSession is not supported.')
  }

  async sendTurn(input: ProviderTurnInput) {
    recordChatPipelineInfo('chat.pipeline.claude_adapter.start_turn.start', {
      ...providerTurnSummary(input),
    })
    const session = await this.ensureRuntimeSession(sessionInputFromTurn(input))
    await session.sendTurn({
      input,
      messageId: v.parse(messageIdSchema, `assistant:${input.turnId}`),
    })
    recordChatPipelineInfo('chat.pipeline.claude_adapter.start_turn.complete', {
      ...providerTurnSummary(input),
    })
  }

  async interruptTurn({ sessionId, turnId }: { sessionId: SessionId; turnId?: TurnId }) {
    recordChatPipelineInfo('chat.pipeline.claude_adapter.interrupt', { sessionId, turnId })
    await this.sessions.get(sessionId)?.interruptTurn(turnId)
  }

  async mcpServers({ sessionId }: { sessionId: SessionId }) {
    return (await this.sessions.get(sessionId)?.mcpServers()) ?? null
  }

  async reconnectMcpServer({ name, sessionId }: { name: string; sessionId: SessionId }) {
    recordChatPipelineInfo('chat.pipeline.claude_adapter.mcp_reconnect', { name, sessionId })
    const session = this.sessions.get(sessionId)
    if (!session) throw sessionIdentityErrors.SESSION_NOT_RUNNING({ internal: { sessionId } })

    await session.reconnectMcpServer(name)
  }

  async approveMcpServer({ name, sessionId }: { name: string; sessionId: SessionId }) {
    recordChatPipelineInfo('chat.pipeline.claude_adapter.mcp_approve', { name, sessionId })
    const session = this.sessions.get(sessionId)
    const input = this.startInputs.get(sessionId)
    if (!session || !input)
      throw sessionIdentityErrors.SESSION_NOT_RUNNING({ internal: { sessionId } })
    if (!session.awaitsApproval(name))
      throw sessionIdentityErrors.MCP_SERVER_NOT_AWAITING_APPROVAL({
        internal: { name, sessionId },
      })
    const approved = await approveProjectMcpServer({
      approvalsFile: this.projectMcpApprovalsFile,
      cwd: normalizeWorkspaceCwd(input.cwd),
      name,
    })
    if (!approved)
      throw sessionIdentityErrors.MCP_SERVER_NOT_AWAITING_APPROVAL({
        internal: { name, sessionId },
      })
    // A busy session picks the approval up at its next turn, when the gate no longer matches.
    if (session.isBusy()) return
    await this.ensureRuntimeSession({
      ...input,
      resumeExisting: input.resumeExisting === true || session.hasConversation(),
    })
  }

  /** Signs in through the CLI in the session's folder; the live session reconnects afterwards. */
  async signInMcpServer({ name, sessionId }: { name: string; sessionId: SessionId }) {
    const session = this.sessions.get(sessionId)
    const input = this.startInputs.get(sessionId)
    if (!session || !input)
      throw sessionIdentityErrors.SESSION_NOT_RUNNING({ internal: { sessionId } })

    const flow = await startClaudeMcpSignIn(this.mcpLoginSpawn, {
      folder: normalizeWorkspaceCwd(input.cwd),
      name,
    })
    const reconnect = () =>
      session.reconnectMcpServer(name).catch((error: unknown) =>
        recordChatPipelineWarning('chat.pipeline.claude_adapter.mcp_reconnect_after_sign_in', {
          error,
          name,
          sessionId,
        }),
      )
    return { ...flow, done: flow.done.then(reconnect) }
  }

  /** Flag settings apply at CLI start, so an idle session restarts on its conversation now. */
  async applyMcpSessionOff({ off, sessionId }: { off: readonly string[]; sessionId: SessionId }) {
    await reopenWithMcpOff({
      off,
      reopen: (start, session) =>
        this.ensureRuntimeSession({
          ...start,
          resumeExisting: start.resumeExisting === true || session.hasConversation(),
        }),
      session: this.sessions.get(sessionId),
      sessionId,
      startInputs: this.startInputs,
    })
  }

  async stopBackgroundTask({ sessionId, taskId }: { sessionId: SessionId; taskId: string }) {
    recordChatPipelineInfo('chat.pipeline.claude_adapter.stop_task', { sessionId, taskId })
    const session = this.sessions.get(sessionId)
    if (!session) throw sessionIdentityErrors.SESSION_NOT_RUNNING({ internal: { sessionId } })

    await session.stopBackgroundTask(taskId)
  }

  async stopRuntime({ sessionId }: { sessionId: SessionId }) {
    recordChatPipelineInfo('chat.pipeline.claude_adapter.stop', { sessionId })
    const session = this.sessions.get(sessionId)
    if (!session) return

    await session.close()
    if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
  }

  async stopAll() {
    recordChatPipelineInfo('chat.pipeline.claude_adapter.stop_all', {
      sessionCount: this.sessions.size,
    })
    for (const sessionId of this.sessions.keys()) await this.stopRuntime({ sessionId })
  }

  async prepareFork(input: ProviderForkInput): Promise<ProviderForkStart> {
    const history = await this.readSessionHistory({
      ...input,
      sessionId: v.parse(sessionIdSchema, input.conversationId),
    })
    return { boundaryId: claudeForkPoint(history, input), conversationId: input.conversationId }
  }

  protected async ensureRuntimeSession(input: ProviderRuntimeStartInput) {
    const existing = this.sessions.get(input.sessionId)
    const cwd = normalizeWorkspaceCwd(input.cwd)
    const catalog = await this.currentCatalog()
    const model = claudeModelId({
      catalog,
      modelSelection: input.modelSelection,
      providerInstanceId: input.providerInstanceId,
    })
    // Effort and thinking are baked into the query options at spawn time, so
    // they join cwd/model/runtimeMode in the reuse check: a session that switched
    // level has to get a new query, not a stale one that ignores it.
    const reasoning = claudeReasoning({
      catalog,
      modelSelection: input.modelSelection,
      providerInstanceId: input.providerInstanceId,
    })
    const reasoningKey = claudeReasoningKey(reasoning)
    // Plan mode is a spawn-time `permissionMode`, exactly like effort: reusing a
    // session across a switch runs the new mode against the old query, which is
    // what made "plan" silently behave as whatever the session started in.
    const interactionMode = input.interactionMode ?? DEFAULT_INTERACTION_MODE
    const ephemeral = input.ephemeral ?? false
    const unapprovedProjectMcp = await unapprovedProjectMcpServers({
      approvalsFile: this.projectMcpApprovalsFile,
      cwd,
    })
    const sessionOffMcp = await splitSessionOffMcp(cwd, input.mcpOff ?? [])
    this.startInputs.set(input.sessionId, input)
    if (
      existing?.matches({
        cwd,
        runtimeEpoch: input.runtimeEpoch,
        ephemeral,
        interactionMode,
        mcpOff: sessionOffMcp.all,
        model,
        reasoningKey,
        runtimeMode: input.runtimeMode,
        unapprovedProjectMcp,
      })
    ) {
      recordChatPipelineInfo('chat.pipeline.claude_adapter.session.reuse', {
        interactionMode,
        model,
        reasoning,
        runtimeMode: input.runtimeMode,
        runtimeEpoch: input.runtimeEpoch,
        sessionId: input.sessionId,
      })
      return existing
    }

    if (existing) {
      recordChatPipelineInfo('chat.pipeline.claude_adapter.session.replace', {
        interactionMode,
        model,
        reasoning,
        runtimeMode: input.runtimeMode,
        runtimeEpoch: input.runtimeEpoch,
        sessionId: input.sessionId,
      })
      await existing.close()
      this.sessions.delete(input.sessionId)
    }

    recordChatPipelineInfo('chat.pipeline.claude_adapter.session.start', {
      agent: input.agent,
      forked: Boolean(input.fork),
      interactionMode,
      model,
      providerInstanceId: input.providerInstanceId,
      reasoning,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
    })
    const fork = input.fork
      ? {
          resumeSessionAt: input.fork.boundaryId,
          sourceSessionId: v.parse(sessionIdSchema, input.fork.conversationId),
        }
      : undefined
    const session = await ClaudeAgentSession.start({
      ...(input.agent ? { agent: input.agent } : {}),
      fork,
      ...(input.platformMcp ? { platformMcp: input.platformMcp } : {}),
      onCreated: (session) => this.sessions.set(input.sessionId, session),
      agentDiagnostics: this.agentDiagnostics,
      attachmentsDir: this.attachmentsDir,
      createQuery: this.createQuery,
      cwd,
      emit: (event) => this.events.publish(event),
      env: this.env,
      ephemeral,
      executablePath: await this.executablePath(),
      ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      interactionMode,
      model,
      providerInstanceId: input.providerInstanceId,
      reasoning,
      resumeExisting: input.resumeExisting,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      scopedUsageModel: () => this.scopedUsageModel,
      sessionId: input.sessionId,
      sessionOffMcp,
      unapprovedProjectMcp,
    })
    this.sessions.set(input.sessionId, session)
    recordChatPipelineInfo('chat.pipeline.claude_adapter.session.started', {
      interactionMode,
      model,
      reasoning,
      runtimeMode: input.runtimeMode,
      runtimeEpoch: input.runtimeEpoch,
      sessionId: input.sessionId,
    })

    return session
  }
}

type ClaudeProviderAuthState = Pick<ProviderSnapshot, 'auth' | 'message' | 'status'>

/**
 * `claude auth status --json` decides authenticated vs not; the SDK account is
 * only decoration on top of it. A failed read stays `unknown`.
 */
function claudeAuthState(cli: ClaudeAuthState, account: unknown): ClaudeProviderAuthState {
  if (cli.status === 'unknown') return { auth: { status: 'unknown' }, status: 'ready' }
  if (cli.status === 'unauthenticated') return signedOutClaudeAuthState()

  const record = asRecord(account)
  const email = stringField(record, 'email')
  const type = claudeAccountType(cli, record)

  return {
    auth: {
      status: 'authenticated',
      ...(email ? { email } : {}),
      ...(type ? { type } : {}),
    },
    status: 'ready',
  }
}

function claudeAccountType(cli: ClaudeAuthState, record: Record<string, unknown>) {
  if (cli.apiProvider && cli.apiProvider !== 'firstParty') return cli.apiProvider

  return stringField(record, 'subscriptionType') ?? cli.authMethod
}

function signedOutClaudeAuthState(): ClaudeProviderAuthState {
  return {
    auth: { status: 'unauthenticated' },
    message: CLAUDE_SIGNED_OUT_MESSAGE,
    status: 'error',
  }
}

/** A missing binary is "unavailable", not "error" — mirrors `unavailableCodexSnapshot`. */
function unavailableClaudeSnapshot(
  checkedAt: string,
  settings: ProviderInstanceSettings,
): ProviderSnapshot {
  return {
    ...settings,
    auth: { status: 'unknown' },
    availability: 'unavailable',
    checkedAt,
    enabled: false,
    installed: false,
    message: 'Claude Code (`claude`) is not installed or not on PATH.',
    models: [],
    status: 'error',
    version: null,
  }
}

/** The snapshot has one line for the providers UI, so a catalog error brings its fix along. */
function claudeSnapshotErrorMessage(error: unknown) {
  const message = providerErrorMessage(error)
  if (!isEvlogError(error) || !error.fix) return message

  return `${message}. ${error.fix}`
}
