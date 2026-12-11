import { registerTestWorkspaceAddress } from '../../../../test/factories/workspace-address'
import { statPath } from '@/lib/files/file-server'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { makeTestServer } from '../../../../test/server'
import { act, waitFor } from '@testing-library/react'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Button } from '@workspace/ui/components/button'
import { createEditorBufferSession } from '@singapore-editor/core'

import { useSearchBufferRuntime } from '@/features/search/hooks/use-buffer-runtime'
import { useWorkspaceSearchReplace } from '@/features/search/hooks/use-replace'
import { clientOnlyWorkspaceSearchProvider } from '@/features/search/state/buffer-runner'
import { savedDiskVersionForOpenBuffer } from '@/features/search/state/dirty-documents'
import { editorBufferIncarnation } from '@/lib/editor-documents/buffer-incarnation'
import {
  activeServerOrigin,
  getClient,
  setActiveServerOrigin,
  setClient,
} from '@/lib/environments/client'
import { createObservedInProcessClient } from '../../../../test/client'
import { createTestApplicationRuntime } from '../../../../test/factories/application-runtime'
import { installTestClient } from '../../../../test/factories/client-binding'
import { TestEditorStateProvider } from '../../../../test/factories/editor-state-provider'
import { textChangePreview } from '../../../../test/factories/workspace-text-changes'
import { expect, test } from '../../../../test/fixtures'
import { renderWithProviders } from '../../../../test/render'

function diskVersion(text: string) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

test('keeps replacement reads on the original machine when the selection changes', async ({
  server,
  client,
}) => {
  void client
  const otherServer = await makeTestServer()
  const originalOrigin = activeServerOrigin()
  const otherOrigin = 'http://replacement-other.test'
  setActiveServerOrigin(otherOrigin)
  const previousOtherClient = getClient()
  const otherReads: string[] = []
  setClient(
    createObservedInProcessClient(otherServer, (request) => {
      if (new URL(request.url).pathname === '/fs/read') otherReads.push(request.url)
    }),
  )
  setActiveServerOrigin(originalOrigin)

  const originalReads: string[] = []
  const restore = installTestClient(
    createObservedInProcessClient(server, (request) => {
      const url = new URL(request.url)
      if (url.pathname !== '/fs/read') return
      originalReads.push(url.searchParams.get('path') ?? '')
      setActiveServerOrigin(otherOrigin)
    }),
  )
  const root = await statPath(filesystemPath(''), new AbortController().signal, client)
  const workspaceAddress = await registerTestWorkspaceAddress(client, '')
  const paths = ['first.ts', 'second.ts']
  await Promise.all(paths.map((path) => writeFile(join(server.root, path), 'needle')))
  await Promise.all(paths.map((path) => writeFile(join(otherServer.root, path), 'other needle')))
  const application = createTestApplicationRuntime()
  const { editor } = application.getSnapshot()
  const replacement = Promise.withResolvers<void>()
  const stopObservingReplacement = editor.searchBufferStore.subscribe(
    (state) => state.active?.replaceStatus,
    (status, previous) => {
      if (previous === 'running' && status !== 'running') replacement.resolve()
    },
  )

  const view = renderWithProviders(
    <TestEditorStateProvider>
      <ReplaceControl rootPath='' />
    </TestEditorStateProvider>,
    { application },
  )
  try {
    const button = await view.findByRole('button', { name: 'Replace all' })
    act(() => {
      editor.workspaceStore
        .getState()
        .switchWorkspace({ ...root, workspaceAddress, name: 'Root', type: 'directory' })
      const search = editor.searchBufferStore.getState()
      search.prepareBuffer('')
      search.setReplaceText('', 'pin')
      const runId = search.startSearch({
        capture: true,
        path: '',
        query: 'needle',
        includeContent: true,
        limit: 20,
      })
      for (const path of paths) {
        search.appendEvent(runId, {
          type: 'match',
          match: {
            path,
            kind: 'content',
            type: 'file',
            source: 'disk',
            line: 1,
            column: 1,
            endColumn: 7,
            provenance: { kind: 'disk', version: diskVersion('needle') },
          },
        })
      }
      search.appendEvent(runId, {
        type: 'done',
        path: '',
        query: 'needle',
        count: 2,
        truncated: false,
      })
    })
    expect(button).toBeEnabled()
    act(() => button.click())
    const operationId = await textChangePreview(editor.workspaceEditService)
    expect(editor.workspaceEditService.getSnapshot().phase).toBe('awaiting-confirmation')
    await act(async () => {
      editor.workspaceEditService.confirmPreview(operationId)
      await replacement.promise
    })
    expect(editor.searchBufferStore.getState().active?.replaceStatus).toBe('success')
    expect([...new Set(originalReads)]).toEqual(paths)
    expect(
      await Promise.all(paths.map((path) => readFile(join(server.root, path), 'utf8'))),
    ).toEqual(['pin', 'pin'])
    expect(
      await Promise.all(paths.map((path) => readFile(join(otherServer.root, path), 'utf8'))),
    ).toEqual(['other needle', 'other needle'])
    expect(otherReads).toEqual([])
  } finally {
    stopObservingReplacement()
    view.unmount()
    setActiveServerOrigin(otherOrigin)
    setClient(previousOtherClient)
    setActiveServerOrigin(originalOrigin)
    restore()
    await otherServer.cleanup()
  }
})

// A run that fails mid-stream keeps the matches it delivered, so `'error'` must
// not be replaceable.
test('refuses to replace over the partial matches of a failed search', async ({ client }) => {
  void client
  const application = createTestApplicationRuntime()
  const { editor } = application.getSnapshot()
  const search = editor.searchBufferStore.getState()
  search.prepareBuffer('')
  search.setReplaceText('', 'pin')
  const runId = search.startSearch({
    capture: true,
    path: '',
    query: 'needle',
    includeContent: true,
    limit: 20,
  })
  search.appendEvent(runId, {
    type: 'match',
    match: {
      path: 'first.ts',
      kind: 'content',
      type: 'file',
      source: 'disk',
      line: 1,
      column: 1,
      endColumn: 7,
      provenance: { kind: 'disk', version: diskVersion('needle') },
    },
  })
  search.failSearch(runId, 'Search stream ended without completing.')

  expect(editor.searchBufferStore.getState().active?.status).toBe('error')

  const view = renderWithProviders(
    <TestEditorStateProvider>
      <ReplaceControl rootPath='' />
    </TestEditorStateProvider>,
    { application },
  )
  try {
    expect(await view.findByRole('button', { name: 'Replace all' })).toBeDisabled()
  } finally {
    view.unmount()
  }
})

test('disables Replace for non-captured results and switches to a visible capture generation on entering Replace', async ({
  server,
  client,
}) => {
  void client
  await writeFile(join(server.root, 'a.ts'), 'export const needle = 1\n')
  const application = createTestApplicationRuntime()
  const { editor } = application.getSnapshot()
  const search = editor.searchBufferStore
  search.getState().prepareBuffer('')
  search.getState().setQuery('', 'needle')

  const view = renderWithProviders(
    <TestEditorStateProvider>
      <RuntimeReplaceControl rootPath='' />
    </TestEditorStateProvider>,
    { application },
  )
  try {
    const button = await view.findByRole('button', { name: 'Replace all' })
    await waitFor(() => {
      expect(search.getState().active?.status).toBe('ready')
      expect(search.getState().active?.matches).toHaveLength(1)
    })
    // Non-captured results must never enable Replace.
    expect(search.getState().active?.resultsSearchQuery?.capture).toBe(false)
    expect(button).toBeDisabled()

    // Entering Replace immediately moves to a visible loading capture generation.
    const previousRunId = search.getState().active?.runId ?? 0
    act(() => {
      search.getState().setReplaceVisible('', true)
    })
    expect(search.getState().active?.status).toBe('loading')
    expect(search.getState().active?.runId).toBeGreaterThan(previousRunId)
    expect(button).toBeDisabled()

    await waitFor(() => {
      expect(search.getState().active?.status).toBe('ready')
      expect(search.getState().active?.resultsSearchQuery?.capture).toBe(true)
      expect(search.getState().active?.matches[0]?.provenance).toEqual({
        kind: 'disk',
        version: diskVersion('export const needle = 1\n'),
      })
    })
    expect(button).toBeEnabled()
  } finally {
    view.unmount()
  }
})

test('preserves open-buffer proof on save only when the exact buffer revision maps to the disk digest', async () => {
  const application = createTestApplicationRuntime()
  const { editor } = application.getSnapshot()
  const doc = editor.documentStore.getState().ensureLiveEditorDocument({
    path: filesystemPath('a.ts'),
    content: 'initial\n',
    mtimeMs: 1,
    size: 8,
    version: diskVersion('initial\n'),
  })
  createEditorBufferSession(doc.buffer).applyText('needle\n')
  const capturedRevision = doc.buffer.getRevision()
  const capturedIncarnation = editorBufferIncarnation(doc.buffer)
  const capturedQuery = {
    capture: true,
    includeContent: true,
    limit: 20,
    path: '',
    query: 'needle',
  }

  const search = editor.searchBufferStore.getState()
  search.prepareBuffer('')
  const runId = search.startSearch(capturedQuery)
  search.appendEvent(runId, {
    type: 'match',
    match: {
      column: 1,
      endColumn: 7,
      kind: 'content',
      line: 2,
      path: 'a.ts',
      provenance: {
        documentIncarnation: capturedIncarnation,
        kind: 'open-buffer',
        revision: capturedRevision,
      },
      source: 'open-buffer',
      type: 'file',
    },
  })
  search.appendEvent(runId, {
    count: 1,
    path: '',
    query: 'needle',
    truncated: false,
    type: 'done',
  })

  // Case 1: exact revision saved cleanly -> disk digest proof is preserved.
  const savedText = doc.buffer.materializeFullText()
  const savedVersion = diskVersion(savedText)
  editor.documentStore.getState().markLiveEditorDocumentSaved({
    documentKey: doc.key,
    fileVersion: savedVersion,
    mtimeMs: 2,
    savedBufferRevision: capturedRevision,
    savedContentRevision: editor.documentStore.getState().getLiveEditorDocument(doc.key)!
      .contentRevision,
    savedText,
  })
  const providerSaved = clientOnlyWorkspaceSearchProvider(
    editor.searchBufferStore.getState().active,
    [],
    capturedQuery,
    (path, provenance) =>
      savedDiskVersionForOpenBuffer(
        editor.documentStore.getState().liveDocumentsByKey,
        path,
        provenance,
      ),
  )
  expect(providerSaved).not.toBeNull()
  const savedEvents = await Array.fromAsync(providerSaved!.search(capturedQuery))
  const savedMatch = savedEvents.find((event) => event.type === 'match')
  expect(savedMatch).toEqual({
    type: 'match',
    match: expect.objectContaining({
      path: 'a.ts',
      provenance: { kind: 'disk', version: savedVersion },
      source: 'disk',
    }),
  })

  // Case 2: buffer edited to a newer revision and saved -> old revision proof is dropped.
  createEditorBufferSession(doc.buffer).applyText('more\n')
  const newerText = doc.buffer.materializeFullText()
  const newerVersion = diskVersion(newerText)
  editor.documentStore.getState().markLiveEditorDocumentSaved({
    documentKey: doc.key,
    fileVersion: newerVersion,
    mtimeMs: 3,
    savedBufferRevision: doc.buffer.getRevision(),
    savedContentRevision: editor.documentStore.getState().getLiveEditorDocument(doc.key)!
      .contentRevision,
    savedText: newerText,
  })
  const providerStale = clientOnlyWorkspaceSearchProvider(
    editor.searchBufferStore.getState().active,
    [],
    capturedQuery,
    (path, provenance) =>
      savedDiskVersionForOpenBuffer(
        editor.documentStore.getState().liveDocumentsByKey,
        path,
        provenance,
      ),
  )
  const staleEvents = await Array.fromAsync(providerStale!.search(capturedQuery))
  const staleMatch = staleEvents.find((event) => event.type === 'match')
  expect(staleMatch).toEqual({
    type: 'match',
    match: expect.not.objectContaining({ provenance: expect.anything() }),
  })
})

function ReplaceControl({ rootPath }: { readonly rootPath: string }) {
  const { canReplace, replaceAll } = useWorkspaceSearchReplace(rootPath)
  return (
    <Button disabled={!canReplace} onClick={replaceAll}>
      Replace all
    </Button>
  )
}

function RuntimeReplaceControl({ rootPath }: { readonly rootPath: string }) {
  useSearchBufferRuntime(rootPath)
  return <ReplaceControl rootPath={rootPath} />
}
