import '../../../test/server'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { createEditorBufferSession } from '@singapore-editor/core'
import { describe, vi } from 'vitest'

import {
  createEditorActivation,
  createEditorApplyActions,
} from '@/features/editor/state/apply-actions'
import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { createEditorUiStore } from '@/features/editor/state/ui-state'
import { createSearchBufferStore } from '@/features/search/state/buffer-state'
import { applyWorkspaceEvents } from '@/features/workspace/hooks/use-events'
import { readWorkspaceCache } from '@/features/workspace/state/cache'
import { createWideEventScope } from '@/lib/client-logging/wide-event-scope'
import { activeEditorTab } from '@/lib/documents/utils/groups'
import {
  fileDocument,
  fileDocumentKey,
  filesystemPath,
  tabId,
} from '@/lib/documents/utils/identity'
import { documentTab } from '@/lib/documents/utils/tabs'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { pruneFileSnapshotQueryCache } from '@/lib/environments/state/file-snapshot-cache-policy'
import { registerEnvironmentQueryClient } from '@/lib/environments/state/query-clients'
import {
  createFileOpenIntentServiceOwner,
  type FileOpenIntent,
  type FileOpenIntentServiceOwner,
} from '@/lib/file-open-intent/state/service'
import { statPath } from '@/lib/files/file-server'
import { materializeFileSnapshotText, type FileSnapshot } from '@/lib/files/file-snapshot'
import { treeModel } from '@/lib/files/tree-model'
import {
  activeFileSnapshotFenceCount,
  ensureFileSnapshotQuery,
  FILE_SNAPSHOT_STALE_MS,
  fileSnapshotQueryOptions,
  freshCachedFileSnapshot,
  moveFileSnapshotQueryData,
  setFileSnapshotQueryData,
} from '@/lib/files/file-snapshot-query-cache'
import { SPECULATIVE_PREFETCH_LIMIT } from '@/lib/intent-prefetch/state/scheduler'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import { createEditorWorkspaceStore } from '@/lib/workbench-layout/workspace-store'
import { createObservedInProcessClient } from '../../../test/client'
import { createAddressTestRuntime } from '../../../test/factories/address-runtime'
import { createGatedMutationClient } from '../../../test/factories/gated-mutation-client'
import { testScopedStorage } from '../../../test/factories/scoped-storage'
import { expect, test as it } from '../../../test/fixtures'

describe('file open intent service', () => {
  it('ignores PDF, oversized, out-of-root, active, mounted, live, and disabled intents', async ({
    server,
    client,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    await writeFile(join(server.root, 'repo/a.ts'), 'export const a = 1\n')
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    let enabled = true
    let activePath: FilesystemPath | null = null
    let mountedPath: FilesystemPath | null = null
    let livePath: FilesystemPath | null = null
    const owner = createFileOpenIntentServiceOwner({
      hasLiveDocument: (path) => path === livePath,
      isActive: (path) => path === activePath,
      isEnabled: () => enabled,
      isMounted: (path) => path === mountedPath,
      queryClient,
    })
    onTestFinished(() => {
      owner.disposeNow()
      queryClient.clear()
    })

    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    owner.service.prepare(intent('repo/pages.PDF'))
    owner.service.prepare({ ...intent('repo/a.ts'), knownSize: 2 * 1024 * 1024 })
    owner.service.prepare(intent('repo-other/a.ts'))
    owner.service.prepare({ ...intent('repo/a.ts'), rootPath: filesystemPath('other') })
    owner.service.prepare(intent('repo/../outside.ts'))
    activePath = filesystemPath('repo/a.ts')
    owner.service.prepare(intent('repo/a.ts'))
    activePath = null
    mountedPath = filesystemPath('repo/a.ts')
    owner.service.prepare(intent('repo/a.ts'))
    mountedPath = null
    livePath = filesystemPath('repo/a.ts')
    owner.service.prepare(intent('repo/a.ts'))
    livePath = null
    enabled = false
    owner.service.prepare(intent('repo/a.ts'))

    expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
  })

  it('cancels an abandoned hover read without creating any live document', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/cancel.ts')
    await writeFile(join(server.root, path), 'export const cancelled = true\n')

    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let reads = 0
    let aborts = 0
    const client = createObservedInProcessClient(server, async (request) => {
      if (new URL(request.url).pathname !== '/fs/read') return
      reads += 1
      request.signal.addEventListener('abort', () => {
        aborts += 1
      })
      started.resolve()
      await gate.promise
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    onTestFinished(() => {
      gate.resolve()
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    const interest = owner.service.prepare(intent(path))
    await started.promise
    expect(reads).toBe(1)

    interest.release()
    await vi.waitFor(() => expect(aborts).toBe(1))
    gate.resolve()
    await Promise.resolve()

    expect(documents.getState().hasLiveEditorDocument(fileDocumentKey(path))).toBe(false)
    expect(queryClient.getQueryData(fileSnapshotQueryOptions(path).queryKey)).toBeUndefined()
  })

  it('shares a single in-flight read between hover and foreground open without aborting on hover release', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/shared.ts')
    await writeFile(join(server.root, path), 'export const shared = true\n')

    const transport = createGatedMutationClient(server, '/fs/read')
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, transport.client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    onTestFinished(() => {
      transport.release()
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    const hoverInterest = owner.service.prepare(intent(path))
    await transport.entered

    // Foreground imperative open joins the in-flight hover read.
    const foregroundRead = ensureFileSnapshotQuery(queryClient, path)
    // Hover leaves before the server responds; foreground read must survive.
    hoverInterest.release()
    expect(queryClient.getQueryState(fileSnapshotQueryOptions(path).queryKey)?.fetchStatus).toBe(
      'fetching',
    )

    transport.release()
    const snapshot = await foregroundRead
    expect(snapshot.path).toBe(path)
    expect(
      transport.requests.filter((request) => new URL(request.url).pathname === '/fs/read'),
    ).toHaveLength(1)
    expect(documents.getState().hasLiveEditorDocument(fileDocumentKey(path))).toBe(false)

    // Explicit click/open takes document ownership once from the cached snapshot.
    const activation = createEditorActivation(queryClient, documents, owner, () => false)
    expect(activation.activate(documentTab(fileDocument({ path })), tabId('t1'))).toBe('hit')
    const live = documents.getState().getLiveEditorDocument(fileDocumentKey(path))
    expect(live?.buffer.materializeFullText()).toBe('export const shared = true\n')
    expect(activation.activate(documentTab(fileDocument({ path })), tabId('t1'))).toBe('live')
    expect(documents.getState().getLiveEditorDocument(fileDocumentKey(path))?.buffer).toBe(
      live?.buffer,
    )
  })

  it('keeps an active reactive observer alive when hover leaves or owner clears', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/reactive.ts')
    await writeFile(join(server.root, path), 'export const reactive = true\n')

    const transport = createGatedMutationClient(server, '/fs/read')
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, transport.client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    const reactiveObserver = new QueryObserver<FileSnapshot>(
      queryClient,
      fileSnapshotQueryOptions(path),
    )
    let observedData: FileSnapshot | undefined
    const unsubscribe = reactiveObserver.subscribe((result) => {
      observedData = result.data
    })
    onTestFinished(() => {
      unsubscribe()
      reactiveObserver.destroy()
      transport.release()
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    const hoverInterest = owner.service.prepare(intent(path))
    await transport.entered
    hoverInterest.release()
    owner.setRoot(filesystemPath('other-repo'))

    expect(queryClient.getQueryState(fileSnapshotQueryOptions(path).queryKey)?.fetchStatus).toBe(
      'fetching',
    )
    transport.release()
    await vi.waitFor(() => expect(observedData?.path).toBe(path))
    expect(
      transport.requests.filter((request) => new URL(request.url).pathname === '/fs/read'),
    ).toHaveLength(1)
  })

  it('preserves dirty tab content ahead of cached or refreshed disk bytes', async ({
    server,
    client,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/dirty.ts')
    await writeFile(join(server.root, path), 'const version = 1\n')

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    onTestFinished(() => {
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    const initial = await ensureFileSnapshotQuery(queryClient, path)
    const live = documents.getState().ensureEditorView(tabId('dirty-tab'), initial)
    createEditorBufferSession(live.buffer).applyText('// unsaved edit\n')

    // Disk changes and cache updates with newer bytes.
    await writeFile(join(server.root, path), 'const version = 2\n')
    const newer: FileSnapshot = {
      ...initial,
      content: 'const version = 2\n',
      mtimeMs: initial.mtimeMs + 1000,
      version: `${initial.version}:v2`,
    }
    setFileSnapshotQueryData(queryClient, newer)

    // Hover on the dirty file is a no-op and activation keeps the dirty buffer.
    owner.service.prepare(intent(path))
    const activation = createEditorActivation(queryClient, documents, owner, () => false)
    expect(activation.activate(documentTab(fileDocument({ path })), tabId('dirty-tab'))).toBe(
      'live',
    )
    const reopened = documents.getState().ensureEditorView(tabId('dirty-tab'), newer)
    expect(reopened.buffer).toBe(live.buffer)
    expect(reopened.buffer.isDirty()).toBe(true)
    expect(reopened.buffer.materializeFullText()).toBe('const version = 1\n// unsaved edit\n')
  })

  it('does not resurrect deleted, invalidated, or moved files from stale cached bytes', async ({
    server,
    client,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const oldPath = filesystemPath('repo/old.ts')
    const movedPath = filesystemPath('repo/moved.ts')
    const missingPath = filesystemPath('repo/missing.ts')
    await writeFile(join(server.root, oldPath), 'export const oldValue = 1\n')

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    onTestFinished(() => {
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    // Warm missing file fails cleanly without creating a live document.
    owner.service.prepare(intent(missingPath))
    await vi.waitFor(() =>
      expect(
        queryClient.getQueryState(fileSnapshotQueryOptions(missingPath).queryKey)?.status,
      ).toBe('error'),
    )
    expect(documents.getState().hasLiveEditorDocument(fileDocumentKey(missingPath))).toBe(false)

    // Warm oldPath, then invalidate: activation must report 'miss' instead of adopting invalidated bytes.
    owner.service.prepare(intent(oldPath))
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(fileSnapshotQueryOptions(oldPath).queryKey)).toBeDefined(),
    )
    await queryClient.invalidateQueries({
      exact: true,
      queryKey: fileSnapshotQueryOptions(oldPath).queryKey,
      refetchType: 'none',
    })
    const activation = createEditorActivation(queryClient, documents, owner, () => false)
    expect(activation.activate(documentTab(fileDocument({ path: oldPath })), tabId('inv'))).toBe(
      'miss',
    )
    expect(documents.getState().hasLiveEditorDocument(fileDocumentKey(oldPath))).toBe(false)

    // Move cached snapshot from oldPath to movedPath and delete oldPath on disk.
    await rm(join(server.root, oldPath))
    moveFileSnapshotQueryData(queryClient, oldPath, movedPath)
    expect(activation.activate(documentTab(fileDocument({ path: oldPath })), tabId('old'))).toBe(
      'miss',
    )
    expect(documents.getState().hasLiveEditorDocument(fileDocumentKey(oldPath))).toBe(false)

    // Opening movedPath adopts the moved snapshot cleanly once.
    expect(
      activation.activate(documentTab(fileDocument({ path: movedPath })), tabId('moved')),
    ).toBe('hit')
    expect(
      documents
        .getState()
        .getLiveEditorDocument(fileDocumentKey(movedPath))
        ?.buffer.materializeFullText(),
    ).toBe('export const oldValue = 1\n')
  })

  it('isolates speculative reads across owner replacement without cancelling the new owner', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const oldOnly = filesystemPath('repo/old-only.ts')
    const sharedPath = filesystemPath('repo/shared-owner.ts')
    await writeFile(join(server.root, oldOnly), 'export const oldOnly = 1\n')
    await writeFile(join(server.root, sharedPath), 'export const sharedOwner = 2\n')

    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    const started = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    const aborted: string[] = []
    for (const file of [oldOnly, sharedPath]) {
      gates.set(file, Promise.withResolvers<void>())
      started.set(file, Promise.withResolvers<void>())
    }

    const client = createObservedInProcessClient(server, async (request) => {
      const url = new URL(request.url)
      if (url.pathname !== '/fs/read') return
      const target = filesystemPath(url.searchParams.get('path') ?? '')
      request.signal.addEventListener('abort', () => aborted.push(target))
      started.get(target)?.resolve()
      await gates.get(target)?.promise
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const firstOwner = createOwner(queryClient, documents, 'owner-1')
    const replacementOwner = createOwner(queryClient, documents, 'owner-2')
    onTestFinished(() => {
      for (const gate of gates.values()) gate.resolve()
      firstOwner.disposeNow()
      replacementOwner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })

    firstOwner.setRoot(filesystemPath('repo'))
    firstOwner.connect()
    replacementOwner.setRoot(filesystemPath('repo'))
    replacementOwner.connect()

    firstOwner.service.prepare(intent(oldOnly))
    firstOwner.service.prepare(intent(sharedPath))
    replacementOwner.service.prepare(intent(sharedPath))
    await Promise.all([started.get(oldOnly)!.promise, started.get(sharedPath)!.promise])

    // Disposing the replaced owner cancels oldOnly, but leaves sharedPath running for replacementOwner.
    firstOwner.disposeNow()
    await vi.waitFor(() => expect(aborted).toEqual([oldOnly]))
    expect(
      queryClient.getQueryState(fileSnapshotQueryOptions(sharedPath).queryKey)?.fetchStatus,
    ).toBe('fetching')

    for (const gate of gates.values()) gate.resolve()
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(fileSnapshotQueryOptions(sharedPath).queryKey)).toBeDefined(),
    )
    expect(aborted).toEqual([oldOnly])
  })

  it('evicts oldest unused hover interests above the speculative cap without cancelling a foreground open', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const paths = Array.from({ length: SPECULATIVE_PREFETCH_LIMIT + 2 }, (_, index) =>
      filesystemPath(`repo/f${index}.ts`),
    )
    await Promise.all(
      paths.map((path, index) => writeFile(join(server.root, path), `export const v = ${index}\n`)),
    )

    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    const started = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    const aborted: string[] = []
    for (const path of paths) {
      gates.set(path, Promise.withResolvers<void>())
      started.set(path, Promise.withResolvers<void>())
    }
    const client = createObservedInProcessClient(server, async (request) => {
      const url = new URL(request.url)
      if (url.pathname !== '/fs/read') return
      const target = filesystemPath(url.searchParams.get('path') ?? '')
      request.signal.addEventListener('abort', () => aborted.push(target))
      started.get(target)?.resolve()
      await gates.get(target)?.promise
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    onTestFinished(() => {
      for (const gate of gates.values()) gate.resolve()
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    // Start SPECULATIVE_PREFETCH_LIMIT hovers; pin f0 with a foreground read before sweeping further.
    for (let index = 0; index < SPECULATIVE_PREFETCH_LIMIT; index++) {
      owner.service.prepare(intent(paths[index]!))
    }
    await Promise.all(
      paths.slice(0, SPECULATIVE_PREFETCH_LIMIT).map((p) => started.get(p)!.promise),
    )
    const foregroundF0 = ensureFileSnapshotQuery(queryClient, paths[0]!)

    // Two more hovers evict f0 (protected by foregroundF0) and f1 (unused -> aborted).
    owner.service.prepare(intent(paths[SPECULATIVE_PREFETCH_LIMIT]!))
    owner.service.prepare(intent(paths[SPECULATIVE_PREFETCH_LIMIT + 1]!))

    await vi.waitFor(() => expect(aborted).toContain(paths[1]!))
    expect(aborted).not.toContain(paths[0]!)

    for (const gate of gates.values()) gate.resolve()
    const resolvedF0 = await foregroundF0
    expect(resolvedF0.path).toBe(paths[0])
    expect(documents.getState().liveDocumentsByKey).toEqual({})
  })

  it('handles fast repeated keyboard opens cleanly and initializes each document once', async ({
    server,
    client,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const paths = ['repo/k1.ts', 'repo/k2.ts', 'repo/k3.ts'].map(filesystemPath)
    await Promise.all(
      paths.map((path, index) => writeFile(join(server.root, path), `export const k = ${index}\n`)),
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const searchStore = createSearchBufferStore()
    const uiStore = createEditorUiStore()
    const workspaceStore = createEditorWorkspaceStore(readWorkspaceCache(testScopedStorage))
    const owner = createOwner(queryClient, documents)
    const activation = createEditorActivation(queryClient, documents, owner, () => false)
    const commands = createEditorApplyActions({
      activation,
      documentStore: documents,
      retainedTextBudget: () => Number.MAX_SAFE_INTEGER,
      searchStore,
      uiStore,
      workspaceStore,
    })
    onTestFinished(() => {
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    // Warm all three files via speculative reads, ensuring zero live docs exist beforehand.
    for (const path of paths) owner.service.prepare(intent(path))
    await vi.waitFor(() =>
      expect(
        paths.every(
          (path) => queryClient.getQueryData(fileSnapshotQueryOptions(path).queryKey) !== undefined,
        ),
      ).toBe(true),
    )
    expect(documents.getState().liveDocumentsByKey).toEqual({})

    // Rapid keyboard opens back-and-forth across the files.
    for (const path of [paths[0]!, paths[1]!, paths[2]!, paths[0]!, paths[2]!]) {
      commands.openFileSurface(path)
    }

    const active = activeEditorTab(workspaceStore.getState().workbenchPanels.editorGroups)
    expect(active?.content).toEqual(documentTab(fileDocument({ path: paths[2]! })))
    expect(Object.keys(documents.getState().liveDocumentsByKey)).toHaveLength(3)

    // Repeated open of k3 reuses the exact same buffer and view session.
    const k3Before = documents.getState().getLiveEditorDocument(fileDocumentKey(paths[2]!))
    const viewBefore = documents.getState().getEditorView(active!.id)
    commands.openFileSurface(paths[2]!)
    expect(documents.getState().getLiveEditorDocument(fileDocumentKey(paths[2]!))?.buffer).toBe(
      k3Before?.buffer,
    )
    expect(documents.getState().getEditorView(active!.id)?.view).toBe(viewBefore?.view)
  })

  it('reuses fresh cached snapshots without re-fetching and honors stale expiry', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/fresh.ts')
    await writeFile(join(server.root, path), 'export const fresh = true\n')

    let reads = 0
    const client = createObservedInProcessClient(server, (request) => {
      if (new URL(request.url).pathname === '/fs/read') reads += 1
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    let now = 10_000
    const owner = createFileOpenIntentServiceOwner({
      hasLiveDocument: (target) =>
        documents.getState().hasLiveEditorDocument(fileDocumentKey(target)),
      isActive: () => false,
      isMounted: () => false,
      now: () => now,
      queryClient,
    })
    onTestFinished(() => {
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    const first = await ensureFileSnapshotQuery(queryClient, path)
    setFileSnapshotQueryData(queryClient, first, { updatedAt: now })
    expect(reads).toBe(1)

    // Within stale window: hover does not trigger another network read.
    owner.service.prepare(intent(path))
    await Promise.resolve()
    expect(reads).toBe(1)

    // Past stale window: hover refreshes once cleanly.
    now += FILE_SNAPSHOT_STALE_MS + 1
    owner.service.prepare(intent(path))
    await vi.waitFor(() => expect(reads).toBe(2))
  })

  it('prevents a held hover read from reopening a file deleted via workspace events', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/deleted-while-reading.ts')
    await writeFile(join(server.root, path), 'export const doomed = 1\n')

    const readStarted = Promise.withResolvers<void>()
    const readGate = Promise.withResolvers<void>()
    const client = createObservedInProcessClient(server, async (request) => {
      if (new URL(request.url).pathname !== '/fs/read') return
      readStarted.resolve()
      await readGate.promise
    })
    const { application, editor } = await createAddressTestRuntime(client)
    const queryClient = application.getSnapshot().queryClient
    const documents = editor.documentStore
    const conflictStore = editor.conflictStore
    const owner = editor.fileOpenIntentOwner
    const activation = createEditorActivation(queryClient, documents, owner, () => false)
    onTestFinished(() => {
      readGate.resolve()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    owner.service.prepare(intent(path))
    await readStarted.promise

    await rm(join(server.root, path))
    const documentState = documents.getState()
    await applyWorkspaceEvents({
      acquireSnapshotComparison: documentState.acquireSnapshotComparison,
      conflictStore,
      dirtyDocumentKeys: documentState.dirtyDocumentKeys,
      discardLiveEditorDocument: () => ({ wasDirty: false }),
      ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
      events: [{ path, type: 'deleted' }],
      forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
      getLiveEditorDocument: documentState.getLiveEditorDocument,
      isOwnWorkspaceEditEvent: () => false,
      openFilePaths: [],
      queryClient,
      renameLiveEditorDocument: () => ({ wasDirty: false }),
      rootPath: 'repo',
      scheduleGitInvalidation: () => undefined,
      scope: createWideEventScope({ action: 'test.events', area: 'test', path: 'repo' }),
      selectContent: () => undefined,
      setFileOrphaned: documentState.setFileOrphaned,
      signal: new AbortController().signal,
    })

    readGate.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(freshCachedFileSnapshot(queryClient, path)).toBeNull()
    expect(queryClient.getQueryData(fileSnapshotQueryOptions(path).queryKey)).toBeUndefined()
    expect(activation.activate(documentTab(fileDocument({ path })), tabId('tab-deleted'))).toBe(
      'miss',
    )
    expect(documents.getState().hasLiveEditorDocument(fileDocumentKey(path))).toBe(false)
  })

  it('prevents an in-flight read invalidated mid-flight from clearing isInvalidated or caching stale bytes', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/invalidated-midflight.ts')
    await writeFile(join(server.root, path), 'export const version = 1\n')

    const readStarted = Promise.withResolvers<void>()
    const readGate = Promise.withResolvers<void>()
    const client = createObservedInProcessClient(server, async (request) => {
      if (new URL(request.url).pathname !== '/fs/read') return
      readStarted.resolve()
      await readGate.promise
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    const activation = createEditorActivation(queryClient, documents, owner, () => false)
    onTestFinished(() => {
      readGate.resolve()
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    owner.service.prepare(intent(path))
    await readStarted.promise

    const queryKey = fileSnapshotQueryOptions(path).queryKey
    await queryClient.invalidateQueries({ exact: true, queryKey, refetchType: 'none' })
    await writeFile(join(server.root, path), 'export const version = 2\n')
    readGate.resolve()

    await vi.waitFor(() => expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('idle'))
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryData(queryKey)).toBeUndefined()
    expect(freshCachedFileSnapshot(queryClient, path)).toBeNull()
    expect(activation.activate(documentTab(fileDocument({ path })), tabId('tab-stale'))).toBe(
      'miss',
    )
  })

  it('protects in-flight foreground ensureFileSnapshotQuery reads from cache pruning', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const targetPath = filesystemPath('repo/foreground-target.ts')
    await writeFile(join(server.root, targetPath), 'export const fresh = 2\n')

    const readStarted = Promise.withResolvers<void>()
    const readGate = Promise.withResolvers<void>()
    let aborted = false
    const client = createObservedInProcessClient(server, async (request) => {
      if (new URL(request.url).pathname !== '/fs/read') return
      request.signal.addEventListener('abort', () => {
        aborted = true
      })
      readStarted.resolve()
      await readGate.promise
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    onTestFinished(() => {
      readGate.resolve()
      queryClient.clear()
    })

    // Seed target as the oldest entry plus several newer idle entries so target is first in LRU order.
    setFileSnapshotQueryData(queryClient, stubSnapshot(targetPath, 'export const old = 1\n'), {
      updatedAt: 100,
    })
    for (let index = 0; index < 8; index += 1) {
      const filler = filesystemPath(`repo/filler-${index}.ts`)
      setFileSnapshotQueryData(queryClient, stubSnapshot(filler, `export const f = ${index}\n`), {
        updatedAt: 1_000 + index,
      })
    }

    const foregroundRead = ensureFileSnapshotQuery(queryClient, targetPath, { staleTime: 0 })
    await readStarted.promise

    pruneFileSnapshotQueryCache(queryClient, 2)
    expect(aborted).toBe(false)
    expect(
      queryClient.getQueryState(fileSnapshotQueryOptions(targetPath).queryKey)?.fetchStatus,
    ).toBe('fetching')

    readGate.resolve()
    const snapshot = await foregroundRead
    expect(snapshot.path).toBe(targetPath)
    expect(aborted).toBe(false)
  })

  it('clears dead hover entries on removeQueries so a recreated path reads fresh', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/recreated.ts')
    await writeFile(join(server.root, path), 'export const gen = 1\n')

    const firstStarted = Promise.withResolvers<void>()
    const firstGate = Promise.withResolvers<void>()
    let reads = 0
    const client = createObservedInProcessClient(server, async (request) => {
      if (new URL(request.url).pathname !== '/fs/read') return
      reads += 1
      if (reads === 1) {
        firstStarted.resolve()
        await firstGate.promise
      }
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    onTestFinished(() => {
      firstGate.resolve()
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    const heldInterest = owner.service.prepare(intent(path))
    await firstStarted.promise

    const queryKey = fileSnapshotQueryOptions(path).queryKey
    queryClient.removeQueries({ exact: true, queryKey })
    firstGate.resolve()
    await writeFile(join(server.root, path), 'export const gen = 2\n')

    // Even while the original interest is still held, a new hover must issue a fresh read.
    const secondInterest = owner.service.prepare(intent(path))
    await vi.waitFor(() => expect(reads).toBe(2))
    await vi.waitFor(() => expect(queryClient.getQueryData(queryKey)).toBeDefined())
    expect(
      materializeFileSnapshotText(queryClient.getQueryData<FileSnapshot>(queryKey)!),
    ).toContain('gen = 2')

    secondInterest.release()
    heldInterest.release()
  })

  it('enforces the 1 MiB speculative cap for unknown-size intents without blocking foreground opens', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const hugePath = filesystemPath('repo/huge-link.ts')
    await writeFile(join(server.root, hugePath), 'x'.repeat(1024 * 1024 + 64))

    let statCalls = 0
    let readCalls = 0
    const client = createObservedInProcessClient(server, (request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/fs/stat') statCalls += 1
      if (pathname === '/fs/read') readCalls += 1
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    registerEnvironmentQueryClient(queryClient, server.origin, client)
    const documents = createEditorDocumentStore()
    const owner = createOwner(queryClient, documents)
    onTestFinished(() => {
      owner.disposeNow()
      documents.getState().disposeEditorDocuments()
      queryClient.clear()
    })
    owner.setRoot(filesystemPath('repo'))
    owner.connect()

    owner.service.prepare({ path: hugePath, source: 'chat-link', trigger: 'hover' })
    await vi.waitFor(() => expect(statCalls).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readCalls).toBe(0)
    expect(queryClient.getQueryData(fileSnapshotQueryOptions(hugePath).queryKey)).toBeUndefined()

    // Normal foreground open of the same >1 MiB file succeeds cleanly.
    const foreground = await ensureFileSnapshotQuery(queryClient, hugePath)
    expect(readCalls).toBe(1)
    expect(foreground.size).toBe(1024 * 1024 + 64)
  })

  it('refetches a tab first open when a changed event arrives before a live document exists', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/first-open.ts')
    await writeFile(join(server.root, path), 'export const version = 1\n')

    const firstStarted = Promise.withResolvers<void>()
    const firstGate = Promise.withResolvers<void>()
    let reads = 0
    const client = createObservedInProcessClient(server, async (request) => {
      if (new URL(request.url).pathname !== '/fs/read') return
      reads += 1
      if (reads === 1) {
        firstStarted.resolve()
        await firstGate.promise
      }
    })
    const { application, editor } = await createAddressTestRuntime(client)
    const queryClient = application.getSnapshot().queryClient
    const documents = editor.documentStore
    const observer = new QueryObserver<FileSnapshot>(queryClient, fileSnapshotQueryOptions(path))
    const unsubscribe = observer.subscribe(() => undefined)
    onTestFinished(() => {
      firstGate.resolve()
      unsubscribe()
      observer.destroy()
    })

    await firstStarted.promise
    await writeFile(join(server.root, path), 'export const version = 2\n')

    const documentState = documents.getState()
    expect(documentState.hasLiveEditorDocument(fileDocumentKey(path))).toBe(false)
    await applyWorkspaceEvents({
      acquireSnapshotComparison: documentState.acquireSnapshotComparison,
      conflictStore: editor.conflictStore,
      dirtyDocumentKeys: documentState.dirtyDocumentKeys,
      discardLiveEditorDocument: () => ({ wasDirty: false }),
      ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
      events: [{ path, type: 'changed' }],
      forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
      getLiveEditorDocument: documentState.getLiveEditorDocument,
      isOwnWorkspaceEditEvent: () => false,
      openFilePaths: [path],
      queryClient,
      renameLiveEditorDocument: () => ({ wasDirty: false }),
      rootPath: 'repo',
      scheduleGitInvalidation: () => undefined,
      scope: createWideEventScope({ action: 'test.events', area: 'test', path: 'repo' }),
      selectContent: () => undefined,
      setFileOrphaned: documentState.setFileOrphaned,
      signal: new AbortController().signal,
    })

    firstGate.resolve()
    const queryKey = fileSnapshotQueryOptions(path).queryKey
    await vi.waitFor(() => {
      const state = queryClient.getQueryState<FileSnapshot>(queryKey)
      expect(state?.status).toBe('success')
      expect(state?.fetchStatus).toBe('idle')
      expect(state?.data).toBeDefined()
    })
    expect(reads).toBe(2)
    expect(materializeFileSnapshotText(queryClient.getQueryData<FileSnapshot>(queryKey)!)).toBe(
      'export const version = 2\n',
    )
    expect(activeFileSnapshotFenceCount(queryClient)).toBe(0)
  })

  it('invalidates cached fileMetadata on changed events so a grown file still hits the 1 MiB speculative cap', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const path = filesystemPath('repo/growing.ts')
    await writeFile(join(server.root, path), '12345')

    let statCalls = 0
    let readCalls = 0
    const client = createObservedInProcessClient(server, (request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/fs/stat') statCalls += 1
      if (pathname === '/fs/read') readCalls += 1
    })
    const { application, editor } = await createAddressTestRuntime(client)
    const queryClient = application.getSnapshot().queryClient
    const owner = editor.fileOpenIntentOwner
    owner.setRoot(filesystemPath('repo'))
    owner.connect()
    onTestFinished(() => {
      owner.disposeNow()
    })

    // Seed BOTH a fresh 5-byte fileMetadata cache entry AND a fresh 5-byte TreeModel entry
    // before the file grows past 1 MiB and receives a metadata-less changed event.
    const smallStat = await statPath(path, new AbortController().signal, client)
    expect(smallStat.size).toBe(5)
    queryClient.setQueryData(fileSystemKeys.fileMetadata(path), smallStat)
    queryClient.setQueryData(
      fileSystemKeys.tree('repo'),
      treeModel(
        {
          entries: [
            {
              birthtimeMs: smallStat.birthtimeMs,
              mtimeMs: smallStat.mtimeMs,
              name: 'growing.ts',
              path,
              size: smallStat.size,
              type: 'file',
              version: smallStat.version,
            },
          ],
          path: filesystemPath('repo'),
        },
        'repo',
      ),
    )

    await writeFile(join(server.root, path), 'x'.repeat(1024 * 1024 + 64))
    const documentState = editor.documentStore.getState()
    await applyWorkspaceEvents({
      acquireSnapshotComparison: documentState.acquireSnapshotComparison,
      conflictStore: editor.conflictStore,
      dirtyDocumentKeys: documentState.dirtyDocumentKeys,
      discardLiveEditorDocument: () => ({ wasDirty: false }),
      ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
      events: [{ path, type: 'changed' }],
      forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
      getLiveEditorDocument: documentState.getLiveEditorDocument,
      isOwnWorkspaceEditEvent: () => false,
      openFilePaths: [],
      queryClient,
      renameLiveEditorDocument: () => ({ wasDirty: false }),
      rootPath: 'repo',
      scheduleGitInvalidation: () => undefined,
      scope: createWideEventScope({ action: 'test.events', area: 'test', path: 'repo' }),
      selectContent: () => undefined,
      setFileOrphaned: documentState.setFileOrphaned,
      signal: new AbortController().signal,
    })

    statCalls = 0
    readCalls = 0
    owner.service.prepare({ path, source: 'chat-link', trigger: 'hover' })
    await vi.waitFor(() => expect(statCalls).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readCalls).toBe(0)
    expect(queryClient.getQueryData(fileSnapshotQueryOptions(path).queryKey)).toBeUndefined()
  })

  it('refetches an active open-PDF fileMetadata observer on deletion instead of removing it', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const pdfPath = filesystemPath('repo/report.pdf')
    await writeFile(join(server.root, pdfPath), '%PDF-1.4\n')

    let statCalls = 0
    const client = createObservedInProcessClient(server, (request) => {
      if (new URL(request.url).pathname === '/fs/stat') statCalls += 1
    })
    const { application, editor } = await createAddressTestRuntime(client)
    const queryClient = application.getSnapshot().queryClient
    const metadataKey = fileSystemKeys.fileMetadata(pdfPath)
    const observer = new QueryObserver(queryClient, {
      queryFn: ({ signal }) => statPath(pdfPath, signal, client),
      queryKey: metadataKey,
      retry: false,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    onTestFinished(() => {
      unsubscribe()
      observer.destroy()
    })

    await vi.waitFor(() => expect(queryClient.getQueryState(metadataKey)?.status).toBe('success'))
    expect(statCalls).toBe(1)

    await rm(join(server.root, pdfPath))
    const documentState = editor.documentStore.getState()
    await applyWorkspaceEvents({
      acquireSnapshotComparison: documentState.acquireSnapshotComparison,
      conflictStore: editor.conflictStore,
      dirtyDocumentKeys: documentState.dirtyDocumentKeys,
      discardLiveEditorDocument: () => ({ wasDirty: false }),
      ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
      events: [{ path: pdfPath, type: 'deleted' }],
      forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
      getLiveEditorDocument: documentState.getLiveEditorDocument,
      isOwnWorkspaceEditEvent: () => false,
      openFilePaths: [pdfPath],
      queryClient,
      renameLiveEditorDocument: () => ({ wasDirty: false }),
      rootPath: 'repo',
      scheduleGitInvalidation: () => undefined,
      scope: createWideEventScope({ action: 'test.events', area: 'test', path: 'repo' }),
      selectContent: () => undefined,
      setFileOrphaned: documentState.setFileOrphaned,
      signal: new AbortController().signal,
    })

    await vi.waitFor(() => expect(queryClient.getQueryState(metadataKey)?.status).toBe('error'))
    expect(statCalls).toBeGreaterThanOrEqual(2)
  })

  it('cancels an in-flight active text-file metadata query on deletion so a late stat cannot cache success', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo'), { recursive: true })
    const textPath = filesystemPath('repo/deleted-during-stat.ts')
    await writeFile(join(server.root, textPath), 'export const x = 1\n')

    let statCalls = 0
    const firstStatStarted = Promise.withResolvers<void>()
    const releaseFirstStat = Promise.withResolvers<void>()
    const client = createObservedInProcessClient(server, (request) => {
      if (new URL(request.url).pathname === '/fs/stat') statCalls += 1
    })
    const { application, editor } = await createAddressTestRuntime(client)
    const queryClient = application.getSnapshot().queryClient
    const metadataKey = fileSystemKeys.fileMetadata(textPath)
    const observer = new QueryObserver(queryClient, {
      queryFn: async ({ signal }) => {
        const result = await statPath(textPath, signal, client)
        if (statCalls === 1) {
          firstStatStarted.resolve()
          await releaseFirstStat.promise
        }
        return result
      },
      queryKey: metadataKey,
      retry: false,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    onTestFinished(() => {
      releaseFirstStat.resolve()
      unsubscribe()
      observer.destroy()
    })

    await firstStatStarted.promise
    await rm(join(server.root, textPath))
    const documentState = editor.documentStore.getState()
    await applyWorkspaceEvents({
      acquireSnapshotComparison: documentState.acquireSnapshotComparison,
      conflictStore: editor.conflictStore,
      dirtyDocumentKeys: documentState.dirtyDocumentKeys,
      discardLiveEditorDocument: () => ({ wasDirty: false }),
      ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
      events: [{ path: textPath, type: 'deleted' }],
      forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
      getLiveEditorDocument: documentState.getLiveEditorDocument,
      isOwnWorkspaceEditEvent: () => false,
      openFilePaths: [textPath],
      queryClient,
      renameLiveEditorDocument: () => ({ wasDirty: false }),
      rootPath: 'repo',
      scheduleGitInvalidation: () => undefined,
      scope: createWideEventScope({ action: 'test.events', area: 'test', path: 'repo' }),
      selectContent: () => undefined,
      setFileOrphaned: documentState.setFileOrphaned,
      signal: new AbortController().signal,
    })
    releaseFirstStat.resolve()

    await vi.waitFor(() => {
      const state = queryClient.getQueryState(metadataKey)
      expect(state?.status).toBe('error')
      expect(state?.fetchStatus).toBe('idle')
    })
    expect(statCalls).toBe(2)
  })

  it('does not retain fence entries across workspace churn on unread paths', async ({ client }) => {
    const { application, editor } = await createAddressTestRuntime(client)
    const queryClient = application.getSnapshot().queryClient
    const documentState = editor.documentStore.getState()
    const events = Array.from({ length: 100 }, (_, index) => ({
      path: `repo/unread-${index}.ts`,
      type: 'changed' as const,
    }))
    await applyWorkspaceEvents({
      acquireSnapshotComparison: documentState.acquireSnapshotComparison,
      conflictStore: editor.conflictStore,
      dirtyDocumentKeys: documentState.dirtyDocumentKeys,
      discardLiveEditorDocument: () => ({ wasDirty: false }),
      ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
      events,
      forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
      getLiveEditorDocument: documentState.getLiveEditorDocument,
      isOwnWorkspaceEditEvent: () => false,
      openFilePaths: [],
      queryClient,
      renameLiveEditorDocument: () => ({ wasDirty: false }),
      rootPath: 'repo',
      scheduleGitInvalidation: () => undefined,
      scope: createWideEventScope({ action: 'test.events', area: 'test', path: 'repo' }),
      selectContent: () => undefined,
      setFileOrphaned: documentState.setFileOrphaned,
      signal: new AbortController().signal,
    })
    expect(activeFileSnapshotFenceCount(queryClient)).toBe(0)
  })

  it('aborts an in-flight stat-gated speculative read when its path is moved or renamed', async ({
    server,
    onTestFinished,
  }) => {
    await mkdir(join(server.root, 'repo/dir'), { recursive: true })
    const movedFrom = filesystemPath('repo/before-move.ts')
    const movedTo = filesystemPath('repo/after-move.ts')
    const dirFile = filesystemPath('repo/dir/hover-rename.ts')
    await writeFile(join(server.root, movedFrom), 'export const moved = 1\n')
    await writeFile(join(server.root, dirFile), 'export const nested = 2\n')

    const statStarted = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>([
      [movedFrom, Promise.withResolvers<void>()],
      [dirFile, Promise.withResolvers<void>()],
    ])
    const statGates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>([
      [movedFrom, Promise.withResolvers<void>()],
      [dirFile, Promise.withResolvers<void>()],
    ])
    const abortedStats: string[] = []
    let readCalls = 0
    const client = createObservedInProcessClient(server, async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/fs/read') {
        readCalls += 1
        return
      }
      if (url.pathname !== '/fs/stat') return
      const target = filesystemPath(url.searchParams.get('path') ?? '')
      request.signal.addEventListener('abort', () => abortedStats.push(target))
      statStarted.get(target)?.resolve()
      await statGates.get(target)?.promise
    })
    const { application, editor } = await createAddressTestRuntime(client)
    const queryClient = application.getSnapshot().queryClient
    const owner = editor.fileOpenIntentOwner
    owner.setRoot(filesystemPath('repo'))
    owner.connect()
    onTestFinished(() => {
      for (const gate of statGates.values()) gate.resolve()
      owner.disposeNow()
    })

    owner.service.prepare({ path: movedFrom, source: 'tab', trigger: 'adjacent-tab' })
    await statStarted.get(movedFrom)!.promise
    moveFileSnapshotQueryData(queryClient, movedFrom, movedTo)
    expect(abortedStats).toEqual([movedFrom])
    statGates.get(movedFrom)!.resolve()

    owner.service.prepare({ path: dirFile, source: 'chat-link', trigger: 'hover' })
    await statStarted.get(dirFile)!.promise
    await rename(join(server.root, 'repo/dir'), join(server.root, 'repo/dir-moved'))
    const documentState = editor.documentStore.getState()
    await applyWorkspaceEvents({
      acquireSnapshotComparison: documentState.acquireSnapshotComparison,
      conflictStore: editor.conflictStore,
      dirtyDocumentKeys: documentState.dirtyDocumentKeys,
      discardLiveEditorDocument: () => ({ wasDirty: false }),
      ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
      events: [{ oldPath: 'repo/dir', path: 'repo/dir-moved', type: 'renamed' }],
      forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
      getLiveEditorDocument: documentState.getLiveEditorDocument,
      isOwnWorkspaceEditEvent: () => false,
      openFilePaths: [],
      queryClient,
      renameLiveEditorDocument: () => ({ wasDirty: false }),
      rootPath: 'repo',
      scheduleGitInvalidation: () => undefined,
      scope: createWideEventScope({ action: 'test.events', area: 'test', path: 'repo' }),
      selectContent: () => undefined,
      setFileOrphaned: documentState.setFileOrphaned,
      signal: new AbortController().signal,
    })
    expect(abortedStats).toEqual([movedFrom, dirFile])
    statGates.get(dirFile)!.resolve()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(readCalls).toBe(0)
    expect(queryClient.getQueryState(fileSnapshotQueryOptions(movedFrom).queryKey)).toBeUndefined()
    expect(queryClient.getQueryState(fileSnapshotQueryOptions(dirFile).queryKey)).toBeUndefined()
    expect(activeFileSnapshotFenceCount(queryClient)).toBe(0)
  })
})

function stubSnapshot(path: FilesystemPath, text: string): FileSnapshot {
  return {
    content: text,
    mtimeMs: 1,
    path,
    size: text.length,
    version: `stub:${path}:${text.length}`,
  }
}

function createOwner(
  queryClient: QueryClient,
  documents: ReturnType<typeof createEditorDocumentStore>,
  ownerId?: string,
): FileOpenIntentServiceOwner {
  return createFileOpenIntentServiceOwner({
    hasLiveDocument: (path) => documents.getState().hasLiveEditorDocument(fileDocumentKey(path)),
    isActive: () => false,
    isMounted: () => false,
    ownerId,
    queryClient,
  })
}

function intent(path: string, knownSize = 64): FileOpenIntent {
  return {
    knownSize,
    path: filesystemPath(path),
    source: 'file-tree',
    trigger: 'hover',
  }
}
