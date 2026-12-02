import type { readHostResources } from './machines/resources'
import { mcpConfigRoutes } from './provider/mcp-config-routes'
import { McpSignInAttempts } from './provider/mcp-sign-in'
import { McpGrantRegistry } from './mcp/grants'
import { mcpRoutes } from './mcp/routes'
import { AgentDiagnosticsReader } from './lsp/agent-diagnostics'
import { AgentReviewService } from './review/agent-review'
import { agentReviewRoutes } from './review/routes'
import { sessionControlRoutes } from './provider/session-control-routes'
import { createAttachmentOwnership } from './attachments/ownership'
import { selectTitleModel } from './orchestration/titles/title-generation'
import { errorMessage } from '@workspace/contracts'
import { BundleLibrary } from './themes/bundle-library'
import { isTestProcess, platformHomePath } from './home'
import { bundleRoutes } from './themes/bundle-routes'
import { WallpaperLibrary } from './themes/wallpapers/library'
import { wallpaperLibraryRoutes } from './themes/wallpapers/routes'
import { createInternalError, createStructuredError } from './observability/structured-errors'
import { cors } from '@elysiajs/cors'
import {
  terminalClearInputSchema,
  terminalRestartInputSchema,
  terminalKillInputSchema,
  type HealthDescriptor,
  type MachineId,
  type ServerService,
  type SettingId,
} from '@workspace/contracts'
import { lspMatchQuerySchema } from '@workspace/contracts/transport'
import { homedir, hostname, tmpdir } from 'node:os'
import path from 'node:path'
import { Elysia } from 'elysia'
import { createServicePort, DisposalStack, startServer } from './app-lifecycle'
import { attachmentRoutes } from './attachments/routes'
import {
  authGuard,
  createAuthConfig,
  evaluatePreParseAuth,
  isCorsOriginAllowed,
  type AuthConfig,
  type AuthOptions,
} from './auth'
import {
  isMachineProxyPath,
  jsonTextPayloadLimit,
  requestBodyLimitError,
  serverMaxRequestBodySize,
  serverMaxWebSocketPayloadLength,
} from './request-limits'
import { createMetadataDatabase, type MetadataDatabaseHandle } from './db/client'
import { initializePlatformDatabase } from './db/initialize'
import { readEnvironmentIdentity, type EnvironmentIdentity } from './db/environment-identity'
import { fontRoutes } from './fonts/routes'
import { FontCatalogService } from './fonts/catalog'
import { errorPayload, FsError, isFsError } from './fs/errors'
import { fsRoutes, nativePickerRoutes } from './fs/routes'
import { NativePicker } from './fs/native-picker'
import { isLoopbackAddress } from './system/locality'
import { readMachineId } from './system/machine-id'
import { defaultNativePickerHelper, hasDesktopSession } from './system/native-helper'
import { systemRoutes } from './system/routes'
import { socketPeer, SystemService, type PeerAddress } from './system/service'
import { FileSystemService, type FileSystemServiceOptions } from './fs/service'
import { treeWatchSource } from './fs/tree-watch'
import { gitRoutes } from './git/routes'
import { GitService } from './git/service'
import { CommitMessageGenerator } from './git/commit-message-generator'
import { setLspDownloadPolicy } from './lsp/installers'
import { LspSessionPool } from './lsp/proxy-session'
import { lspRouteMatch, lspRouteSemanticTokens, lspRoutes, type LspRouteDeps } from './lsp/routes'
import {
  applyObservability,
  flushObservability,
  isEvlogError,
  observabilityRoutes,
  recordClientInstance,
  recordProcessInfo,
  recordProcessWarning,
  recordRequestContext,
  recordRequestError,
  runDetached,
  setLogRetentionDays,
} from './observability'
import { OrchestrationEngine } from './orchestration/engine'
import { requireWorktree } from './orchestration/read-model'
import { OrchestrationCheckpointHunks } from './orchestration/checkpoints/checkpoint-hunks'
import { OrchestrationCheckpointDiffQuery } from './orchestration/checkpoints/checkpoint-diff-query'
import type { OrchestrationDatabase } from './orchestration/event-store'
import { orchestrationRoutes } from './orchestration/routes'
import { OrchestrationSessionSearchQuery } from './orchestration/session-lifecycle/session-search-query'
import {
  createOrchestrationSockets,
  orchestrationWsRoutes,
  orchestrationWsServerConfig,
  type OrchestrationSockets,
} from './orchestration/ws-rpc'
import {
  createDefaultProviderAdapterRegistry,
  type ProviderAdapterRegistry,
} from './provider/provider-adapter-registry'
import { providerRoutes } from './provider/routes'
import { settingsRoutes } from './settings/routes'
import { PaletteLibrary } from './themes/palette-library'
import { themeRoutes } from './themes/routes'
import { DEFAULT_PROVIDER_INSTANCES } from './provider/drivers/built-in'
import { mergeProviderInstanceConfigs } from './provider/utils/instance-config-merge'
import { SettingsStore, type SettingsStoreOptions } from './settings/store'
import { worktreeSubmoduleMode } from './git/submodules'
import { autoPullEnabled, autoPullProjectPolicy } from './git/auto-pull'
import { UPSTREAM_FETCH_INTERVAL_MS } from './git/upstream-fetch'
import { SweepScheduler } from './orchestration/sweep-scheduler'
import { autoSettleRules } from './orchestration/utils/auto-settle-settings'
import { readBranchPullRequests, type ForgeBoundaries } from './git/pull-request'
import type { BranchPullRequestLookup } from './orchestration/pull-request-sync-reactor'
import { TerminalService, type TerminalPtyFactory } from './terminal/service'
import type { TerminalHostClient } from './terminal/host-client'
import type { ShellCommandReader } from './terminal/foreground'
import { wallpaperRoutes } from './wallpaper/routes'
import { webRoutes, type WebOptions } from './web/routes'
import { readReleaseInfoSync } from './web/release'
import { serverUpdateRoutes } from './update/routes'
import { ServerUpdate, type UpdateOptions } from './update/service'
import { ProviderSessionDirectory } from './provider/provider-session-directory'
import { ProviderService } from './provider/provider-service'
import { ProviderUsageHistoryReader } from './provider/usage-history'
import { ProviderTranscriptCollection } from './provider/transcript-collection'
import { ProviderPriceCatalog } from './provider/price-catalog'
import { ProviderMaintenance, type ProviderMaintenanceProbe } from './provider/provider-maintenance'
import { ProviderUsageRecorder } from './provider/usage-recorder'
import { ProviderUsageStore } from './provider/usage-store'
import { providerUsageFeedRoutes } from './provider/usage-feed-routes'
import { readProxyUsage } from './provider/usage-proxy-source'
import { PROXY_USAGE_MANAGEMENT_KEY_REF } from './settings/secrets'
import { ProviderResetCredits } from './provider/reset-credits'
import { MachineService, type MachineServiceOptions } from './machines/service'
import { machineRoutes } from './machines/routes'
import type { TailnetStatusCommand } from './machines/tailnet-hosts'
import { createMachineProxyRoutes } from './machines/proxy'
import type { PushFetcher } from './push/delivery'
import { pushRoutes } from './push/routes'
import { DeviceStore } from './devices/device-store'
import { pairingRoutes } from './devices/routes'
import { noTailnet, tailscaleCli, TailnetOwners, type TailnetLookup } from './devices/tailnet-owner'
import { captureRequestHeaders } from './devices/trust'
import { DevicePairing } from './devices/service'
import { PushService } from './push/service'
import { sessionLink } from './push/session-link'
import { SessionNoticePush } from './push/session-notices'
import { ClientPresence } from './orchestration/client-presence'

import type { LogReaderService } from './observability/log-reader'

export type AppOptions = FileSystemServiceOptions & {
  machines?: MachineServiceOptions & {
    tailnetStatusCommand?: TailnetStatusCommand
    resources?: typeof readHostResources
  }
  logs?: LogReaderService
  auth?: AuthOptions
  terminal?: {
    env?: NodeJS.ProcessEnv
    ptyFactory?: TerminalPtyFactory
    hostClient?: TerminalHostClient
    /** Test seam: whether a shell runs a command, which fake PTYs cannot answer. */
    shellCommand?: ShellCommandReader
  }
  fonts?: FontCatalogService
  themes?: {
    /** Holds `wallpapers/`, `palettes/` and `themes/`. Defaults to the state home. */
    root?: string
    /** Populate the wallpaper picker from packaged artwork during startup. */
    seedWallpapers?: boolean
    /** After seeding, add this machine's installed Omarchy backgrounds. */
    importOmarchyWallpapers?: boolean
  }
  orchestration?: {
    attachmentsDir?: string
    database?: OrchestrationDatabase
    providerAdapterRegistry?: ProviderAdapterRegistry
    providerRuntime?: boolean
    /** Null turns pull request sync off; tests never reach a forge. */
    pullRequestLookup?: BranchPullRequestLookup | null
    /** Test seam: the forge CLIs and APIs the git service calls. */
    forgeBoundaries?: ForgeBoundaries
  }
  lsp?: {
    /**
     * Test seam: inject a pool so a test can put a fake backend in it and
     * assert `dispose` killed it. Production always builds its own.
     */
    pool?: LspSessionPool
    /** Test seam: resolve real matches with an injected process startup function. */
    resolveServer?: LspRouteDeps['resolveServer']
  }
  /**
   * Required in practice. `settingsPaths` throws `settings.FILE_PATH_UNSET`
   * without a user file path rather than defaulting to the home directory —
   * there are fifteen `createApp` call sites, and a forgotten one silently
   * reading and overwriting the developer's real settings is not recoverable,
   * because this repo deliberately keeps no healing code.
   */
  settings?: Omit<SettingsStoreOptions, 'workspaceRoot'>
  /** The origin forwarded to remote machines as this app's web origin. */
  webOrigin?: string
  /** Serves Platform's MCP tools to provider agents at this loopback URL; absent serves none. */
  mcp?: { readonly endpoint: string }
  web?: WebOptions
  /** Staged releases and Restart. Absent leaves both inert, as in dev and tests. */
  update?: UpdateOptions
  push?: { fetcher?: PushFetcher }
  provider?: {
    /** Test seam: the npm registry check and CLI probing maintenance runs against the machine. */
    maintenanceProbe?: Partial<ProviderMaintenanceProbe>
    /** Test seam: the models.dev price catalog download every price lookup can trigger. */
    priceCatalogFetcher?: (url: string, init?: RequestInit) => Promise<Response>
  }
  /** This server's public identity and native chooser. Tests set the address and helper. */
  system?: {
    readonly address?: string
    readonly webBase?: string
    readonly service?: ServerService
    readonly stateHome?: string
    readonly machineId?: () => MachineId
    readonly peer?: PeerAddress
    readonly nativePickerHelper?: string | null
    readonly desktop?: () => boolean
  }
  /** Paired devices: where they are kept, their cookie, and the Tailscale lookup. */
  devices?: {
    readonly filePath?: string
    readonly cookieName?: string
    /** How this machine asks Tailscale who a device is; tests inject it. */
    readonly tailnet?: TailnetLookup
  }
  /** Test seam: observe disposal order and inject failures before reactors start. */
  lifecycle?: {
    readonly beforeStart?: () => void
    readonly onDispose?: (name: string) => void
    readonly onRollback?: (done: Promise<void>) => void
  }
}

export type ServerServices = {
  readonly orchestration: OrchestrationEngine
  readonly machines: MachineService
  readonly system: SystemService
  readonly update: ServerUpdate
  readonly usageCollector: ProviderUsageStore
  readonly usageHistory: ProviderTranscriptCollection
  readonly terminal: TerminalService
  readonly settings: SettingsStore
  readonly fs: FileSystemService
  readonly git: GitService
  readonly providerService: ProviderService
  readonly providerAdapterRegistry: ProviderAdapterRegistry
  readonly lspPool: LspSessionPool
  readonly devices: DevicePairing
  readonly push: PushService
}

// The dev API port: a server built without an address answers for that origin.
const DEFAULT_SYSTEM_ADDRESS = 'http://127.0.0.1:3001'
const MIB = 1024 * 1024

type GitRevisionPort = Pick<GitService, 'invalidateStatus'>
type GitOrchestrationPort = Pick<OrchestrationEngine, 'checkoutProjectId'>
type TerminalOrchestrationPort = Pick<
  OrchestrationEngine,
  'readModelSnapshot' | 'beginTerminalLease' | 'beginAgentTerminal' | 'adoptedLeaseForKey'
>
type ProviderLivenessPort = Pick<ProviderService, 'hasActiveRuntimeForInstance'>

export { startServer }

export function createApp(options: AppOptions) {
  const lifecycle = new DisposalStack({
    onDispose: options.lifecycle?.onDispose,
    onFinally: flushObservability,
  })
  try {
    return assembleServer(options, lifecycle)
  } catch (error) {
    disposeWithRollback(lifecycle, options.lifecycle?.onRollback)
    throw error
  }
}

export type ServerHandle = ReturnType<typeof createApp>
export type App = ServerHandle['app']

function disposeWithRollback(lifecycle: DisposalStack, onRollback?: (done: Promise<void>) => void) {
  const rollback = lifecycle.dispose().catch((rollbackError: unknown) => {
    recordProcessWarning('server.startup_rollback_failed', {
      area: 'server',
      error: rollbackError,
    })
  })
  onRollback?.(rollback)
  return rollback
}

function acquireServerDatabase(options: AppOptions, lifecycle: DisposalStack) {
  if (options.orchestration?.database) {
    return {
      database: options.orchestration.database,
      metadataDatabase: options.metadataDatabase,
    }
  }
  if (options.metadataDatabase) {
    return {
      database: options.metadataDatabase.db,
      metadataDatabase: options.metadataDatabase,
    }
  }
  const owned: MetadataDatabaseHandle = createMetadataDatabase({
    databasePath: options.metadataDatabasePath,
  })
  lifecycle.add({ name: 'database', dispose: () => owned.close() })
  return {
    database: owned.db,
    metadataDatabase: owned,
  }
}

function assembleServer(options: AppOptions, lifecycle: DisposalStack) {
  const cwd = process.cwd()
  const homeDirectory = options.homeDirectory ?? homedir()
  const systemRoot = path.resolve(options.systemRoot ?? path.parse(homeDirectory).root)
  const workspaceRoot = path.resolve(options.workspaceRoot ?? systemRoot)

  // Phase 1: database, identity, settings, and stateless owners.
  const { database, metadataDatabase } = acquireServerDatabase(options, lifecycle)
  // The schema has to exist before anything below reads this handle: the
  // identity row, the settings store, and the engine all query it while
  // `createApp` is still running. A database already at the schema version is left as is.
  initializePlatformDatabase(database)
  const identity = readEnvironmentIdentity(database)
  const serverConfig = orchestrationWsServerConfig(identity)

  const settings = new SettingsStore({ ...options.settings, workspaceRoot })
  settings.pruneUnknownUserSettingsSync()
  lifecycle.add({ name: 'settings', dispose: () => settings.close() })
  setLogRetentionDays(() => settings.snapshot().values['logs.retentionDays'])
  // The one knob that cannot be passed as a parameter — see `setLspDownloadPolicy`.
  setLspDownloadPolicy(() => settings.snapshot().values['lsp.downloadRuntimes'])

  const fonts = options.fonts ?? new FontCatalogService()
  const mcpGrants = new McpGrantRegistry()
  const mcpSignIns = new McpSignInAttempts()
  // A sign-in holds a provider CLI or app-server open until its page finishes.
  lifecycle.add({ name: 'mcpSignIns', beforeAwait: () => mcpSignIns.cancelAll() })
  const presence = new ClientPresence()
  const orchestrationSockets = createOrchestrationSockets()
  lifecycle.add({
    name: 'orchestrationSockets',
    beforeAwait: () => orchestrationSockets.closeAll(),
  })
  const sessionSearch = new OrchestrationSessionSearchQuery(database)
  const providerUsageHistory = new ProviderUsageHistoryReader(database)
  const providerPrices = new ProviderPriceCatalog(database, options.provider?.priceCatalogFetcher)
  lifecycle.add({ name: 'providerPrices', dispose: () => providerPrices.close() })

  const themes = createThemeLibraries(options, settings)
  const system = createSystemService(options, identity, settings)
  const devices = createDevicePairing(options, settings)
  const auth = createAuthConfig(options.auth, devices)
  const push = new PushService({ database, settings, fetcher: options.push?.fetcher })
  const machines = new MachineService({
    ...options.machines,
    environmentId: identity.id,
    webOrigin: options.webOrigin ?? auth.allowedOrigins[0] ?? 'http://localhost:3000',
    readMachines: () => settings.snapshot().values['environments.machines'],
  })
  lifecycle.add({ name: 'machines', dispose: () => machines.close() })

  // Phase 2: stateful owners with narrow ports for genuine cyclic messaging.
  const gitRevisionPort = createServicePort<GitRevisionPort>('git-revision')
  const gitOrchestrationPort = createServicePort<GitOrchestrationPort>('git-orchestration')
  const terminalOrchestrationPort =
    createServicePort<TerminalOrchestrationPort>('terminal-orchestration')
  const providerLivenessPort = createServicePort<ProviderLivenessPort>('provider-liveness')

  const fs = createFileSystemService(
    metadataDatabase ? { ...options, metadataDatabase } : options,
    settings,
    gitRevisionPort,
  )
  lifecycle.add({ name: 'fs', dispose: () => fs.close() })

  const lspSettings = createLspSettingsReader(settings)
  const lspPool =
    options.lsp?.pool ??
    new LspSessionPool(
      () => settings.snapshot().values['lsp.idleTimeoutMs'],
      () => settings.snapshot().values['lsp.semanticTokens.delta'],
      treeWatchSource(fs.changes, fs.paths),
    )
  // Kills the language servers before any await: the service manager signals them with the
  // server, and an exit that lands before this is logged as a crash.
  lifecycle.add({ name: 'lspPool', beforeAwait: () => lspPool.disposeAll() })

  const agentDiagnostics = new AgentDiagnosticsReader({
    enabled: () => settings.snapshot().values['agent.diagnosticsFeedback'],
    pool: () => lspPool,
    settings: lspSettings,
  })
  const git = new GitService(fs.paths, {
    autoPullPolicy: (root) =>
      autoPullEnabled(settings, () => gitOrchestrationPort.get().checkoutProjectId(root)),
    onAutoPullSettled: (rootPath) => fs.changes.emit({ type: 'git', path: rootPath }),
    maxDiffFileBytes: () => settings.snapshot().values['git.maxDiffFileSizeMiB'] * MIB,
    maxTextFileBytes: fs.info().maxTextFileBytes,
    forgeBoundaries: options.orchestration?.forgeBoundaries,
  })

  const providerAdapterRegistry = createProviderAdapterRegistry(
    options,
    settings,
    cwd,
    agentDiagnostics,
    providerLivenessPort,
  )
  lifecycle.add({
    name: 'providerAdapterRegistry',
    dispose: () => providerAdapterRegistry.dispose(),
  })

  const providerService = new ProviderService({
    adapterRegistry: providerAdapterRegistry,
    ...(options.mcp ? { mcp: { endpoint: options.mcp.endpoint, grants: mcpGrants } } : {}),
    sessionDirectory: new ProviderSessionDirectory(database),
  })
  lifecycle.add({ name: 'providerService', dispose: () => providerService.shutdown() })

  const usageState = createUsageSettingsState(settings)
  const usageCacheHome = path.join(
    options.system?.stateHome ??
      path.dirname(options.settings?.userFilePath ?? platformHomePath('settings.json')),
    'usage',
  )
  const providerUsage = createProviderUsageStore(
    providerAdapterRegistry,
    settings,
    usageState,
    usageCacheHome,
  )
  lifecycle.add({ name: 'providerUsage', dispose: () => providerUsage.close() })

  const providerResetCredits = new ProviderResetCredits(
    database,
    providerAdapterRegistry,
    providerUsage,
  )
  lifecycle.add({ name: 'providerResetCredits', dispose: () => providerResetCredits.close() })

  const providerUsageRecorder = new ProviderUsageRecorder(
    database,
    providerAdapterRegistry,
    providerPrices,
  )
  const providerTranscriptHistory = createProviderTranscriptHistory(
    options,
    providerAdapterRegistry,
    providerPrices,
    providerUsageHistory,
    usageState,
    usageCacheHome,
  )
  lifecycle.add({
    name: 'providerTranscriptHistory',
    dispose: () => providerTranscriptHistory.close(),
  })

  const providerMaintenance = new ProviderMaintenance(
    providerAdapterRegistry,
    options.provider?.maintenanceProbe,
  )
  lifecycle.add({ name: 'providerMaintenance', dispose: () => providerMaintenance.close() })

  const terminal = createTerminalService(options, database, fs, terminalOrchestrationPort)
  lifecycle.add({ name: 'terminal', dispose: () => terminal.dispose() })

  const orchestration = createOrchestrationEngine(
    options,
    database,
    settings,
    fs,
    git,
    terminal,
    providerAdapterRegistry,
    providerService,
  )
  lifecycle.add({
    name: 'orchestration',
    // A signal stop admits no provider start while the runtime shuts down.
    beforeAwait: () => orchestration.holdProviderStarts(),
    dispose: () => orchestration.close(),
  })

  const commitMessages = new CommitMessageGenerator(git, providerAdapterRegistry, providerService)
  const checkpointDiff = new OrchestrationCheckpointDiffQuery(database, git)
  const agentReviews = new AgentReviewService({ checkpointDiff, git, providers: providerService })
  const checkpointHunks = new OrchestrationCheckpointHunks({
    runWorkspaceOperation: (sessionId, operation) =>
      orchestration.runWorkspaceOperation(sessionId, operation),
    activeRuntimes: () => providerService.listActiveRuntimes(),
    diffs: checkpointDiff,
    git,
    readModel: () => orchestration.readModelSnapshot(),
  })
  const update = new ServerUpdate({
    root: options.update?.root ?? null,
    restart: options.update?.restart ?? noop,
    serverRelease: readReleaseInfoSync(options.web?.serverReleaseFile).release,
    gate: orchestration,
  })

  // Phase 3: connect cyclic ports after all owners exist, before starting reactors and listeners.
  gitRevisionPort.connect(git)
  providerLivenessPort.connect(providerService)
  gitOrchestrationPort.connect(orchestration)
  terminalOrchestrationPort.connect(orchestration)

  options.lifecycle?.beforeStart?.()

  // Phase 4: start reactors, listeners, and background recovery.
  startServerReactors({
    devices,
    fs,
    git,
    identity,
    lifecycle,
    machines,
    options,
    orchestration,
    presence,
    providerAdapterRegistry,
    providerService,
    providerTranscriptHistory,
    providerUsage,
    providerUsageRecorder,
    push,
    settings,
    terminal,
    usageState,
    wallpapers: themes.wallpapers,
  })

  // Phase 5: wire asynchronous readiness rollback and compose the HTTP/WS application.
  let startupFailed = false
  const ready = orchestration.ready.then(
    () => undefined,
    async (error: unknown) => {
      startupFailed = true
      await disposeWithRollback(lifecycle, options.lifecycle?.onRollback)
      throw error
    },
  )
  // Prevent unhandledRejection for callers that observe rollback or HTTP status without awaiting `ready`;
  // callers awaiting `handle.ready` still observe the original rejection.
  ready.catch(noop)

  const dispose = () => lifecycle.dispose()
  const unavailableResponse = () => {
    if (startupFailed) {
      return Response.json(
        {
          error: {
            code: 'server.STARTUP_FAILED',
            message: 'The server failed to start.',
            why: 'Asynchronous startup failed and the server rolled back its services.',
            fix: 'Inspect the server logs and restart the server.',
          },
        },
        { status: 503 },
      )
    }
    if (lifecycle.isDisposing()) {
      return Response.json(
        {
          error: {
            code: 'server.DISPOSED',
            message: 'The server has shut down.',
            why: 'This server handle has already been disposed.',
            fix: 'Start a new server handle before sending requests.',
          },
        },
        { status: 503 },
      )
    }
    return null
  }
  const app = buildHttpApp({
    agentReviews,
    auth,
    bundles: themes.bundles,
    checkpointDiff,
    checkpointHunks,
    commitMessages,
    database,
    devices,
    dispose,
    fonts,
    fs,
    git,
    identity,
    lspPool,
    lspSettings,
    machines,
    mcpGrants,
    mcpSignIns,
    options,
    orchestration,
    orchestrationSockets,
    palettes: themes.palettes,
    presence,
    providerAdapterRegistry,
    providerMaintenance,
    providerPrices,
    providerResetCredits,
    providerService,
    providerTranscriptHistory,
    providerUsage,
    providerUsageHistory,
    push,
    serverConfig,
    sessionSearch,
    settings,
    system,
    terminal,
    unavailableResponse,
    update,
    wallpapers: themes.wallpapers,
  })

  const services: ServerServices = {
    orchestration,
    machines,
    system,
    update,
    usageCollector: providerUsage,
    usageHistory: providerTranscriptHistory,
    terminal,
    settings,
    fs,
    git,
    providerService,
    providerAdapterRegistry,
    lspPool,
    devices,
    push,
  }

  return { app, services, ready, dispose }
}

function createThemeLibraries(options: AppOptions, settings: SettingsStore) {
  const themesRoot = options.themes?.root ?? options.system?.stateHome ?? platformHomePath()
  const wallpapers = new WallpaperLibrary({
    directory: path.join(themesRoot, 'wallpapers'),
    settings,
  })
  const palettes = new PaletteLibrary({
    directory: path.join(themesRoot, 'palettes'),
    settings,
  })
  const bundles = new BundleLibrary({
    directory: path.join(themesRoot, 'themes'),
    palettes,
    wallpapers,
    settings,
  })
  palettes.assertUnused = (id) => bundles.assertPartUnused('palette', id)
  wallpapers.assertUnused = (id) => bundles.assertPartUnused('wallpaper', id)
  palettes.archiveDirectories = () => bundles.directories()
  wallpapers.archiveDirectories = () => bundles.directories()
  return { wallpapers, palettes, bundles }
}

function createSystemService(
  options: AppOptions,
  identity: EnvironmentIdentity,
  settings: SettingsStore,
) {
  const stopGraceMs = () => settings.snapshot().values['window.nativeHostStopGraceSeconds'] * 1000
  return new SystemService({
    address: options.system?.address ?? options.webOrigin ?? DEFAULT_SYSTEM_ADDRESS,
    webBase: options.system?.webBase ?? '/',
    service: options.system?.service ?? { kind: 'unmanaged', registrationId: null },
    stateHome: options.system?.stateHome ?? platformHomePath(),
    environmentId: identity.id,
    machineId: options.system?.machineId ?? readMachineId,
    peer: options.system?.peer ?? socketPeer,
    picker: new NativePicker({
      helper: () =>
        options.system?.nativePickerHelper === undefined
          ? defaultNativePickerHelper()
          : options.system.nativePickerHelper,
      desktop: options.system?.desktop ?? hasDesktopSession,
      budget: () => ({
        dialogMs: settings.snapshot().values['window.nativeDialogTimeoutSeconds'] * 1000,
        stopGraceMs: stopGraceMs(),
      }),
    }),
    stopGraceMs,
  })
}

function createDevicePairing(options: AppOptions, settings: SettingsStore) {
  return new DevicePairing({
    store: new DeviceStore(
      options.devices?.filePath ?? defaultDeviceFile(options.system?.stateHome),
    ),
    required: () => settings.snapshot().values['environments.devicePairing'],
    cookieName: options.devices?.cookieName ?? 'platform_device',
    trustedProxyHosts: () => settings.snapshot().values['environments.trustedProxyHosts'],
    tailnet: new TailnetOwners({
      lookup: options.devices?.tailnet ?? defaultTailnetLookup(),
      enabled: () => settings.snapshot().values['environments.tailnetOwnerDevices'],
    }),
    appUrl: publicAppUrl(options.webOrigin, options.system?.webBase ?? '/'),
  })
}

function createFileSystemService(
  options: AppOptions,
  settings: SettingsStore,
  gitRevisionPort: ReturnType<typeof createServicePort<GitRevisionPort>>,
) {
  const fs = new FileSystemService({
    ...options,
    onGitRevision: (root) => gitRevisionPort.get().invalidateStatus(root),
  })
  fs.readSessionLimits = () => {
    const values = settings.snapshot().values
    return {
      maxSessions: values['files.readSessionLimit'],
      maxRangeBytes: values['files.readRangeSizeKiB'] * 1024,
      idleMs: values['files.readSessionIdleMinutes'] * 60_000,
    }
  }
  fs.watchDirectoryLimit = () => settings.snapshot().values['files.watchDirectoryLimit']
  fs.searchIndexSettings = () => {
    const values = settings.snapshot().values
    return {
      idleMinutes: values['files.searchIndexIdleMinutes'],
      limit: values['files.searchIndexLimit'],
    }
  }
  return fs
}

// Read through the store on every call rather than captured once: a language
// server that only picked up a settings change on restart would be a knob the
// page claims is live and is not.
function createLspSettingsReader(settings: SettingsStore) {
  return () => {
    // One snapshot per call: `snapshot()` re-resolves every layer, so reading
    // multiple keys through separate calls would resolve the document repeatedly.
    const { values } = settings.snapshot()
    return {
      servers: values['lsp.servers'],
      languageServers: values['lsp.languageServers'],
      tyForPython: values['lsp.experimental.tyForPython'],
    }
  }
}

function createProviderAdapterRegistry(
  options: AppOptions,
  settings: SettingsStore,
  cwd: string,
  agentDiagnostics: AgentDiagnosticsReader,
  providerLivenessPort: ReturnType<typeof createServicePort<ProviderLivenessPort>>,
): ProviderAdapterRegistry {
  if (options.orchestration?.providerAdapterRegistry)
    return options.orchestration.providerAdapterRegistry

  return createDefaultProviderAdapterRegistry(
    mergeProviderInstanceConfigs(
      DEFAULT_PROVIDER_INSTANCES,
      // Secrets put back before the first spawn, not after the first settings
      // write: `snapshot()` masks the provider environment, and handing the
      // mask to the registry launches every provider with `••••••••` as its
      // credential until something happens to touch settings.
      settings.providerInstancesForSpawnSync(),
    ),
    {
      // Disabling or reconfiguring a provider must not kill an active session;
      // the registry defers the change and replays it once usage ends.
      hasLiveSessions: (providerInstanceId) =>
        providerLivenessPort.get().hasActiveRuntimeForInstance(providerInstanceId),
      services: {
        cwd,
        agentDiagnostics,
        acpOperationTimeoutMs: () => settings.snapshot().values['providers.acpOperationTimeoutMs'],
      },
    },
  )
}

type UsageSettingsState = ReturnType<typeof createUsageSettingsState>

// Collectors keep accepted configuration available through settings recovery and shutdown.
function createUsageSettingsState(settings: SettingsStore) {
  let values = settings.snapshot().values
  let proxyManagementKeyPresent = settings.hasServerSecret(PROXY_USAGE_MANAGEMENT_KEY_REF)
  return {
    get values() {
      return values
    },
    get proxyManagementKeyPresent() {
      return proxyManagementKeyPresent
    },
    refresh(nextValues: typeof values) {
      values = nextValues
      proxyManagementKeyPresent = settings.hasServerSecret(PROXY_USAGE_MANAGEMENT_KEY_REF)
    },
  }
}

function createProviderUsageStore(
  providerAdapterRegistry: ProviderAdapterRegistry,
  settings: SettingsStore,
  usageState: UsageSettingsState,
  usageCacheHome: string,
) {
  return new ProviderUsageStore(providerAdapterRegistry, {
    cacheFile: path.join(usageCacheHome, 'accounts.json'),
    policy: () => {
      const { values } = usageState
      return {
        minIntervalMs: values['providers.usageRefreshSeconds'] * 1000,
        failureCooldownMs: values['providers.usageFailureCooldownSeconds'] * 1000,
        staleAfterMs: values['providers.usageStaleAfterSeconds'] * 1000,
      }
    },
    proxySourceKey: () => usageState.values['providers.proxyUsageUrl'],
    proxyInstanceIds: () => usageState.values['providers.proxyUsageProviderInstanceIds'],
    proxyConfigured: () =>
      Boolean(usageState.values['providers.proxyUsageUrl']) && usageState.proxyManagementKeyPresent,
    proxyRequestIntervalHours: () => usageState.values['providers.proxyUsageRequestIntervalHours'],
    proxyCurrentIntervalMs: () => usageState.values['providers.codexUsageRefreshSeconds'] * 1000,
    readProxy: async (identityContext, refresh) => {
      const url = usageState.values['providers.proxyUsageUrl']
      const secret = await settings.readSecret(PROXY_USAGE_MANAGEMENT_KEY_REF)
      if (!url || !secret)
        throw createStructuredError({
          code: 'PROXY_USAGE_CONFIG_MISSING',
          status: 503,
          message: 'Proxy usage collection needs its management address and key.',
          why: 'The local management source is incomplete.',
          fix: 'Configure the proxy management address and import its management key.',
          internal: { addressConfigured: Boolean(url), secretConfigured: Boolean(secret) },
        })
      return readProxyUsage({ url, secret, identityContext, refresh })
    },
  })
}

function createProviderTranscriptHistory(
  options: AppOptions,
  providerAdapterRegistry: ProviderAdapterRegistry,
  providerPrices: ProviderPriceCatalog,
  providerUsageHistory: ProviderUsageHistoryReader,
  usageState: UsageSettingsState,
  usageCacheHome: string,
) {
  return new ProviderTranscriptCollection(
    () => {
      const { values } = usageState
      return {
        cacheDirectory: usageCacheHome,
        hostId: (options.system?.machineId ?? readMachineId)(),
        sources: providerAdapterRegistry.transcriptUsageSources(),
        priceCatalog: providerPrices,
        utilityHistory: providerUsageHistory,
        limits: {
          maxBytes: values['providers.transcriptHistoryMaxBytes'],
          maxFiles: values['providers.transcriptHistoryMaxFiles'],
          maxLineBytes: 1024 * 1024,
          readChunkBytes: 64 * 1024,
        },
      }
    },
    () => usageState.values['providers.transcriptHistoryRefreshSeconds'] * 1000,
    providerUsageHistory,
  )
}

function createTerminalService(
  options: AppOptions,
  database: OrchestrationDatabase,
  fs: FileSystemService,
  orchestrationPort: ReturnType<typeof createServicePort<TerminalOrchestrationPort>>,
) {
  return new TerminalService({
    database,
    ...options.terminal,
    paths: fs.paths,
    resolveWorktree: async (worktreeId) => {
      const worktree = requireWorktree(
        await orchestrationPort.get().readModelSnapshot(),
        worktreeId,
      )
      if (worktree.lifecycle.state !== 'ready')
        throw createInternalError('Terminal requires a ready worktree')
      return worktree.canonicalPath
    },
    lifecycle: {
      begin: (worktreeId, key) => orchestrationPort.get().beginTerminalLease(worktreeId, key),
    },
    resolveAgentSession: (input) => orchestrationPort.get().beginAgentTerminal(input),
    resolveAdoptedLease: (key) => orchestrationPort.get().adoptedLeaseForKey(key),
  })
}

function createOrchestrationEngine(
  options: AppOptions,
  database: OrchestrationDatabase,
  settings: SettingsStore,
  fs: FileSystemService,
  git: GitService,
  terminal: TerminalService,
  providerAdapterRegistry: ProviderAdapterRegistry,
  providerService: ProviderService,
) {
  return new OrchestrationEngine(database, {
    responseStreamingMode: (projectId) => {
      const values = settings.snapshot().values
      return (
        values['chat.projectResponseStreamingModes'][projectId] ??
        values['chat.responseStreamingMode']
      )
    },
    titleModel: async (projectId) => {
      const values = settings.snapshot().values
      const configured =
        values['chat.projectTextGenerationModels'][projectId] ?? values['chat.textGenerationModel']
      const { providers } = await providerAdapterRegistry.listProviders()
      return selectTitleModel(configured, providers)
    },
    keepImportedSessionsUpdated: () =>
      settings.snapshot().values['chat.keepImportedSessionsUpdated'],
    worktreeSubmodules: (projectId) => worktreeSubmoduleMode(settings, projectId),
    autoSettleRules: (projectId) => autoSettleRules(settings, projectId),
    worktreeCleanupOnDelete: (projectId) => {
      const values = settings.snapshot().values
      return (
        values['git.projectWorktreeCleanupOnDelete'][projectId] ??
        values['git.worktreeCleanupOnDelete']
      )
    },
    pullRequestLookup:
      options.orchestration?.pullRequestLookup === undefined
        ? (input) => readBranchPullRequests(input)
        : (options.orchestration.pullRequestLookup ?? undefined),
    terminalService: terminal,
    attachmentsDir: options.orchestration?.attachmentsDir,
    registration: { git, paths: fs.paths },
    provider: options.orchestration?.providerRuntime
      ? { service: providerService, runtime: { checkpointGit: git } }
      : { service: providerService },
  })
}

type ServerReactorDeps = {
  readonly devices: DevicePairing
  readonly fs: FileSystemService
  readonly git: GitService
  readonly identity: EnvironmentIdentity
  readonly lifecycle: DisposalStack
  readonly machines: MachineService
  readonly options: AppOptions
  readonly orchestration: OrchestrationEngine
  readonly presence: ClientPresence
  readonly providerAdapterRegistry: ProviderAdapterRegistry
  readonly providerService: ProviderService
  readonly providerTranscriptHistory: ProviderTranscriptCollection
  readonly providerUsage: ProviderUsageStore
  readonly providerUsageRecorder: ProviderUsageRecorder
  readonly push: PushService
  readonly settings: SettingsStore
  readonly terminal: TerminalService
  readonly usageState: UsageSettingsState
  readonly wallpapers: WallpaperLibrary
}

function startServerReactors(deps: ServerReactorDeps) {
  const {
    devices,
    fs,
    git,
    identity,
    lifecycle,
    machines,
    options,
    orchestration,
    presence,
    providerAdapterRegistry,
    providerService,
    providerTranscriptHistory,
    providerUsage,
    providerUsageRecorder,
    push,
    settings,
    terminal,
    usageState,
    wallpapers,
  } = deps

  // Start service-owned watchers, timers, and adapter streams only after ports connect.
  settings.start()
  providerService.start()

  // A saved provider list is inert unless something re-runs the registry when it changes.
  const reconcileProviderSettings = providerSettingsReconciler(settings, providerAdapterRegistry)
  let watchDirectoryLimit = settings.snapshot().values['files.watchDirectoryLimit']

  const stopSettingsListeners = [
    settings.onChange(() => {
      const next = settings.snapshot().values['files.watchDirectoryLimit']
      if (next === watchDirectoryLimit) return
      watchDirectoryLimit = next
      fs.rebalanceWatchLimit()
    }),
    settings.onChange((event) => {
      usageState.refresh(event.snapshot.values)
      providerUsage.reconfigure()
      runDetached(
        () =>
          reconfigureProvidersAfterSettingsChange(
            event.changedSettingIds,
            reconcileProviderSettings,
            providerTranscriptHistory,
          ),
        { area: 'provider', operation: 'usage-reconfigure' },
      )
    }),
    settings.onChange(() => {
      runDetached(() => orchestration.settleSessions(), { area: 'chat', operation: 'auto_settle' })
      runDetached(() => orchestration.cleanupWorktrees(), {
        area: 'worktree',
        operation: 'auto_cleanup',
      })
    }),
    settings.onChange(() => {
      runDetached(() => devices.recheckTailnet(), { area: 'pairing', operation: 'recheck_tailnet' })
    }),
    settings.onChange(() => {
      runDetached(() => machines.reconcile(), { area: 'machines', operation: 'reconcile' })
    }),
  ]
  lifecycle.add({
    name: 'settingsListeners',
    beforeAwait: () => {
      for (const stop of stopSettingsListeners) stop()
    },
  })

  const stopProviderSubscriptions = [
    providerAdapterRegistry.subscribeChanges(() => {
      providerUsage.reconfigure()
      providerTranscriptHistory.reconfigure()
    }),
    providerService.subscribeRuntimeEvents((event) => providerUsage.accept(event)),
    providerService.subscribeUsage((event, purpose) =>
      providerUsageRecorder.accept(event, purpose),
    ),
    providerService.subscribeImportedUsage((input, usage) =>
      providerUsageRecorder.importTurns(input, usage),
    ),
  ]
  lifecycle.add({
    name: 'providerSubscriptions',
    beforeAwait: () => {
      for (const stop of stopProviderSubscriptions) stop()
    },
  })

  const sessionPush = new SessionNoticePush({
    environmentId: identity.id,
    engine: orchestration,
    settings,
    presence,
    push,
    link: ({ notice, worktreeId }) =>
      sessionLink(orchestration, fs, notice.ref.sessionId, worktreeId),
  })
  lifecycle.add({ name: 'sessionPush', beforeAwait: () => sessionPush.close() })

  const stopDeviceSweep = devices.startSweeping()
  lifecycle.add({ name: 'deviceSweep', beforeAwait: stopDeviceSweep })

  const autoPull = startAutoPullMaintenance(git, orchestration, settings)
  lifecycle.add({
    name: 'autoPull',
    beforeAwait: () => autoPull.abort(),
    dispose: () => autoPull.close(),
  })

  if (options.themes?.seedWallpapers) {
    startWallpaperSeeding(wallpapers, Boolean(options.themes.importOmarchyWallpapers))
  }

  // Recovery starts for in-process apps too; terminal opens wait until lease adoption finishes.
  void terminal
    .reattach()
    .catch((error: unknown) =>
      recordProcessWarning('terminal.host.recovery_failed', { area: 'terminal', error }),
    )
}

function startWallpaperSeeding(wallpapers: WallpaperLibrary, importOmarchyWallpapers: boolean) {
  runDetached(
    async () => {
      const started = performance.now()
      const result = await wallpapers.seed()
      recordProcessInfo('wallpapers.seed', {
        durationMs: Math.round(performance.now() - started),
        ...result,
      })
      if (!importOmarchyWallpapers) return
      const importStarted = performance.now()
      const omarchy = await wallpapers.importInstalledOmarchy()
      recordProcessInfo('wallpapers.omarchy-import', {
        durationMs: Math.round(performance.now() - importStarted),
        installed: omarchy !== null,
        ...omarchy,
      })
    },
    { area: 'wallpaper', operation: 'library.seed' },
  )
}

type HttpAppDeps = {
  readonly agentReviews: AgentReviewService
  readonly auth: AuthConfig
  readonly bundles: BundleLibrary
  readonly checkpointDiff: OrchestrationCheckpointDiffQuery
  readonly checkpointHunks: OrchestrationCheckpointHunks
  readonly commitMessages: CommitMessageGenerator
  readonly database: OrchestrationDatabase
  readonly devices: DevicePairing
  readonly dispose: () => Promise<void>
  readonly fonts: FontCatalogService
  readonly fs: FileSystemService
  readonly git: GitService
  readonly identity: EnvironmentIdentity
  readonly lspPool: LspSessionPool
  readonly lspSettings: ReturnType<typeof createLspSettingsReader>
  readonly machines: MachineService
  readonly mcpGrants: McpGrantRegistry
  readonly mcpSignIns: McpSignInAttempts
  readonly options: AppOptions
  readonly orchestration: OrchestrationEngine
  readonly orchestrationSockets: OrchestrationSockets
  readonly palettes: PaletteLibrary
  readonly presence: ClientPresence
  readonly providerAdapterRegistry: ProviderAdapterRegistry
  readonly providerMaintenance: ProviderMaintenance
  readonly providerPrices: ProviderPriceCatalog
  readonly providerResetCredits: ProviderResetCredits
  readonly providerService: ProviderService
  readonly providerTranscriptHistory: ProviderTranscriptCollection
  readonly providerUsage: ProviderUsageStore
  readonly providerUsageHistory: ProviderUsageHistoryReader
  readonly push: PushService
  readonly serverConfig: ReturnType<typeof orchestrationWsServerConfig>
  readonly sessionSearch: OrchestrationSessionSearchQuery
  readonly settings: SettingsStore
  readonly system: SystemService
  readonly terminal: TerminalService
  readonly unavailableResponse: () => Response | null
  readonly update: ServerUpdate
  readonly wallpapers: WallpaperLibrary
}

function buildHttpApp(deps: HttpAppDeps) {
  const {
    auth,
    devices,
    dispose,
    fs,
    options,
    providerPrices,
    providerTranscriptHistory,
    providerUsage,
  } = deps

  const maxTextFileBytes = fs.info().maxTextFileBytes
  const app = new Elysia({
    name: 'platform',
    serve: { maxRequestBodySize: serverMaxRequestBodySize(maxTextFileBytes) },
    // Bun's listener-wide WebSocket payload ceiling matches the largest legitimate frame
    // (`LSP didOpen` / orchestration). Every WebSocket route authenticates before upgrade,
    // and per-socket handlers enforce smaller caps before parsing on admitted sockets.
    websocket: { maxPayloadLength: serverMaxWebSocketPayloadLength(maxTextFileBytes) },
  })
  applyObservability(app)
  // Every request, WebSocket upgrades included: admission reads the answer synchronously.
  app.onRequest(({ request, server }) => {
    const unavailable = deps.unavailableResponse()
    if (unavailable) return unavailable
    return devices.identify(
      captureRequestHeaders(request, (options.system?.peer ?? socketPeer)(request, server)),
    )
  })

  let mounted: {
    readonly routes: ReadonlyArray<{ readonly method: string; readonly path: string }>
  } | null = null
  const built = app
    .use(
      cors({
        allowedHeaders: ['authorization', 'content-type', 'x-client-instance', 'x-evlog-source'],
        exposeHeaders: [
          'cache-control',
          'content-length',
          'content-type',
          'x-fs-mtime-ms',
          'x-fs-path',
          'x-fs-size',
          'x-fs-version',
          'x-fs-revision',
        ],
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        origin: (request) => isCorsOriginAllowed(auth, request.headers.get('origin')),
      }),
    )
    .onRequest(({ request, server, set }) => {
      const authError = evaluatePreParseAuth(
        request,
        auth,
        {
          bootstrapDevelopment: Boolean(options.web?.bootstrapDevelopment),
          mcpEnabled: Boolean(options.mcp),
        },
        mounted?.routes ?? [],
      )
      if (authError) {
        if (isFsError(authError)) {
          set.status = authError.statusCode
          return errorPayload(authError)
        }
        return appErrorPayload('AUTH', authError, set)
      }
      // Machine proxy routes (`parse: 'none'`) check the destination's advertised limits
      // right after `resolve(name)` so relay admission matches the destination server.
      if (isMachineProxyPath(new URL(request.url).pathname)) return undefined
      const limitError = requestBodyLimitError(
        request,
        {
          maxDiffFileBytes: deps.settings.snapshot().values['git.maxDiffFileSizeMiB'] * MIB,
          maxTextFileBytes,
        },
        server !== null,
      )
      if (!limitError) return undefined
      return appErrorPayload('PAYLOAD_TOO_LARGE', limitError, set)
    })
    .onError(({ code, error, set }) => appErrorPayload(code, error, set))
    // Public: the page, its files and the release descriptor load before any
    // origin is known. Mounted before every parent hook: an Elysia plugin
    // mounted after one parent `onBeforeHandle` inherits the parent's later
    // hooks too, which would put the auth guard in front of index.html.
    .use(publicDomainRoutes(deps))
    .onBeforeHandle(({ request }) => {
      recordClientInstance(request)
    })
    // Before the pairing guard: an unpaired device must reach these to pair.
    .use(pairingRoutes(devices, auth))
    .onBeforeHandle(authGuard(auth))
    .use(
      orchestrationWsRoutes(
        deps.orchestration,
        auth,
        deps.identity,
        deps.orchestrationSockets,
        deps.update,
        deps.presence,
      ),
    )
    .use(systemDomainRoutes(deps))
    .use(machineDomainRoutes(deps))
    .use(lspDomainRoutes(deps))
    .use(terminalDomainRoutes(deps))
    .use(providerDomainRoutes(deps))
    .use(orchestrationDomainRoutes(deps))
    .use(appearanceAndSettingsDomainRoutes(deps))
    .use(workspaceDomainRoutes(deps))
    .onStart(() => {
      providerUsage.start()
      providerTranscriptHistory.start()
      void providerPrices.refresh()
    })
    .onStop(dispose)
  mounted = built
  return built
}

function publicDomainRoutes(deps: HttpAppDeps) {
  return (
    new Elysia({ name: 'public-domain-routes' })
      .use(
        webRoutes(deps.options.web ?? {}, deps.update, deps.terminal, {
          auth: deps.auth,
          settings: deps.settings,
          palettes: deps.palettes,
          environmentId: deps.identity.id,
          webBase: deps.options.system?.webBase ?? '/',
        }),
      )
      .use(providerUsageFeedRoutes(deps.providerUsage))
      // Before the browser guard, which refuses the Origin-less requests agents send.
      .use(
        deps.options.mcp
          ? mcpRoutes({
              allowedOrigins: deps.auth.allowedOrigins,
              endpoint: deps.options.mcp.endpoint,
              grants: deps.mcpGrants,
            })
          : new Elysia({ name: 'mcp-routes' }),
      )
  )
}

function systemDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'system-domain-routes' })
    .use(serverUpdateRoutes(deps.update))
    .use(observabilityRoutes({ logs: deps.options.logs }))
    .use(systemRoutes(deps.system))
    .get(
      '/health',
      () =>
        ({
          ok: true,
          environmentId: deps.identity.id,
          label: hostname(),
          protocolVersion: deps.serverConfig.protocolVersion,
          serverVersion: deps.serverConfig.serverVersion,
          release: deps.options.web?.serverReleaseFile
            ? path.basename(path.dirname(deps.options.web.serverReleaseFile))
            : null,
          capabilities: {
            sessionSettlement: true,
            sessionSnooze: true,
            sessionPinning: true,
            sessionPinReorder: true,
            sessionActiveReorder: true,
            sessionTitleRegeneration: true,
          },
          platform: { os: process.platform, arch: process.arch },
          ...deps.fs.info(),
        }) satisfies HealthDescriptor,
    )
}

function machineDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'machine-domain-routes' })
    .use(
      machineRoutes(
        deps.machines,
        {
          homeDirectory: deps.options.homeDirectory ?? homedir(),
          systemDirectory: path.join(deps.options.systemRoot ?? '/', 'etc/ssh'),
        },
        deps.options.machines?.tailnetStatusCommand,
        deps.options.machines?.resources,
      ),
    )
    .use(
      createMachineProxyRoutes({
        auth: deps.auth,
        resolve: (name) => deps.machines.resolve(name),
      }),
    )
}

function lspDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'lsp-domain-routes' })
    .get('/lsp/match', ({ query }) => lspRouteMatch(deps.fs.paths, query, deps.lspSettings()), {
      query: lspMatchQuerySchema,
    })
    .get(
      '/lsp/semantic-tokens',
      ({ query }) => lspRouteSemanticTokens(deps.fs.paths, query, deps.lspSettings(), deps.lspPool),
      { query: lspMatchQuerySchema },
    )
    .ws(
      '/lsp',
      lspRoutes(deps.fs, deps.auth, {
        maxPayloadBytes: jsonTextPayloadLimit(deps.fs.info().maxTextFileBytes),
        pool: deps.lspPool,
        resolveServer: deps.options.lsp?.resolveServer,
        settings: deps.lspSettings,
      }),
    )
}

function terminalDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'terminal-domain-routes' })
    .get('/terminal/health', ({ set }) => {
      set.headers['cache-control'] = 'no-store'
      return deps.terminal.probeHost()
    })
    .ws('/terminal', deps.terminal.routes(deps.auth))
    .post('/terminal/restart', ({ body }) => deps.terminal.restart(body), {
      body: terminalRestartInputSchema,
    })
    .post('/terminal/clear', ({ body }) => deps.terminal.clear(body), {
      body: terminalClearInputSchema,
    })
    .post('/terminal/kill', ({ body }) => deps.terminal.kill(body), {
      body: terminalKillInputSchema,
    })
}

function providerDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'provider-domain-routes' })
    .use(
      providerRoutes(
        deps.providerAdapterRegistry,
        deps.providerUsage,
        {
          read: (query) => deps.providerTranscriptHistory.read(query),
          readSession: (sessionId) => deps.providerUsageHistory.readSession(sessionId),
        },
        deps.providerMaintenance,
        deps.providerResetCredits,
      ),
    )
    .use(sessionControlRoutes(deps.providerService, deps.mcpSignIns))
    .use(
      mcpConfigRoutes(deps.providerAdapterRegistry, deps.mcpSignIns, {
        paths: deps.fs.paths,
        homePath: deps.fs.homePath,
      }),
    )
}

function orchestrationDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'orchestration-domain-routes' })
    .use(agentReviewRoutes(deps.agentReviews))
    .use(
      orchestrationRoutes(
        deps.orchestration,
        deps.checkpointDiff,
        deps.sessionSearch,
        deps.checkpointHunks,
      ),
    )
    .use(
      attachmentRoutes({
        attachmentsDir: deps.options.orchestration?.attachmentsDir,
        files: deps.fs,
        ownership: createAttachmentOwnership(deps.database),
      }),
    )
}

function appearanceAndSettingsDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'appearance-and-settings-domain-routes' })
    .use(fontRoutes(deps.fonts))
    .use(wallpaperRoutes())
    .use(settingsRoutes(deps.settings))
    .use(pushRoutes(deps.push))
    .use(themeRoutes(deps.palettes))
    .use(bundleRoutes(deps.bundles))
    .use(wallpaperLibraryRoutes(deps.wallpapers))
}

function workspaceDomainRoutes(deps: HttpAppDeps) {
  return new Elysia({ name: 'workspace-domain-routes' })
    .use(
      gitRoutes(deps.git, deps.commitMessages, {
        resolveBaseCommit: (checkoutPath) => deps.orchestration.worktreeBaseCommit(checkoutPath),
        worktreeBaseBranches: () => deps.orchestration.worktreeBaseBranches(),
        refreshMetadata: (checkoutPath) => deps.orchestration.refreshWorktreeMetadata(checkoutPath),
        registerClone: (absolutePath) => deps.orchestration.registerCheckout(absolutePath),
        submoduleMode: async (checkoutPath) =>
          worktreeSubmoduleMode(
            deps.settings,
            await deps.orchestration.worktreeProjectId(checkoutPath),
          ),
      }),
    )
    .use(fsRoutes(deps.fs))
    .use(nativePickerRoutes(deps.system))
}

async function reconfigureProvidersAfterSettingsChange(
  changedSettingIds: readonly SettingId[],
  reconcileProviderSettings: (changedSettingIds?: readonly SettingId[]) => Promise<void>,
  providerTranscriptHistory: { reconfigure: () => void },
) {
  await reconcileProviderSettings(changedSettingIds)
  providerTranscriptHistory.reconfigure()
}

export function providerSettingsReconciler(
  settings: Pick<SettingsStore, 'providerInstancesForSpawn'>,
  providerAdapterRegistry: Pick<ProviderAdapterRegistry, 'reconcile'>,
) {
  const reconciler = new ProviderSettingsReconciler(settings, providerAdapterRegistry)

  return (changedSettingIds?: readonly SettingId[]) =>
    changedSettingIds ? reconciler.runIfNeeded(changedSettingIds) : reconciler.run()
}

class ProviderSettingsReconciler {
  private readonly settings: Pick<SettingsStore, 'providerInstancesForSpawn'>
  private readonly providerAdapterRegistry: Pick<ProviderAdapterRegistry, 'reconcile'>
  private dirty = false
  private running = false
  private pending: ReturnType<typeof Promise.withResolvers<void>> | null = null

  constructor(
    settings: Pick<SettingsStore, 'providerInstancesForSpawn'>,
    providerAdapterRegistry: Pick<ProviderAdapterRegistry, 'reconcile'>,
  ) {
    this.settings = settings
    this.providerAdapterRegistry = providerAdapterRegistry
  }

  run() {
    this.dirty = true
    return this.enqueue()
  }

  runIfNeeded(changedSettingIds: readonly SettingId[]) {
    if (changedSettingIds.includes('providers.instances')) return this.run()
    if (!this.dirty) return Promise.resolve()

    return this.enqueue()
  }

  private enqueue() {
    if (this.running) {
      this.pending ??= Promise.withResolvers<void>()
      return this.pending.promise
    }
    this.running = true
    const first = Promise.withResolvers<void>()
    void this.drain(first)
    return first.promise
  }

  private async drain(first: ReturnType<typeof Promise.withResolvers<void>>) {
    let current: ReturnType<typeof Promise.withResolvers<void>> | null = first
    while (current) {
      await this.runPass(current)
      current = this.pending
      this.pending = null
    }
    this.running = false
  }

  private async runPass(pass: ReturnType<typeof Promise.withResolvers<void>>) {
    try {
      const next = await this.settings.providerInstancesForSpawn()
      await this.providerAdapterRegistry.reconcile(
        mergeProviderInstanceConfigs(DEFAULT_PROVIDER_INSTANCES, next),
      )
      if (!this.pending) this.dirty = false
      pass.resolve()
    } catch (error) {
      pass.reject(error)
    }
  }
}

function startAutoPullMaintenance(
  git: GitService,
  orchestration: OrchestrationEngine,
  settings: SettingsStore,
) {
  const controller = new AbortController()
  const scheduler = new SweepScheduler({
    area: 'git',
    failureEvent: 'git.auto_pull.sweep_failed',
    intervalMs: UPSTREAM_FETCH_INTERVAL_MS,
    sweep: () => sweepAutoPull(git, orchestration, settings, controller.signal),
  })
  const stopSettings = settings.onChange(({ changedSettingIds }) => {
    if (
      changedSettingIds.includes('git.autoPull') ||
      changedSettingIds.includes('git.projectAutoPull')
    )
      scheduler.schedule()
  })
  scheduler.start()
  return {
    abort: () => {
      stopSettings()
      controller.abort()
    },
    close: () => scheduler.close(),
  }
}

async function sweepAutoPull(
  git: GitService,
  orchestration: OrchestrationEngine,
  settings: SettingsStore,
  signal: AbortSignal,
) {
  const enabled = autoPullProjectPolicy(settings)
  if (!enabled) return
  const { projects, worktrees } = await orchestration.readModelSnapshot()
  const roots = new Set<string>()
  for (const worktree of worktrees.values()) {
    if (worktree.retiredAt || worktree.lifecycle.state !== 'ready') continue
    if (projects.get(worktree.projectId)?.repositoryKind !== 'git') continue
    if (enabled(worktree.projectId)) roots.add(worktree.canonicalPath)
  }
  for (const root of roots) {
    if (signal.aborted) return
    await git
      .maintainAutoPull(root, signal)
      .catch((error: unknown) =>
        recordProcessWarning('git.auto_pull.checkout_failed', { area: 'git', root, error }),
      )
  }
}

function appErrorPayload(
  code: unknown,
  error: unknown,
  set: {
    status?: number | string
  },
) {
  const responseError = errorForResponse(code, error)
  set.status = responseError.statusCode
  recordRequestContext({
    errorCode: responseError.code,
    status: responseError.statusCode,
  })
  recordRequestError(responseError, {
    area: 'server',
    operation: 'request_error',
    status: responseError.statusCode,
  })

  return responseErrorPayload(responseError)
}

function errorForResponse(code: unknown, error: unknown) {
  if (isFsError(error)) return error
  if (isEvlogError(error)) return error
  if (code === 'NOT_FOUND') return new FsError('ROUTE_NOT_FOUND')
  if (code === 'VALIDATION') return new FsError('INVALID_PATH', errorMessage(error))

  return new FsError('OPERATION_FAILED', undefined, error)
}

/**
 * `why` and `fix` are static catalog prose — no request data, nothing to
 * redact. Dropping them here is why a toast could say what failed but never
 * what to do about it, while the server log held the answer all along.
 */
function responseErrorPayload(error: { code?: string; message: string; statusCode: number }) {
  if (isFsError(error)) return errorPayload(error)

  const guidance = isEvlogError(error) ? { fix: error.fix, link: error.link, why: error.why } : {}

  return {
    error: {
      code: error.code ?? 'OPERATION_FAILED',
      message: error.message,
      ...definedOnly(guidance),
    },
  }
}

function definedOnly(values: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
}

function noop() {}

/** A test that names no lookup must never ask the real Tailscale on the machine running it. */
function defaultTailnetLookup() {
  return isTestProcess() ? noTailnet : tailscaleCli
}

/** A test that names no file must never write the real state home's paired devices. */
function defaultDeviceFile(stateHome: string | undefined) {
  if (stateHome) return path.join(stateHome, 'devices.json')
  if (!isTestProcess()) return platformHomePath('devices.json')
  return path.join(tmpdir(), `platform-test-devices-${process.pid}.json`)
}

/** The app's base URL as other devices open it: an HTTP(S) origin other devices can reach. */
function publicAppUrl(origin: string | undefined, webBase: string) {
  const url = origin ? URL.parse(webBase, origin) : null
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null
  const host = url.hostname.replace(/^\[|\]$/g, '')
  return host === 'localhost' || isLoopbackAddress(host) ? null : url.href
}
