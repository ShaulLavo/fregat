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
} from '@workspace/contracts'
import { homedir, hostname, tmpdir } from 'node:os'
import path from 'node:path'
import { Elysia } from 'elysia'
import { attachmentRoutes } from './attachments/routes'
import { authGuard, createAuthConfig, isCorsOriginAllowed, type AuthOptions } from './auth'
import { getDefaultPlatformDatabase } from './db/client'
import { initializePlatformDatabase } from './db/initialize'
import { readEnvironmentIdentity } from './db/environment-identity'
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
import {
  lspMatchQuerySchema,
  lspRouteMatch,
  lspRouteSemanticTokens,
  lspRoutes,
  type LspRouteDeps,
} from './lsp/routes'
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
     * assert `closeApp` killed it. Production always builds its own.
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
}

// The dev API port: a server built without an address answers for that origin.
const DEFAULT_SYSTEM_ADDRESS = 'http://127.0.0.1:3001'

const appOrchestration = new WeakMap<object, OrchestrationEngine>()
const appMachines = new WeakMap<object, MachineService>()
const appUsage = new WeakMap<object, ProviderUsageStore>()
const appHistories = new WeakMap<object, ProviderTranscriptCollection>()

export function appUsageHistory(app: object) {
  const history = appHistories.get(app)
  if (!history)
    throw createStructuredError({
      code: 'USAGE_HISTORY_MISSING',
      status: 500,
      message: 'App has no local usage history service.',
      why: 'Application services have not been initialized.',
      fix: 'Restart the server.',
      internal: { historyPresent: false },
    })
  return history
}

export function appUsageCollector(app: object) {
  const collector = appUsage.get(app)
  if (!collector)
    throw createStructuredError({
      code: 'USAGE_COLLECTOR_MISSING',
      status: 500,
      message: 'App has no usage collector',
      why: 'Application services have not been initialized.',
      fix: 'Restart the server.',
      internal: { collectorPresent: false },
    })
  return collector
}

export function machinesForApp(app: object) {
  const machines = appMachines.get(app)
  if (!machines) throw createInternalError('App has no machine service')
  return machines
}

export function orchestrationForApp(app: object) {
  const engine = appOrchestration.get(app)
  if (!engine) throw createInternalError('App has no orchestration engine')
  return engine
}

const appSystems = new WeakMap<object, SystemService>()

export function systemForApp(app: object) {
  const system = appSystems.get(app)
  if (!system) throw createInternalError('App has no system service')
  return system
}

const appUpdates = new WeakMap<object, ServerUpdate>()

export function updateForApp(app: object) {
  const update = appUpdates.get(app)
  if (!update) throw createInternalError('App has no server update')
  return update
}

const appCleanups = new WeakMap<object, () => Promise<void>>()

const MIB = 1024 * 1024

// Workspace-edit and create-file still send JSON, whose escaped characters take six bytes.
// Raw saves enforce the file byte budget at the write boundary.
export function requestBodyLimit(maxTextFileBytes: number) {
  return maxTextFileBytes * 6 + MIB
}

export function createApp(options: AppOptions) {
  const cwd = process.cwd()
  const fs = new FileSystemService({
    ...options,
    onGitRevision: (root) => git.invalidateStatus(root),
  })
  const git = new GitService(fs.paths, {
    autoPullPolicy: (root) =>
      autoPullEnabled(settings, () => orchestration.checkoutProjectId(root)),
    onAutoPullSettled: (path) => fs.changes.emit({ type: 'git', path }),
    maxDiffFileBytes: () => settings.snapshot().values['git.maxDiffFileSizeMiB'] * MIB,
    maxTextFileBytes: fs.info().maxTextFileBytes,
    forgeBoundaries: options.orchestration?.forgeBoundaries,
  })
  const database = options.orchestration?.database ?? getDefaultPlatformDatabase()
  // The schema has to exist before anything below reads this handle: the
  // identity row, the settings store, and the engine all query it while
  // `createApp` is still running. A database already at the schema version is left as is.
  initializePlatformDatabase(database)
  const terminal: TerminalService = new TerminalService({
    database,
    ...options.terminal,
    paths: fs.paths,
    resolveWorktree: async (worktreeId) => {
      const worktree = requireWorktree(await orchestration.readModelSnapshot(), worktreeId)
      if (worktree.lifecycle.state !== 'ready')
        throw createInternalError('Terminal requires a ready worktree')
      return worktree.canonicalPath
    },
    lifecycle: { begin: (worktreeId, key) => orchestration.beginTerminalLease(worktreeId, key) },
    resolveAgentSession: (input) => orchestration.beginAgentTerminal(input),
    resolveAdoptedLease: (key) => orchestration.adoptedLeaseForKey(key),
  })
  const fonts = options.fonts ?? new FontCatalogService()

  // Before the registry, because the registry is built *from* it. One SQLite
  // file backs the whole platform, so settings ride on whichever handle this
  // app was given — in tests that is the in-memory database, which is what
  // keeps a test run from writing into the developer's real settings.
  const settings = new SettingsStore({ ...options.settings, workspaceRoot: fs.paths.workspaceRoot })
  settings.pruneUnknownUserSettingsSync()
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
  setLogRetentionDays(() => settings.snapshot().values['logs.retentionDays'])
  let watchDirectoryLimit = settings.snapshot().values['files.watchDirectoryLimit']
  settings.onChange(() => {
    const next = settings.snapshot().values['files.watchDirectoryLimit']
    if (next === watchDirectoryLimit) return
    watchDirectoryLimit = next
    fs.rebalanceWatchLimit()
  })
  const themesRoot = options.themes?.root ?? platformHomePath()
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
  if (options.themes?.seedWallpapers) {
    runDetached(
      async () => {
        const started = performance.now()
        const result = await wallpapers.seed()
        recordProcessInfo('wallpapers.seed', {
          durationMs: Math.round(performance.now() - started),
          ...result,
        })
        if (!options.themes?.importOmarchyWallpapers) return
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
  // Read lazily: the language-server pool is built further down, and hooks only ask during turns.
  const agentDiagnostics = new AgentDiagnosticsReader({
    enabled: () => settings.snapshot().values['agent.diagnosticsFeedback'],
    pool: () => lspPool,
    settings: () => lspSettings(),
  })
  const providerAdapterRegistry: ProviderAdapterRegistry =
    options.orchestration?.providerAdapterRegistry ??
    createDefaultProviderAdapterRegistry(
      mergeProviderInstanceConfigs(
        DEFAULT_PROVIDER_INSTANCES,
        // Secrets put back before the first spawn, not after the first settings
        // write: `snapshot()` masks the provider environment, and handing the
        // mask to the registry launches every provider with `••••••••` as its
        // credential until something happens to touch settings.
        settings.providerInstancesForSpawnSync(),
      ),
      {
        // Disabling a provider must not kill a turn that is mid-stream. The
        // registry defers disposal while the directory still lists a session on
        // that instance, and removes it on the next reconcile once the turn ends.
        //
        // Filtered on status: rows outlive their turns — nothing deletes them —
        // so an unfiltered scan reports every instance ever used as live, and
        // the deferral would never resolve.
        hasLiveSessions: (providerInstanceId) =>
          providerService.hasActiveRuntimeForInstance(providerInstanceId),
        services: {
          cwd,
          agentDiagnostics,
          acpOperationTimeoutMs: () =>
            settings.snapshot().values['providers.acpOperationTimeoutMs'],
        },
      },
    )
  // A saved provider list is inert unless something re-runs the registry when
  // it changes. Without this the settings UI writes rows the server never reads
  // until the next restart.
  //
  // Secrets are resolved here rather than in the snapshot: the values a provider
  // spawns with never appear in anything a route can return.
  const reconcileProviderSettings = providerSettingsReconciler(settings, providerAdapterRegistry)
  const mcpGrants = new McpGrantRegistry()
  const providerService = new ProviderService({
    adapterRegistry: providerAdapterRegistry,
    ...(options.mcp ? { mcp: { endpoint: options.mcp.endpoint, grants: mcpGrants } } : {}),
    sessionDirectory: new ProviderSessionDirectory(database),
  })
  const mcpSignIns = new McpSignInAttempts()
  const usageCacheHome = path.join(
    options.system?.stateHome ??
      path.dirname(options.settings?.userFilePath ?? platformHomePath('settings.json')),
    'usage',
  )
  // Collectors keep accepted configuration available through settings recovery and shutdown.
  let usageSettings = settings.snapshot().values
  let proxyManagementKeyPresent = settings.hasServerSecret(PROXY_USAGE_MANAGEMENT_KEY_REF)
  const providerUsage = new ProviderUsageStore(providerAdapterRegistry, {
    cacheFile: path.join(usageCacheHome, 'accounts.json'),
    policy: () => {
      const values = usageSettings
      return {
        minIntervalMs: values['providers.usageRefreshSeconds'] * 1000,
        failureCooldownMs: values['providers.usageFailureCooldownSeconds'] * 1000,
        staleAfterMs: values['providers.usageStaleAfterSeconds'] * 1000,
      }
    },
    proxySourceKey: () => usageSettings['providers.proxyUsageUrl'],
    proxyInstanceIds: () => usageSettings['providers.proxyUsageProviderInstanceIds'],
    proxyConfigured: () =>
      Boolean(usageSettings['providers.proxyUsageUrl']) && proxyManagementKeyPresent,
    proxyRequestIntervalHours: () => usageSettings['providers.proxyUsageRequestIntervalHours'],
    proxyCurrentIntervalMs: () => usageSettings['providers.codexUsageRefreshSeconds'] * 1000,
    readProxy: async (identityContext, refresh) => {
      const url = usageSettings['providers.proxyUsageUrl']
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
  settings.onChange((event) => {
    usageSettings = event.snapshot.values
    proxyManagementKeyPresent = settings.hasServerSecret(PROXY_USAGE_MANAGEMENT_KEY_REF)
    providerUsage.reconfigure()
    runDetached(
      async () => {
        await reconcileProviderSettings()
        providerTranscriptHistory.reconfigure()
      },
      { area: 'provider', operation: 'usage-reconfigure' },
    )
  })
  const providerResetCredits = new ProviderResetCredits(
    database,
    providerAdapterRegistry,
    providerUsage,
  )
  const providerPrices = new ProviderPriceCatalog(database, options.provider?.priceCatalogFetcher)
  const providerUsageRecorder = new ProviderUsageRecorder(
    database,
    providerAdapterRegistry,
    providerPrices,
  )
  const providerUsageHistory = new ProviderUsageHistoryReader(database)
  const providerTranscriptHistory = new ProviderTranscriptCollection(
    () => {
      const values = usageSettings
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
    () => usageSettings['providers.transcriptHistoryRefreshSeconds'] * 1000,
    providerUsageHistory,
  )
  const stopUsageRegistry = providerAdapterRegistry.subscribeChanges(() => {
    providerUsage.reconfigure()
    providerTranscriptHistory.reconfigure()
  })
  const providerMaintenance = new ProviderMaintenance(
    providerAdapterRegistry,
    options.provider?.maintenanceProbe,
  )
  providerService.subscribeRuntimeEvents((event) => providerUsage.accept(event))
  providerService.subscribeUsage((event, purpose) => providerUsageRecorder.accept(event, purpose))
  providerService.subscribeImportedUsage((input, usage) =>
    providerUsageRecorder.importTurns(input, usage),
  )
  const orchestration = new OrchestrationEngine(database, {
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
  const autoPull = startAutoPullMaintenance(git, orchestration, settings)
  settings.onChange(() => {
    runDetached(() => orchestration.settleSessions(), { area: 'chat', operation: 'auto_settle' })
    runDetached(() => orchestration.cleanupWorktrees(), {
      area: 'worktree',
      operation: 'auto_cleanup',
    })
  })
  const identity = readEnvironmentIdentity(database)
  const serverConfig = orchestrationWsServerConfig(identity)
  const stopGraceMs = () => settings.snapshot().values['window.nativeHostStopGraceSeconds'] * 1000
  const system = new SystemService({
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
  const sessionSearch = new OrchestrationSessionSearchQuery(database)
  const devices = new DevicePairing({
    store: new DeviceStore(options.devices?.filePath ?? defaultDeviceFile()),
    required: () => settings.snapshot().values['environments.devicePairing'],
    cookieName: options.devices?.cookieName ?? 'platform_device',
    trustedProxyHosts: () => settings.snapshot().values['environments.trustedProxyHosts'],
    tailnet: new TailnetOwners({
      lookup: options.devices?.tailnet ?? defaultTailnetLookup(),
      enabled: () => settings.snapshot().values['environments.tailnetOwnerDevices'],
    }),
    appUrl: publicAppUrl(options.webOrigin, options.system?.webBase ?? '/'),
  })
  const auth = createAuthConfig(options.auth, devices)
  const stopDeviceSweep = devices.startSweeping()
  settings.onChange(() => {
    runDetached(() => devices.recheckTailnet(), { area: 'pairing', operation: 'recheck_tailnet' })
  })
  const push = new PushService({ database, settings, fetcher: options.push?.fetcher })
  const presence = new ClientPresence()
  const sessionPush = new SessionNoticePush({
    environmentId: identity.id,
    engine: orchestration,
    settings,
    presence,
    push,
    link: ({ notice, worktreeId }) =>
      sessionLink(orchestration, fs, notice.ref.sessionId, worktreeId),
  })
  const machines = new MachineService({
    ...options.machines,
    environmentId: identity.id,
    webOrigin: options.webOrigin ?? auth.allowedOrigins[0] ?? 'http://localhost:3000',
    readMachines: () => settings.snapshot().values['environments.machines'],
  })
  settings.onChange(() => {
    runDetached(() => machines.reconcile(), { area: 'machines', operation: 'reconcile' })
  })
  // Read through the store on every call rather than captured once: a language
  // server that only picked up a settings change on restart would be a knob the
  // page claims is live and is not.
  const lspSettings = () => {
    // One snapshot per call: `snapshot()` re-resolves every layer, so reading
    // two keys through two calls would resolve the whole document twice per
    // `/lsp/match` request.
    const { values } = settings.snapshot()

    return {
      servers: values['lsp.servers'],
      languageServers: values['lsp.languageServers'],
      tyForPython: values['lsp.experimental.tyForPython'],
    }
  }
  // The one knob that cannot be passed as a parameter — see the comment on
  // `setLspDownloadPolicy`.
  setLspDownloadPolicy(() => settings.snapshot().values['lsp.downloadRuntimes'])
  const lspPool =
    options.lsp?.pool ??
    new LspSessionPool(
      () => settings.snapshot().values['lsp.idleTimeoutMs'],
      () => settings.snapshot().values['lsp.semanticTokens.delta'],
      treeWatchSource(fs.changes, fs.paths),
    )
  const orchestrationSockets = createOrchestrationSockets()
  const cleanup = appCleanup(
    orchestrationSockets,
    terminal,
    fs,
    settings,
    lspPool,
    providerService,
    orchestration,
    machines,
    providerPrices,
    providerMaintenance,
    providerResetCredits,
    providerUsage,
    providerTranscriptHistory,
    stopUsageRegistry,
    sessionPush,
    mcpSignIns,
    stopDeviceSweep,
    autoPull,
  )
  const update = new ServerUpdate({
    root: options.update?.root ?? null,
    restart: options.update?.restart ?? noop,
    serverRelease: readReleaseInfoSync(options.web?.serverReleaseFile).release,
    gate: orchestration,
  })

  const app = new Elysia({
    name: 'platform',
    serve: { maxRequestBodySize: requestBodyLimit(fs.info().maxTextFileBytes) },
    // LSP didOpen carries the complete document as JSON; Bun otherwise closes frames above 16 MiB.
    websocket: { maxPayloadLength: requestBodyLimit(fs.info().maxTextFileBytes) },
  })
  applyObservability(app)
  // Every request, WebSocket upgrades included: admission reads the answer synchronously.
  app.onRequest(({ request, server }) =>
    devices.identify(
      captureRequestHeaders(request, (options.system?.peer ?? socketPeer)(request, server)),
    ),
  )

  const configured = app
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
    .onError(({ code, error, set }) => appErrorPayload(code, error, set))
    // Public: the page, its files and the release descriptor load before any
    // origin is known. Mounted before every parent hook: an Elysia plugin
    // mounted after one parent `onBeforeHandle` inherits the parent's later
    // hooks too, which would put the auth guard in front of index.html.
    .use(
      webRoutes(options.web ?? {}, update, terminal, {
        auth,
        settings,
        palettes,
        environmentId: identity.id,
        webBase: options.system?.webBase ?? '/',
      }),
    )
    .use(providerUsageFeedRoutes(providerUsage))
    // Before the browser guard, which refuses the Origin-less requests agents send.
    .use(
      options.mcp
        ? mcpRoutes({
            allowedOrigins: auth.allowedOrigins,
            endpoint: options.mcp.endpoint,
            grants: mcpGrants,
          })
        : new Elysia({ name: 'mcp-routes' }),
    )
    .onBeforeHandle(({ request }) => {
      recordClientInstance(request)
    })
    // Before the pairing guard: an unpaired device must reach these to pair.
    .use(pairingRoutes(devices, auth))
    // Auth runs after the WS upgrade so the browser receives the explicit 1008 refusal.
    .use(
      orchestrationWsRoutes(orchestration, auth, identity, orchestrationSockets, update, presence),
    )
    .onBeforeHandle(authGuard(auth))
    .use(serverUpdateRoutes(update))
    .use(
      machineRoutes(
        machines,
        {
          homeDirectory: options.homeDirectory ?? homedir(),
          systemDirectory: path.join(options.systemRoot ?? '/', 'etc/ssh'),
        },
        options.machines?.tailnetStatusCommand,
        options.machines?.resources,
      ),
    )
    .use(createMachineProxyRoutes({ auth, resolve: (name) => machines.resolve(name) }))
    .use(observabilityRoutes({ logs: options.logs }))
    .use(systemRoutes(system))
    .get(
      '/health',
      () =>
        ({
          ok: true,
          environmentId: identity.id,
          label: hostname(),
          protocolVersion: serverConfig.protocolVersion,
          serverVersion: serverConfig.serverVersion,
          release: options.web?.serverReleaseFile
            ? path.basename(path.dirname(options.web.serverReleaseFile))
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
          ...fs.info(),
        }) satisfies HealthDescriptor,
    )
    .get('/lsp/match', ({ query }) => lspRouteMatch(fs.paths, query, lspSettings()), {
      query: lspMatchQuerySchema,
    })
    .get(
      '/lsp/semantic-tokens',
      ({ query }) => lspRouteSemanticTokens(fs.paths, query, lspSettings(), lspPool),
      { query: lspMatchQuerySchema },
    )
    .ws(
      '/lsp',
      lspRoutes(fs, auth, {
        pool: lspPool,
        resolveServer: options.lsp?.resolveServer,
        settings: lspSettings,
      }),
    )
    .get('/terminal/health', ({ set }) => {
      set.headers['cache-control'] = 'no-store'
      return terminal.probeHost()
    })
    .ws('/terminal', terminal.routes(auth))
    .post('/terminal/restart', ({ body }) => terminal.restart(body), {
      body: terminalRestartInputSchema,
    })
    .post('/terminal/clear', ({ body }) => terminal.clear(body), { body: terminalClearInputSchema })
    .post('/terminal/kill', ({ body }) => terminal.kill(body), { body: terminalKillInputSchema })
    .use(
      providerRoutes(
        providerAdapterRegistry,
        providerUsage,
        {
          read: (query) => providerTranscriptHistory.read(query),
          readSession: (sessionId) => providerUsageHistory.readSession(sessionId),
        },
        providerMaintenance,
        providerResetCredits,
      ),
    )
    .use(sessionControlRoutes(providerService, mcpSignIns))
    .use(
      mcpConfigRoutes(providerAdapterRegistry, mcpSignIns, {
        paths: fs.paths,
        homePath: fs.homePath,
      }),
    )
    .use(agentReviewRoutes(agentReviews))
    .use(orchestrationRoutes(orchestration, checkpointDiff, sessionSearch, checkpointHunks))
    .use(
      attachmentRoutes({
        attachmentsDir: options.orchestration?.attachmentsDir,
        files: fs,
        ownership: createAttachmentOwnership(database),
      }),
    )
    .use(fontRoutes(fonts))
    .use(wallpaperRoutes())
    .use(settingsRoutes(settings))
    .use(pushRoutes(push))
    .use(themeRoutes(palettes))
    .use(bundleRoutes(bundles))
    .use(wallpaperLibraryRoutes(wallpapers))
    .use(
      gitRoutes(git, commitMessages, {
        resolveBaseCommit: (checkoutPath) => orchestration.worktreeBaseCommit(checkoutPath),
        worktreeBaseBranches: () => orchestration.worktreeBaseBranches(),
        refreshMetadata: (checkoutPath) => orchestration.refreshWorktreeMetadata(checkoutPath),
        registerClone: (absolutePath) => orchestration.registerCheckout(absolutePath),
        submoduleMode: async (checkoutPath) =>
          worktreeSubmoduleMode(settings, await orchestration.worktreeProjectId(checkoutPath)),
      }),
    )
    .use(fsRoutes(fs))
    .use(nativePickerRoutes(system))
    .onStart(() => {
      providerUsage.start()
      providerTranscriptHistory.start()
      void providerPrices.refresh()
    })
    .onStop(cleanup)
  // Recovery starts for in-process apps too; terminal opens wait until lease adoption finishes.
  void terminal
    .reattach()
    .catch((error: unknown) =>
      recordProcessWarning('terminal.host.recovery_failed', { area: 'terminal', error }),
    )
  appCleanups.set(configured, cleanup)
  appOrchestration.set(configured, orchestration)
  appUpdates.set(configured, update)
  appMachines.set(configured, machines)
  appSystems.set(configured, system)
  appUsage.set(configured, providerUsage)
  appHistories.set(configured, providerTranscriptHistory)
  return configured
}

export type App = ReturnType<typeof createApp>

export async function closeApp(app: App) {
  await appCleanups.get(app)?.()
}

function providerSettingsReconciler(
  settings: SettingsStore,
  providerAdapterRegistry: ProviderAdapterRegistry,
) {
  let current = settings.providerInstancesForSpawnSync()

  return async () => {
    const next = await settings.providerInstancesForSpawn()
    if (providerInstancesEqual(current, next)) return

    current = next
    await providerAdapterRegistry.reconcile(
      mergeProviderInstanceConfigs(DEFAULT_PROVIDER_INSTANCES, next),
    )
  }
}

function providerInstancesEqual(
  left: ReturnType<SettingsStore['providerInstancesForSpawnSync']>,
  right: ReturnType<SettingsStore['providerInstancesForSpawnSync']>,
) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function appCleanup(
  orchestrationSockets: OrchestrationSockets,
  terminal: TerminalService,
  fs: FileSystemService,
  settings: SettingsStore,
  lspPool: LspSessionPool,
  providerService: ProviderService,
  orchestration: OrchestrationEngine,
  machines: MachineService,
  providerPrices: ProviderPriceCatalog,
  providerMaintenance: ProviderMaintenance,
  providerResetCredits: ProviderResetCredits,
  providerUsage: ProviderUsageStore,
  providerTranscriptHistory: ProviderTranscriptCollection,
  stopUsageRegistry: () => void,
  sessionPush: SessionNoticePush,
  mcpSignIns: McpSignInAttempts,
  stopDeviceSweep: () => void,
  stopAutoPull: () => Promise<void>,
) {
  let closed = false

  return async () => {
    if (closed) return

    closed = true
    const autoPullStopped = stopAutoPull()
    stopDeviceSweep()
    stopUsageRegistry()
    // A signal stop admits no provider start while the runtime shuts down.
    orchestration.holdProviderStarts()
    orchestrationSockets.closeAll()
    sessionPush.close()
    // A sign-in holds a provider CLI or app-server open until its page finishes.
    mcpSignIns.cancelAll()
    // Kills the language servers, before any await: the service manager signals them with the
    // server, and an exit that lands before this is logged as a crash.
    lspPool.disposeAll()
    await machines.close()
    await terminal.dispose()
    // Releases the settings file watchers; without this a test run leaks a
    // native handle per app it builds.
    await providerUsage.close()
    await providerTranscriptHistory.close()
    await autoPullStopped
    settings.close()
    await orchestration.close()
    await providerService.shutdown()
    providerPrices.close()
    providerMaintenance.close()
    providerResetCredits.close()
    await fs.close()
    await flushObservability()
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
  return () => {
    stopSettings()
    controller.abort()
    return scheduler.close()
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
function defaultDeviceFile() {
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
