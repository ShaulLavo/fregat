import { ok } from 'node:assert'
import { preparedDocumentLease } from '../../../../test/factories/prepared-document'
import { testWorkspaceAddress } from '../../../../test/factories/workspace-address'
import { allEditorTabs, activeEditorTab as selectedGroupTab } from '@/lib/documents/utils/groups'
import {
  testContentMatches,
  testTabContents,
  testNullableTabContent,
  testTabContent,
  testDocumentKey,
  testScrollPositions,
  testDocumentRef,
  documentTargets,
} from '../../../../test/factories/document-targets'
import { filesystemPath, tabId as testTabId } from '@/lib/documents/utils/identity'
import { createDefaultWorkbenchLayout } from '@/lib/workbench-layout/layout'
import { createDefaultChatModePanels } from '@/features/chat-mode/utils/panels'
import { QueryClient } from '@tanstack/react-query'
import { createEditorBufferSession, type EditorTextBuffer } from '@singapore-editor/core/document'
import type { EditorPreparedDocument } from '@singapore-editor/core/editor'
import { describe, vi } from 'vitest'
import { expect, test } from '../../../../test/fixtures'
import {
  createEditorActivation,
  createEditorApplyActions,
} from '@/features/editor/state/apply-actions'
import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { createEditorUiStore } from '@/features/editor/state/ui-state'
import {
  createEditorWorkspaceStore,
  selectedTabContentForRoot,
} from '@/lib/workbench-layout/workspace-store'
import { createSearchBufferStore } from '@/features/search/state/buffer-state'
import {
  createDefaultWorkbenchPanels,
  openEditorContentInWorkbenchPanels,
} from '@/lib/workbench-layout/panels'
import type { WorkspaceRootFolder } from '@/lib/files/file-system-types'
import type { CachedWorkspaceSlice } from '@/lib/workbench-layout/workspace'
import type { CachedWorkspaceState } from '@/features/workspace/state/cache'
import { createFileOpenIntentServiceOwner } from '@/lib/file-open-intent/state/service'
import { fileSnapshotQueryOptions } from '@/lib/files/file-snapshot-query-cache'
import { watchFileAvailability } from '@/features/editor/state/document/file-availability'
import { createRpcError } from '@/lib/errors/structured-errors'

describe('editor workspace state', () => {
  test('keeps a missing restored file until explicit discard clears its tabs and reopen history', async () => {
    const path = '/repo/missing.ts'
    const harness = editorHarness({
      workbenchPanels: workbenchPanelsForPaths([path, '/repo/other.ts'], path),
      recentlyClosedTabs: testTabContents([path]),
    })
    const queries = new QueryClient()
    const stop = watchFileAvailability({
      ...harness,
      queryClient: queries,
    })
    try {
      await missingSnapshot(queries, path)
      expect(harness.workspaceStore.getState().openTabContents).toEqual(
        testTabContents([path, '/repo/other.ts']),
      )
      expect(harness.workspaceStore.getState().recentlyClosedTabs).toEqual(testTabContents([path]))
      expect(harness.workspaceStore.getState().selectedTabContent).toEqual(testTabContent(path))
      expect(
        harness.documentStore.getState().getLiveEditorDocument(testDocumentKey(path)),
      ).toBeNull()
      harness.commands.discardLiveEditorDocument(testDocumentRef(path))
      expect(harness.workspaceStore.getState().openTabContents).toEqual(
        testTabContents(['/repo/other.ts']),
      )
      expect(harness.workspaceStore.getState().recentlyClosedTabs).toEqual([])
      expect(harness.workspaceStore.getState().selectedTabContent).toEqual(
        testTabContent('/repo/other.ts'),
      )
    } finally {
      stop()
      queries.clear()
    }
  })

  test.for([false, true])(
    'preserves a buffer arriving during a missing read, dirty=%s',
    async (dirty) => {
      const path = '/repo/missing.ts'
      const harness = editorHarness({ workbenchPanels: workbenchPanelsForPaths([path], path) })
      const queries = new QueryClient()
      const stop = watchFileAvailability({
        ...harness,
        queryClient: queries,
      })
      const deferred = Promise.withResolvers<never>()
      try {
        const pending = queries.query({
          ...fileSnapshotQueryOptions(filesystemPath(path)),
          queryFn: () => deferred.promise,
          retry: false,
        })
        const document = harness.documentStore.getState().ensureLiveEditorDocument(fileResult(path))
        if (dirty) createEditorBufferSession(document.buffer).applyText(' edited')
        deferred.reject(createRpcError({ code: 'NOT_FOUND', message: 'file not found' }))
        await expect(pending).rejects.toBeDefined()
        expect(harness.workspaceStore.getState().openTabContents).toEqual(testTabContents([path]))
        const retained = harness.documentStore.getState().getLiveEditorDocument(document.key)!
        expect(retained.buffer).toBe(document.buffer)
        expect(retained.buffer.isDirty()).toBe(dirty)
        expect(retained.sync).toMatchObject({ orphaned: true })
      } finally {
        stop()
        queries.clear()
      }
    },
  )

  test.for(['UNAUTHORIZED', 'OPERATION_FAILED'])('keeps restored tabs on %s', async (code) => {
    const path = '/repo/missing.ts'
    const harness = editorHarness({ workbenchPanels: workbenchPanelsForPaths([path], path) })
    const queries = new QueryClient()
    const stop = watchFileAvailability({
      ...harness,
      queryClient: queries,
    })
    try {
      await missingSnapshot(queries, path, code)
      expect(harness.workspaceStore.getState().openTabContents).toEqual(testTabContents([path]))
    } finally {
      stop()
      queries.clear()
    }
  })

  test('retains recoverable cached text even without a live editor buffer', async () => {
    const path = '/repo/missing.ts'
    const harness = editorHarness({ workbenchPanels: workbenchPanelsForPaths([path], path) })
    const queries = new QueryClient()
    queries.setQueryData(
      fileSnapshotQueryOptions(filesystemPath(path)).queryKey,
      fileResult(path, 'recover me'),
    )
    const stop = watchFileAvailability({
      ...harness,
      queryClient: queries,
    })
    try {
      await missingSnapshot(queries, path)
      const document = harness.documentStore
        .getState()
        .getLiveEditorDocument(testDocumentKey(path))!
      expect(document.buffer.materializeFullText()).toBe('recover me')
      expect(document.sync).toMatchObject({ orphaned: true })
      expect(harness.workspaceStore.getState().openTabContents).toEqual(testTabContents([path]))
    } finally {
      stop()
      queries.clear()
    }
  })

  test('keeps an explicitly opened missing file for recovery actions', async () => {
    const harness = editorHarness()
    const queries = new QueryClient()
    const stop = watchFileAvailability({
      ...harness,
      queryClient: queries,
    })
    try {
      const path = '/repo/missing.ts'
      harness.commands.openFileSurface(filesystemPath(path))
      await missingSnapshot(queries, path)
      expect(harness.workspaceStore.getState().openTabContents).toEqual(testTabContents([path]))
    } finally {
      stop()
      queries.clear()
    }
  })

  test('opens files in the active editor group and records history', () => {
    const { commands, workspaceStore } = editorHarness()
    commands.openFileSurface(filesystemPath('/repo/src/app.ts'))
    expect(workspaceStore.getState()).toMatchObject({
      editorHistory: testTabContents(['/repo/src/app.ts']),
      openTabContents: testTabContents(['/repo/src/app.ts']),
      selectedTabContent: testNullableTabContent('/repo/src/app.ts'),
    })
    expect(allEditorTabs(workspaceStore.getState().workbenchPanels.editorGroups)).toEqual([
      expect.objectContaining({ content: testTabContent('/repo/src/app.ts') }),
    ])
  })
  test('activates the target before publishing the selected tab', () => {
    const documentStore = createEditorDocumentStore()
    const searchStore = createSearchBufferStore()
    const uiStore = createEditorUiStore()
    const workspaceStore = createEditorWorkspaceStore(cachedWorkspace({}))
    const events: string[] = []
    workspaceStore.subscribe(() => events.push('published'))
    const commands = createEditorApplyActions({
      retainedTextBudget: () => Number.MAX_SAFE_INTEGER,
      activation: {
        activate: (content) => {
          events.push(
            `activated:${content.kind === 'document' && content.document.kind === 'file' ? content.document.resource.path : ''}`,
          )
          return null
        },
        setRoot: () => undefined,
      },
      documentStore,
      searchStore,
      uiStore,
      workspaceStore,
    })
    commands.openFileSurface(filesystemPath('/repo/src/app.ts'))
    expect(events).toEqual(['activated:/repo/src/app.ts', 'published'])
  })
  test('closing the last clean deleted-file tab releases its retained buffer', () => {
    const path = '/repo/src/app.ts'
    const documentStore = createEditorDocumentStore()
    const workspaceStore = createEditorWorkspaceStore(
      cachedWorkspace({
        workbenchPanels: workbenchPanelsForPaths([path], path),
      }),
    )
    const tabId = selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)!.id
    const document = documentStore.getState().ensureEditorView(tabId, fileResult(path))
    documentStore.getState().setFileOrphaned(document.key, true)
    const commands = createEditorApplyActions({
      retainedTextBudget: () => Number.MAX_SAFE_INTEGER,
      activation: { activate: () => null, setRoot: () => undefined },
      documentStore,
      searchStore: createSearchBufferStore(),
      uiStore: createEditorUiStore(),
      workspaceStore,
    })
    commands.closeTab(tabId)
    expect(documentStore.getState().getLiveEditorDocument(document.key)).toBeNull()
  })
  test('defers activation while history owns the file and preserves the reservation guard', () => {
    const path = filesystemPath('/repo/src/app.ts')
    const tabId = testTabId('busy-reopen')
    const documentStore = createEditorDocumentStore()
    const file = fileResult(path)
    const document = documentStore.getState().ensureLiveEditorDocument(file)
    const { owner } = fileOpenIntentService(documentStore)
    let historyReversing = true
    const activation = createEditorActivation(
      owner.activation,
      documentStore,
      owner,
      () => historyReversing,
    )
    const reserved = documentStore
      .getState()
      .reserveWorkspaceDocumentPaths(
        [documentStore.getState().prepareWorkspaceDocumentPathReservation(path)],
        'history-owner',
      )
    ok(reserved.status === 'acquired')
    try {
      expect(() => documentStore.getState().ensureEditorView(tabId, file)).toThrow(
        'Workspace document path is reserved by another mutation',
      )
      expect(activation.activate(testTabContent(path), tabId)).toBeNull()
      expect(documentStore.getState().getEditorView(tabId)).toBeNull()
    } finally {
      documentStore.getState().releaseWorkspaceDocumentPaths(reserved.reservation)
    }
    historyReversing = false
    expect(activation.activate(testTabContent(path), tabId)).toBe('live')
    expect(documentStore.getState().getEditorView(tabId)?.documentKey).toBe(document.key)
    expect(documentStore.getState().getLiveEditorDocument(document.key)?.buffer).toBe(
      document.buffer,
    )
  })

  test('reopens a tabless dirty buffer before publishing its new selection', () => {
    const path = '/repo/src/app.ts'
    const panels = workbenchPanelsForPaths([path], path)
    const documentStore = createEditorDocumentStore()
    const searchStore = createSearchBufferStore()
    const uiStore = createEditorUiStore()
    const workspaceStore = createEditorWorkspaceStore(cachedWorkspace({ workbenchPanels: panels }))
    const tabId = (selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)?.id ??
      null)!
    const document = documentStore.getState().ensureEditorView(testTabId(tabId), fileResult(path))
    createEditorBufferSession(document.buffer).applyText('dirty')
    const { owner } = fileOpenIntentService(documentStore)
    const commands = createEditorApplyActions({
      retainedTextBudget: () => Number.MAX_SAFE_INTEGER,
      activation: createEditorActivation(owner.activation, documentStore, owner, () => false),
      documentStore,
      searchStore,
      uiStore,
      workspaceStore,
    })
    commands.closeTab(testTabId(tabId))
    expect(documentStore.getState().getLiveEditorDocument(testDocumentKey(path))?.buffer).toBe(
      document.buffer,
    )
    let viewAtPublication = null
    const unsubscribe = workspaceStore.subscribe((state) => {
      if (!testContentMatches(state.selectedTabContent, path)) return
      const activeTabId = selectedGroupTab(state.workbenchPanels.editorGroups)?.id ?? null
      viewAtPublication = activeTabId
        ? documentStore.getState().getEditorView(testTabId(activeTabId))
        : null
    })

    commands.reopenClosedEditor()
    unsubscribe()

    expect(viewAtPublication).not.toBeNull()
    expect(documentStore.getState().getLiveEditorDocument(testDocumentKey(path))?.buffer).toBe(
      document.buffer,
    )
  })

  test.for(['tab', 'definition'] as const)(
    'installs a %s preparation before publishing a new tab',
    async (source) => {
      const path = filesystemPath('/repo/src/prepared.ts')
      const file = fileResult(path)
      const documentStore = createEditorDocumentStore()
      const searchStore = createSearchBufferStore()
      const uiStore = createEditorUiStore()
      const workspaceStore = createEditorWorkspaceStore(cachedWorkspace({}))
      const queryClient = new QueryClient()
      queryClient.setQueryData(fileSnapshotQueryOptions(path).queryKey, file)
      const preparedDocument = preparedDocumentLease()
      const { owner, prepare, service } = fileOpenIntentService(
        documentStore,
        queryClient,
        preparedDocument,
      )
      const commands = createEditorApplyActions({
        retainedTextBudget: () => Number.MAX_SAFE_INTEGER,
        activation: createEditorActivation(owner.activation, documentStore, owner, () => false),
        documentStore,
        searchStore,
        uiStore,
        workspaceStore,
      })
      service.prepare({ path, rootPath: filesystemPath('/repo'), source })
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce())
      let preparedAtPublication: EditorPreparedDocument | null = null
      const unsubscribe = workspaceStore.subscribe((state) => {
        if (!testContentMatches(state.selectedTabContent, path)) return
        const activeTabId = selectedGroupTab(state.workbenchPanels.editorGroups)?.id ?? null
        preparedAtPublication = activeTabId
          ? (documentStore.getState().getEditorView(testTabId(activeTabId))?.prepared?.document ??
            null)
          : null
      })

      const definition = {
        path: filesystemPath(path),
        uri: `file://${path}`,
        range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
      }
      if (source === 'definition') commands.openDefinition(definition)
      if (source === 'tab') commands.openFileSurface(filesystemPath(path))
      unsubscribe()

      expect(preparedAtPublication).toBe(preparedDocument)
      if (source === 'definition')
        expect(uiStore.getState().definitionTarget?.target).toEqual(definition)
      owner.disposeNow()
      queryClient.clear()
    },
  )
  test('opens search as an editor tab for the workspace root', () => {
    const { commands, workspaceStore } = editorHarness()
    const searchPath = 'search-buffer:%2Frepo'
    commands.openSearchEditor(filesystemPath('/repo'))
    expect(workspaceStore.getState()).toMatchObject({
      editorHistory: testTabContents([searchPath]),
      openTabContents: testTabContents([searchPath]),
      selectedTabContent: testNullableTabContent(searchPath),
    })
    expect(allEditorTabs(workspaceStore.getState().workbenchPanels.editorGroups)).toEqual([
      expect.objectContaining({ content: testTabContent(searchPath) }),
    ])
  })
  test('selects existing tabs without duplicating open paths', () => {
    const panels = workbenchPanelsForPaths(['/repo/src/a.ts', '/repo/src/b.ts'], '/repo/src/a.ts')
    const { commands, workspaceStore } = editorHarness({ workbenchPanels: panels })
    const tab = allEditorTabs(workspaceStore.getState().workbenchPanels.editorGroups).find(
      (candidate) => testContentMatches(candidate.content, '/repo/src/b.ts'),
    )
    expect(tab).toBeTruthy()

    commands.selectTab({ groupId: panels.editorGroups.activeGroupId, tabId: tab!.id })

    expect(workspaceStore.getState()).toMatchObject({
      editorHistory: testTabContents(['/repo/src/b.ts']),
      openTabContents: testTabContents(['/repo/src/a.ts', '/repo/src/b.ts']),
      selectedTabContent: testNullableTabContent('/repo/src/b.ts'),
    })
  })
  test('closes editor tabs and reopens the most recently closed path', () => {
    const panels = workbenchPanelsForPaths(['/repo/src/a.ts', '/repo/src/b.ts'], '/repo/src/b.ts')
    const { commands, workspaceStore } = editorHarness({
      editorHistory: testTabContents(['/repo/src/b.ts', '/repo/src/a.ts']),
      workbenchPanels: panels,
    })
    const activeTabId =
      selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)?.id ?? null
    expect(activeTabId).toBeTruthy()
    commands.closeTab(testTabId(activeTabId!))
    expect(workspaceStore.getState()).toMatchObject({
      openTabContents: testTabContents(['/repo/src/a.ts']),
      recentlyClosedTabs: testTabContents(['/repo/src/b.ts']),
      selectedTabContent: testNullableTabContent('/repo/src/a.ts'),
    })

    expect(commands.reopenClosedEditor()).toBe(true)
    expect(workspaceStore.getState()).toMatchObject({
      openTabContents: testTabContents(['/repo/src/a.ts', '/repo/src/b.ts']),
      recentlyClosedTabs: testTabContents([]),
      selectedTabContent: testNullableTabContent('/repo/src/b.ts'),
    })
  })
  test('renames editor paths across panels, history, and recent closes', () => {
    const panels = workbenchPanelsForPaths(['/repo/src/a.ts'], '/repo/src/a.ts')
    const { commands, uiStore, workspaceStore } = editorHarness({
      editorHistory: testTabContents(['/repo/src/a.ts']),
      recentlyClosedTabs: testTabContents(['/repo/src/a.ts']),
      workbenchPanels: panels,
    })
    uiStore.getState().setDefinitionTarget(
      {
        path: '/repo/src/a.ts',
        range: {
          end: { character: 1, line: 0 },
          start: { character: 0, line: 0 },
        },
        uri: 'file:///repo/src/a.ts',
      },
      selectedGroupTab(panels.editorGroups)!.id,
    )
    commands.renameLiveEditorDocument(
      filesystemPath('/repo/src/a.ts'),
      filesystemPath('/repo/src/renamed.ts'),
    )
    expect(workspaceStore.getState()).toMatchObject({
      editorHistory: testTabContents(['/repo/src/renamed.ts']),
      openTabContents: testTabContents(['/repo/src/renamed.ts']),
      recentlyClosedTabs: testTabContents(['/repo/src/renamed.ts']),
      selectedTabContent: testNullableTabContent('/repo/src/renamed.ts'),
    })
    expect(uiStore.getState().definitionTarget?.target.path).toBe('/repo/src/renamed.ts')
  })
  test.each([false, true])(
    'preserves encoded comparison targets when renaming a file, parked: %s',
    (parked) => {
      const comparisons = [
        documentTargets.savedComparison,
        documentTargets.reference,
        documentTargets.snapshot,
        documentTargets.checkpointFile,
      ]
      const paths = [documentTargets.file].concat(comparisons)
      const panels = workbenchPanelsForPaths(paths, documentTargets.savedComparison)
      const positions = Object.fromEntries(paths.map((path) => [path, { left: 3, top: 120 }]))
      const { commands, documentStore, workspaceStore } = editorHarness({
        editorHistory: testTabContents(paths),
        recentlyClosedTabs: testTabContents(paths),
        reopenScrollPositions: testScrollPositions(positions),
        workbenchPanels: panels,
      })
      const file = documentStore
        .getState()
        .ensureLiveEditorDocument(fileResult(documentTargets.file))
      if (parked) commands.switchRootFolder(pickedDirectory('/other'))
      commands.renameLiveEditorDocument(
        filesystemPath(documentTargets.file),
        filesystemPath('/repo/src/renamed.ts'),
      )
      if (parked) commands.switchRootFolder(pickedDirectory('/repo'))
      const expectedPaths = ['/repo/src/renamed.ts'].concat(comparisons)
      expect(workspaceStore.getState()).toMatchObject({
        editorHistory: testTabContents(expectedPaths),
        recentlyClosedTabs: testTabContents(expectedPaths),
        openTabContents: testTabContents(expectedPaths),
        selectedTabContent: testNullableTabContent(documentTargets.savedComparison),
        reopenScrollPositions: testScrollPositions(
          Object.fromEntries(expectedPaths.map((path) => [path, { left: 3, top: 120 }])),
        ),
      })
      expect(
        allEditorTabs(workspaceStore.getState().workbenchPanels.editorGroups).map((tab) => tab.id),
      ).toEqual(allEditorTabs(panels.editorGroups).map((tab) => tab.id))
      expect(
        documentStore.getState().getLiveEditorDocument(testDocumentKey('/repo/src/renamed.ts'))
          ?.buffer,
      ).toBe(file.buffer)
    },
  )
  test('parks the open project on a switch and restores it on the way back', () => {
    const { commands, workspaceStore } = editorHarness({
      editorHistory: testTabContents(['/repo/src/a.ts']),
      workbenchPanels: workbenchPanelsForPaths(['/repo/src/a.ts'], '/repo/src/a.ts'),
    })

    commands.switchRootFolder(pickedDirectory('/other'))

    expect(workspaceStore.getState()).toMatchObject({
      editorHistory: testTabContents([]),
      openTabContents: testTabContents([]),
      selectedTabContent: testNullableTabContent(null),
    })
    expect(workspaceStore.getState().parkedWorkspaces.get('/repo')).toMatchObject({
      editorHistory: testTabContents(['/repo/src/a.ts']),
    })
    commands.openFileSurface(filesystemPath('/other/src/b.ts'))
    expect(selectedTabContentForRoot(workspaceStore.getState(), '/repo')).toEqual(
      testTabContent('/repo/src/a.ts'),
    )
    expect(selectedTabContentForRoot(workspaceStore.getState(), '/other')).toEqual(
      testTabContent('/other/src/b.ts'),
    )
    commands.switchRootFolder(pickedDirectory('/repo'))

    expect(workspaceStore.getState()).toMatchObject({
      editorHistory: testTabContents(['/repo/src/a.ts']),
      openTabContents: testTabContents(['/repo/src/a.ts']),
      selectedTabContent: testNullableTabContent('/repo/src/a.ts'),
    })
    expect(selectedTabContentForRoot(workspaceStore.getState(), '/repo')).toEqual(
      testTabContent('/repo/src/a.ts'),
    )
    expect(selectedTabContentForRoot(workspaceStore.getState(), '/other')).toEqual(
      testTabContent('/other/src/b.ts'),
    )
    expect(selectedTabContentForRoot(workspaceStore.getState(), '/missing')).toBeNull()
    expect(workspaceStore.getState().parkedWorkspaces.get('/other')?.editorHistory).toEqual(
      testTabContents(['/other/src/b.ts']),
    )
  })
  test('parks and restores the empty filesystem root with its search tab and scroll', () => {
    const panels = workbenchPanelsForPaths(['src/a.ts', 'search-buffer:'], 'search-buffer:')
    const slice: CachedWorkspaceSlice = {
      viewScrollPositions: [],
      editorHistory: testTabContents(['search-buffer:', 'src/a.ts']),
      recentlyClosedTabs: testTabContents(['src/closed.ts']),
      reopenScrollPositions: testScrollPositions({ 'search-buffer:': { left: 0, top: 240 } }),
      workbenchPanels: panels,
    }
    const store = createEditorWorkspaceStore({
      ...cachedWorkspace({}),
      rootFolder: pickedDirectory(''),
      workspaceOrder: [''],
      workspaces: { '': slice },
    })
    store.getState().switchWorkspace(pickedDirectory('/other'))
    store.getState().switchWorkspace(pickedDirectory(''))
    expect(store.getState()).toMatchObject(slice)
    expect(store.getState().selectedTabContent).toEqual(testNullableTabContent('search-buffer:'))
  })

  test.for(['rename', 'discard'] as const)(
    'a completed %s updates every parked workspace before it is restored',
    (change) => {
      const from = '/repo/src/a.ts'
      const to = '/repo/src/renamed.ts'
      const scroll = { left: 5, top: 480 }
      const slice = {
        editorHistory: testTabContents([from]),
        recentlyClosedTabs: testTabContents([from]),
        reopenScrollPositions: testScrollPositions({ [from]: scroll }),
        workbenchPanels: workbenchPanelsForPaths([from], from),
      }
      const { commands, documentStore, workspaceStore } = editorHarness(slice)
      documentStore.getState().ensureLiveEditorDocument(fileResult(from))
      commands.switchRootFolder(pickedDirectory('/second'))
      commands.openFileSurface(filesystemPath(from))
      workspaceStore.setState(slice)
      commands.switchRootFolder(pickedDirectory('/other'))
      commands.openFileSurface(filesystemPath('/other/active.ts'))
      if (change === 'rename')
        commands.renameLiveEditorDocument(filesystemPath(from), filesystemPath(to))
      if (change === 'discard') commands.discardLiveEditorDocument(testDocumentRef(from))
      const paths = change === 'rename' ? [to] : []
      const scrollPositionByPath: Record<string, { left: number; top: number }> =
        change === 'rename' ? { [to]: scroll } : {}
      expect(workspaceStore.getState().selectedTabContent).toEqual(
        testNullableTabContent('/other/active.ts'),
      )
      for (const root of ['/repo', '/second']) {
        const parked = workspaceStore.getState().parkedWorkspaces.get(root)
        expect(
          allEditorTabs(
            (parked ?? expect.unreachable('Expected parked workspace')).workbenchPanels
              .editorGroups,
          ).map((tab) => tab.content),
        ).toEqual(testTabContents(paths))
        expect(parked).toMatchObject({
          editorHistory: testTabContents(paths),
          recentlyClosedTabs: testTabContents(paths),
          reopenScrollPositions: testScrollPositions(scrollPositionByPath),
        })
        expect(
          parked?.reopenScrollPositions.some((entry) => testContentMatches(entry.content, from)),
        ).toBe(false)
      }
      commands.switchRootFolder(pickedDirectory('/repo'))
      expect(workspaceStore.getState()).toMatchObject({
        openTabContents: testTabContents(paths),
        selectedTabContent: testNullableTabContent(paths[0] ?? null),
        editorHistory: testTabContents(paths),
        recentlyClosedTabs: testTabContents(paths),
        reopenScrollPositions: testScrollPositions(scrollPositionByPath),
      })
      expect(documentStore.getState().hasLiveEditorDocument(testDocumentKey(from))).toBe(false)
    },
  )
  test('keeps a parked project’s documents and views alive across a switch', () => {
    const { commands, documentStore, workspaceStore } = editorHarness({
      workbenchPanels: workbenchPanelsForPaths(['/repo/src/a.ts'], '/repo/src/a.ts'),
    })
    const tabId =
      selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)?.id ?? null
    expect(tabId).toBeTruthy()
    documentStore.getState().ensureEditorView(testTabId(tabId!), fileResult('/repo/src/a.ts'))
    commands.switchRootFolder(pickedDirectory('/other'))

    // Under the old wipe this document and its view were both gone, taking any
    // unsaved edit with them.
    expect(documentStore.getState().hasLiveEditorDocument(testDocumentKey('/repo/src/a.ts'))).toBe(
      true,
    )
    expect(documentStore.getState().getEditorView(testTabId(tabId!))).not.toBeNull()
  })
  test('carries search results across a switch and hands them back', () => {
    const { commands, searchStore } = editorHarness()
    searchStore
      .getState()
      .startSearch({ includeContent: true, limit: 20, path: '/repo', query: 'needle' })

    commands.switchRootFolder(pickedDirectory('/other'))
    expect(searchStore.getState().active).toBeNull()

    commands.switchRootFolder(pickedDirectory('/repo'))
    expect(searchStore.getState().active).toMatchObject({ query: 'needle', rootPath: '/repo' })
  })
  // A keep set built from the closing workspace's panels alone evicts every other
  // project's clean documents.
  test("closing a tab in one project keeps a parked project's clean documents", () => {
    const parkedPath = '/repo/parked.ts'
    const { commands, documentStore, workspaceStore } = editorHarness()

    commands.openFileSurface(filesystemPath(parkedPath))
    const parkedTabId = (selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)
      ?.id ?? null)!
    documentStore.getState().ensureEditorView(parkedTabId, fileResult(parkedPath))

    commands.switchRootFolder(pickedDirectory('/other'))
    expect(
      documentStore.getState().getLiveEditorDocument(testDocumentKey(parkedPath)),
    ).not.toBeNull()

    const first = '/other/first.ts'
    const second = '/other/second.ts'
    commands.openFileSurface(filesystemPath(first))
    const firstTabId = (selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)
      ?.id ?? null)!
    documentStore.getState().ensureEditorView(firstTabId, fileResult(first))
    commands.openFileSurface(filesystemPath(second))
    const secondTabId = (selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)
      ?.id ?? null)!
    documentStore.getState().ensureEditorView(secondTabId, fileResult(second))

    commands.closeTab(secondTabId)

    expect(
      documentStore.getState().getLiveEditorDocument(testDocumentKey(parkedPath)),
    ).not.toBeNull()
    expect(documentStore.getState().getLiveEditorDocument(testDocumentKey(first))).not.toBeNull()
  })

  // Both directions matter: without the generous half, a caller handing over a
  // non-binding budget again would pass.
  test('evicts a parked project over the retained-text budget, and keeps it under one', () => {
    const parkedPath = '/repo/parked.ts'

    for (const [budget, evicted] of [
      [500, true],
      [1_073_741_824, false],
    ] as const) {
      const { commands, documentStore, workspaceStore } = editorHarness({}, () => budget)

      commands.openFileSurface(filesystemPath(parkedPath))
      const parkedTabId = (selectedGroupTab(workspaceStore.getState().workbenchPanels.editorGroups)
        ?.id ?? null)!
      documentStore
        .getState()
        .ensureEditorView(parkedTabId, fileResult(parkedPath, 'x'.repeat(1000)))

      commands.switchRootFolder(pickedDirectory('/other'))

      const retained = documentStore.getState().getLiveEditorDocument(testDocumentKey(parkedPath))
      expect(retained === null).toBe(evicted)
    }
  })
})

async function missingSnapshot(queries: QueryClient, path: string, code = 'NOT_FOUND') {
  await expect(
    queries.query({
      ...fileSnapshotQueryOptions(filesystemPath(path)),
      queryFn: () => Promise.reject(createRpcError({ code, message: 'read failed' })),
      retry: false,
      staleTime: 0,
    }),
  ).rejects.toBeDefined()
}

function editorHarness(
  slice: Partial<CachedWorkspaceSlice> = {},
  // The registry maximum, not MAX_SAFE_INTEGER: no test should pin a budget the
  // production path cannot produce.
  retainedTextBudget: () => number = () => 1_073_741_824,
) {
  const documentStore = createEditorDocumentStore()
  const searchStore = createSearchBufferStore()
  const uiStore = createEditorUiStore()
  const workspaceStore = createEditorWorkspaceStore(cachedWorkspace(slice))
  const commands = createEditorApplyActions({
    retainedTextBudget,
    activation: { activate: () => null, setRoot: () => undefined },
    documentStore,
    searchStore,
    uiStore,
    workspaceStore,
  })

  return { commands, documentStore, searchStore, uiStore, workspaceStore }
}

function cachedWorkspace(slice: Partial<CachedWorkspaceSlice>): CachedWorkspaceState {
  const rootFolder = pickedDirectory('/repo')

  return {
    chatModePanels: createDefaultChatModePanels(),
    rootFolder,
    searchBuffers: {},
    uiMode: 'workbench',
    workbenchLayout: createDefaultWorkbenchLayout(),
    worktreeIdByRootPath: {},
    workspaceOrder: [rootFolder.path],
    workspaces: {
      [rootFolder.path]: {
        editorHistory: testTabContents([]),
        recentlyClosedTabs: testTabContents([]),
        reopenScrollPositions: testScrollPositions({}),
        workbenchPanels: createDefaultWorkbenchPanels(),
        viewScrollPositions: [],
        ...slice,
      },
    },
  }
}

function workbenchPanelsForPaths(paths: readonly string[], activePath: string | null) {
  let panels = createDefaultWorkbenchPanels()
  for (const path of paths)
    panels = openEditorContentInWorkbenchPanels(panels, testTabContent(path))
  if (!activePath) return panels
  return openEditorContentInWorkbenchPanels(panels, testTabContent(activePath))
}

function fileResult(path: string, content = 'const a = 1') {
  return {
    birthtimeMs: 0,
    content,
    mtimeMs: 0,
    path: filesystemPath(path),
    size: content.length,
    type: 'file' as const,
    version: 'v1',
  }
}

function fileOpenIntentService(
  documentStore: ReturnType<typeof createEditorDocumentStore>,
  queryClient = new QueryClient(),
  preparedDocument = preparedDocumentLease(),
) {
  const prepare = vi.fn((buffer: EditorTextBuffer) => ({ buffer, preparedDocument }))
  const owner = createFileOpenIntentServiceOwner({
    acquireFilePreparation: (input) => documentStore.getState().acquireFilePreparation(input),
    getLiveDocument: (path) =>
      documentStore.getState().getLiveEditorDocument(testDocumentKey(path)),
    getRetainedScrollPosition: () => null,
    isActive: () => false,
    mountedEditors: {
      has: () => false,
      subscribe: () => () => undefined,
    },
    preparer: {
      environment: {
        configurationTag: ['test'],
        highlighterProvider: null,
        structuralProvider: null,
      },
      prepare: (buffer) => ({
        ...prepare(buffer),
        documentConfigurationTag: [],
        stages: [],
      }),
      reconfigure: () => ({ documentConfigurationTag: [], stages: [] }),
    },
    prefetchRelated: () => undefined,
    queryClient,
    subscribeLiveDocuments: (listener) => documentStore.subscribe(() => listener()),
  })
  owner.setRoot(filesystemPath('/repo'))
  owner.connect()
  return { owner, prepare, service: owner.service }
}

function pickedDirectory(path: string): WorkspaceRootFolder {
  return {
    workspaceAddress: testWorkspaceAddress(path),
    birthtimeMs: 1,
    mtimeMs: 1,
    name: path.split('/').filter(Boolean).at(-1) ?? path,
    path: filesystemPath(path),
    size: 1,
    type: 'directory',
    version: 'test:1:1',
  }
}
