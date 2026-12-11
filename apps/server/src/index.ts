import { unique } from '@workspace/utils/collections'
import { errorMessage } from '@workspace/contracts'
import { homedir } from 'node:os'
import path from 'node:path'
import { createApp, startServer, type ServerHandle } from './app'
import { DEFAULT_ALLOWED_ORIGINS } from './auth'
import { platformHomePath } from './home'
import {
  operatorErrorSummary,
  flushObservability,
  initializeObservability,
  recordProcessError,
  recordProcessInfo,
  recordProcessWarning,
  runDetached,
  serverErrors,
} from './observability'
import { defaultSecretsFilePath, defaultSettingsFilePath } from './settings/paths'
import { settingsPolicyFromEnv } from './settings/policy'
import type { RestartRecord } from './update/service'
import { readStagedRelease } from './update/staged-release'
import { readReleaseInfoSync, readReleaseWebBase, releaseFileFor } from './web/release'
import {
  activatedSocket,
  privateSocket,
  removePrivateSocket,
  restrictPrivateSocket,
  startRelay,
  type PrivateSocket,
  type Relay,
} from './system/activation'
import { ensureIdentityKey } from './system/identity-key'
import { serviceFromArgv, stateHomeConflictExitCode } from './system/service-descriptor'
import { acquireStateHomeLock } from './system/state-home-lock'
import { nonEmpty } from '@workspace/utils/strings'

type StopReason = NodeJS.Signals | { reason: 'restart'; record: RestartRecord }

const port = Number(Bun.env.PORT ?? 3001)
const hostname = Bun.env.FS_HOST ?? Bun.env.HOST ?? '127.0.0.1'
const homeDirectory = homedir()
const systemRoot = Bun.env.FS_SYSTEM_ROOT ?? path.parse(homeDirectory).root
const configuredWorkspaceRoot = Bun.env.FS_WORKSPACE_ROOT
const workspaceRoot = configuredWorkspaceRoot ?? systemRoot
const watch = Bun.env.FS_WATCH !== 'false'
const webRoot = Bun.env.WEB_ROOT
// Deleted so a PTY or agent this server starts cannot read production's `pending`. Bun.spawn
// without an `env` still passes the original environ; user-facing spawns pass `env`.
const productionRoot = nonEmpty(Bun.env.PLATFORM_PRODUCTION_ROOT)
delete process.env.PLATFORM_PRODUCTION_ROOT
const serverReleaseFile = releaseFileFor(import.meta.dirname)
const serverRelease = readReleaseInfoSync(serverReleaseFile).release
const configuredOrigins = allowedOriginsFromEnv(Bun.env.SERVER_ALLOWED_ORIGINS)
// The server serves the page itself, so its own loopback address is a web origin.
const origins: readonly string[] = configuredOrigins ?? DEFAULT_ALLOWED_ORIGINS
const allowedOrigins = unique(origins.concat(loopbackOrigins(hostname, port)))
const maxTextFileBytes = numberFromEnv(Bun.env.FS_DEV_MAX_TEXT_FILE_BYTES)
const treeConcurrency = numberFromEnv(Bun.env.FS_TREE_CONCURRENCY)
let serverShutdown: Promise<void> | null = null
let listenerShutdown: Promise<void> | null = null
let cachedStopGraceMs = 0
// Module scope: a SIGTERM during a Restart must not start a second exit path.
let stopping = false

assertLoopbackHost(hostname)
initializeObservability(Bun.env, readReleaseInfoSync(webRoot ? releaseFileFor(webRoot) : undefined))
installCrashHandlers()
// Before the database opens: a second server on this state home stops here, whatever its port.
const stateHome = platformHomePath()
const stateHomeLock = await holdStateHome()
ensureIdentityKey(stateHome)
const activated = activatedSocket()
const service = serviceFromArgv(process.argv)
const address = publicAddress(hostname, port)
let relay: Relay | null = null
let upstreamSocket: PrivateSocket | null = null
let activeServer: ServerHandle | null = null

// Install signal handlers before boot awaits readiness so SIGTERM/SIGINT during recovery
// runs graceful shutdown and cleans up listeners, private socket dirs, and locks.
installShutdownHandlers()
installUpdateHandler()

export const server = await bootServer()
export const app = server.app

export type App = typeof app

async function bootServer(): Promise<ServerHandle> {
  try {
    const handle = createApp({
      // Cookies ignore ports: two servers on one host would otherwise sign each other's devices out.
      devices: { cookieName: `platform_device_${port}` },
      auth: { allowedOrigins },
      homeDirectory,
      maxTextFileBytes,
      orchestration: { providerRuntime: true },
      settings: {
        policy: settingsPolicyFromEnv(Bun.env),
        secretsFilePath: defaultSecretsFilePath(),
        userFilePath: defaultSettingsFilePath(),
        watch: Bun.env.FS_WATCH !== 'false',
      },
      systemRoot,
      themes: {
        seedWallpapers: true,
        // An agent:browser run's home is thrown away with the run; importing the machine's art there is waste.
        importOmarchyWallpapers: Bun.env.PLATFORM_AGENT_HARNESS !== '1',
      },
      treeConcurrency,
      watch,
      update: {
        root: productionRoot,
        // After the POST answer flushes; dispose runs before the listener stops.
        restart: (record) => setImmediate(() => stop({ reason: 'restart', record })),
      },
      mcp: { endpoint: `http://${hostname === '::1' ? '[::1]' : hostname}:${port}/mcp` },
      system: {
        address,
        webBase: readReleaseWebBase(webRoot ? releaseFileFor(webRoot) : undefined),
        service,
        stateHome,
        // Behind the relay every request arrives on the private socket; the relay admits loopback only.
        peer: activated ? () => '127.0.0.1' : undefined,
      },
      web: {
        root: webRoot,
        serverReleaseFile,
        bootstrapDevelopment: Bun.env.NODE_ENV !== 'production',
      },
      webOrigin: configuredOrigins?.[0] ?? loopbackOrigins(hostname, port)[0],
      workspaceRoot: configuredWorkspaceRoot,
    })
    activeServer = handle
    cachedStopGraceMs = readStopGraceMs(handle)
    if (stopping) {
      await shutdownServer()
      return handle
    }
    await startServer(
      handle,
      () => listen(handle),
      () => stopListener(handle),
    )
    if (!stopping) recordStart(handle)
    return handle
  } catch (error) {
    // A signal received during startup owns the shutdown and exit code.
    if (stopping) {
      await shutdownServer().catch(() => {})
      return await new Promise<never>(() => {})
    }
    recordProcessError('server.start_failed', { error: operatorErrorSummary(error), port })
    stateHomeLock.release()
    await flushObservability()
    process.exit(1)
  }
}

async function listen(handle: ServerHandle) {
  if (!activated) {
    handle.app.listen({ hostname, port })
    return
  }
  // The app listens on its private socket before the relay accepts the queued first connection.
  upstreamSocket = privateSocket()
  handle.app.listen({ unix: upstreamSocket.socketPath })
  restrictPrivateSocket(upstreamSocket)
  const startedRelay = await startRelay(activated, { hostname, port }, upstreamSocket)
  if (stopping) {
    await startedRelay.close(readStopGraceMs(handle)).catch(() => {})
    return
  }
  relay = startedRelay
}

function stopListener(handle: ServerHandle | null, graceMs = readStopGraceMs(handle)) {
  if (listenerShutdown) return listenerShutdown
  listenerShutdown = (async () => {
    const activeRelay = relay
    relay = null
    await activeRelay?.close(graceMs).catch(() => {})
    if (handle?.app.server) await handle.app.stop(true).catch(() => {})
    const activeUpstream = upstreamSocket
    upstreamSocket = null
    if (activeUpstream) removePrivateSocket(activeUpstream)
  })()
  return listenerShutdown
}

function readStopGraceMs(handle: ServerHandle | null): number {
  if (!handle) return cachedStopGraceMs
  try {
    cachedStopGraceMs = handle.services.system.stopGraceMs()
    return cachedStopGraceMs
  } catch {
    return cachedStopGraceMs
  }
}

function recordStart(handle: ServerHandle) {
  recordProcessInfo('server.start', {
    activation: activated?.manager ?? null,
    environmentId: handle.services.system.identity().environmentId,
    homeDirectory,
    hostname,
    pendingRelease: readStagedRelease(productionRoot, serverRelease).staged?.release ?? null,
    port,
    productionRoot,
    service: service.kind,
    stateRoot: stateHome,
    systemRoot,
    webRoot: webRoot ?? null,
    workspaceRoot,
  })
}

async function holdStateHome() {
  try {
    return acquireStateHomeLock(stateHome)
  } catch (error) {
    recordProcessError('server.state_home_locked', { error: operatorErrorSummary(error), port })
    await flushObservability()
    process.exit(stateHomeConflictExitCode(process.argv))
  }
}

function publicAddress(host: string, listenPort: number) {
  let name = host
  if (host === '::1') name = '[::1]'
  else if (host === 'localhost') name = '127.0.0.1'
  return `http://${name}:${listenPort}`
}

// Installing a rejection handler replaces Bun's automatic exit, so cleanup must end in exit 1.
function installCrashHandlers() {
  let crashing = false

  process.on('unhandledRejection', (reason) => {
    if (crashing) return

    crashing = true
    recordProcessError('server.unhandled_rejection', { error: operatorErrorSummary(reason) })
    void crash()
  })
}

async function crash() {
  try {
    await shutdownServer()
  } catch (error) {
    recordProcessWarning('server.stop_failed', {
      error: errorMessage(error),
      reason: 'unhandledRejection',
    })
  }
  await flushObservability()
  process.exit(1)
}

function shutdownServer() {
  if (serverShutdown) return serverShutdown
  const handle = activeServer
  // Read before dispose: the settings store closes with the server.
  const graceMs = readStopGraceMs(handle)
  serverShutdown = (async () => {
    try {
      if (handle) await handle.dispose()
    } finally {
      await stopListener(handle, graceMs)
      stateHomeLock.release()
      await flushObservability()
    }
  })()
  return serverShutdown
}

function installShutdownHandlers() {
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

// Unconditional, so an answered /release proves SIGUSR2 no longer terminates this server.
function installUpdateHandler() {
  process.on('SIGUSR2', () => {
    const update = activeServer?.services.update
    if (!update) return
    runDetached(async () => update.reread('signal'), {
      area: 'update',
      operation: 'reread',
    })
  })
}

function stop(reason: StopReason) {
  if (stopping) return

  stopping = true
  void stopServer(reason)
}

// A signal stop has systemd's stop timeout behind it; a Restart has nothing, so it sets its own.
const RESTART_DEADLINE_MS = 20_000

async function stopServer(reason: StopReason) {
  recordProcessInfo('server.stop', stopEvent(reason))
  if (typeof reason !== 'string') armRestartDeadline()

  try {
    await shutdownServer()
  } catch (error) {
    recordProcessWarning('server.stop_failed', {
      error: errorMessage(error),
      reason: typeof reason === 'string' ? reason : reason.reason,
    })
    await flushObservability()
    process.exit(1)
  }

  process.exit(exitCode(reason))
}

function armRestartDeadline() {
  const timer = setTimeout(() => {
    recordProcessWarning('server.stop_deadline', { deadlineMs: RESTART_DEADLINE_MS })
    void flushObservability().finally(() => process.exit(RESTART_EXIT_CODE))
  }, RESTART_DEADLINE_MS)
  timer.unref()
}

function stopEvent(reason: StopReason) {
  if (typeof reason === 'string') {
    return {
      reason,
      trigger: 'signal',
      release: { from: serverRelease },
      pendingRelease: activeServer?.services.update.state().pending?.release ?? null,
    }
  }

  const { record } = reason
  return {
    reason: 'restart',
    trigger: record.trigger,
    release: { from: record.from, to: record.to },
    stagedAt: record.stagedAt,
    stagedForMs: Date.now() - Date.parse(record.stagedAt),
    interrupted: record.interrupted,
    interruptedCount: record.interrupted.length,
    clientInstance: record.clientInstance,
  }
}

function allowedOriginsFromEnv(value: string | undefined) {
  if (!value) return undefined

  const origins = value
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
  return origins.length > 0 ? origins : undefined
}

function loopbackOrigins(host: string, port: number) {
  const hosts = host === '::1' ? ['[::1]'] : ['localhost', '127.0.0.1']
  return hosts.map((name) => `http://${name}:${port}`)
}

function numberFromEnv(value: string | undefined) {
  if (!value) return undefined

  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function assertLoopbackHost(host: string) {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return

  throw serverErrors.LOOPBACK_HOST_REQUIRED({ internal: { host, port } })
}

// 75 (EX_TEMPFAIL) is the unit's RestartForceExitStatus: systemd starts the staged release.
const RESTART_EXIT_CODE = 75

function exitCode(reason: StopReason) {
  if (reason === 'SIGINT') return 130
  if (reason === 'SIGTERM') return 143
  if (typeof reason === 'object') return RESTART_EXIT_CODE

  return 0
}
