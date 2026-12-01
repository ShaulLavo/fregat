import { createAddressTestRuntime } from '../factories/address-runtime'
import { testScopedStorage } from '../factories/scoped-storage'
import { fileDocumentKey, filesystemPath } from '@/lib/documents/utils/identity'
import { createDocumentLogicalRevisionScope } from '@singapore-editor/core/internals'
import { createEditorBufferSession, type EditorTextBuffer } from '@singapore-editor/core'
import type { ApplyWorkspaceEditRequest } from '@singapore-editor/lsp/editor'
import type {
  ParsedWorkspaceEdit,
  WorkspaceEditOperation,
  WorkspaceTextDocumentProvenance,
} from '@singapore-editor/lsp'
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { defaultBatchEditDriver, type BatchEditDriver } from 'server/testing'

import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { FileSyncService } from '@/features/editor/state/document/file-sync-service'
import { createFileSyncPorts } from '@/features/editor/utils/document/file-sync-ports'
import { WorkspaceEditService } from '@/features/editor/state/edit/workspace-edit-service'
import type { WorkspaceEditServicePhase } from '@/features/editor/state/edit/workspace-edit-types'
import { applyWorkspaceEvents } from '@/features/workspace/hooks/use-events'
import { documentKey } from '@/lib/documents/utils/identity'
import { getClient, setClient } from '@/lib/environments/client'
import { fetchFile } from '@/lib/files/file-server'
import { setFileSnapshotQueryData } from '@/lib/files/file-snapshot-query-cache'
import { createWideEventScope } from '@/lib/client-logging/wide-event-scope'
import { createInProcessClient, createObservedInProcessClient } from '../client'
import { expect, test } from '../fixtures'
import { createTestQueryClient } from '../providers'
import { makeTestServer, type TestServer } from '../server'

test('applies one group across a dirty active buffer, an open secondary, and an unopened file in one batch RPC', async ({
  server,
  onTestFinished,
}) => {
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/active.ts'), 'const old = 1\n')
  await writeFile(path.join(server.root, 'src/secondary.ts'), 'const old = 2\n')
  await writeFile(path.join(server.root, 'src/unopened.ts'), 'const old = 3\n')

  let batchRpcCount = 0
  const observed = createObservedInProcessClient(server, (req) => {
    if (new URL(req.url).pathname === '/fs/batch-edit') batchRpcCount += 1
  })
  const previous = getClient()
  setClient(observed)
  onTestFinished(() => setClient(previous))

  const harness = createHarness()
  onTestFinished(() => cleanupHarness(harness))
  const active = await openDocument(harness, 'src/active.ts')
  createEditorBufferSession(active.buffer).applyText('// unsaved\n')
  const secondary = await openDocument(harness, 'src/secondary.ts')

  const pending = harness.service.onApplyWorkspaceEdit(
    request(
      [
        textOp('file:///src/active.ts', 'next', active.buffer.getRevision()),
        textOp('file:///src/secondary.ts', 'next', secondary.buffer.getRevision()),
        textOp('file:///src/unopened.ts', 'next', null),
      ],
      'file:///src/active.ts',
      active.buffer.getRevision(),
      [
        provenance('file:///src/active.ts', active.buffer),
        provenance('file:///src/secondary.ts', secondary.buffer),
      ],
    ),
  )

  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

  await expect(pending).resolves.toEqual({ status: 'applied' })
  expect(batchRpcCount).toBe(1)
  expect(active.buffer.materializeFullText()).toBe('const next = 1\n// unsaved\n')
  expect(secondary.buffer.materializeFullText()).toBe('const next = 2\n')
  expect(await readFile(path.join(server.root, 'src/active.ts'), 'utf8')).toBe('const old = 1\n')
  expect(await readFile(path.join(server.root, 'src/secondary.ts'), 'utf8')).toBe('const old = 2\n')
  expect(await readFile(path.join(server.root, 'src/unopened.ts'), 'utf8')).toBe('const next = 3\n')
})

test('upfront stale preflight rejects with zero target writes across unopened files', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/first.ts'), 'const old = 1\n')
  await writeFile(path.join(server.root, 'src/second.ts'), 'const old = 2\n')

  const harness = createHarness()
  onTestFinished(() => cleanupHarness(harness))

  const pending = harness.service.onApplyWorkspaceEdit(
    request(
      [textOp('file:///src/first.ts', 'next', null), textOp('file:///src/second.ts', 'next', null)],
      'file:///src/first.ts',
    ),
  )

  await waitForPhase(harness.service, 'awaiting-confirmation')
  // Mutate the second file externally before confirmation so server preflight rejects the batch.
  await writeFile(path.join(server.root, 'src/second.ts'), 'const external = 99\n')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

  await expect(pending).resolves.toMatchObject({ status: 'failed' })
  expect(harness.service.getSnapshot().phase).toBe('stale')
  // First target was NOT written because upfront preflight caught the stale second target.
  expect(await readFile(path.join(server.root, 'src/first.ts'), 'utf8')).toBe('const old = 1\n')
  expect(await readFile(path.join(server.root, 'src/second.ts'), 'utf8')).toBe(
    'const external = 99\n',
  )
})

test('later atomic rename failure returns an accurate typed partial outcome', async () => {
  await withCustomServer(failingSecondRenameDriver(), async (server) => {
    await mkdir(path.join(server.root, 'src'), { recursive: true })
    await writeFile(path.join(server.root, 'src/first.ts'), 'const old = 1\n')
    await writeFile(path.join(server.root, 'src/second.ts'), 'const old = 2\n')
    await writeFile(path.join(server.root, 'src/third.ts'), 'const old = 3\n')

    const harness = createHarness()
    try {
      const pending = harness.service.onApplyWorkspaceEdit(
        request(
          [
            textOp('file:///src/first.ts', 'next', null),
            textOp('file:///src/second.ts', 'next', null),
            textOp('file:///src/third.ts', 'next', null),
          ],
          'file:///src/first.ts',
        ),
      )

      await waitForPhase(harness.service, 'awaiting-confirmation')
      harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

      await expect(pending).resolves.toMatchObject({ status: 'failed' })
      expect(harness.service.getSnapshot().phase).toBe('partial')
      expect(harness.service.getSnapshot().partial).toMatchObject({
        appliedPaths: [filesystemPath('src/first.ts')],
        failed: { path: filesystemPath('src/second.ts') },
        unattemptedCount: 1,
      })
      expect(await readFile(path.join(server.root, 'src/first.ts'), 'utf8')).toBe(
        'const next = 1\n',
      )
      expect(await readFile(path.join(server.root, 'src/second.ts'), 'utf8')).toBe(
        'const old = 2\n',
      )
      expect(await readFile(path.join(server.root, 'src/third.ts'), 'utf8')).toBe('const old = 3\n')
    } finally {
      cleanupHarness(harness)
    }
  })
})

test('commits create, edit, and rename in order and undoes/redoes while stamps match', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/old.ts'), 'const old = 1\n')
  await writeFile(path.join(server.root, 'src/remove.ts'), 'bye\n')

  const harness = createHarness()
  onTestFinished(() => cleanupHarness(harness))

  const pending = harness.service.onApplyWorkspaceEdit(
    request(
      [
        {
          ignoreIfExists: false,
          kind: 'create',
          overwrite: false,
          uri: 'file:///src/created.ts',
        },
        {
          edits: [
            {
              newText: 'hello\n',
              range: { end: { character: 0, line: 0 }, start: { character: 0, line: 0 } },
            },
          ],
          kind: 'text-document',
          uri: 'file:///src/created.ts',
          version: null,
        },
        {
          ignoreIfExists: false,
          kind: 'rename',
          newUri: 'file:///src/renamed.ts',
          oldUri: 'file:///src/old.ts',
          overwrite: false,
        },
      ],
      'file:///src/old.ts',
    ),
  )

  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
  await expect(pending).resolves.toEqual({ status: 'applied' })

  expect(await readFile(path.join(server.root, 'src/created.ts'), 'utf8')).toBe('hello\n')
  expect(await readFile(path.join(server.root, 'src/renamed.ts'), 'utf8')).toBe('const old = 1\n')
  await expect(stat(path.join(server.root, 'src/old.ts'))).rejects.toThrow()

  await expect(harness.service.undo()).resolves.toBe(true)
  expect(await readFile(path.join(server.root, 'src/old.ts'), 'utf8')).toBe('const old = 1\n')
  await expect(stat(path.join(server.root, 'src/created.ts'))).rejects.toThrow()
  await expect(stat(path.join(server.root, 'src/renamed.ts'))).rejects.toThrow()

  await expect(harness.service.redo()).resolves.toBe(true)
  expect(await readFile(path.join(server.root, 'src/created.ts'), 'utf8')).toBe('hello\n')
  expect(await readFile(path.join(server.root, 'src/renamed.ts'), 'utf8')).toBe('const old = 1\n')

  // External change blocks guarded undo.
  await writeFile(path.join(server.root, 'src/created.ts'), 'external\n')
  await expect(harness.service.undo()).resolves.toBe(false)
  expect(harness.service.getSnapshot().phase).toBe('stale')

  // Delete applies cleanly and can be undone while no external write touched its path.
  const del = harness.service.onApplyWorkspaceEdit(
    request(
      [
        {
          ignoreIfNotExists: false,
          kind: 'delete',
          recursive: false,
          uri: 'file:///src/remove.ts',
        },
      ],
      'file:///src/remove.ts',
    ),
  )
  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
  await expect(del).resolves.toEqual({ status: 'applied' })
  await expect(stat(path.join(server.root, 'src/remove.ts'))).rejects.toThrow()
  await expect(harness.service.undo()).resolves.toBe(true)
  expect(await readFile(path.join(server.root, 'src/remove.ts'), 'utf8')).toBe('bye\n')
})

test('preserves old disk bytes for open edit then rename until explicit save', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/open.ts'), 'const old = 1\n')

  const harness = createHarness()
  onTestFinished(() => cleanupHarness(harness))
  const live = await openDocument(harness, 'src/open.ts')

  const pending = harness.service.onApplyWorkspaceEdit(
    request(
      [
        textOp('file:///src/open.ts', 'next', live.buffer.getRevision()),
        {
          ignoreIfExists: false,
          kind: 'rename',
          newUri: 'file:///src/moved.ts',
          oldUri: 'file:///src/open.ts',
          overwrite: false,
        },
      ],
      'file:///src/open.ts',
      live.buffer.getRevision(),
      [provenance('file:///src/open.ts', live.buffer)],
    ),
  )

  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
  await expect(pending).resolves.toEqual({ status: 'applied' })

  // Disk moved the old saved bytes; live buffer holds the unsaved edit at the new path.
  expect(await readFile(path.join(server.root, 'src/moved.ts'), 'utf8')).toBe('const old = 1\n')
  const movedLive = harness.store
    .getState()
    .getLiveEditorDocument(fileDocumentKey(filesystemPath('src/moved.ts')))
  expect(movedLive?.buffer).toBe(live.buffer)
  expect(movedLive?.buffer.materializeFullText()).toBe('const next = 1\n')
  expect(movedLive?.buffer.isDirty()).toBe(true)

  await harness.fileSync.save(movedLive!)
  expect(await readFile(path.join(server.root, 'src/moved.ts'), 'utf8')).toBe('const next = 1\n')
  expect(movedLive?.buffer.isDirty()).toBe(false)
})

test('rejects unsupported scheme, outside-root symlink, and dirty destructive resource', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/dirty.ts'), 'const a = 1\n')
  const outsideFile = path.join(tmpdir(), `batch-outside-${Date.now()}.txt`)
  await writeFile(outsideFile, 'secret\n')
  await symlink(outsideFile, path.join(server.root, 'src/escape.ts'))

  const harness = createHarness()
  onTestFinished(() => cleanupHarness(harness))
  const dirty = await openDocument(harness, 'src/dirty.ts')
  createEditorBufferSession(dirty.buffer).applyText('// dirty\n')

  await expect(
    harness.service.onApplyWorkspaceEdit(
      request([textOp('untitled:///foo.ts', 'x', null)], 'untitled:///foo.ts'),
    ),
  ).resolves.toMatchObject({ status: 'failed' })

  const symlinkPending = harness.service.onApplyWorkspaceEdit(
    request([textOp('file:///src/escape.ts', 'x', null)], 'file:///src/escape.ts'),
  )
  await expect(symlinkPending).resolves.toMatchObject({ status: 'failed' })
  expect(await readFile(outsideFile, 'utf8')).toBe('secret\n')

  await expect(
    harness.service.onApplyWorkspaceEdit(
      request(
        [
          {
            ignoreIfNotExists: false,
            kind: 'delete',
            recursive: false,
            uri: 'file:///src/dirty.ts',
          },
        ],
        'file:///src/dirty.ts',
      ),
    ),
  ).resolves.toMatchObject({ code: 'dirty-destructive-target', status: 'failed' })
  expect(await readFile(path.join(server.root, 'src/dirty.ts'), 'utf8')).toBe('const a = 1\n')
})

test('keeps destructive LSP create-overwrite and rename-overwrite out of reversible undo history', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/existing.ts'), 'original-existing\n')
  await writeFile(path.join(server.root, 'src/source.ts'), 'source-body\n')
  await writeFile(path.join(server.root, 'src/target.ts'), 'original-target\n')

  const harness = createHarness()
  onTestFinished(() => cleanupHarness(harness))

  const createOverwrite = harness.service.onApplyWorkspaceEdit(
    request(
      [
        {
          ignoreIfExists: false,
          kind: 'create',
          overwrite: true,
          uri: 'file:///src/existing.ts',
        },
        {
          edits: [
            {
              newText: 'replaced\n',
              range: { end: { character: 0, line: 0 }, start: { character: 0, line: 0 } },
            },
          ],
          kind: 'text-document',
          uri: 'file:///src/existing.ts',
          version: null,
        },
      ],
      'file:///src/existing.ts',
    ),
  )
  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
  await expect(createOverwrite).resolves.toEqual({ status: 'applied' })
  expect(await readFile(path.join(server.root, 'src/existing.ts'), 'utf8')).toBe('replaced\n')
  expect(harness.service.getSnapshot().canUndo).toBe(false)
  await expect(harness.service.undo()).resolves.toBe(false)
  expect(await readFile(path.join(server.root, 'src/existing.ts'), 'utf8')).toBe('replaced\n')

  const renameOverwrite = harness.service.onApplyWorkspaceEdit(
    request(
      [
        {
          ignoreIfExists: false,
          kind: 'rename',
          newUri: 'file:///src/target.ts',
          oldUri: 'file:///src/source.ts',
          overwrite: true,
        },
      ],
      'file:///src/source.ts',
    ),
  )
  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
  await expect(renameOverwrite).resolves.toEqual({ status: 'applied' })
  expect(await readFile(path.join(server.root, 'src/target.ts'), 'utf8')).toBe('source-body\n')
  expect(harness.service.getSnapshot().canUndo).toBe(false)
  await expect(harness.service.undo()).resolves.toBe(false)
  expect(await readFile(path.join(server.root, 'src/target.ts'), 'utf8')).toBe('source-body\n')
})

test('routes LSP rename and undo through renameDocumentPath so tabs and selection follow', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/before.ts'), 'export const a = 1\n')

  const observedRenames: Array<{ from: string; to: string }> = []
  const harness = createHarness({
    renameDocumentPath: (from, to, store) => {
      observedRenames.push({ from, to })
      return store.getState().renameLiveEditorDocumentPath(from, to)
    },
  })
  onTestFinished(() => cleanupHarness(harness))
  await openDocument(harness, 'src/before.ts')

  const pending = harness.service.onApplyWorkspaceEdit(
    request(
      [
        {
          ignoreIfExists: false,
          kind: 'rename',
          newUri: 'file:///src/after.ts',
          oldUri: 'file:///src/before.ts',
          overwrite: false,
        },
      ],
      'file:///src/before.ts',
    ),
  )
  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
  await expect(pending).resolves.toEqual({ status: 'applied' })
  expect(observedRenames).toEqual([{ from: 'src/before.ts', to: 'src/after.ts' }])

  await expect(harness.service.undo()).resolves.toBe(true)
  expect(observedRenames).toEqual([
    { from: 'src/before.ts', to: 'src/after.ts' },
    { from: 'src/after.ts', to: 'src/before.ts' },
  ])
})

test('watcher delivery preserves a dirty destination buffer after partial undo leaves rename unclaimed', async ({
  server,
  onTestFinished,
}) => {
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/a.ts'), 'orig-a\n')

  let batchCount = 0
  let undoWriteId = ''
  const enteredUndo = Promise.withResolvers<void>()
  const releaseUndo = Promise.withResolvers<void>()
  const baseClient = createInProcessClient(server)
  const observed = createObservedInProcessClient(server, async (req) => {
    if (new URL(req.url).pathname !== '/fs/batch-edit') return
    batchCount += 1
    if (batchCount !== 2) return
    const body = (await req.clone().json()) as { writeId?: string }
    undoWriteId = body.writeId ?? ''
    enteredUndo.resolve()
    await releaseUndo.promise
  })
  const previous = getClient()
  setClient(observed)
  onTestFinished(() => setClient(previous))

  const runtime = await createAddressTestRuntime(observed)
  const store = runtime.editor.documentStore
  const queryClient = runtime.application.getSnapshot().queryClient
  const fileSync = new FileSyncService(store, queryClient, createFileSyncPorts(observed))
  const service = new WorkspaceEditService({
    documentStore: store,
    fileSync,
    getRoot: () => ({
      generation: 1,
      path: filesystemPath(''),
      uriPath: filesystemPath('/'),
      workspacePath: filesystemPath(''),
    }),
    owner: { environmentId: runtime.environmentId, machine: null },
  })
  onTestFinished(() => service.dispose())
  const liveAFile = await fetchFile(
    filesystemPath('src/a.ts'),
    new AbortController().signal,
    observed,
  )
  const liveA = store.getState().ensureLiveEditorDocument(liveAFile)

  const pending = service.onApplyWorkspaceEdit(
    request(
      [
        {
          ignoreIfExists: false,
          kind: 'rename',
          newUri: 'file:///src/b.ts',
          oldUri: 'file:///src/a.ts',
          overwrite: false,
        },
      ],
      'file:///src/a.ts',
    ),
  )
  await waitForPhase(service, 'awaiting-confirmation')
  service.confirmPreview(service.getSnapshot().preview!.operationId)
  await expect(pending).resolves.toEqual({ status: 'applied' })
  expect(
    store.getState().getLiveEditorDocument(fileDocumentKey(filesystemPath('src/b.ts')))?.buffer,
  ).toBe(liveA.buffer)

  const undoPromise = service.undo()
  await enteredUndo.promise

  // While inverse b.ts -> a.ts is in flight on disk, open and dirty a different buffer at src/a.ts.
  const intruder = store.getState().ensureLiveEditorDocument({
    content: 'new-a\n',
    encoding: 'utf-8',
    kind: 'text',
    mtimeMs: Date.now(),
    path: 'src/a.ts',
    size: 6,
    version: 'local-intruder-v1',
  })
  createEditorBufferSession(intruder.buffer).applyText('unsaved-')
  const intruderText = intruder.buffer.materializeFullText()
  releaseUndo.resolve()

  await expect(undoPromise).resolves.toBe(false)
  expect(service.getSnapshot().phase).toBe('partial')
  expect(
    service.isOwnEvent({
      oldPath: 'src/b.ts',
      path: 'src/a.ts',
      type: 'renamed',
      writeId: undoWriteId,
    }),
  ).toBe(false)

  // Replay the unclaimed rename event through the production watcher planner and executor.
  const conflictStore = runtime.editor.conflictStore
  const scope = createWideEventScope({ action: 'test.watcher-rename', area: 'workspace-events' })
  const documents = store.getState()
  const aDisk = await fetchFile(
    filesystemPath('src/a.ts'),
    new AbortController().signal,
    baseClient,
  )
  await applyWorkspaceEvents({
    acquireSnapshotComparison: documents.acquireSnapshotComparison,
    conflictStore,
    dirtyDocumentKeys: documents.dirtyDocumentKeys,
    discardLiveEditorDocument: (document) =>
      documents.deleteLiveEditorDocument(documentKey(document)),
    ensureUnsyncedEditorDocument: documents.ensureUnsyncedEditorDocument,
    events: [
      {
        oldPath: 'src/b.ts',
        path: 'src/a.ts',
        type: 'renamed',
        version: aDisk.version,
        writeId: undoWriteId,
      },
    ],
    forceReplaceLiveEditorDocument: documents.forceReplaceLiveEditorDocument,
    getLiveEditorDocument: documents.getLiveEditorDocument,
    setFileOrphaned: documents.setFileOrphaned,
    isOwnWorkspaceEditEvent: (event) => service.isOwnEvent(event),
    openFilePaths: ['src/b.ts', 'src/a.ts'],
    queryClient,
    renameLiveEditorDocument: documents.renameLiveEditorDocumentPath,
    rootPath: '',
    scheduleGitInvalidation: () => undefined,
    scope,
    selectContent: () => undefined,
    signal: new AbortController().signal,
  })
  scope.end()

  const finalState = store.getState()
  const finalA = finalState.getLiveEditorDocument(fileDocumentKey(filesystemPath('src/a.ts')))
  const finalB = finalState.getLiveEditorDocument(fileDocumentKey(filesystemPath('src/b.ts')))
  expect(finalA?.buffer).toBe(intruder.buffer)
  expect(finalA?.buffer.materializeFullText()).toBe(intruderText)
  expect(finalB?.sync).toMatchObject({ kind: 'file', orphaned: true })
  expect(Object.values(conflictStore.getState().conflicts)).toContainEqual(
    expect.objectContaining({
      eventType: 'changed',
      localPath: 'src/a.ts',
    }),
  )
  conflictStore.getState().clearConflicts()
})

test('rename followed by a destination change in the same batch detects a conflict on a dirty destination with a fresh cached snapshot', async ({
  server,
  onTestFinished,
}) => {
  await mkdir(path.join(server.root, 'src'), { recursive: true })
  await writeFile(path.join(server.root, 'src/a.ts'), 'const value = 1\n')

  const baseClient = createInProcessClient(server)
  const runtime = await createAddressTestRuntime(baseClient)
  const queryClient = runtime.application.getSnapshot().queryClient
  const store = runtime.editor.documentStore
  const conflictStore = runtime.editor.conflictStore
  onTestFinished(() => {
    conflictStore.getState().clearConflicts()
  })

  const initialFile = await fetchFile(
    filesystemPath('src/a.ts'),
    new AbortController().signal,
    baseClient,
  )
  setFileSnapshotQueryData(queryClient, initialFile, { updatedAt: Date.now() })
  const live = store.getState().ensureLiveEditorDocument(initialFile)
  createEditorBufferSession(live.buffer).applyText('local-')

  await writeFile(path.join(server.root, 'src/a.ts'), 'const value = 2\n')
  const updatedFile = await fetchFile(
    filesystemPath('src/a.ts'),
    new AbortController().signal,
    baseClient,
  )
  expect(updatedFile.version).not.toBe(initialFile.version)

  const documents = store.getState()
  const scope = createWideEventScope({
    action: 'test.watcher-rename-then-change',
    area: 'workspace-events',
  })
  await applyWorkspaceEvents({
    acquireSnapshotComparison: documents.acquireSnapshotComparison,
    conflictStore,
    dirtyDocumentKeys: documents.dirtyDocumentKeys,
    discardLiveEditorDocument: (document) =>
      documents.deleteLiveEditorDocument(documentKey(document)),
    ensureUnsyncedEditorDocument: documents.ensureUnsyncedEditorDocument,
    events: [
      {
        oldPath: 'src/b.ts',
        path: 'src/a.ts',
        type: 'renamed',
        version: initialFile.version,
      },
      {
        path: 'src/a.ts',
        type: 'changed',
        version: updatedFile.version,
      },
    ],
    forceReplaceLiveEditorDocument: documents.forceReplaceLiveEditorDocument,
    getLiveEditorDocument: documents.getLiveEditorDocument,
    isOwnWorkspaceEditEvent: () => false,
    openFilePaths: ['src/a.ts'],
    queryClient,
    renameLiveEditorDocument: documents.renameLiveEditorDocumentPath,
    rootPath: '',
    scheduleGitInvalidation: () => undefined,
    scope,
    selectContent: () => undefined,
    setFileOrphaned: documents.setFileOrphaned,
    signal: new AbortController().signal,
  })
  scope.end()

  expect(Object.values(conflictStore.getState().conflicts)).toContainEqual(
    expect.objectContaining({
      eventType: 'changed',
      localPath: 'src/a.ts',
    }),
  )
})

type IntegrationHarness = ReturnType<typeof createHarness>

function createHarness(
  options: {
    readonly renameDocumentPath?: (
      from: ReturnType<typeof filesystemPath>,
      to: ReturnType<typeof filesystemPath>,
      store: ReturnType<typeof createEditorDocumentStore>,
    ) => unknown
  } = {},
) {
  const client = getClient()
  const store = createEditorDocumentStore({ environmentId: testScopedStorage.environmentId })
  const queryClient = createTestQueryClient()
  const fileSync = new FileSyncService(store, queryClient, createFileSyncPorts(client))
  const renameDocumentPath = options.renameDocumentPath
    ? (from: ReturnType<typeof filesystemPath>, to: ReturnType<typeof filesystemPath>) =>
        options.renameDocumentPath!(from, to, store)
    : undefined
  const service = new WorkspaceEditService({
    documentStore: store,
    fileSync,
    getRoot: () => ({
      generation: 1,
      path: filesystemPath(''),
      uriPath: filesystemPath('/'),
      workspacePath: filesystemPath(''),
    }),
    owner: { environmentId: null, machine: null },
    ...(renameDocumentPath ? { renameDocumentPath } : {}),
  })
  return { client, fileSync, queryClient, service, store }
}

function cleanupHarness(harness: IntegrationHarness): void {
  harness.service.dispose()
  harness.store.getState().disposeEditorDocuments()
  harness.queryClient.clear()
}

async function withCustomServer(
  batchEditDriver: BatchEditDriver,
  run: (server: TestServer) => Promise<void>,
): Promise<void> {
  const server = await makeTestServer({ batchEditDriver, filesystemWatch: false })
  const previous = getClient()
  setClient(createInProcessClient(server))
  try {
    await run(server)
  } finally {
    setClient(previous)
    await server.cleanup()
  }
}

function failingSecondRenameDriver(): BatchEditDriver {
  let failedOnce = false
  return {
    ...defaultBatchEditDriver,
    async rename(from, to) {
      if (!failedOnce && path.basename(to) === 'second.ts') {
        failedOnce = true
        return defaultBatchEditDriver.rename(
          from,
          path.join(path.dirname(to), '.missing', 'second.ts'),
        )
      }
      return defaultBatchEditDriver.rename(from, to)
    },
  }
}

async function openDocument(harness: IntegrationHarness, filePath: string) {
  const file = await fetchFile(
    filesystemPath(filePath),
    new AbortController().signal,
    harness.client,
  )
  return harness.store.getState().ensureLiveEditorDocument(file)
}

function provenance(uri: string, buffer: EditorTextBuffer): WorkspaceTextDocumentProvenance {
  const syncPoint = buffer.getDocumentSyncPoint()
  return {
    sourceRevision: syncPoint.revision,
    sourceSegment: syncPoint.segment,
    textSnapshot: buffer.getTextSnapshot(),
    uri,
    version: buffer.getRevision(),
  }
}

function textOp(uri: string, newText: string, version: number | null): WorkspaceEditOperation {
  return {
    edits: [
      {
        newText,
        range: { end: { character: 9, line: 0 }, start: { character: 6, line: 0 } },
      },
    ],
    kind: 'text-document',
    uri,
    version,
  }
}

function request(
  operations: readonly WorkspaceEditOperation[],
  originUri: string,
  originVersion = 0,
  documents: readonly WorkspaceTextDocumentProvenance[] = [],
): ApplyWorkspaceEditRequest {
  const plan: ParsedWorkspaceEdit = { annotations: new Map(), operations }
  const currentUris = new Set([originUri].concat(documents.map((document) => document.uri)))
  return {
    guard: {
      documents,
      isCurrent: (uri) => currentUris.has(uri),
    },
    label: 'Integration edit',
    logicalRevisionScope: createDocumentLogicalRevisionScope(),
    originUri,
    originVersion,
    plan,
    serverId: 'test-lsp',
    signal: new AbortController().signal,
    source: 'rename',
  }
}

async function waitForPhase(
  service: WorkspaceEditService,
  phase: WorkspaceEditServicePhase,
): Promise<void> {
  if (service.getSnapshot().phase === phase) return
  await new Promise<void>((resolve) => {
    const unsubscribe = service.subscribe(() => {
      if (service.getSnapshot().phase !== phase) return
      unsubscribe()
      resolve()
    })
  })
}
