import { open, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { FileTreeModel } from '@shaulavo/workbench/tree/model'
import { createDocumentLogicalRevisionScope } from '@singapore-editor/core/internals'
import { createEditorBufferSession } from '@singapore-editor/core'
import { matchMutation } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS } from '@workspace/client-core/optimistic/run'
import type { ReactNode } from 'react'

import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import { useEditorRuntime } from '@/features/editor/hooks/use-runtime'
import { useFsActions } from '@/features/workspace/hooks/use-fs-actions'
import {
  fileOperationDocuments,
  reverseLatestFileOperation,
  type FileOperationRuntime,
} from '@/features/workspace/state/file-operations'
import {
  projectedTreeModel,
  resetTreeIntents,
  treeIntents,
} from '@/features/workspace/state/tree-intents'
import { workspaceMutationKeys } from '@/features/workspace/utils/mutation-keys'
import { getClient } from '@/lib/environments/client'
import {
  originForQueryClient,
  registerEnvironmentQueryClient,
} from '@/lib/environments/state/query-clients'
import { activeEditorTab as selectedGroupTab } from '@/lib/documents/utils/groups'
import { filesystemPath } from '@/lib/documents/utils/identity'
import {
  createFileContent,
  ensureFolderPath,
  fetchFile,
  fetchTree,
  statPath,
} from '@/lib/files/file-server'
import { setFileSnapshotQueryData } from '@/lib/files/file-snapshot-query-cache'
import type { TreeEntry } from '@/lib/files/file-system-types'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import { treeModel } from '@/lib/files/tree-model'

import { testDocumentKey, testTabContent } from '../../../../test/factories/document-targets'
import { TestEditorStateProvider } from '../../../../test/factories/editor-state-provider'
import { registerTestWorkspaceAddress } from '../../../../test/factories/workspace-address'
import { expect, test } from '../../../../test/fixtures'
import { AppProviders, createTestQueryClient } from '../../../../test/providers'
import { createObservedInProcessClient, directInProcessFetcher } from '../../../../test/client'
import { installTestClient } from '../../../../test/factories/client-binding'
import {
  prepareTextTarget,
  textChangePreview,
} from '../../../../test/factories/workspace-text-changes'

for (const { isFolder, dirty } of [
  { isFolder: false, dirty: false },
  { isFolder: false, dirty: true },
  { isFolder: true, dirty: true },
]) {
  test(`open tabs follow a tree rename and its undo, directory: ${isFolder}, dirty: ${dirty}`, async ({
    client,
  }) => {
    void client
    await ensureFolderPath(filesystemPath('repo/src'), getClient())
    const from = 'repo/src/a.ts'
    const to = isFolder ? 'repo/renamed/a.ts' : 'repo/src/b.ts'
    await createFileContent(filesystemPath(from), 'original\n', getClient())
    const sibling = 'repo/src/c.ts'
    const unrelated = 'repo/src-other.ts'
    await createFileContent(filesystemPath(sibling), 'sibling\n', getClient())
    await createFileContent(filesystemPath(unrelated), 'unrelated\n', getClient())
    const file = await fetchFile(filesystemPath(from), signal(), getClient())
    const harness = await renderFsActions('repo')
    const { documentStore, workspaceStore } = harness.result.current.runtime
    setFileSnapshotQueryData(harness.queryClient, file)
    await act(async () => {
      await harness.result.current.commands.openFileSurface(filesystemPath(sibling))
      await harness.result.current.commands.openFileSurface(filesystemPath(unrelated))
      await harness.result.current.commands.openFileSurface(filesystemPath(from))
    })
    const tabId = (selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)?.id ??
      null)!
    const view = documentStore.getState().ensureEditorView(tabId, file)
    if (dirty)
      act(() => {
        createEditorBufferSession(view.buffer, view.view).applyText('unsaved\n')
      })
    const text = view.buffer.materializeFullText()

    await runFileOp(harness, () =>
      harness.result.current.commitRename(
        isFolder ? 'src' : 'src/a.ts',
        isFolder ? 'renamed' : 'src/b.ts',
      ),
    )

    expect(workspaceStore.getState().selectedTabContent).toEqual(testTabContent(to))
    expect(workspaceStore.getState().openTabContents).toEqual(
      [isFolder ? 'repo/renamed/c.ts' : sibling, unrelated, to].map((p) => testTabContent(p)),
    )
    expect(workspaceStore.getState().editorHistory).toContainEqual(testTabContent(to))
    expect(workspaceStore.getState().editorHistory).not.toContainEqual(testTabContent(from))
    expect(
      selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)?.id ?? null,
    ).toBe(tabId)
    expect(documentStore.getState().getLiveEditorDocument(testDocumentKey(from))).toBeNull()
    expect(documentStore.getState().getLiveEditorDocument(testDocumentKey(to))?.buffer).toBe(
      view.buffer,
    )
    expect(view.buffer.materializeFullText()).toBe(text)
    expect(documentStore.getState().dirtyDocumentKeys.has(testDocumentKey(to))).toBe(dirty)
    expect(harness.queryClient.getQueryData(fileSystemKeys.fileSnapshot(from))).toBeUndefined()
    expect(harness.queryClient.getQueryData(fileSystemKeys.fileSnapshot(to))).toMatchObject({
      path: to,
    })
    await expect(readContent(to)).resolves.toBe('original\n')
    await expect(treePaths('repo')).resolves.not.toContain(from)

    await act(async () => {
      expect(await reverseLatestFileOperation(harness.fileOperations(), 'undo')).toBe(true)
    })
    expect(workspaceStore.getState().selectedTabContent).toEqual(testTabContent(from))
    expect(documentStore.getState().getLiveEditorDocument(testDocumentKey(from))?.buffer).toBe(
      view.buffer,
    )
    expect(view.buffer.materializeFullText()).toBe(text)
    expect(documentStore.getState().dirtyDocumentKeys.has(testDocumentKey(from))).toBe(dirty)
    await expect(readContent(from)).resolves.toBe('original\n')

    await act(async () => {
      expect(await reverseLatestFileOperation(harness.fileOperations(), 'redo')).toBe(true)
    })
    expect(workspaceStore.getState().selectedTabContent).toEqual(testTabContent(to))
    await act(async () => {
      expect(await harness.result.current.runtime.saveService.save(testDocumentKey(to))).toBe(true)
    })
    await expect(readContent(to)).resolves.toBe(text)

    harness.cleanUp()
  })
}

test('records create, rename, and single-file duplicate in undo history and omits permanent delete and recursive copy', async ({
  client,
}) => {
  void client
  await ensureFolderPath(filesystemPath('repo/folder'), getClient())
  await createFileContent(filesystemPath('repo/folder/inside.ts'), 'inside\n', getClient())
  await createFileContent(filesystemPath('repo/rename.ts'), 'rename\n', getClient())
  await createFileContent(filesystemPath('repo/copy.ts'), 'copy\n', getClient())
  await createFileContent(filesystemPath('repo/delete.ts'), 'delete\n', getClient())
  const harness = await renderFsActions('repo')

  await runFileOp(harness, () => {
    harness.result.current.actions.createEntry('', false)
    harness.result.current.commitCreate('', 'file', 'created.ts')
  })
  await runFileOp(harness, () => {
    harness.result.current.commitRename('rename.ts', 'renamed.ts')
  })
  await runFileOp(harness, () => harness.result.current.actions.duplicateEntry('copy.ts', false))

  await expect(readContent('repo/created.ts')).resolves.toBe('')
  await expect(readContent('repo/renamed.ts')).resolves.toBe('rename\n')
  await expect(readContent('repo/copy copy.ts')).resolves.toBe('copy\n')

  // Recursive directory duplicate runs in one batch call and does not enter undo history.
  await runFileOp(harness, () => harness.result.current.actions.duplicateEntry('folder', true))
  await expect(readContent('repo/folder copy/inside.ts')).resolves.toBe('inside\n')

  // Permanent delete removes immediately after one upfront confirmation without adding to undo.
  act(() => {
    harness.result.current.actions.requestDelete({
      isDirectory: false,
      name: 'delete.ts',
      path: filesystemPath('repo/delete.ts'),
    })
  })
  await waitFor(() => expect(harness.result.current.deleteDialog.targets).toHaveLength(1))
  act(() => {
    harness.result.current.deleteDialog.onConfirm()
  })
  await waitFor(async () => expect(await treePaths('repo')).not.toContain('repo/delete.ts'))
  const afterDelete = treeModel(
    await fetchTree(harness.rootPath, signal(), getClient()),
    harness.rootPath,
  )
  act(() => {
    harness.queryClient.setQueryData(fileSystemKeys.tree(harness.rootPath), afterDelete)
  })
  await waitFor(() => expect(harness.result.current.deleteDialog.targets).toEqual([]))

  for (let index = 0; index < 3; index += 1) {
    await act(async () => {
      expect(await reverseLatestFileOperation(harness.fileOperations(), 'undo')).toBe(true)
    })
  }
  await act(async () => {
    expect(await reverseLatestFileOperation(harness.fileOperations(), 'undo')).toBe(false)
  })
  expect(harness.result.current.runtime.workspaceEditService.getSnapshot().canFileUndo).toBe(false)
  expect(harness.result.current.runtime.workspaceEditService.getSnapshot().canFileRedo).toBe(true)

  const paths = await treePaths('repo')
  expect(paths).toContain('repo/copy.ts')
  expect(paths).toContain('repo/rename.ts')
  expect(paths).not.toContain('repo/created.ts')
  expect(paths).not.toContain('repo/renamed.ts')
  expect(paths).not.toContain('repo/copy copy.ts')
  expect(paths).not.toContain('repo/delete.ts')
  expect(paths).toContain('repo/folder copy')
  await expect(readContent('repo/folder copy/inside.ts')).resolves.toBe('inside\n')

  harness.cleanUp()
})

test('a dragged selection moves as one undoable batch operation', async ({ client }) => {
  void client
  await ensureFolderPath(filesystemPath('repo/target'), getClient())
  await ensureFolderPath(filesystemPath('repo/two'), getClient())
  await createFileContent(filesystemPath('repo/one.ts'), 'one\n', getClient())
  await createFileContent(filesystemPath('repo/two/nested.ts'), 'nested\n', getClient())
  const harness = await renderFsActions('repo')

  await runFileOp(harness, () =>
    harness.result.current.actions.moveEntries([
      { fromTreePath: 'one.ts', toTreePath: 'target/one.ts' },
      { fromTreePath: 'two', toTreePath: 'target/two' },
    ]),
  )
  await expect(readContent('repo/target/two/nested.ts')).resolves.toBe('nested\n')

  await act(async () => {
    expect(await reverseLatestFileOperation(harness.fileOperations(), 'undo')).toBe(true)
  })
  await expect(readContent('repo/one.ts')).resolves.toBe('one\n')
  await expect(readContent('repo/two/nested.ts')).resolves.toBe('nested\n')

  harness.cleanUp()
})

test('withdraws the projected rename when the batch edit refuses an occupied destination', async ({
  client,
}) => {
  void client
  await ensureFolderPath(filesystemPath('repo'), getClient())
  await createFileContent(filesystemPath('repo/old.ts'), 'old\n', getClient())
  const harness = await renderFsActions('repo')
  // Lands after the tree loaded, so the tree still thinks the name is free.
  await createFileContent(filesystemPath('repo/new.ts'), 'someone else\n', getClient())
  const rootPath = filesystemPath('repo')

  act(() => {
    harness.result.current.commitRename('old.ts', 'new.ts')
  })

  await waitFor(() => expect(harness.queryClient.isMutating()).toBe(0))
  expect(treeIntents.getState().active).toHaveLength(0)
  expect(treeIntents.getState().failed).toHaveLength(0)
  expect(projectedTreeModel(harness.model, rootPath)).toBe(harness.model)
  await expect(readContent('repo/old.ts')).resolves.toBe('old\n')
  await expect(readContent('repo/new.ts')).resolves.toBe('someone else\n')
  expect(harness.result.current.runtime.workspaceEditService.getSnapshot().canFileUndo).toBe(false)

  harness.cleanUp()
})

test('deletes permanently after one upfront confirmation without adding to undo history', async ({
  client,
  server,
}) => {
  void client
  await ensureFolderPath(filesystemPath('repo/big'), getClient())
  await createFileContent(filesystemPath('repo/big/small.ts'), 'small\n', getClient())
  const sparse = await open(path.join(server.root, 'repo/big/sparse.bin'), 'w')
  await sparse.truncate(129 * 1024 * 1024)
  await sparse.close()
  const harness = await renderFsActions('repo')

  act(() => {
    harness.result.current.actions.requestDelete({
      isDirectory: true,
      name: 'big',
      path: filesystemPath('repo/big'),
    })
  })
  await waitFor(() => expect(harness.result.current.deleteDialog.targets).toHaveLength(1))

  act(() => {
    harness.result.current.deleteDialog.onConfirm()
  })
  await waitFor(async () => expect(await treePaths('repo')).not.toContain('repo/big'))
  expect(harness.result.current.runtime.workspaceEditService.getSnapshot().canFileUndo).toBe(false)

  harness.cleanUp()
})

for (const stalled of ['stat', 'reply'] as const) {
  test(`the first permanent delete can settle with its ${stalled} stalled`, async ({
    client,
    server,
    onTestFinished,
  }) => {
    await ensureFolderPath(filesystemPath('repo'), client)
    const sparse = await open(path.join(server.root, 'repo/large.bin'), 'w')
    try {
      await sparse.truncate(129 * 1024 * 1024)
    } finally {
      await sparse.close()
    }
    await createFileContent(filesystemPath('repo/second.txt'), 'second', client)
    await createFileContent(filesystemPath('repo/edit.ts'), 'needle', client)
    const harness = await renderFsActions('repo')
    onTestFinished(harness.cleanUp)
    const { workspaceEditService } = harness.result.current.runtime
    await prepareRedo(workspaceEditService)
    expect(workspaceEditService.getSnapshot().canRedo).toBe(true)
    const held = Promise.withResolvers<Request>()
    const release = Promise.withResolvers<void>()
    onTestFinished(() => release.resolve())
    let dropped = false
    const lossyClient = createObservedInProcessClient(server, async (request) => {
      const url = new URL(request.url)
      if (
        stalled === 'stat' &&
        dropped &&
        url.pathname === '/fs/stat' &&
        url.searchParams.get('path') === 'repo/large.bin'
      ) {
        held.resolve(request)
        await waitForAbortOrRelease(request, release.promise)
      }
      if (dropped || url.pathname !== '/fs/delete') return
      const response = await client.fs.delete.post({ path: 'repo/large.bin' })
      expect(response.status).toBe(200)
      dropped = true
      if (stalled === 'reply') {
        held.resolve(request)
        await waitForAbortOrRelease(request, release.promise)
      }
      throw new TypeError('Failed to fetch')
    })
    registerEnvironmentQueryClient(
      harness.queryClient,
      originForQueryClient(harness.queryClient),
      lossyClient,
    )

    act(() => {
      harness.result.current.actions.requestDeleteMany(
        ['large.bin', 'second.txt'].map((name) => ({
          isDirectory: false,
          name,
          path: filesystemPath(`repo/${name}`),
        })),
      )
    })
    act(() => {
      harness.result.current.deleteDialog.onConfirm()
    })
    await waitFor(async () => expect(await treePaths('repo')).toEqual(['repo/edit.ts']), {
      timeout: DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS + 5_000,
    })
    const model = treeModel(await fetchTree(harness.rootPath, signal(), client), harness.rootPath)
    act(() => {
      harness.queryClient.setQueryData(fileSystemKeys.tree(harness.rootPath), model)
    })
    await waitFor(() => expect(harness.result.current.deleteDialog.targets).toEqual([]))
    expect(dropped).toBe(true)
    expect((await held.promise).signal.aborted).toBe(true)
    expect(workspaceEditService.getSnapshot().canRedo).toBe(false)
  })
}

test('a tree-confirmed final permanent delete settles edit history before closing', async ({
  client,
  server,
  onTestFinished,
}) => {
  await ensureFolderPath(filesystemPath('repo'), client)
  const target = filesystemPath('repo/large.bin')
  const sparse = await open(path.join(server.root, target), 'w')
  try {
    await sparse.truncate(129 * 1024 * 1024)
  } finally {
    await sparse.close()
  }
  await createFileContent(filesystemPath('repo/edit.ts'), 'needle', client)
  const harness = await renderFsActions('repo')
  onTestFinished(harness.cleanUp)
  const { workspaceEditService } = harness.result.current.runtime
  await prepareRedo(workspaceEditService)
  expect(workspaceEditService.getSnapshot().canRedo).toBe(true)

  let dropped = false
  const lossyClient = createObservedInProcessClient(server, async (request) => {
    const url = new URL(request.url)
    if (dropped && url.pathname === '/fs/stat') throw new TypeError('Failed to fetch')
    if (dropped || url.pathname !== '/fs/delete') return
    expect((await client.fs.delete.post({ path: target })).status).toBe(200)
    dropped = true
    throw new TypeError('Failed to fetch')
  })
  registerEnvironmentQueryClient(
    harness.queryClient,
    originForQueryClient(harness.queryClient),
    lossyClient,
  )
  act(() => {
    harness.result.current.actions.requestDelete({
      isDirectory: false,
      name: 'large.bin',
      path: target,
    })
  })
  act(() => {
    harness.result.current.deleteDialog.onConfirm()
  })
  await waitFor(() => expect(dropped).toBe(true))
  expect(workspaceEditService.canMutateWorkspace()).toBe(false)
  const model = treeModel(await fetchTree(harness.rootPath, signal(), client), harness.rootPath)
  act(() => {
    harness.queryClient.setQueryData(fileSystemKeys.tree(harness.rootPath), model)
  })

  await waitFor(() => expect(harness.result.current.deleteDialog.targets).toEqual([]))
  expect(workspaceEditService.getSnapshot().canRedo).toBe(false)
})

test('a stalled confirmation releases the reservation and settles the confirmed prefix', async ({
  client,
  server,
  onTestFinished,
}) => {
  await ensureFolderPath(filesystemPath('repo'), client)
  await createFileContent(filesystemPath('repo/first.txt'), 'first', client)
  await createFileContent(filesystemPath('repo/edit.ts'), 'needle', client)
  const target = filesystemPath('repo/large.bin')
  const sparse = await open(path.join(server.root, target), 'w')
  try {
    await sparse.truncate(129 * 1024 * 1024)
  } finally {
    await sparse.close()
  }
  const harness = await renderFsActions('repo')
  onTestFinished(harness.cleanUp)
  const { workspaceEditService } = harness.result.current.runtime
  await prepareRedo(workspaceEditService)
  expect(workspaceEditService.getSnapshot().canRedo).toBe(true)

  const statRequest = Promise.withResolvers<Request>()
  const parentRequest = Promise.withResolvers<Request>()
  const releaseParent = Promise.withResolvers<void>()
  onTestFinished(() => releaseParent.resolve())
  let dropped = false
  const lossyClient = createObservedInProcessClient(server, async (request) => {
    const url = new URL(request.url)
    if (url.pathname === '/fs/delete' && (await request.clone().json()).path === target) {
      expect((await client.fs.delete.post({ path: target })).status).toBe(200)
      dropped = true
      throw new TypeError('Failed to fetch')
    }
    if (!dropped) return
    if (url.pathname === '/fs/stat') {
      statRequest.resolve(request)
      throw new TypeError('Failed to fetch')
    }
    if (url.pathname === '/fs/tree') {
      parentRequest.resolve(request)
      await waitForAbortOrRelease(request, releaseParent.promise)
    }
  })
  registerEnvironmentQueryClient(
    harness.queryClient,
    originForQueryClient(harness.queryClient),
    lossyClient,
  )
  act(() => {
    harness.result.current.actions.requestDeleteMany(
      ['first.txt', 'large.bin', 'edit.ts'].map((name) => ({
        isDirectory: false,
        name,
        path: filesystemPath(`repo/${name}`),
      })),
    )
  })
  act(() => {
    harness.result.current.deleteDialog.onConfirm()
  })
  const [stat, parent] = await Promise.all([statRequest.promise, parentRequest.promise])
  expect(workspaceEditService.canMutateWorkspace()).toBe(false)

  await waitFor(
    () =>
      expect(harness.result.current.deleteDialog.targets.map((item) => item.name)).toEqual([
        'large.bin',
        'edit.ts',
      ]),
    {
      timeout: DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS + 5_000,
    },
  )
  expect(stat.signal.aborted).toBe(true)
  expect(parent.signal.aborted).toBe(true)
  expect(workspaceEditService.canMutateWorkspace()).toBe(true)
  expect(workspaceEditService.getSnapshot().canRedo).toBe(false)
  expect(await treePaths('repo')).toEqual(['repo/edit.ts'])
})

async function prepareRedo(
  service: Awaited<
    ReturnType<typeof renderFsActions>
  >['result']['current']['runtime']['workspaceEditService'],
) {
  await act(async () => {
    const pending = service.applyTextChange({
      source: 'search-replace',
      signal: signal(),
      prepare: async (operation) => ({
        label: 'Replace',
        requireConfirmation: true,
        targets: [await prepareTextTarget(operation, 'repo/edit.ts')],
      }),
    })
    service.confirmPreview(await textChangePreview(service))
    expect(await pending).toEqual({ status: 'applied' })
    expect(await service.undo()).toBe(true)
  })
}

async function waitForAbortOrRelease(request: Request, release: Promise<void>) {
  const signal = request.signal
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const abort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([aborted.promise, release])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

test('a window claims the events of its own batch writes and no others', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await ensureFolderPath(filesystemPath('repo'), getClient())
  await createFileContent(filesystemPath('repo/old.ts'), 'old\n', getClient())
  const seenWriteIds: string[] = []
  const observedClient = createObservedInProcessClient(server, async (request) => {
    if (new URL(request.url).pathname !== '/fs/batch-edit') return
    const body = (await request.clone().json()) as { writeId?: string }
    if (body.writeId) seenWriteIds.push(body.writeId)
  })
  const restoreClient = installTestClient(observedClient)
  onTestFinished(restoreClient)
  const harness = await renderFsActions('repo')
  onTestFinished(harness.cleanUp)

  await runFileOp(harness, () => harness.result.current.commitRename('old.ts', 'new.ts'))
  await act(async () => {
    expect(await reverseLatestFileOperation(harness.fileOperations(), 'undo')).toBe(true)
  })
  const service = harness.result.current.runtime.workspaceEditService

  expect(seenWriteIds).toHaveLength(2)
  expect(
    service.isOwnEvent({
      oldPath: 'repo/old.ts',
      path: 'repo/new.ts',
      type: 'renamed',
      writeId: seenWriteIds[0]!,
    }),
  ).toBe(true)
  expect(
    service.isOwnEvent({
      oldPath: 'repo/new.ts',
      path: 'repo/old.ts',
      type: 'renamed',
      writeId: seenWriteIds[1]!,
    }),
  ).toBe(true)
  expect(
    service.isOwnEvent({
      oldPath: 'repo/old.ts',
      path: 'repo/new.ts',
      type: 'renamed',
      writeId: 'other-window:1',
    }),
  ).toBe(false)
})

test('deleting an open file permanently orphans its document', async ({ client }) => {
  void client
  await ensureFolderPath(filesystemPath('repo/dir'), getClient())
  await createFileContent(filesystemPath('repo/dir/open.ts'), 'open\n', getClient())
  const file = await fetchFile(filesystemPath('repo/dir/open.ts'), signal(), getClient())
  const harness = await renderFsActions('repo')
  const { documentStore, workspaceStore } = harness.result.current.runtime
  setFileSnapshotQueryData(harness.queryClient, file)
  await act(async () => {
    await harness.result.current.commands.openFileSurface(file.path)
  })
  const tabId = selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)!.id
  documentStore.getState().ensureEditorView(tabId, file)
  const orphaned = () => {
    const document = documentStore.getState().getLiveEditorDocument(testDocumentKey(file.path))
    return document?.sync.kind === 'file' && document.sync.orphaned
  }

  act(() => {
    harness.result.current.actions.requestDelete({
      isDirectory: true,
      name: 'dir',
      path: filesystemPath('repo/dir'),
    })
  })
  act(() => {
    harness.result.current.deleteDialog.onConfirm()
  })
  await waitFor(() => expect(orphaned()).toBe(true))
  await expect(treePaths('repo')).resolves.not.toContain('repo/dir')

  harness.cleanUp()
})

test('saved rows cannot start mutations until the tree is confirmed', async ({ client }) => {
  await ensureFolderPath(filesystemPath('repo'), client)
  const harness = await renderFsActions('repo')
  act(() => harness.queryClient.removeQueries({ queryKey: fileSystemKeys.tree('repo') }))
  await waitFor(() => expect(harness.result.current.actions.mutationsEnabled).toBe(false))
  act(() => {
    harness.result.current.actions.createEntry('', false)
  })
  expect(harness.tree.getSnapshot().draft).toBeUndefined()
  act(() => {
    harness.queryClient.setQueryData(fileSystemKeys.tree('repo'), harness.model)
  })
  await waitFor(() => expect(harness.result.current.actions.mutationsEnabled).toBe(true))
  harness.cleanUp()
})

test('duplicates text and binary files with full undo and redo replay', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await ensureFolderPath(filesystemPath('repo'), getClient())
  await createFileContent(filesystemPath('repo/note.ts'), 'export const n = 1\n', getClient())
  const binaryBytes = Buffer.from([0x00, 0xff, 0x80, 0xfe, 0x42])
  await writeFile(path.join(server.root, 'repo/icon.bin'), binaryBytes)

  const harness = await renderFsActions('repo')
  onTestFinished(harness.cleanUp)

  // Text duplicate -> Undo -> Redo -> Undo
  await runFileOp(harness, () => harness.result.current.actions.duplicateEntry('note.ts', false))
  await expect(readContent('repo/note copy.ts')).resolves.toBe('export const n = 1\n')
  await act(async () => {
    expect(await reverseLatestFileOperation(harness.fileOperations(), 'undo')).toBe(true)
  })
  await expect(treePaths('repo')).resolves.not.toContain('repo/note copy.ts')
  await act(async () => {
    expect(await reverseLatestFileOperation(harness.fileOperations(), 'redo')).toBe(true)
  })
  await expect(readContent('repo/note copy.ts')).resolves.toBe('export const n = 1\n')

  // Binary duplicate -> Undo -> Redo (must not fail with LOSSY_WRITE_BLOCKED)
  await runFileOp(harness, () => harness.result.current.actions.duplicateEntry('icon.bin', false))
  expect(Buffer.from(await readFile(path.join(server.root, 'repo/icon copy.bin')))).toEqual(
    binaryBytes,
  )
  await act(async () => {
    expect(await reverseLatestFileOperation(harness.fileOperations(), 'undo')).toBe(true)
  })
  await expect(treePaths('repo')).resolves.not.toContain('repo/icon copy.bin')
  await act(async () => {
    expect(await reverseLatestFileOperation(harness.fileOperations(), 'redo')).toBe(true)
  })
  expect(Buffer.from(await readFile(path.join(server.root, 'repo/icon copy.bin')))).toEqual(
    binaryBytes,
  )
})

test('initiating window LSP rename moves the open tab and selection via editor runtime', async ({
  client,
  onTestFinished,
}) => {
  void client
  await ensureFolderPath(filesystemPath('repo'), getClient())
  await createFileContent(filesystemPath('repo/old.ts'), 'export const x = 1\n', getClient())
  const file = await fetchFile(filesystemPath('repo/old.ts'), signal(), getClient())

  const harness = await renderFsActions('repo')
  onTestFinished(harness.cleanUp)
  const { documentStore, workspaceEditService, workspaceStore } = harness.result.current.runtime
  setFileSnapshotQueryData(harness.queryClient, file)
  await act(async () => {
    await harness.result.current.commands.openFileSurface(file.path)
  })
  const tabId = selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)!.id
  documentStore.getState().ensureEditorView(tabId, file)

  const pending = workspaceEditService.onApplyWorkspaceEdit({
    guard: { documents: [], isCurrent: () => true },
    label: 'Rename old.ts',
    logicalRevisionScope: createDocumentLogicalRevisionScope(),
    originUri: 'file:///repo/old.ts',
    originVersion: 0,
    plan: {
      annotations: new Map(),
      operations: [
        {
          ignoreIfExists: false,
          kind: 'rename',
          newUri: 'file:///repo/new.ts',
          oldUri: 'file:///repo/old.ts',
          overwrite: false,
        },
      ],
    },
    serverId: 'test-lsp',
    signal: signal(),
    source: 'rename',
  })
  await waitFor(() =>
    expect(workspaceEditService.getSnapshot().phase).toBe('awaiting-confirmation'),
  )
  await act(async () => {
    workspaceEditService.confirmPreview(workspaceEditService.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })
  })

  const renamedTab = selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)
  expect(renamedTab?.content).toEqual(testTabContent('repo/new.ts'))
  expect(
    documentStore.getState().getLiveEditorDocument(testDocumentKey(filesystemPath('repo/new.ts'))),
  ).toBeDefined()

  await act(async () => {
    await expect(workspaceEditService.undo()).resolves.toBe(true)
  })
  const restoredTab = selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)
  expect(restoredTab?.content).toEqual(testTabContent('repo/old.ts'))
})

test('lost reply on a dirty file rename leaves the watch event unclaimed for recovery', async ({
  client,
  server,
  onTestFinished,
}) => {
  void client
  await ensureFolderPath(filesystemPath('repo'), getClient())
  await createFileContent(filesystemPath('repo/dirty.ts'), 'export const d = 1\n', getClient())
  const file = await fetchFile(filesystemPath('repo/dirty.ts'), signal(), getClient())

  let capturedWriteId = ''
  const directFetch = directInProcessFetcher(server)
  const dropAfterCommit = createObservedInProcessClient(server, async (request) => {
    if (new URL(request.url).pathname !== '/fs/batch-edit') return
    const body = (await request.clone().json()) as { writeId?: string }
    capturedWriteId = body.writeId ?? ''
    // Commit on the real server, then drop the HTTP reply before the client sees it.
    const committed = await directFetch(request.clone())
    expect(committed.ok).toBe(true)
    throw new TypeError('Failed to fetch')
  })
  onTestFinished(installTestClient(dropAfterCommit))

  const harness = await renderFsActions('repo')
  onTestFinished(harness.cleanUp)
  const { documentStore, workspaceEditService, workspaceStore } = harness.result.current.runtime
  setFileSnapshotQueryData(harness.queryClient, file)
  await act(async () => {
    await harness.result.current.commands.openFileSurface(file.path)
  })
  const tabId = selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)!.id
  const live = documentStore.getState().ensureEditorView(tabId, file)
  createEditorBufferSession(live.buffer).applyText('// unsaved\n')

  await runFileOp(harness, () => harness.result.current.commitRename('dirty.ts', 'moved.ts'))

  expect(capturedWriteId).not.toBe('')
  expect(await readFile(path.join(server.root, 'repo/moved.ts'), 'utf8')).toBe(
    'export const d = 1\n',
  )
  // Because the reply was lost, this window never claimed the rename — watcher recovery can act.
  expect(
    workspaceEditService.isOwnEvent({
      oldPath: 'repo/dirty.ts',
      path: 'repo/moved.ts',
      type: 'renamed',
      writeId: capturedWriteId,
    }),
  ).toBe(false)
})

test('confirmation arrival enables saved rows without fetching or a parent rerender', async ({
  client,
}) => {
  await ensureFolderPath(filesystemPath('repo'), client)
  const harness = await renderFsActions('repo', false)
  expect(harness.result.current.actions.mutationsEnabled).toBe(false)
  expect(harness.queryClient.getQueryData(fileSystemKeys.tree('repo'))).toBeUndefined()
  expect(harness.queryClient.isFetching({ queryKey: fileSystemKeys.tree('repo') })).toBe(0)
  act(() => {
    harness.result.current.actions.createEntry('', false)
  })
  expect(harness.tree.getSnapshot().draft).toBeUndefined()
  act(() => {
    harness.queryClient.setQueryData(fileSystemKeys.tree('repo'), harness.model)
  })
  await waitFor(() => expect(harness.result.current.actions.mutationsEnabled).toBe(true))
  act(() => {
    harness.result.current.actions.createEntry('', false)
  })
  expect(harness.tree.getSnapshot().draft).toEqual({ kind: 'file', mode: 'create', parent: '' })
  harness.cleanUp()
})

async function renderFsActions(rootPath: string, confirmed = true) {
  // The queue is global; an earlier test's unacknowledged intents must not leak in.
  resetTreeIntents()
  const model = treeModel(
    await fetchTree(filesystemPath(rootPath), signal(), getClient()),
    rootPath,
  )
  const tree = new FileTreeModel({ compactFolders: true, paths: model.paths })
  const queryClient = createTestQueryClient()
  if (confirmed) queryClient.setQueryData(fileSystemKeys.tree(rootPath), model)

  function Wrapper({ children }: { readonly children: ReactNode }) {
    return (
      <AppProviders queryClient={queryClient}>
        <TestEditorStateProvider>{children}</TestEditorStateProvider>
      </AppProviders>
    )
  }

  const modelRef = { current: model }
  const treeRef = { current: tree }
  const hook = renderHook(
    () => ({
      ...useFsActions({ modelRef, rootPath: filesystemPath(rootPath), treeRef }),
      commands: useEditorCommands(),
      runtime: useEditorRuntime(),
    }),
    { wrapper: Wrapper },
  )
  const root = await statPath(filesystemPath(rootPath), signal(), getClient())
  const workspaceAddress = await registerTestWorkspaceAddress(getClient(), rootPath)
  act(() => {
    hook.result.current.runtime.workspaceStore
      .getState()
      .switchWorkspace({ ...root, name: rootPath, type: 'directory', workspaceAddress })
  })

  function fileOperations(): FileOperationRuntime {
    const { commands, runtime } = hook.result.current
    return {
      documents: fileOperationDocuments({
        documentStore: runtime.documentStore,
        queryClient,
        renameLiveEditorDocument: commands.renameLiveEditorDocument,
        workspaceStore: runtime.workspaceStore,
      }),
      queryClient,
      rootPath: filesystemPath(rootPath),
      workspaceEdits: runtime.workspaceEditService,
    }
  }

  return {
    ...hook,
    fileOperations,
    model,
    queryClient,
    rootPath: filesystemPath(rootPath),
    cleanUp: () => {
      hook.unmount()
      queryClient.clear()
    },
    tree,
  }
}

async function runFileOp(harness: Awaited<ReturnType<typeof renderFsActions>>, action: () => void) {
  const mutations = harness.queryClient.getMutationCache()
  const operation = { mutationKey: workspaceMutationKeys.fileOperation(harness.rootPath) }
  const settled = Promise.withResolvers<void>()
  let started = false
  const unsubscribe = mutations.subscribe((event) => {
    if (event.type === 'added' && matchMutation(treeIntent, event.mutation)) started = true
    if (event.type !== 'updated' || !matchMutation(operation, event.mutation)) return
    if (event.action.type === 'success' || event.action.type === 'error') settled.resolve()
  })
  try {
    await act(async () => {
      action()
      expect(started, 'the action started no tree intent').toBe(true)
      await settled.promise
    })
  } finally {
    unsubscribe()
  }
}

const treeIntent = { mutationKey: ['workspace', 'tree'] }

async function readContent(filePath: string) {
  const result = await fetchFile(filesystemPath(filePath), signal(), getClient())
  return result.content
}

async function treePaths(dirPath: string) {
  const result = await fetchTree(filesystemPath(dirPath), signal(), getClient())
  return flattenedPaths(result.entries)
}

function flattenedPaths(entries: readonly TreeEntry[]) {
  const paths: string[] = []
  for (const entry of entries) {
    paths.push(entry.path)
    if (!entry.children) continue

    paths.push(...flattenedPaths(entry.children))
  }
  return paths
}

function signal() {
  return new AbortController().signal
}
