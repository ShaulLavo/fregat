import { readFilePreview } from '@workspace/client-core/files/read'
import { readFile, writeFile } from 'node:fs/promises'
import { createEnvironmentClient } from '@workspace/client-core/transport/client'
import { commitWorkspaceEdits } from '@workspace/client-core/files/write'
import { createViewerDocument } from '@/viewer/state/document'
import { test, expect } from '../../../test/workspace-edit-fixtures'
import { createTestSettingsSession } from '../../../test/factories/session'
import { loseNextBatchEditResponse } from '../../../test/factories/workspace-edit'

test('a failed external edit retains its durable draft and retries cleanly', async ({
  server,
  editFaults,
}) => {
  await writeFile(`${server.root}/sample.ts`, 'original')
  const session = createTestSettingsSession(server)
  await session.refresh()
  const document = createViewerDocument({
    session,
    rootPath: '',
    path: 'sample.ts',
    editText: async () => 'edited',
  })
  try {
    await document.open()
    editFaults.failNextWrite('sample.ts')
    await document.edit()
    expect(await readFile(`${server.root}/sample.ts`, 'utf8')).toBe('original')
    expect(document.getSnapshot()).toMatchObject({
      draft: { text: 'edited' },
      error: expect.stringContaining('Draft kept'),
    })
    const ready = session.getSnapshot()
    if (ready.kind !== 'ready') return expect.unreachable('Expected connected storage')
    expect(ready.storage.keys('viewer:draft:')).toHaveLength(1)
    await document.edit()
    expect(await readFile(`${server.root}/sample.ts`, 'utf8')).toBe('edited')
    expect(document.getSnapshot()).toMatchObject({ draft: null, error: null })
  } finally {
    document.dispose()
    session.dispose()
  }
})

test('a lost batch-edit response fails once without silent retry', async ({ server }) => {
  await writeFile(`${server.root}/sample.ts`, 'original')
  const fetcher = loseNextBatchEditResponse(server)
  const client = createEnvironmentClient({
    origin: server.origin,
    headers: () => ({ origin: server.clientOrigin }),
    fetcher,
  })
  const read = await readFilePreview({
    client,
    path: 'sample.ts',
    signal: new AbortController().signal,
  })
  await expect(
    commitWorkspaceEdits({
      client,
      rootPath: '',
      operations: [
        {
          kind: 'write',
          index: 0,
          path: 'sample.ts',
          text: 'edited',
          expected: { kind: 'snapshot', mtimeMs: read.mtimeMs, version: read.version },
        },
      ],
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow()
  expect(fetcher.requestCount()).toBe(1)
})

test('a later atomic rename failure returns an accurate typed partial result', async ({
  server,
  client,
  editFaults,
}) => {
  await writeFile(`${server.root}/first.ts`, 'first-before')
  await writeFile(`${server.root}/second.ts`, 'second-before')
  await writeFile(`${server.root}/third.ts`, 'third-before')
  const signal = new AbortController().signal
  const [first, second, third] = await Promise.all([
    readFilePreview({ client, path: 'first.ts', signal }),
    readFilePreview({ client, path: 'second.ts', signal }),
    readFilePreview({ client, path: 'third.ts', signal }),
  ])
  editFaults.failNextWrite('second.ts')

  const result = await commitWorkspaceEdits({
    client,
    rootPath: '',
    operations: [
      {
        kind: 'write',
        index: 0,
        path: 'first.ts',
        text: 'first-after',
        expected: { kind: 'snapshot', mtimeMs: first.mtimeMs, version: first.version },
      },
      {
        kind: 'write',
        index: 1,
        path: 'second.ts',
        text: 'second-after',
        expected: { kind: 'snapshot', mtimeMs: second.mtimeMs, version: second.version },
      },
      {
        kind: 'write',
        index: 2,
        path: 'third.ts',
        text: 'third-after',
        expected: { kind: 'snapshot', mtimeMs: third.mtimeMs, version: third.version },
      },
    ],
    signal,
  })

  expect(result.status).toBe('partial')
  if (result.status !== 'partial') return
  expect(result.applied.map((item) => item.path)).toEqual(['first.ts'])
  expect(result.failed).toMatchObject({ index: 1, kind: 'write', path: 'second.ts' })
  expect(result.unattempted).toEqual([2])
  expect(await readFile(`${server.root}/first.ts`, 'utf8')).toBe('first-after')
  expect(await readFile(`${server.root}/second.ts`, 'utf8')).toBe('second-before')
  expect(await readFile(`${server.root}/third.ts`, 'utf8')).toBe('third-before')
})
