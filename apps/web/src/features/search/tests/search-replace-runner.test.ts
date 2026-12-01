import { onTestFinished } from 'vitest'
import { testScopedStorage } from '../../../../test/factories/scoped-storage'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { QueryClient } from '@tanstack/react-query'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createEditorBufferSession } from '@singapore-editor/core/document'
import { collectWorkspaceSearch } from '@workspace/client-core/files/search-client'
import type {
  BatchEditAppliedOperation,
  BatchEditResult,
  WorkspaceSearchMatch,
  WorkspaceSearchProvenance,
  WorkspaceSearchQuery,
} from '@workspace/contracts'

import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { FileSyncService } from '@/features/editor/state/document/file-sync-service'
import { WorkspaceEditService } from '@/features/editor/state/edit/workspace-edit-service'
import type { WorkspaceEditServicePhase } from '@/features/editor/state/edit/workspace-edit-types'
import { createFileSyncPorts } from '@/features/editor/utils/document/file-sync-ports'
import {
  replaceWorkspaceSearchMatches,
  workspaceSearchReplaceSummary,
} from '@/features/search/utils/replace-runner'
import { editorBufferIncarnation } from '@/lib/editor-documents/buffer-incarnation'
import type { BatchEditRequest, FileResult, TreeEntry } from '@/lib/files/file-system-types'
import { fetchFile } from '@/lib/files/file-server'
import { expect, test } from '../../../../test/fixtures'
import {
  applyOrderedSearchReplaceEdits,
  createStringLineReader,
  planCapturedSearchReplacements,
} from '@workspace/client-core/files/search-replace'
// Transform the real server during collection, outside the test's execution deadline.
import '../../../../test/server'

const ROOT = '/repo'
const OPERATION_ID = '10000000-0000-4000-8000-000000000063'
const QUERY: WorkspaceSearchQuery = {
  capture: true,
  includeContent: true,
  limit: 20,
  path: ROOT,
  query: 'needle',
}

function sha256Version(text: string) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

test.describe('workspace search replacement runner', () => {
  test('rejects an unopened file changed after replacement planning', async ({
    server,
    client,
  }) => {
    const path = 'unopened.ts'
    const diskPath = join(server.root, path)
    await writeFile(diskPath, 'needle')
    const store = createEditorDocumentStore({ environmentId: testScopedStorage.environmentId })
    const ports = createFileSyncPorts(client)
    let firstRead = true
    const queries = new QueryClient()
    const fileSync = new FileSyncService(store, queries, {
      ...ports,
      readFileContent: async (filePath, signal) => {
        const file = await fetchFile(filePath, signal, client)
        if (firstRead) await writeFile(diskPath, 'prefix needle')
        firstRead = false
        return file
      },
    })
    const service = new WorkspaceEditService({
      owner: { environmentId: null, machine: null },
      documentStore: store,
      fileSync,
      getRoot: () => ({
        generation: 1,
        path: filesystemPath(''),
        uriPath: filesystemPath('/'),
        workspacePath: filesystemPath(''),
      }),
    })
    onTestFinished(() => {
      service.dispose()
      store.getState().disposeEditorDocuments()
      queries.clear()
    })
    const phases: WorkspaceEditServicePhase[] = []
    const unsubscribe = service.subscribe(() => {
      const { phase } = service.getSnapshot()
      phases.push(phase)
      if (phase === 'awaiting-confirmation')
        service.cancelPreview(service.getSnapshot().preview!.operationId)
    })

    const result = await replaceWorkspaceSearchMatches({
      workspaceEdits: service,
      signal: new AbortController().signal,
      matches: [match(path, 1, 7, { kind: 'disk', version: sha256Version('needle') })],
      query: { ...QUERY, path: '' },
      replaceText: 'pin',
    })
    unsubscribe()

    expect(result).toMatchObject({ code: 'snapshot-drift', status: 'failed' })
    expect(phases).not.toContain('awaiting-confirmation')
    expect(await readFile(diskPath, 'utf8')).toBe('prefix needle')
  })

  test('applies exact live-buffer and guarded unopened text through one batch request', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/live.ts', 'needle')
    const unopened = addFile(harness, '/repo/unopened.ts', 'const value = "needle"')

    const pending = runReplace(harness, [
      match('/repo/live.ts', 1, 7, {
        kind: 'disk',
        version: live.sync.kind === 'file' ? live.sync.fileVersion : '',
      }),
      match('/repo/unopened.ts', 16, 22, { kind: 'disk', version: unopened.version }),
    ])
    await waitForPhase(harness.service, 'awaiting-confirmation')

    expect(harness.service.getSnapshot().preview?.rows).toMatchObject([
      { path: '/repo/live.ts', targetKind: 'open' },
      { path: '/repo/unopened.ts', targetKind: 'unopened' },
    ])
    const rows = harness.service.getSnapshot().preview!.rows
    expect(
      rows.map((row) => {
        const read = row.comparison
        if (read?.kind !== 'ready' || read.input.kind !== 'operation') return null
        expect(read.input.scope.environmentId).toBe(testScopedStorage.environmentId)
        expect(read.input.old.snapshot).toBe(read.input.segment.snapshotBefore)
        expect(read.input.new.snapshot).toBe(read.input.segment.snapshotAfter)
        expect(row.file).toBe(read.input.display)
        return [read.input.old.materializeFullText(), read.input.new.materializeFullText()]
      }),
    ).toEqual([
      ['needle', 'pin'],
      ['const value = "needle"', 'const value = "pin"'],
    ])
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toEqual({
      changedFiles: 2,
      replacedMatches: 2,
      skippedMatches: 0,
      status: 'applied',
      unchangedMatches: 0,
    })
    expect(live.buffer.materializeFullText()).toBe('pin')
    expect(live.buffer.isDirty()).toBe(true)
    expect(requiredFile(harness, '/repo/unopened.ts').content).toBe('const value = "pin"')
    expect(harness.transport.requests).toHaveLength(1)
    expect(harness.transport.requests[0]?.operations).toMatchObject([
      {
        expected: { kind: 'snapshot', version: unopened.version },
        kind: 'write',
        path: 'unopened.ts',
        text: 'const value = "pin"',
      },
    ])
  })

  test('skips an incompatible dirty open buffer for a disk capture while applying intact files', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/live.ts', 'needle')
    const diskVersion = live.sync.kind === 'file' ? live.sync.fileVersion : ''
    createEditorBufferSession(live.buffer).applyText(' dirty')
    const unopened = addFile(harness, '/repo/unopened.ts', 'needle')

    const pending = runReplace(harness, [
      match('/repo/live.ts', 1, 7, { kind: 'disk', version: diskVersion }),
      match('/repo/unopened.ts', 1, 7, { kind: 'disk', version: unopened.version }),
    ])
    await waitForPhase(harness.service, 'awaiting-confirmation')
    expect(harness.service.getSnapshot().preview?.label).toBe('Replace 1 match (1 skipped)')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toEqual({
      changedFiles: 1,
      replacedMatches: 1,
      skippedMatches: 1,
      status: 'applied',
      unchangedMatches: 0,
    })
    expect(live.buffer.materializeFullText()).toBe('needle dirty')
    expect(requiredFile(harness, '/repo/unopened.ts').content).toBe('pin')
  })

  test('fails precondition without writing when a dirty buffer changes after preview', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/live.ts', 'needle')
    createEditorBufferSession(live.buffer).applyText(' draft')
    const unopened = addFile(harness, '/repo/unopened.ts', 'needle')

    const pending = runReplace(harness, [
      match(
        '/repo/live.ts',
        1,
        7,
        {
          documentIncarnation: editorBufferIncarnation(live.buffer),
          kind: 'open-buffer',
          revision: live.buffer.getRevision(),
        },
        'open-buffer',
      ),
      match('/repo/unopened.ts', 1, 7, { kind: 'disk', version: unopened.version }),
    ])
    await waitForPhase(harness.service, 'awaiting-confirmation')

    // Mutate the dirty buffer after preview before confirmation.
    createEditorBufferSession(live.buffer).applyText(' more')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toMatchObject({ code: 'snapshot-drift', status: 'failed' })
    expect(live.buffer.materializeFullText()).toBe('needle draft more')
    expect(requiredFile(harness, '/repo/unopened.ts').content).toBe('needle')
    expect(harness.transport.requests).toEqual([])
  })

  test('issues no write when replacement is unchanged or all captures are stale', async () => {
    const harness = createHarness()
    const file = addFile(harness, '/repo/same.ts', 'needle')

    const unchanged = await replaceWorkspaceSearchMatches({
      workspaceEdits: harness.service,
      signal: new AbortController().signal,
      matches: [match('/repo/same.ts', 1, 7, { kind: 'disk', version: file.version })],
      query: QUERY,
      replaceText: 'needle',
    })
    expect(unchanged).toEqual({
      changedFiles: 0,
      replacedMatches: 0,
      skippedMatches: 0,
      status: 'applied',
      unchangedMatches: 1,
    })
    expect(harness.transport.requests).toEqual([])

    const stale = await runReplace(harness, [
      match('/repo/same.ts', 1, 7, { kind: 'disk', version: 'sha256:old-version' }),
    ])
    expect(stale).toEqual({
      changedFiles: 0,
      replacedMatches: 0,
      skippedMatches: 1,
      status: 'applied',
      unchangedMatches: 0,
    })
    expect(harness.transport.requests).toEqual([])
  })

  test('reports a bounded partial outcome when a later target fails mid-batch', async () => {
    const harness = createHarness({ failAtIndex: 1 })
    const first = addFile(harness, '/repo/first.ts', 'needle')
    const second = addFile(harness, '/repo/second.ts', 'needle')

    const pending = runReplace(harness, [
      match('/repo/first.ts', 1, 7, { kind: 'disk', version: first.version }),
      match('/repo/second.ts', 1, 7, { kind: 'disk', version: second.version }),
    ])
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toMatchObject({ status: 'failed' })
    expect(harness.service.getSnapshot().phase).toBe('partial')
    expect(harness.service.getSnapshot().partial).toMatchObject({
      appliedPaths: [filesystemPath('/repo/first.ts')],
      failed: { path: filesystemPath('/repo/second.ts') },
      unattemptedCount: 0,
    })
    expect(requiredFile(harness, '/repo/first.ts').content).toBe('pin')
    expect(requiredFile(harness, '/repo/second.ts').content).toBe('needle')
    expect(harness.transport.requests).toHaveLength(1)
  })

  test('preview cancel changes no open or unopened target', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/live.ts', 'needle')
    const unopened = addFile(harness, '/repo/unopened.ts', 'needle')

    const pending = runReplace(harness, [
      match('/repo/live.ts', 1, 7, {
        kind: 'disk',
        version: live.sync.kind === 'file' ? live.sync.fileVersion : '',
      }),
      match('/repo/unopened.ts', 1, 7, { kind: 'disk', version: unopened.version }),
    ])
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.cancelPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toEqual({ status: 'cancelled' })
    expect(live.buffer.materializeFullText()).toBe('needle')
    expect(live.buffer.isDirty()).toBe(false)
    expect(requiredFile(harness, '/repo/unopened.ts').content).toBe('needle')
    expect(harness.transport.requests).toEqual([])
  })

  test('group undo restores all replaced targets', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/live.ts', 'needle')
    const unopened = addFile(harness, '/repo/unopened.ts', 'needle')

    const pending = runReplace(harness, [
      match('/repo/live.ts', 1, 7, {
        kind: 'disk',
        version: live.sync.kind === 'file' ? live.sync.fileVersion : '',
      }),
      match('/repo/unopened.ts', 1, 7, { kind: 'disk', version: unopened.version }),
    ])
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toMatchObject({ status: 'applied' })

    await expect(harness.service.undo()).resolves.toBe(true)
    expect(live.buffer.materializeFullText()).toBe('needle')
    expect(live.buffer.isDirty()).toBe(false)
    expect(requiredFile(harness, '/repo/unopened.ts').content).toBe('needle')
  })

  test('produces byte-identical disk output between Web and TUI planners on the same disk fixture', async ({
    server,
    client,
  }) => {
    const fixtureContent = '\uFEFFfirst ab12\r\n😀 ab34 ab56\r\nlast\r\n'
    const diskPath = join(server.root, 'shared.txt')
    await writeFile(diskPath, fixtureContent)
    const searchQuery: WorkspaceSearchQuery = {
      capture: true,
      caseSensitive: true,
      includeContent: true,
      includeNames: false,
      limit: 50,
      matchMode: 'regex',
      path: '',
      query: 'ab(\\d+)',
    }
    const captured = await collectWorkspaceSearch(searchQuery, undefined, client)
    expect(captured.matches).toHaveLength(3)

    // Compute TUI/client-core single-pass disk replacement output.
    const tuiPlan = planCapturedSearchReplacements({
      matches: captured.matches,
      query: searchQuery,
      replacement: 'id-$1',
      source: {
        path: 'shared.txt',
        provenance: { diskVersion: sha256Version(fixtureContent) },
        readLine: createStringLineReader(fixtureContent),
      },
    })
    const expectedOutput = applyOrderedSearchReplaceEdits(fixtureContent, tuiPlan.edits)
    expect(expectedOutput).toBe('\uFEFFfirst id-12\r\n😀 id-34 id-56\r\nlast\r\n')

    // Apply via Web WorkspaceEditService against the same real server.
    const store = createEditorDocumentStore({ environmentId: testScopedStorage.environmentId })
    const queries = new QueryClient()
    const fileSync = new FileSyncService(store, queries, createFileSyncPorts(client))
    const service = new WorkspaceEditService({
      owner: { environmentId: null, machine: null },
      documentStore: store,
      fileSync,
      getRoot: () => ({
        generation: 1,
        path: filesystemPath(''),
        uriPath: filesystemPath('/'),
        workspacePath: filesystemPath(''),
      }),
    })
    onTestFinished(() => {
      service.dispose()
      store.getState().disposeEditorDocuments()
      queries.clear()
    })

    const pending = replaceWorkspaceSearchMatches({
      workspaceEdits: service,
      signal: new AbortController().signal,
      matches: captured.matches,
      query: searchQuery,
      replaceText: 'id-$1',
    })
    await waitForPhase(service, 'awaiting-confirmation')
    service.confirmPreview(service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({
      changedFiles: 1,
      replacedMatches: 3,
      skippedMatches: 0,
      status: 'applied',
      unchangedMatches: 0,
    })

    const webDiskBytes = await readFile(diskPath, 'utf8')
    expect(webDiskBytes).toBe(expectedOutput)
  })

  test('does not attach a delayed save digest to a replaced clean buffer at revision 0', async () => {
    let releaseSave: ((entry: TreeEntry) => void) | null = null
    const path = filesystemPath(`${ROOT}/raced.ts`)
    const files = new Map<string, FileResult>()
    const oldContent = 'foo old\n'
    const newContent = 'foo new\n'
    const oldFile: FileResult = {
      content: oldContent,
      mtimeMs: 10,
      path,
      size: oldContent.length,
      version: 'sha256:foo-old',
    }
    const newFile: FileResult = {
      content: newContent,
      mtimeMs: 20,
      path,
      size: newContent.length,
      version: 'sha256:foo-new',
    }
    files.set(path, oldFile)

    const store = createEditorDocumentStore({ environmentId: testScopedStorage.environmentId })
    const transport = new SearchBatchEditTransport(ROOT, files, {})
    const queries = new QueryClient()
    const fileSync = new FileSyncService(store, queries, {
      recreateFileContent: () => Promise.reject('Unexpected file recreation'),
      readFileContent: async (targetPath, signal) => {
        signal.throwIfAborted()
        return requiredFile({ files }, targetPath)
      },
      applyBatchEdit: (request) => transport.applyBatchEdit(request),
      writeFileContent: () =>
        new Promise<TreeEntry>((resolve) => {
          releaseSave = resolve
        }),
    })
    const service = new WorkspaceEditService({
      owner: { environmentId: null, machine: null },
      createOperationId: () => OPERATION_ID,
      documentStore: store,
      fileSync,
      getRoot: () => ({ generation: 1, path: filesystemPath(ROOT) }),
      inspectPath: async (targetPath) => {
        const file = files.get(targetPath)
        if (!file) return { exists: false, path: targetPath }
        return {
          canonicalPath: targetPath,
          exists: true,
          mtimeMs: file.mtimeMs,
          path: targetPath,
          type: 'file',
          version: file.version,
        }
      },
    })
    onTestFinished(() => {
      service.dispose()
      store.getState().disposeEditorDocuments()
      queries.clear()
    })

    const oldDoc = store.getState().ensureLiveEditorDocument(oldFile)
    const delayedSave = fileSync.save(oldDoc)
    expect(releaseSave).not.toBeNull()

    // Replace the live document with a new clean buffer also at revision 0 before the old save returns.
    store.getState().disposeEditorDocuments()
    files.set(path, newFile)
    const replacementDoc = store.getState().ensureLiveEditorDocument(newFile)
    expect(replacementDoc.buffer.getRevision()).toBe(0)

    releaseSave!({
      birthtimeMs: 10,
      mtimeMs: 15,
      name: 'raced.ts',
      path,
      size: oldContent.length,
      type: 'file',
      version: 'sha256:foo-old-saved',
    })
    await delayedSave

    const current = store.getState().getLiveEditorDocument(replacementDoc.key)!
    expect(current.sync).toMatchObject({ fileVersion: 'sha256:foo-new', mtimeMs: 20 })

    // A disk capture referencing the delayed save digest must be skipped and never edit `foo new`.
    const result = await replaceWorkspaceSearchMatches({
      workspaceEdits: service,
      signal: new AbortController().signal,
      matches: [
        match(path, 1, 4, { kind: 'disk', version: 'sha256:foo-old-saved' }),
        match(path, 1, 4, { kind: 'disk', version: 'sha256:foo-old' }),
      ],
      query: { ...QUERY, query: 'foo' },
      replaceText: 'bar',
    })
    expect(result).toEqual({
      changedFiles: 0,
      replacedMatches: 0,
      skippedMatches: 2,
      status: 'applied',
      unchangedMatches: 0,
    })
    expect(current.buffer.materializeFullText()).toBe(newContent)
  })

  test('keeps disk capture valid after editing a clean buffer and undoing back to saved text', async () => {
    const harness = createHarness()
    const path = `${ROOT}/undo-clean.ts`
    const file = addFile(harness, path, 'needle\n')
    const live = harness.store.getState().ensureLiveEditorDocument(file)
    const session = createEditorBufferSession(live.buffer)

    // Edit makes the buffer dirty: disk capture must skip.
    session.applyText('!')
    expect(live.buffer.isDirty()).toBe(true)
    expect(live.buffer.getRevision()).toBe(1)
    await expect(
      runReplace(harness, [match(path, 1, 7, { kind: 'disk', version: file.version })]),
    ).resolves.toEqual({
      changedFiles: 0,
      replacedMatches: 0,
      skippedMatches: 1,
      status: 'applied',
      unchangedMatches: 0,
    })

    // Undoing restores clean saved text on the same buffer incarnation at a higher revision.
    session.undo()
    expect(live.buffer.isDirty()).toBe(false)
    expect(live.buffer.getRevision()).toBeGreaterThan(0)

    const pending = runReplace(harness, [
      match(path, 1, 7, { kind: 'disk', version: file.version }),
    ])
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({
      changedFiles: 1,
      replacedMatches: 1,
      skippedMatches: 0,
      status: 'applied',
      unchangedMatches: 0,
    })
    expect(live.buffer.materializeFullText()).toBe('pin\n')
  })

  test('skips deleted, newly binary, and lone-CR siblings during preview while editing intact siblings', async ({
    server,
    client,
  }) => {
    const deletedPath = join(server.root, 'deleted.txt')
    const binaryPath = join(server.root, 'binary.txt')
    const intactPath = join(server.root, 'intact.txt')
    const loneCrPath = join(server.root, 'lone-cr.txt')
    await writeFile(deletedPath, 'needle\n')
    await writeFile(binaryPath, 'needle\n')
    await writeFile(intactPath, 'needle\n')
    await writeFile(loneCrPath, 'prefix\rneedle')

    const searchQuery: WorkspaceSearchQuery = {
      capture: true,
      includeContent: true,
      includeNames: false,
      limit: 50,
      matchMode: 'literal',
      path: '',
      query: 'needle',
    }
    const captured = await collectWorkspaceSearch(searchQuery, undefined, client)
    expect(captured.matches.map((item) => item.path).toSorted()).toEqual([
      'binary.txt',
      'deleted.txt',
      'intact.txt',
    ])

    const binaryBytes = Buffer.from([0x00, 0x01, 0x02, 0x00, ...Buffer.from('needle')])
    await rm(deletedPath)
    await writeFile(binaryPath, binaryBytes)

    const store = createEditorDocumentStore({ environmentId: testScopedStorage.environmentId })
    const queries = new QueryClient()
    const fileSync = new FileSyncService(store, queries, createFileSyncPorts(client))
    const service = new WorkspaceEditService({
      owner: { environmentId: null, machine: null },
      documentStore: store,
      fileSync,
      getRoot: () => ({
        generation: 1,
        path: filesystemPath(''),
        uriPath: filesystemPath('/'),
        workspacePath: filesystemPath(''),
      }),
    })
    onTestFinished(() => {
      service.dispose()
      store.getState().disposeEditorDocuments()
      queries.clear()
    })

    const loneCrVersion = `sha256:${createHash('sha256').update('prefix\rneedle').digest('hex')}`
    const pending = replaceWorkspaceSearchMatches({
      workspaceEdits: service,
      signal: new AbortController().signal,
      matches: captured.matches.concat([
        {
          column: 8,
          endColumn: 14,
          kind: 'content',
          line: 1,
          path: 'lone-cr.txt',
          provenance: { kind: 'disk', version: loneCrVersion },
          source: 'disk',
          type: 'file',
        },
      ]),
      query: searchQuery,
      replaceText: 'pin',
    })
    await waitForPhase(service, 'awaiting-confirmation')
    expect(service.getSnapshot().preview?.label).toBe('Replace 1 match (3 skipped)')
    service.confirmPreview(service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toEqual({
      changedFiles: 1,
      replacedMatches: 1,
      skippedMatches: 3,
      status: 'applied',
      unchangedMatches: 0,
    })
    expect(await readFile(intactPath, 'utf8')).toBe('pin\n')
    expect(await readFile(binaryPath)).toEqual(binaryBytes)
    expect(await readFile(loneCrPath, 'utf8')).toBe('prefix\rneedle')
  })

  test('summarizes an applied search replace result with skipped and unchanged counts', () => {
    expect(
      workspaceSearchReplaceSummary({
        changedFiles: 2,
        replacedMatches: 2,
        skippedMatches: 3,
        status: 'applied',
        unchangedMatches: 0,
      }),
    ).toBe('2 matches replaced, 3 skipped.')
    expect(
      workspaceSearchReplaceSummary({
        changedFiles: 1,
        replacedMatches: 1,
        skippedMatches: 1,
        status: 'applied',
        unchangedMatches: 2,
      }),
    ).toBe('1 match replaced, 2 unchanged, 1 skipped.')
  })
})

type Harness = ReturnType<typeof createHarness>

function createHarness(options: { readonly failAtIndex?: number } = {}) {
  const files = new Map<string, FileResult>()
  const store = createEditorDocumentStore({ environmentId: testScopedStorage.environmentId })
  const transport = new SearchBatchEditTransport(ROOT, files, options)
  const queries = new QueryClient()
  const fileSync = new FileSyncService(store, queries, {
    recreateFileContent: () => Promise.reject('Unexpected file recreation'),
    readFileContent: async (path, signal) => {
      signal.throwIfAborted()
      return requiredFile({ files }, path)
    },
    applyBatchEdit: (request) => transport.applyBatchEdit(request),
    writeFileContent: async (path, content) => treeEntry(path, content, 1),
  })
  const service = new WorkspaceEditService({
    owner: { environmentId: null, machine: null },
    createOperationId: () => OPERATION_ID,
    documentStore: store,
    fileSync,
    getRoot: () => ({ generation: 1, path: filesystemPath(ROOT) }),
    inspectPath: async (path, signal) => {
      signal.throwIfAborted()
      const file = files.get(path)
      if (!file) return { exists: false, path }
      return {
        canonicalPath: path,
        exists: true,
        mtimeMs: file.mtimeMs,
        path,
        type: 'file',
        version: file.version,
      }
    },
  })
  onTestFinished(() => {
    service.dispose()
    store.getState().disposeEditorDocuments()
    queries.clear()
  })
  return { files, service, store, transport }
}

function runReplace(harness: Harness, matches: readonly WorkspaceSearchMatch[]) {
  const signal = new AbortController().signal
  return replaceWorkspaceSearchMatches({
    workspaceEdits: harness.service,
    signal,
    matches,
    query: QUERY,
    replaceText: 'pin',
  })
}

function addLiveFile(harness: Harness, path: string, content: string) {
  return harness.store.getState().ensureLiveEditorDocument(addFile(harness, path, content))
}

function addFile(harness: Pick<Harness, 'files'>, path: string, content: string): FileResult {
  const file = fileResult(path, content, 10)
  harness.files.set(path, file)
  return file
}

function requiredFile(harness: { readonly files: Map<string, FileResult> }, path: string) {
  const file = harness.files.get(path)
  if (file) return file
  throw new RangeError(`Missing test file: ${path}`)
}

function fileResult(path: string, content: string, mtimeMs: number): FileResult {
  return {
    content,
    mtimeMs,
    path: filesystemPath(path),
    size: new TextEncoder().encode(content).byteLength,
    version: `test:${mtimeMs}:${content.length}`,
  }
}

function treeEntry(path: string, content: string, mtimeMs: number): TreeEntry {
  return {
    birthtimeMs: mtimeMs,
    mtimeMs,
    name: path.split('/').at(-1) ?? path,
    path: filesystemPath(path),
    size: new TextEncoder().encode(content).byteLength,
    type: 'file',
    version: `test:${mtimeMs}:${content.length}`,
  }
}

function match(
  path: string,
  column: number,
  endColumn: number,
  provenance: WorkspaceSearchProvenance,
  source: WorkspaceSearchMatch['source'] = 'disk',
): WorkspaceSearchMatch {
  return {
    column,
    endColumn,
    kind: 'content',
    line: 1,
    path,
    provenance,
    source,
    type: 'file',
  }
}

class SearchBatchEditTransport {
  readonly requests: BatchEditRequest[] = []

  constructor(
    private readonly root: string,
    private readonly files: Map<string, FileResult>,
    private readonly options: { readonly failAtIndex?: number },
  ) {}

  async applyBatchEdit(request: BatchEditRequest): Promise<BatchEditResult> {
    this.requests.push(request)
    const applied: BatchEditAppliedOperation[] = []
    const entries: BatchEditResult['entries'][number][] = []

    for (let position = 0; position < request.operations.length; position += 1) {
      const operation = request.operations[position]!
      if (operation.kind !== 'write') continue
      if (this.options.failAtIndex === position) {
        return {
          applied,
          entries,
          failed: {
            code: 'WORKSPACE_EDIT_IO_ERROR',
            index: operation.index,
            kind: 'write',
            message: 'Simulated rename failure',
            path: operation.path,
          },
          status: 'partial',
          unattempted: request.operations.slice(position + 1).map((item) => item.index),
          writeId: request.writeId ?? 'test-write',
        }
      }
      const absPath = `${this.root}/${operation.path}`
      const previous = requiredFile({ files: this.files }, absPath)
      const next = fileResult(absPath, operation.text, previous.mtimeMs + 1)
      this.files.set(absPath, next)
      const entry = {
        exists: true as const,
        mtimeMs: next.mtimeMs,
        path: operation.path,
        size: next.size,
        type: 'file' as const,
        version: next.version,
      }
      applied.push({
        entries: [entry],
        ignored: false,
        index: operation.index,
        kind: 'write',
        path: operation.path,
      })
      entries.push(entry)
    }

    return { applied, entries, status: 'applied', writeId: request.writeId ?? 'test-write' }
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
