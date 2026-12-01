import { createControlledInProcessTransport, createInProcessClient } from '../../../test/client'
import { makeTestServer } from '../../../test/server'
import { createEnvironmentClient } from '@workspace/client-core/transport/client'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename as fsRename, rm, writeFile } from 'node:fs/promises'
import { test, expect } from '../../../test/fixtures'
import { createTuiError } from '@/host/utils/structured-errors'
import { prepareReplacement, applyReplacement } from '@/search/state/replacement'
import { searchQuery } from '@/search/utils/results'
import { createSearchWorkbench } from '@/search/state/workbench'

const query = searchQuery('', {
  query: 'needle',
  include: '*.txt',
  exclude: '',
  regex: false,
  caseSensitive: true,
  wholeWord: true,
})

function diskVersion(content: string | Uint8Array) {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

test('replacement applies in one batch-edit request and rejects stale previews with zero writes', async ({
  server,
  client,
}) => {
  await writeFile(`${server.root}/a.txt`, 'needle needlework\r\nneedle\r\n')
  await writeFile(`${server.root}/b.txt`, 'needle\n')
  const store = createSearchWorkbench(client)
  const signal = new AbortController().signal
  try {
    await store.search(query)
    const matches = store.getSnapshot().matches
    expect(matches.every((match) => match.provenance?.kind === 'disk')).toBe(true)
    const stale = await prepareReplacement({ client, query, matches, replacement: 'pin', signal })
    expect(stale.changedCount).toBe(3)
    expect(stale.skippedCount).toBe(0)
    await writeFile(`${server.root}/b.txt`, 'needle newer\n')
    await expect(applyReplacement(stale)).rejects.toThrow()
    expect(await readFile(`${server.root}/a.txt`, 'utf8')).toBe('needle needlework\r\nneedle\r\n')
    expect(await readFile(`${server.root}/b.txt`, 'utf8')).toBe('needle newer\n')

    // Re-preparing with the stale capture skips changed b.txt while keeping unchanged a.txt eligible.
    const partialStale = await prepareReplacement({
      client,
      query,
      matches,
      replacement: 'pin',
      signal,
    })
    expect(partialStale.changedCount).toBe(2)
    expect(partialStale.skippedCount).toBe(1)

    // A fresh capture proves both files and replaces cleanly.
    await store.search(query)
    const freshMatches = store.getSnapshot().matches
    const fresh = await prepareReplacement({
      client,
      query,
      matches: freshMatches,
      replacement: 'pin',
      signal,
    })
    const result = await applyReplacement(fresh)
    expect(result.status).toBe('applied')
    expect(await readFile(`${server.root}/a.txt`, 'utf8')).toBe('pin needlework\r\npin\r\n')
    expect(await readFile(`${server.root}/b.txt`, 'utf8')).toBe('pin newer\n')
  } finally {
    store.dispose()
  }
})

test('skips appended matches and identical inserted lines at old coordinates while preserving unchanged sibling files', async ({
  server,
  client,
}) => {
  await writeFile(`${server.root}/appended.txt`, 'needle\n')
  await writeFile(`${server.root}/inserted.txt`, 'needle\n')
  await writeFile(`${server.root}/intact.txt`, 'needle\n')
  const store = createSearchWorkbench(client)
  const signal = new AbortController().signal
  try {
    await store.search(query)
    const matches = store.getSnapshot().matches
    expect(matches).toHaveLength(3)

    // Mutate appended.txt (new match appended) and inserted.txt (identical line inserted at line 1).
    await writeFile(`${server.root}/appended.txt`, 'needle\nneedle\n')
    await writeFile(`${server.root}/inserted.txt`, 'needle\nneedle\n')

    const plan = await prepareReplacement({ client, query, matches, replacement: 'pin', signal })
    expect(plan.changedCount).toBe(1)
    expect(plan.skippedCount).toBe(2)
    expect(plan.operations).toHaveLength(1)
    expect(plan.operations[0]).toMatchObject({ path: 'intact.txt' })

    const result = await applyReplacement(plan)
    expect(result.status).toBe('applied')
    expect(await readFile(`${server.root}/appended.txt`, 'utf8')).toBe('needle\nneedle\n')
    expect(await readFile(`${server.root}/inserted.txt`, 'utf8')).toBe('needle\nneedle\n')
    expect(await readFile(`${server.root}/intact.txt`, 'utf8')).toBe('pin\n')
  } finally {
    store.dispose()
  }
})

test('unchanged replacement issues no batch-edit write', async ({ server }) => {
  await writeFile(`${server.root}/a.txt`, 'needle\n')
  const transport = createControlledInProcessTransport(server)
  const client = createEnvironmentClient({
    origin: server.origin,
    headers: () => ({ origin: server.clientOrigin }),
    fetcher: transport.fetcher,
  })
  const store = createSearchWorkbench(client)
  const signal = new AbortController().signal
  try {
    await store.search(query)
    const plan = await prepareReplacement({
      client,
      query,
      matches: store.getSnapshot().matches,
      replacement: 'needle',
      signal,
    })
    expect(plan.changedCount).toBe(0)
    expect(plan.unchangedCount).toBe(1)
    expect(plan.skippedCount).toBe(0)
    expect(plan.operations).toEqual([])
    const result = await applyReplacement(plan)
    expect(result.status).toBe('applied')
    expect(
      transport.requests.filter((request) => new URL(request.url).pathname === '/fs/batch-edit'),
    ).toEqual([])
  } finally {
    store.dispose()
  }
})

test('reports a typed partial outcome when a later rename fails mid-batch', async () => {
  let renameCount = 0
  const customServer = await makeTestServer({
    batchEditDriver: {
      rename: async (from, to) => {
        renameCount += 1
        if (renameCount === 2) {
          throw Object.assign(
            createTuiError('Simulated rename failure', 'Retry the batch replacement.'),
            { code: 'EIO' },
          )
        }
        await fsRename(from, to)
      },
    },
  })
  const client = createInProcessClient(customServer)
  const store = createSearchWorkbench(client)
  const signal = new AbortController().signal
  try {
    await writeFile(`${customServer.root}/a.txt`, 'needle\n')
    await writeFile(`${customServer.root}/b.txt`, 'needle\n')
    await store.search(query)
    const matches = store.getSnapshot().matches.toSorted((l, r) => l.path.localeCompare(r.path))
    const plan = await prepareReplacement({ client, query, matches, replacement: 'pin', signal })
    const result = await applyReplacement(plan)
    expect(result.status).toBe('partial')
    if (result.status !== 'partial') return
    expect(result.applied).toHaveLength(1)
    expect(result.applied[0]?.path).toBe('a.txt')
    expect(result.failed.path).toBe('b.txt')
    expect(result.unattempted).toEqual([])
    expect(await readFile(`${customServer.root}/a.txt`, 'utf8')).toBe('pin\n')
    expect(await readFile(`${customServer.root}/b.txt`, 'utf8')).toBe('needle\n')
  } finally {
    store.dispose()
    await customServer.cleanup()
  }
})

test('replacement in a nested workspace changes only the searched target', async ({
  server,
  client,
}) => {
  await mkdir(`${server.root}/project/project`, { recursive: true })
  await mkdir(`${server.root}/project-other`)
  await writeFile(`${server.root}/project/sample.txt`, 'needle\n')
  await writeFile(`${server.root}/sample.txt`, 'needle outside\n')
  await writeFile(`${server.root}/project-other/sample.txt`, 'needle sibling\n')
  await writeFile(`${server.root}/project/project/sample.txt`, 'nested copy\n')
  const scopedQuery = { ...query, path: 'project' }
  const store = createSearchWorkbench(client)
  const signal = new AbortController().signal
  try {
    await store.search(scopedQuery)
    const matches = store.getSnapshot().matches
    expect(matches.map((match) => match.path)).toEqual(['project/sample.txt'])
    const plan = await prepareReplacement({
      client,
      query: scopedQuery,
      matches,
      replacement: 'pin',
      signal,
    })
    await applyReplacement(plan)
    expect(await readFile(`${server.root}/project/sample.txt`, 'utf8')).toBe('pin\n')
    expect(await readFile(`${server.root}/sample.txt`, 'utf8')).toBe('needle outside\n')
    expect(await readFile(`${server.root}/project-other/sample.txt`, 'utf8')).toBe(
      'needle sibling\n',
    )
    expect(await readFile(`${server.root}/project/project/sample.txt`, 'utf8')).toBe(
      'nested copy\n',
    )
  } finally {
    store.dispose()
  }
})

test('cancellation while awaiting batch-edit response aborts the caller without silent retry', async ({
  server,
}) => {
  await writeFile(`${server.root}/a.txt`, 'needle\n')
  const transport = createControlledInProcessTransport(server)
  const client = createEnvironmentClient({
    origin: server.origin,
    headers: () => ({ origin: server.clientOrigin }),
    fetcher: transport.fetcher,
  })
  const controller = new AbortController()
  const plan = await prepareReplacement({
    client,
    query,
    matches: [
      {
        path: 'a.txt',
        kind: 'content',
        source: 'disk',
        type: 'file',
        line: 1,
        column: 1,
        endColumn: 7,
        provenance: { kind: 'disk', version: diskVersion('needle\n') },
      },
    ],
    replacement: 'pin',
    signal: controller.signal,
  })
  const gate = transport.pauseNextResponse('/fs/batch-edit')
  try {
    const applying = applyReplacement(plan)
    await gate.reached
    controller.abort()
    gate.release()
    const result = await applying
    expect(result.status).toBe('applied')
    expect(await readFile(`${server.root}/a.txt`, 'utf8')).toBe('pin\n')
    expect(
      transport.requests.filter((request) => new URL(request.url).pathname === '/fs/batch-edit'),
    ).toHaveLength(1)
  } finally {
    gate.release()
  }
})

test('prepared replacement retains its owner and inputs and submits only once', async ({
  server,
}) => {
  const other = await makeTestServer()
  const transport = createControlledInProcessTransport(server)
  const client = createEnvironmentClient({
    origin: server.origin,
    headers: () => ({ origin: server.clientOrigin }),
    fetcher: transport.fetcher,
  })
  const capturedQuery = { ...query }
  await writeFile(`${server.root}/a.txt`, 'needle\n')
  await writeFile(`${other.root}/a.txt`, 'needle on other server\n')
  const read = transport.pauseNextResponse('/fs/read')
  try {
    const preparing = prepareReplacement({
      client,
      query: capturedQuery,
      matches: [
        {
          path: 'a.txt',
          kind: 'content',
          source: 'disk',
          type: 'file',
          line: 1,
          column: 1,
          endColumn: 7,
          provenance: { kind: 'disk', version: diskVersion('needle\n') },
        },
      ],
      replacement: 'pin',
      signal: new AbortController().signal,
    })
    await read.reached
    capturedQuery.path = 'another-root'
    capturedQuery.query = 'different'
    read.release()
    const plan = await preparing
    expect(Object.isFrozen(plan.operations)).toBe(true)
    expect(Object.isFrozen(plan.operations[0])).toBe(true)
    const applying = applyReplacement(plan)
    expect(applyReplacement(plan)).toBe(applying)
    await applying
    expect(applyReplacement(plan)).toBe(applying)
    expect(await readFile(`${server.root}/a.txt`, 'utf8')).toBe('pin\n')
    expect(await readFile(`${other.root}/a.txt`, 'utf8')).toBe('needle on other server\n')
    expect(
      transport.requests.filter((request) => new URL(request.url).pathname === '/fs/batch-edit'),
    ).toHaveLength(1)
  } finally {
    read.release()
    await other.cleanup()
  }
})

test('skips deleted, newly binary, and lone-CR sibling files during preview while replacing intact siblings', async ({
  server,
  client,
}) => {
  await writeFile(`${server.root}/deleted.txt`, 'needle\n')
  await writeFile(`${server.root}/binary.txt`, 'needle\n')
  await writeFile(`${server.root}/intact.txt`, 'needle\n')
  await writeFile(`${server.root}/lone-cr.txt`, 'prefix\rneedle')
  const store = createSearchWorkbench(client)
  await store.search(query)
  const captured = store.getSnapshot().matches
  expect(captured.map((item) => item.path).toSorted()).toEqual([
    'binary.txt',
    'deleted.txt',
    'intact.txt',
  ])

  const binaryBytes = Buffer.from([0x00, 0x01, 0x02, 0x00, ...Buffer.from('needle')])
  await rm(`${server.root}/deleted.txt`)
  await writeFile(`${server.root}/binary.txt`, binaryBytes)

  const plan = await prepareReplacement({
    client,
    query,
    matches: captured.concat([
      {
        path: 'lone-cr.txt',
        kind: 'content',
        source: 'disk',
        type: 'file',
        line: 1,
        column: 8,
        endColumn: 14,
        provenance: { kind: 'disk', version: diskVersion('prefix\rneedle') },
      },
    ]),
    replacement: 'pin',
    signal: new AbortController().signal,
  })
  expect(plan).toMatchObject({ changedCount: 1, count: 1, skippedCount: 3, unchangedCount: 0 })

  const result = await applyReplacement(plan)
  expect(result.status).toBe('applied')
  expect(await readFile(`${server.root}/intact.txt`, 'utf8')).toBe('pin\n')
  expect(await readFile(`${server.root}/binary.txt`)).toEqual(binaryBytes)
  expect(await readFile(`${server.root}/lone-cr.txt`, 'utf8')).toBe('prefix\rneedle')
})
