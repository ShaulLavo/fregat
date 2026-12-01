/**
 * Shared harness for tests that drive the real in-process server.
 *
 * Every app built here owns an in-memory database, so a test run never opens,
 * writes, or WAL-locks the developer's real `~/.platform/fs-metadata.sqlite`.
 * `createMetadataDatabase` refuses the default path from a test process, so a
 * call site that forgets to inject fails loudly instead of leaking.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApp, type App, type AppOptions, type ServerHandle } from '../src/app'
import { createMetadataDatabase, type MetadataDatabaseHandle } from '../src/db/client'
import { testLoopbackPeer } from '../src/testing/request'

const openServers: ServerHandle[] = []
const openDatabases: MetadataDatabaseHandle[] = []
const openJournalRoots: string[] = []

export function createTestDatabase(): MetadataDatabaseHandle {
  const database = createMetadataDatabase({ databasePath: ':memory:' })
  openDatabases.push(database)

  return database
}

/**
 * Builds the real server handle over a fresh in-memory database. An explicit
 * `orchestration.database` or `metadataDatabase` in `options` still wins — some
 * suites drive the orchestration store directly and hand in their own handle.
 */
export function createTestServer(options: AppOptions = {}): ServerHandle {
  const database = createTestDatabase()
  const server = createApp({
    ...options,
    metadataDatabase: options.metadataDatabase ?? database,
    // Persistent service state stays outside the workspace being inspected by Git and files.
    system: {
      ...options.system,
      peer: options.system?.peer ?? testLoopbackPeer,
      stateHome: options.system?.stateHome ?? createTestJournalRoot(),
    },
    orchestration: { database: database.db, pullRequestLookup: null, ...options.orchestration },
    // Never the real state home: a pairing test writes the device file.
    devices: { filePath: path.join(createTestJournalRoot(), 'devices.json'), ...options.devices },
  })
  openServers.push(server)

  return server
}

/** Builds a test server and returns its HTTP app handle; tracked for `closeTestApps`. */
export function createTestApp(options: AppOptions = {}): App {
  return createTestServer(options).app
}

/** Closes every app and database this module handed out. Call from `afterEach`. */
export async function closeTestApps(): Promise<void> {
  await Promise.all(openServers.splice(0).map((server) => server.dispose()))
  for (const database of openDatabases.splice(0)) {
    database.close()
  }
  for (const root of openJournalRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true })
  }
}

function createTestJournalRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'platform-workspace-edit-'))
  openJournalRoots.push(root)
  return root
}
