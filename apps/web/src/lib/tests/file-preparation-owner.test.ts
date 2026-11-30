import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { QueryClient } from '@tanstack/react-query'
import { filesystemPath, tabId } from '@/lib/documents/utils/identity'
import { registerEnvironmentQueryClient } from '@/lib/environments/state/query-clients'
import {
  ensureFileSnapshotQuery,
  fileSnapshotQueryOptions,
} from '@/lib/files/file-snapshot-query-cache'
import { fileSnapshotPathFromQueryKey } from '@/lib/requests/query-keys'
import { createPlatformFileOpenPreparer } from '@/features/editor/state/document/prepared-document'
import { expect, test } from '../../../test/fixtures'
import { createGatedMutationClient } from '../../../test/factories/gated-mutation-client'
import {
  filePreparationOwner,
  gatedStagePreparer,
  preparationEnvironment,
  preparationFile,
  preparationRuntime,
} from '../../../test/factories/file-preparation'
import { MountedEditorRegistry } from '@/features/editor/state/document/mounted-editor-registry'
import { vi } from 'vitest'

test.for(['late-release', 'admission-release'] as const)(
  '$0 observes a rejected shared read while the local queue advances',
  async (mode, { server, onTestFinished }) => {
    await mkdir(join(server.root, 'repo'))
    const path = filesystemPath('repo/missing.ts')
    const next = filesystemPath('repo/next.ts')
    await writeFile(join(server.root, next), 'const next = true\n')
    const transport = createGatedMutationClient(server, '/fs/read')
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, transport.client)
    const clock = preparationRuntime()
    const fixture = filePreparationOwner({ queryClient, runtime: clock.runtime })
    fixture.owner.setRoot(filesystemPath('repo'))
    fixture.owner.connect()
    const interest = fixture.owner.service.prepare({ path, source: 'file-tree' })
    const { queryKey } = fileSnapshotQueryOptions(path)
    const stop = queryClient.getQueryCache().subscribe((event) => {
      if (mode !== 'admission-release' || event.type !== 'updated') return
      if (fileSnapshotPathFromQueryKey(event.query.queryKey) !== path) return
      if (event.query.state.fetchStatus === 'fetching') interest.release()
    })
    onTestFinished(() => {
      stop()
      transport.release()
      fixture.dispose()
    })
    clock.startNext()
    await transport.entered
    const activeFailure = expect(ensureFileSnapshotQuery(queryClient, path)).rejects.toMatchObject({
      status: 404,
    })
    if (mode === 'late-release') interest.release()
    await clock.settled()
    expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('fetching')
    fixture.owner.service.prepare({ path: next, source: 'quick-open' })
    expect(clock.queued()).toBe(1)
    clock.startNext()
    await clock.settled()
    const joined = fixture.owner.service.join(next)?.prepared
    expect(joined).toBeTruthy()
    joined?.release()
    expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('fetching')
    transport.release()
    await activeFailure
    await expect.poll(() => queryClient.getQueryState(queryKey)?.status).toBe('error')
    expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 404 })
    expect(
      transport.requests.filter((request) => new URL(request.url).pathname === '/fs/read'),
    ).toHaveLength(2)
    expect(fixture.owner.service.join(path)).toBeNull()
  },
)

test('independent caller release preserves a held shared query and survivor preparation', async ({
  server,
  onTestFinished,
}) => {
  const path = filesystemPath('repo/shared.ts')
  await mkdir(join(server.root, 'repo'))
  await writeFile(join(server.root, path), 'const shared = true\n')
  const transport = createGatedMutationClient(server, '/fs/read')
  const queryClient = new QueryClient()
  registerEnvironmentQueryClient(queryClient, server.origin, transport.client)
  const clock = preparationRuntime()
  const fixture = filePreparationOwner({ queryClient, runtime: clock.runtime })
  onTestFinished(() => {
    transport.release()
    fixture.dispose()
  })
  fixture.owner.setRoot(filesystemPath('repo'))
  fixture.owner.connect()
  const first = fixture.owner.service.prepare({ path, source: 'file-tree' })
  const second = fixture.owner.service.prepare({ path, source: 'quick-open' })
  clock.startNext()
  await transport.entered
  const sharedRead = ensureFileSnapshotQuery(queryClient, path)
  void sharedRead.catch(() => undefined)
  first.release()
  first.release()
  expect(queryClient.getQueryState(fileSnapshotQueryOptions(path).queryKey)?.fetchStatus).toBe(
    'fetching',
  )
  expect(
    transport.requests.filter((request) => new URL(request.url).pathname === '/fs/read'),
  ).toHaveLength(1)
  transport.release()
  await sharedRead
  await clock.settled()
  const joined = fixture.owner.service.join(path)
  expect(joined?.prepared).toBeTruthy()
  expect(joined?.prepared?.buffer).toBe(
    fixture.documents.getLiveDocument(joined!.documentKey)?.buffer,
  )
  fixture.documents.ensureViewForDocument(tabId('shared'), joined!.documentKey, joined!.prepared)
  second.release()
  expect(fixture.documents.getViewDocument(tabId('shared'))?.preparedDocument).toBe(
    joined?.prepared?.document,
  )
})

test('the existing caller deadline releases its held read without canceling the query', async ({
  server,
  onTestFinished,
}) => {
  const path = filesystemPath('repo/expired.ts')
  const next = filesystemPath('repo/next.ts')
  await mkdir(join(server.root, 'repo'))
  await writeFile(join(server.root, path), 'const expired = true\n')
  await writeFile(join(server.root, next), 'const next = true\n')
  const transport = createGatedMutationClient(server, '/fs/read')
  const queryClient = new QueryClient()
  registerEnvironmentQueryClient(queryClient, server.origin, transport.client)
  const clock = preparationRuntime()
  const fixture = filePreparationOwner({ queryClient, runtime: clock.runtime })
  onTestFinished(() => {
    transport.release()
    fixture.dispose()
  })
  fixture.owner.setRoot(filesystemPath('repo'))
  fixture.owner.connect()
  fixture.owner.service.prepare({ path, source: 'file-tree' })
  clock.startNext()
  await transport.entered
  const sharedRead = ensureFileSnapshotQuery(queryClient, path)
  void sharedRead.catch(() => undefined)
  clock.advance(30_000)
  await clock.settled()
  expect(queryClient.getQueryState(fileSnapshotQueryOptions(path).queryKey)?.fetchStatus).toBe(
    'fetching',
  )
  fixture.owner.service.prepare({ path: next, source: 'quick-open' })
  expect(clock.queued()).toBe(1)
  clock.startNext()
  await clock.settled()
  const nextJoin = fixture.owner.service.join(next)?.prepared
  expect(nextJoin).toBeTruthy()
  nextJoin?.release()
  transport.release()
  await sharedRead
  expect(fixture.owner.service.join(path)).toBeNull()
})

test('preparation identity rotates only after actual producer transitions settle', async ({
  onTestFinished,
}) => {
  const fixture = filePreparationOwner()
  onTestFinished(fixture.dispose)
  const { owner } = fixture
  const observed: object[] = []
  const stop = owner.service.subscribePreparationIdentity(() =>
    observed.push(owner.service.getPreparationIdentity()),
  )
  const initial = owner.service.getPreparationIdentity()
  owner.setRoot(filesystemPath('/repo'))
  const root = owner.service.getPreparationIdentity()
  expect(root).not.toBe(initial)
  owner.setRoot(filesystemPath('/repo/./'))
  expect(owner.service.getPreparationIdentity()).toBe(root)
  owner.connect()
  const connected = owner.service.getPreparationIdentity()
  expect(connected).not.toBe(root)
  owner.connect()
  owner.setEnvironment(createPlatformFileOpenPreparer(preparationEnvironment))
  owner.setRelatedPrefetch(() => undefined)
  expect(owner.service.getPreparationIdentity()).toBe(connected)
  owner.setEnvironment(createPlatformFileOpenPreparer({ ...preparationEnvironment, tabSize: 8 }))
  const configured = owner.service.getPreparationIdentity()
  expect(configured).not.toBe(connected)
  owner.scheduleDisconnect()
  owner.connect()
  await Promise.resolve()
  expect(owner.service.getPreparationIdentity()).toBe(configured)
  owner.scheduleDisconnect()
  await Promise.resolve()
  const disconnected = owner.service.getPreparationIdentity()
  expect(disconnected).not.toBe(configured)
  owner.connect()
  expect(owner.service.getPreparationIdentity()).not.toBe(disconnected)
  expect(observed).toHaveLength(5)
  stop()
})

function joinedPreparationFixture(onTestFinished: (cleanup: () => void) => void) {
  const queryClient = new QueryClient()
  const clock = preparationRuntime()
  const gated = gatedStagePreparer()
  const mountedEditors = new MountedEditorRegistry()
  const fixture = filePreparationOwner({
    mountedEditors,
    preparer: gated.preparer,
    queryClient,
    runtime: clock.runtime,
  })
  const path = filesystemPath('/repo/a.ts')
  queryClient.setQueryData(fileSnapshotQueryOptions(path).queryKey, preparationFile(path))
  fixture.owner.setRoot(filesystemPath('/repo'))
  fixture.owner.connect()
  const drain = async () => {
    while (clock.queued() > 0) clock.startNext()
    await clock.settled()
  }
  onTestFinished(() => {
    gated.settle()
    fixture.dispose()
  })
  return {
    ...fixture,
    clock,
    drain,
    gated,
    mountedEditors,
    path,
    /** Hover until the stage start is scheduled, then join it into a view as activation does. */
    async joinIntoView(id = tabId('a')) {
      const hover = fixture.owner.service.prepare({ path, source: 'tab' })
      clock.startNext()
      await vi.waitFor(() => expect(clock.queued()).toBe(1))
      const joined = fixture.owner.service.join(path)!
      fixture.documents.ensureViewForDocument(id, joined.documentKey, joined.prepared)
      return hover
    },
  }
}

test('a stage a view joined still starts after the service clears before it runs', async ({
  onTestFinished,
}) => {
  const f = joinedPreparationFixture(onTestFinished)
  await f.joinIntoView()

  f.owner.setRoot(null)
  f.gated.settle()
  await f.drain()

  expect(f.gated.start).toHaveBeenCalledOnce()
  expect(f.gated.signal().aborted).toBe(false)
  expect(f.gated.preparedDocument().dispose).not.toHaveBeenCalled()
  f.documents.removeView(tabId('a'))
  expect(f.gated.signal().aborted).toBe(true)
  expect(f.gated.preparedDocument().dispose).toHaveBeenCalledOnce()
})

test('a mounted view keeps its joined preparation through a root clear and hover expiry', async ({
  onTestFinished,
}) => {
  const f = joinedPreparationFixture(onTestFinished)
  await f.joinIntoView()
  f.clock.startNext()
  await vi.waitFor(() => expect(f.gated.start).toHaveBeenCalledOnce())

  f.mountedEditors.register(f.path)
  f.clock.advance(60_000)
  f.owner.setRoot(null)

  expect(f.gated.signal().aborted).toBe(false)
  expect(f.gated.preparedDocument().dispose).not.toHaveBeenCalled()
})

test('the last holder reclaims shared preparation once and later releases are inert', async ({
  onTestFinished,
}) => {
  const f = joinedPreparationFixture(onTestFinished)
  await f.joinIntoView()
  const second = f.owner.service.join(f.path)!
  f.documents.ensureViewForDocument(tabId('b'), second.documentKey, second.prepared)

  f.owner.disposeNow()
  expect(f.gated.preparedDocument().dispose).not.toHaveBeenCalled()
  f.documents.dispose()
  second.prepared?.release()

  expect(f.gated.signal().aborted).toBe(true)
  expect(f.gated.preparedDocument().dispose).toHaveBeenCalledOnce()
})

test('closing an unmounted joined tab returns its preparation to idle expiry', async ({
  onTestFinished,
}) => {
  const f = joinedPreparationFixture(onTestFinished)
  const hover = await f.joinIntoView()
  hover.release()
  f.documents.removeView(tabId('a'))
  f.clock.advance(30_000)

  expect(f.gated.signal().aborted).toBe(true)
  expect(f.gated.preparedDocument().dispose).toHaveBeenCalledOnce()
})

test('quarantine counts a running joined preparation as used work', async ({ onTestFinished }) => {
  const f = joinedPreparationFixture(onTestFinished)
  const sample = f.owner.beginBenchmarkSample({ path: f.path, rootPath: filesystemPath('/repo') })
  await f.joinIntoView()
  f.clock.startNext()
  await vi.waitFor(() => expect(f.gated.start).toHaveBeenCalledOnce())

  sample.quarantine()
  f.gated.settle()
  await f.drain()
  const result = await sample.quiesce()
  sample.release()

  expect(result).toMatchObject({ preparedJoins: 1, wastedIntents: 0 })
})
