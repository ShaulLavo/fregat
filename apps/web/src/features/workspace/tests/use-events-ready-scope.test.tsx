import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { act } from '@testing-library/react'
import { vi } from 'vitest'

import { WorkspaceEditorProvider } from '@/app/editor/workspace-provider'
import { applyWorkspaceReady, useWorkspaceEvents } from '@/features/workspace/hooks/use-events'
import { createWideEventScope } from '@/lib/client-logging/wide-event-scope'
import { fileDocument, fileResource, filesystemPath } from '@/lib/documents/utils/identity'
import { documentTab } from '@/lib/documents/utils/tabs'
import { materializeFileSnapshotText, type FileSnapshot } from '@/lib/files/file-snapshot'
import {
  activeFileSnapshotFenceCount,
  fileSnapshotQueryOptions,
} from '@/lib/files/file-snapshot-query-cache'
import type { PickedFsEntry, StatResult } from '@/lib/files/file-system-types'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import { createObservedInProcessClient } from '../../../../test/client'
import { createAddressTestRuntime } from '../../../../test/factories/address-runtime'
import { registerTestWorkspaceAddress } from '../../../../test/factories/workspace-address'
import { expect, test } from '../../../../test/fixtures'
import { renderWithProviders } from '../../../../test/render'

function WorkspaceEventsHost({ rootFolder }: { readonly rootFolder: PickedFsEntry }) {
  useWorkspaceEvents(rootFolder)
  return null
}

function directoryEntry(rootPath: string): PickedFsEntry {
  return {
    birthtimeMs: 0,
    mtimeMs: 0,
    name: rootPath,
    path: filesystemPath(rootPath),
    size: 0,
    type: 'directory',
    version: '',
  }
}

function statEntry(path: string, size: number): StatResult {
  return {
    birthtimeMs: 0,
    mtimeMs: 0,
    path: filesystemPath(path),
    size,
    type: 'file',
    version: `v:${path}`,
  }
}

test('file-stream readiness keeps an unrelated pending hover stat alive and completes its read', async ({
  server,
  onTestFinished,
}) => {
  await mkdir(join(server.root, 'repo/nested'), { recursive: true })
  const hoverPath = filesystemPath('repo/nested/hover.ts')
  const otherPath = filesystemPath('repo/other.ts')
  const sentinelPath = filesystemPath('repo/sentinel.ts')
  await writeFile(join(server.root, hoverPath), 'export const hover = 1\n')
  await writeFile(join(server.root, otherPath), 'export const other = 2\n')

  const statGate = Promise.withResolvers<void>()
  let statCalls = 0
  let readCalls = 0
  let statAborted = false
  const observed = createObservedInProcessClient(server, async (request) => {
    const url = new URL(request.url)
    const target = url.searchParams.get('path')
    if (url.pathname === '/fs/read' && target === hoverPath) {
      readCalls += 1
      return
    }
    if (url.pathname !== '/fs/stat' || target !== hoverPath) return
    statCalls += 1
    request.signal.addEventListener('abort', () => {
      statAborted = true
    })
    await statGate.promise
  })

  const { application, editor } = await createAddressTestRuntime(observed)
  const queryClient = application.getSnapshot().queryClient
  const workspaceAddress = await registerTestWorkspaceAddress(observed, 'repo')
  const rootFolder = { ...directoryEntry('repo'), workspaceAddress }
  editor.workspaceStore.getState().switchWorkspace(rootFolder)
  queryClient.setQueryData(fileSystemKeys.fileMetadata(sentinelPath), statEntry(sentinelPath, 1))

  const rendered = renderWithProviders(
    <WorkspaceEditorProvider runtime={editor}>
      <WorkspaceEventsHost rootFolder={rootFolder} />
    </WorkspaceEditorProvider>,
    { application, command: false, queryClient },
  )
  onTestFinished(() => {
    statGate.resolve()
    rendered.unmount()
  })

  await expect
    .poll(() => queryClient.getQueryState(fileSystemKeys.fileMetadata(sentinelPath))?.isInvalidated)
    .toBe(true)

  const interest = editor.fileOpenIntentOwner.service.prepare({
    path: hoverPath,
    rootPath: rootFolder.path,
    source: 'chat-link',
    trigger: 'hover',
  })
  await expect.poll(() => statCalls).toBe(1)

  queryClient.setQueryData(fileSystemKeys.fileMetadata(otherPath), statEntry(otherPath, 23))
  act(() => {
    editor.workspaceStore.setState({
      openTabContents: [documentTab(fileDocument(fileResource(otherPath)))],
    })
  })
  await expect
    .poll(() => queryClient.getQueryState(fileSystemKeys.fileMetadata(otherPath))?.isInvalidated)
    .toBe(true)

  expect(statAborted).toBe(false)
  statGate.resolve()

  const hoverQueryKey = fileSnapshotQueryOptions(hoverPath).queryKey
  await vi.waitFor(() => {
    expect(queryClient.getQueryData(hoverQueryKey)).toBeDefined()
  })
  expect(statCalls).toBe(1)
  expect(readCalls).toBe(1)
  const snapshot = queryClient.getQueryData<FileSnapshot>(hoverQueryKey)
  expect(snapshot).toBeDefined()
  if (snapshot) {
    expect(materializeFileSnapshotText(snapshot)).toBe('export const hover = 1\n')
  }
  interest.release()
})

test('root-wide ready resync still aborts a pending stat-gated speculative read under the root', async ({
  server,
  onTestFinished,
}) => {
  await mkdir(join(server.root, 'repo/nested'), { recursive: true })
  const hoverPath = filesystemPath('repo/nested/hover.ts')
  await writeFile(join(server.root, hoverPath), 'export const hover = 1\n')

  const statStarted = Promise.withResolvers<void>()
  const statGate = Promise.withResolvers<void>()
  let statAborted = false
  let readCalls = 0
  const observed = createObservedInProcessClient(server, async (request) => {
    const url = new URL(request.url)
    const target = url.searchParams.get('path')
    if (url.pathname === '/fs/read' && target === hoverPath) {
      readCalls += 1
      return
    }
    if (url.pathname !== '/fs/stat' || target !== hoverPath) return
    request.signal.addEventListener('abort', () => {
      statAborted = true
    })
    statStarted.resolve()
    await statGate.promise
  })

  const { application, editor } = await createAddressTestRuntime(observed)
  const queryClient = application.getSnapshot().queryClient
  const owner = editor.fileOpenIntentOwner
  owner.setRoot(filesystemPath('repo'))
  owner.connect()
  onTestFinished(() => {
    statGate.resolve()
  })

  owner.service.prepare({ path: hoverPath, source: 'chat-link', trigger: 'hover' })
  await statStarted.promise

  const documentState = editor.documentStore.getState()
  await applyWorkspaceReady({
    acquireSnapshotComparison: documentState.acquireSnapshotComparison,
    conflictStore: editor.conflictStore,
    dirtyDocumentKeys: documentState.dirtyDocumentKeys,
    discardLiveEditorDocument: () => ({ wasDirty: false }),
    ensureUnsyncedEditorDocument: documentState.ensureUnsyncedEditorDocument,
    forceReplaceLiveEditorDocument: documentState.forceReplaceLiveEditorDocument,
    getLiveEditorDocument: documentState.getLiveEditorDocument,
    openFilePaths: [],
    queryClient,
    renameLiveEditorDocument: () => ({ wasDirty: false }),
    rootPath: 'repo',
    scheduleGitInvalidation: () => undefined,
    scope: createWideEventScope({ action: 'test.ready', area: 'test', path: 'repo' }),
    selectContent: () => undefined,
    setFileOrphaned: documentState.setFileOrphaned,
    signal: new AbortController().signal,
  })
  expect(statAborted).toBe(true)
  statGate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 20))

  expect(readCalls).toBe(0)
  expect(queryClient.getQueryState(fileSnapshotQueryOptions(hoverPath).queryKey)).toBeUndefined()
  expect(activeFileSnapshotFenceCount(queryClient)).toBe(0)
})
