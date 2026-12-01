import '../../../test/server'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { createEditorBufferSession } from '@singapore-editor/core/document'
import { describe, vi } from 'vitest'

import {
  createEditorActivation,
  createEditorApplyActions,
} from '@/features/editor/state/apply-actions'
import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { createEditorUiStore } from '@/features/editor/state/ui-state'
import { createSearchBufferStore } from '@/features/search/state/buffer-state'
import { readWorkspaceCache } from '@/features/workspace/state/cache'
import { activeEditorTab } from '@/lib/documents/utils/groups'
import {
  fileDocument,
  fileDocumentKey,
  filesystemPath,
  tabId,
} from '@/lib/documents/utils/identity'
import { documentTab } from '@/lib/documents/utils/tabs'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { registerEnvironmentQueryClient } from '@/lib/environments/state/query-clients'
import {
  createFileOpenIntentServiceOwner,
  type FileOpenIntent,
  type FileOpenIntentServiceOwner,
} from '@/lib/file-open-intent/state/service'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import {
  ensureFileSnapshotQuery,
  FILE_SNAPSHOT_STALE_MS,
  fileSnapshotQueryOptions,
  moveFileSnapshotQueryData,
  setFileSnapshotQueryData,
} from '@/lib/files/file-snapshot-query-cache'
import { SPECULATIVE_PREFETCH_LIMIT } from '@/lib/intent-prefetch/state/scheduler'
import { createEditorWorkspaceStore } from '@/lib/workbench-layout/workspace-store'
import { createObservedInProcessClient } from '../../../test/client'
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
})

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

function intent(path: string): FileOpenIntent {
  return {
    path: filesystemPath(path),
    source: 'file-tree',
    trigger: 'hover',
  }
}
