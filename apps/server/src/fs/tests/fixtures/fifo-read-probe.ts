import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { createMetadataDatabase } from '../../../db/client'
import { testSettingsOptions } from '../../../settings/testing'
import { closeTestApps, createTestApp } from '../../../../test/server'
import { FsError } from '../../errors'
import { createWorkspacePaths } from '../../path'
import { workspaceGitIgnoreMatcher } from '../../search/gitignore'
import { FileSystemService } from '../../service'

type CapturedError = {
  readonly code: string
  readonly statusCode: number
}

const TRUSTED_ORIGIN = 'http://localhost:5173'
const [mode, workspaceRoot, settingsDir] = process.argv.slice(2)

if (!mode || !workspaceRoot || !settingsDir) {
  process.stderr.write(
    'Usage: fifo-read-probe <sessions|gitignore> <workspaceRoot> <settingsDir>\n',
  )
  process.exit(2)
}

if (mode === 'sessions') {
  const result = await runSessionsProbe(workspaceRoot, settingsDir)
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`)
  process.exit(0)
}

if (mode === 'gitignore') {
  const matcher = await workspaceGitIgnoreMatcher(createWorkspacePaths(workspaceRoot), {
    globalExcludes: false,
  })
  process.stdout.write('READY\n')
  const ignored = matcher.ignores('note.txt', false)
  process.stdout.write(`RESULT ${JSON.stringify({ ignored })}\n`)
  process.exit(0)
}

process.stderr.write(`Unknown probe mode: ${mode}\n`)
process.exit(2)

async function runSessionsProbe(root: string, directory: string) {
  const signal = () => new AbortController().signal
  const service = new FileSystemService({
    metadataDatabasePath: ':memory:',
    watch: false,
    workspaceRoot: root,
  })
  service.readSessionLimits = () => ({ maxSessions: 1, maxRangeBytes: 64, idleMs: 60_000 })

  const database = createMetadataDatabase({ databasePath: ':memory:' })
  const app = createTestApp({
    auth: { allowedOrigins: [TRUSTED_ORIGIN] },
    metadataDatabase: database,
    orchestration: { database: database.db },
    settings: testSettingsOptions(directory),
    // State lives in the parent-owned directory so a killed probe leaves nothing behind.
    system: { stateHome: ownedDirectory(directory, 'state') },
    devices: { filePath: path.join(ownedDirectory(directory, 'devices'), 'devices.json') },
    watch: false,
    workspaceRoot: root,
  })

  try {
    process.stdout.write('READY\n')
    const fifoSessionError = await captureFsError(() => service.readSessions.open('pipe', signal()))
    const symlinkSessionError = await captureFsError(() =>
      service.readSessions.open('pipe-link', signal()),
    )
    const socketSessionError = await captureFsError(() =>
      service.readSessions.open('sock', signal()),
    )
    const opened = await service.readSessions.open('regular.txt', signal())
    await service.readSessions.dispose(opened.id)

    const readError = await captureFsError(() => service.read('pipe'))
    const headError = await captureFsError(() => service.head('pipe', 64))
    const blobError = await captureFsError(() => service.blob('pipe'))

    const httpSession = await requestJson(app, '/fs/read-session?path=pipe', {})
    const httpRead = await requestJson(app, '/fs/read?path=pipe')
    const httpHead = await requestJson(app, '/fs/head?path=pipe&maxBytes=64')

    await service.close()
    return {
      blobError,
      closed: true,
      fifoSessionError,
      headError,
      httpHead,
      httpRead,
      httpSession,
      readError,
      regularByteLength: opened.byteLength,
      socketSessionError,
      symlinkSessionError,
    }
  } finally {
    await service.close()
    await closeTestApps()
    database.close()
  }
}

async function captureFsError(work: () => Promise<unknown>): Promise<CapturedError | null> {
  try {
    await work()
    return null
  } catch (error) {
    if (error instanceof FsError) {
      return { code: error.code, statusCode: error.statusCode }
    }
    throw error
  }
}

async function requestJson(app: ReturnType<typeof createTestApp>, pathname: string, body?: object) {
  const response = await app.handle(
    new Request(`http://local${pathname}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { origin: TRUSTED_ORIGIN, 'content-type': 'application/json' },
      method: body === undefined ? 'GET' : 'POST',
    }),
  )
  return {
    body: (await response.json()) as unknown,
    status: response.status,
  }
}

function ownedDirectory(parent: string, name: string) {
  const directory = path.join(parent, name)
  mkdirSync(directory, { recursive: true })
  return directory
}
