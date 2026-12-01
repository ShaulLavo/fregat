import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import * as v from 'valibot'
import { orchestrationCommandSchema, type WorktreeId } from '@workspace/contracts'
import { createMetadataDatabase } from '../../src/db/client'
import { createWorkspacePaths } from '../../src/fs/path'
import { GitService } from '../../src/git/service'
import {
  OrchestrationEngine,
  type OrchestrationEngineOptions,
} from '../../src/orchestration/engine'
import type { OrchestrationDatabase } from '../../src/orchestration/event-store'
import { ProviderService } from '../../src/provider/provider-service'
import { ProviderSessionDirectory } from '../../src/provider/provider-session-directory'
import { MockProviderAdapter } from '../../src/provider/adapters/mock'
import { ProviderAdapterRegistry } from '../../src/provider/provider-adapter-registry'

export const FIXTURE_SESSION_ID = '974a8f3c-3bc1-44d1-bc82-da59e3dc6cde'
export const FIXTURE_MODEL = { providerInstanceId: 'codex', model: 'mock-model' }

type TestProviderRuntime = {
  checkpointGit?: GitService
} & ({ adapterRegistry: ProviderAdapterRegistry } | { providerService: ProviderService })

export function testProviderRuntime(database: OrchestrationDatabase, runtime: TestProviderRuntime) {
  let service: ProviderService
  if ('providerService' in runtime) {
    service = runtime.providerService
  } else {
    service = new ProviderService({
      adapterRegistry: runtime.adapterRegistry,
      sessionDirectory: new ProviderSessionDirectory(database),
    })
    service.start()
  }
  return {
    runtime: { checkpointGit: runtime.checkpointGit },
    service,
  }
}

export async function createOrchestrationFixture(
  options: {
    repositoryCacheTtlMs?: number
    engineOptions?: OrchestrationEngineOptions
    runtime?: TestProviderRuntime
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-domain-'))
  const checkout = path.join(root, 'checkout')
  await mkdir(checkout)
  const handle = createMetadataDatabase({ databasePath: path.join(root, 'metadata.sqlite') })
  const database = handle.db
  const sqlite = database.$client
  const paths = createWorkspacePaths(root)
  const git = new GitService(paths, {
    repositoryCacheTtlMs: options.repositoryCacheTtlMs,
  })
  const registration = { paths, git }
  let nextCommand = 0
  const createEngine = (runtime?: TestProviderRuntime | false) =>
    new OrchestrationEngine(database, {
      ...options.engineOptions,
      registration,
      attachmentsDir: path.join(root, 'attachments'),
      ...(runtime ? { provider: testProviderRuntime(database, runtime) } : {}),
    })
  let engine = createEngine(options.runtime)
  await engine.ready
  const command = (input: unknown) => engine.dispatch(v.parse(orchestrationCommandSchema, input))
  return {
    root,
    checkout,
    sqlite,
    database,
    registration,
    get engine() {
      return engine
    },
    command,
    register: (workspaceRoot = checkout, commandId = `register-${++nextCommand}`) =>
      engine.dispatchClientCommand({
        type: 'project.create',
        commandId,
        workspaceRoot,
        title: 'Fixture',
        defaultModelSelection: FIXTURE_MODEL,
      }),
    createSession: (worktreeId: WorktreeId, sessionId = FIXTURE_SESSION_ID) =>
      command({
        type: 'session.create',
        commandId: `create-${++nextCommand}`,
        sessionId,
        worktreeTarget: { kind: 'current', worktreeId },
        title: 'Fixture session',
        modelSelection: FIXTURE_MODEL,
      }),
    startTurn: (sessionId: string = FIXTURE_SESSION_ID, turnId = 'turn-1') =>
      command({
        type: 'session.turn.start',
        commandId: `turn-${++nextCommand}`,
        sessionId,
        turnId,
        message: { messageId: `message-${turnId}`, role: 'user', text: 'Hello', attachments: [] },
      }),
    restart: async (runtime: TestProviderRuntime | false | undefined = options.runtime) => {
      await engine.close()
      engine = createEngine(runtime)
      return engine
    },
    close: async () => {
      await engine.close()
      handle.close()
      await rm(root, { force: true, recursive: true })
    },
  }
}

export function mockRuntime(adapter = new MockProviderAdapter()) {
  return {
    adapterRegistry: new ProviderAdapterRegistry({
      services: { cwd: process.cwd() },
      adapters: [adapter],
    }),
  }
}

export async function sessionFrom(
  fixture: Awaited<ReturnType<typeof createOrchestrationFixture>>,
  sessionId: string = FIXTURE_SESSION_ID,
) {
  const session = (await fixture.engine.readModelSnapshot()).sessions.get(sessionId)
  if (!session) throw new TypeError(`Missing fixture session: ${sessionId}`)
  return session
}
