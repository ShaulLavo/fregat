import { onTestFinished } from 'vitest'
import { testScopedStorage } from '../../../../test/factories/scoped-storage'
import { fileDocumentKey, filesystemPath } from '@/lib/documents/utils/identity'
import { createDocumentLogicalRevisionScope } from '@singapore-editor/core/internals'
import { createEditorBufferSession, type EditorTextBuffer } from '@singapore-editor/core'
import type { ApplyWorkspaceEditRequest } from '@singapore-editor/lsp/editor'
import type {
  ParsedWorkspaceEdit,
  WorkspaceEditOperation,
  WorkspaceTextDocumentProvenance,
} from '@singapore-editor/lsp'
import { QueryClient } from '@tanstack/react-query'
import type { BatchEditAppliedOperation, BatchEditResult } from '@workspace/contracts'
import { createClientError } from '@workspace/client-core/errors'

import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { FileSyncService } from '@/features/editor/state/document/file-sync-service'
import { WorkspaceEditService } from '@/features/editor/state/edit/workspace-edit-service'
import type { WorkspaceEditServicePhase } from '@/features/editor/state/edit/workspace-edit-types'
import type { BatchEditRequest, FileResult, TreeEntry } from '@/lib/files/file-system-types'
import { expect, test } from '../../../../test/fixtures'

const ROOT = '/repo'
const OPERATION_ID = '10000000-0000-4000-8000-000000000063'

test.describe('WorkspaceEditService', () => {
  test('applies one active-buffer edit as one Editor undo transaction without preview or server RPC', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/src/active.ts', 'const oldName = 1\n')

    const result = await harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'newName', range: range(0, 6, 0, 13) }],
            kind: 'text-document',
            uri: 'file:///repo/src/active.ts',
            version: live.buffer.getRevision(),
          },
        ],
        'file:///repo/src/active.ts',
        live.buffer.getRevision(),
        [provenance('file:///repo/src/active.ts', live.buffer)],
        'Rename symbol',
      ),
    )

    expect(result).toEqual({ status: 'applied' })
    expect(live.buffer.materializeFullText()).toBe('const newName = 1\n')
    expect(live.buffer.isDirty()).toBe(true)
    expect(harness.transport.requests).toHaveLength(0)
    expect(harness.service.getSnapshot().canUndo).toBe(false)

    // Single-buffer edit integrates directly with normal editor Undo/Redo.
    live.buffer.undo()
    expect(live.buffer.materializeFullText()).toBe('const oldName = 1\n')
    expect(live.buffer.isDirty()).toBe(false)
    live.buffer.redo()
    expect(live.buffer.materializeFullText()).toBe('const newName = 1\n')
  })

  test('previews active dirty, open secondary, and unopened targets then cancels with zero mutations', async () => {
    const harness = createHarness()
    const active = addLiveFile(harness, '/repo/src/active.ts', 'const old = 1\n')
    createEditorBufferSession(active.buffer).applyText('// dirty\n')
    const secondary = addLiveFile(harness, '/repo/src/other.ts', 'const old = 2\n')
    addFile(harness, '/repo/src/closed.ts', 'const old = 3\n')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'next', range: range(0, 6, 0, 9) }],
            kind: 'text-document',
            uri: 'file:///repo/src/active.ts',
            version: active.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'next', range: range(0, 6, 0, 9) }],
            kind: 'text-document',
            uri: 'file:///repo/src/other.ts',
            version: secondary.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'next', range: range(0, 6, 0, 9) }],
            kind: 'text-document',
            uri: 'file:///repo/src/closed.ts',
            version: null,
          },
        ],
        'file:///repo/src/active.ts',
        active.buffer.getRevision(),
        [
          provenance('file:///repo/src/active.ts', active.buffer),
          provenance('file:///repo/src/other.ts', secondary.buffer),
        ],
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    expect(harness.service.getSnapshot().preview?.rows).toMatchObject([
      { path: '/repo/src/active.ts', targetKind: 'dirty' },
      { path: '/repo/src/other.ts', targetKind: 'open' },
      { path: '/repo/src/closed.ts', targetKind: 'unopened' },
    ])

    harness.service.cancelPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'cancelled' })
    expect(active.buffer.materializeFullText()).toBe('const old = 1\n// dirty\n')
    expect(secondary.buffer.materializeFullText()).toBe('const old = 2\n')
    expect(harness.files.get('/repo/src/closed.ts')?.content).toBe('const old = 3\n')
    expect(harness.transport.requests).toHaveLength(0)
  })

  test('persists an unopened target in one batch-edit call without creating a live document', async () => {
    const harness = createHarness()
    addFile(harness, '/repo/src/closed.ts', 'const old = 1\n')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'next', range: range(0, 6, 0, 9) }],
            kind: 'text-document',
            uri: 'file:///repo/src/closed.ts',
            version: null,
          },
        ],
        'file:///repo/src/active.ts',
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toEqual({ status: 'applied' })
    expect(harness.transport.requests).toHaveLength(1)
    expect(harness.files.get('/repo/src/closed.ts')?.content).toBe('const next = 1\n')
    expect(
      harness.store
        .getState()
        .hasLiveEditorDocument(fileDocumentKey(filesystemPath('/repo/src/closed.ts'))),
    ).toBe(false)
  })

  test('maps LSP URI namespace to document paths and sends workspace-relative paths', async () => {
    const harness = createHarness({
      root: {
        generation: 1,
        path: filesystemPath('project'),
        uriPath: filesystemPath('/workspace/project'),
        workspacePath: filesystemPath('project'),
      },
    })
    addFile(harness, 'project/src/a.ts', 'before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///workspace/project/src/a.ts',
            version: null,
          },
        ],
        'file:///workspace/project/src/a.ts',
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toEqual({ status: 'applied' })
    expect(harness.transport.requests).toHaveLength(1)
    expect(harness.transport.requests[0]).toMatchObject({
      workspace: 'project',
      operations: [{ kind: 'write', path: 'src/a.ts', text: 'after' }],
    })
  })

  test('rejects live drift after preview with zero server writes', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/src/a.ts', 'before')
    addFile(harness, '/repo/src/b.ts', 'before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/a.ts',
            version: live.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/b.ts',
            version: null,
          },
        ],
        'file:///repo/src/a.ts',
        live.buffer.getRevision(),
        [provenance('file:///repo/src/a.ts', live.buffer)],
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    createEditorBufferSession(live.buffer).applyText('!')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toMatchObject({ code: 'snapshot-drift', status: 'failed' })
    expect(harness.transport.requests).toHaveLength(0)
    expect(harness.files.get('/repo/src/b.ts')?.content).toBe('before')
  })

  test('creates one guarded group for multiple live buffers and undoes/redoes cleanly', async () => {
    const harness = createHarness()
    const first = addLiveFile(harness, '/repo/src/a.ts', 'before')
    const second = addLiveFile(harness, '/repo/src/b.ts', 'before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/a.ts',
            version: first.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/b.ts',
            version: second.buffer.getRevision(),
          },
        ],
        'file:///repo/src/a.ts',
        first.buffer.getRevision(),
        [
          provenance('file:///repo/src/a.ts', first.buffer),
          provenance('file:///repo/src/b.ts', second.buffer),
        ],
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })
    expect(first.buffer.materializeFullText()).toBe('after')
    expect(second.buffer.materializeFullText()).toBe('after')
    expect(harness.service.getSnapshot().canUndo).toBe(true)

    await expect(harness.service.undo()).resolves.toBe(true)
    expect(first.buffer.materializeFullText()).toBe('before')
    expect(second.buffer.materializeFullText()).toBe('before')
    expect(harness.service.getSnapshot()).toMatchObject({ canRedo: true, canUndo: false })

    await expect(harness.service.redo()).resolves.toBe(true)
    expect(first.buffer.materializeFullText()).toBe('after')
    expect(second.buffer.materializeFullText()).toBe('after')
  })

  test('leaves a live buffer untouched and reports partial outcome if it drifts while disk batch runs', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const harness = createHarness({
      beforeBatch: async () => {
        entered.resolve()
        await release.promise
      },
    })
    const live = addLiveFile(harness, '/repo/src/live.ts', 'before')
    addFile(harness, '/repo/src/disk.ts', 'before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/live.ts',
            version: live.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/disk.ts',
            version: null,
          },
        ],
        'file:///repo/src/live.ts',
        live.buffer.getRevision(),
        [provenance('file:///repo/src/live.ts', live.buffer)],
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await entered.promise
    // User types into the live buffer while the disk batch is in flight.
    createEditorBufferSession(live.buffer).applyText(' typed')
    release.resolve()

    await expect(pending).resolves.toMatchObject({ code: 'snapshot-drift', status: 'failed' })
    expect(live.buffer.materializeFullText()).toBe('before typed')
    expect(harness.files.get('/repo/src/disk.ts')?.content).toBe('after')
    expect(harness.service.getSnapshot().phase).toBe('partial')
    expect(harness.service.getSnapshot().partial).toMatchObject({
      appliedPaths: [filesystemPath('/repo/src/disk.ts')],
      failed: { code: 'snapshot-drift', path: filesystemPath('/repo/src/live.ts') },
      unattemptedCount: 0,
    })
  })

  test('reconciles affected paths without silent retry when the batch transport fails', async () => {
    const harness = createHarness({ throwTransport: true })
    addFile(harness, '/repo/src/disk.ts', 'before')
    const reconciled: string[] = []
    harness.fileSync.reconcileWorkspacePaths = async (_root, paths) => {
      reconciled.push(...paths)
    }

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/disk.ts',
            version: null,
          },
        ],
        'file:///repo/src/disk.ts',
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)

    await expect(pending).resolves.toMatchObject({ status: 'failed' })
    expect(harness.transport.requests).toHaveLength(1)
    expect(reconciled).toEqual(['/repo/src/disk.ts'])
  })

  test('rejects a noncanonical case spelling before preview', async () => {
    const harness = createHarness({
      inspectPath: async (targetPath) => ({
        canonicalPath: filesystemPath('/repo/src/Actual.ts'),
        exists: true,
        mtimeMs: 10,
        path: targetPath,
        type: 'file',
        version: 'v1',
      }),
    })
    addFile(harness, '/repo/src/actual.ts', 'before')

    const result = await harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/actual.ts',
            version: null,
          },
        ],
        'file:///repo/src/actual.ts',
      ),
    )

    expect(result).toMatchObject({ code: 'ambiguous-resource-alias', status: 'failed' })
    expect(harness.transport.requests).toHaveLength(0)
  })

  test('evicts intersecting history while retaining older disjoint groups', async () => {
    const harness = createHarness()
    const a = addLiveFile(harness, '/repo/src/a.ts', 'a1')
    const b = addLiveFile(harness, '/repo/src/b.ts', 'b1')
    const c = addLiveFile(harness, '/repo/src/c.ts', 'c1')
    const d = addLiveFile(harness, '/repo/src/d.ts', 'd1')

    await applyMultiLive(harness, [
      { buffer: a.buffer, path: '/repo/src/a.ts', text: 'a2' },
      { buffer: b.buffer, path: '/repo/src/b.ts', text: 'b2' },
    ])
    await applyMultiLive(harness, [
      { buffer: c.buffer, path: '/repo/src/c.ts', text: 'c2' },
      { buffer: d.buffer, path: '/repo/src/d.ts', text: 'd2' },
    ])

    // Typing into c invalidates only the second group (c+d); the disjoint group (a+b) stays undoable.
    createEditorBufferSession(c.buffer).applyText('!')
    await expect(harness.service.undo()).resolves.toBe(true)
    expect(a.buffer.materializeFullText()).toBe('a1')
    expect(b.buffer.materializeFullText()).toBe('b1')
    expect(c.buffer.materializeFullText()).toBe('c2!')
  })

  test('external mutation gate blocks overlapping edits and always releases', async () => {
    const harness = createHarness()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const external = harness.service.runWorkspaceMutation(
      [filesystemPath('/repo/src/a.ts')],
      async () => {
        entered.resolve()
        await release.promise
        return 'done'
      },
    )
    await entered.promise
    expect(harness.service.canMutateWorkspace()).toBe(false)

    addFile(harness, '/repo/src/a.ts', 'before')
    await expect(
      harness.service.onApplyWorkspaceEdit(
        lspRequest(
          [
            {
              edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
              kind: 'text-document',
              uri: 'file:///repo/src/a.ts',
              version: null,
            },
          ],
          'file:///repo/src/a.ts',
        ),
      ),
    ).resolves.toMatchObject({ code: 'workspace-edit-busy', status: 'failed' })

    release.resolve()
    await expect(external).resolves.toBe('done')
    expect(harness.service.canMutateWorkspace()).toBe(true)
  })

  test('clears own-event claims on root switch', async () => {
    const harness = createHarness()
    addFile(harness, '/repo/src/a.ts', 'before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/a.ts',
            version: null,
          },
        ],
        'file:///repo/src/a.ts',
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })

    const writeId = harness.transport.requests[0]!.writeId!
    expect(harness.service.isOwnEvent({ path: '/repo/src/a.ts', type: 'changed', writeId })).toBe(
      true,
    )
    expect(
      harness.service.isOwnEvent({ path: '/repo/src/other.ts', type: 'changed', writeId }),
    ).toBe(false)
    harness.service.resetForRoot()
    expect(harness.service.isOwnEvent({ path: '/repo/src/a.ts', type: 'changed', writeId })).toBe(
      false,
    )
  })

  test('LSP unknown clean live source requires preview', async () => {
    const harness = createHarness()
    const live = addLiveFile(harness, '/repo/src/a.ts', 'before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/a.ts',
            version: null,
          },
        ],
        'file:///repo/src/a.ts',
        live.buffer.getRevision(),
        [],
      ),
    )

    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })
    expect(live.buffer.materializeFullText()).toBe('after')
  })

  test('LSP unknown dirty secondary source rejects despite a current known origin', async () => {
    const harness = createHarness()
    const origin = addLiveFile(harness, '/repo/src/origin.ts', 'before')
    const other = addLiveFile(harness, '/repo/src/other.ts', 'before')
    createEditorBufferSession(other.buffer).applyText(' dirty')

    const result = await harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/other.ts',
            version: null,
          },
        ],
        'file:///repo/src/origin.ts',
        origin.buffer.getRevision(),
        [provenance('file:///repo/src/origin.ts', origin.buffer)],
      ),
    )

    expect(result).toMatchObject({ code: 'version-mismatch', status: 'failed' })
    expect(other.buffer.materializeFullText()).toBe('before dirty')
  })

  test('undo preserves new typing entered while the inverse disk write is in flight and reports partial', async () => {
    const undoDiskEntered = Promise.withResolvers<void>()
    const releaseUndoDisk = Promise.withResolvers<void>()
    let batchCount = 0
    const harness = createHarness({
      beforeBatch: async () => {
        batchCount += 1
        if (batchCount !== 2) return
        undoDiskEntered.resolve()
        await releaseUndoDisk.promise
      },
    })
    const live = addLiveFile(harness, '/repo/src/live.ts', 'const before = 1\n')
    addFile(harness, '/repo/src/disk.ts', 'const before = 2\n')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 6, 0, 12) }],
            kind: 'text-document',
            uri: 'file:///repo/src/live.ts',
            version: live.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'after', range: range(0, 6, 0, 12) }],
            kind: 'text-document',
            uri: 'file:///repo/src/disk.ts',
            version: null,
          },
        ],
        'file:///repo/src/live.ts',
        live.buffer.getRevision(),
        [provenance('file:///repo/src/live.ts', live.buffer)],
        'Rename before',
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })
    expect(live.buffer.materializeFullText()).toBe('const after = 1\n')
    expect(harness.files.get('/repo/src/disk.ts')?.content).toBe('const after = 2\n')

    const undoPromise = harness.service.undo()
    await undoDiskEntered.promise

    // User types into the live buffer while the inverse disk batch is still in flight.
    createEditorBufferSession(live.buffer).applyText('// new typing\n')
    const userText = live.buffer.materializeFullText()

    releaseUndoDisk.resolve()
    await expect(undoPromise).resolves.toBe(false)

    expect(live.buffer.materializeFullText()).toBe(userText)
    expect(harness.files.get('/repo/src/disk.ts')?.content).toBe('const before = 2\n')
    expect(harness.service.getSnapshot().phase).toBe('partial')
    expect(harness.service.getSnapshot().partial).toMatchObject({
      appliedPaths: ['/repo/src/disk.ts'],
      failed: { code: 'snapshot-drift', path: '/repo/src/live.ts' },
    })
  })

  test('does not claim isOwnEvent before the server reply succeeds', async () => {
    const harness = createHarness({ throwTransport: true })
    addFile(harness, '/repo/src/a.ts', 'before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'after', range: range(0, 0, 0, 6) }],
            kind: 'text-document',
            uri: 'file:///repo/src/a.ts',
            version: null,
          },
        ],
        'file:///repo/src/a.ts',
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toMatchObject({ status: 'failed' })

    const writeId = harness.transport.requests[0]!.writeId!
    expect(harness.service.isOwnEvent({ path: '/repo/src/a.ts', type: 'changed', writeId })).toBe(
      false,
    )
  })

  test('preserves older unrelated undo groups when typing prunes the pending group mid-flight', async () => {
    let pauseUndo = false
    const enteredUndo = Promise.withResolvers<void>()
    const releaseUndo = Promise.withResolvers<void>()
    const harness = createHarness({
      beforeBatch: async () => {
        if (!pauseUndo) return
        enteredUndo.resolve()
        await releaseUndo.promise
      },
    })
    const other = addLiveFile(harness, '/repo/src/other.ts', 'other-before')
    const other2 = addLiveFile(harness, '/repo/src/other2.ts', 'other2-before')
    const live = addLiveFile(harness, '/repo/src/live.ts', 'live-before')
    addFile(harness, '/repo/src/disk.ts', 'disk-before')

    // Group 1 (older, disjoint): edits other.ts + other2.ts.
    await applyMultiLive(harness, [
      { buffer: other.buffer, path: '/repo/src/other.ts', text: 'other-after' },
      { buffer: other2.buffer, path: '/repo/src/other2.ts', text: 'other2-after' },
    ])

    // Group 2 (top of stack): edits live.ts + disk.ts.
    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'live-after', range: range(0, 0, 0, 11) }],
            kind: 'text-document',
            uri: 'file:///repo/src/live.ts',
            version: live.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'disk-after', range: range(0, 0, 0, 11) }],
            kind: 'text-document',
            uri: 'file:///repo/src/disk.ts',
            version: null,
          },
        ],
        'file:///repo/src/live.ts',
        live.buffer.getRevision(),
        [provenance('file:///repo/src/live.ts', live.buffer)],
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })

    // Pause group 2's inverse disk batch, then type into live.ts so group 2 is pruned mid-flight.
    pauseUndo = true
    const undoPromise = harness.service.undo()
    await enteredUndo.promise
    createEditorBufferSession(live.buffer).applyText('!')
    const typedText = live.buffer.materializeFullText()
    releaseUndo.resolve()

    await expect(undoPromise).resolves.toBe(false)
    expect(live.buffer.materializeFullText()).toBe(typedText)
    expect(harness.service.getSnapshot().phase).toBe('partial')
    expect(harness.service.getSnapshot().canUndo).toBe(true)

    // Group 1 must still be intact and undoable.
    pauseUndo = false
    await expect(harness.service.undo()).resolves.toBe(true)
    expect(other.buffer.materializeFullText()).toBe('other-before')
    expect(other2.buffer.materializeFullText()).toBe('other2-before')
  })

  test('reports partial and preserves buffer when the live document is closed and reopened mid-flight', async () => {
    let pauseUndo = false
    const enteredUndo = Promise.withResolvers<void>()
    const releaseUndo = Promise.withResolvers<void>()
    const harness = createHarness({
      beforeBatch: async () => {
        if (!pauseUndo) return
        enteredUndo.resolve()
        await releaseUndo.promise
      },
    })
    const live = addLiveFile(harness, '/repo/src/live.ts', 'live-before')
    addFile(harness, '/repo/src/disk.ts', 'disk-before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'live-after', range: range(0, 0, 0, 11) }],
            kind: 'text-document',
            uri: 'file:///repo/src/live.ts',
            version: live.buffer.getRevision(),
          },
          {
            edits: [{ newText: 'disk-after', range: range(0, 0, 0, 11) }],
            kind: 'text-document',
            uri: 'file:///repo/src/disk.ts',
            version: null,
          },
        ],
        'file:///repo/src/live.ts',
        live.buffer.getRevision(),
        [provenance('file:///repo/src/live.ts', live.buffer)],
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })

    // Pause undo, then close and reopen live.ts with a fresh buffer instance.
    pauseUndo = true
    const undoPromise = harness.service.undo()
    await enteredUndo.promise
    harness.store
      .getState()
      .deleteLiveEditorDocument(fileDocumentKey(filesystemPath('/repo/src/live.ts')))
    const reopened = addLiveFile(harness, '/repo/src/live.ts', 'live-after')
    releaseUndo.resolve()

    await expect(undoPromise).resolves.toBe(false)
    expect(reopened.buffer.materializeFullText()).toBe('live-after')
    expect(harness.service.getSnapshot()).toMatchObject({
      code: 'snapshot-drift',
      phase: 'partial',
    })
  })

  test('does not claim a disk-only rename when partial undo never moves the live document', async () => {
    let failUndoSecondOp = false
    const harness = createHarness({
      failAtIndex: (_request, position) => failUndoSecondOp && position === 1,
    })
    addLiveFile(harness, '/repo/src/old.ts', 'live-content')
    addFile(harness, '/repo/src/old.ts', 'live-content')
    addFile(harness, '/repo/src/disk.ts', 'disk-before')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            edits: [{ newText: 'disk-after', range: range(0, 0, 0, 11) }],
            kind: 'text-document',
            uri: 'file:///repo/src/disk.ts',
            version: null,
          },
          {
            ignoreIfExists: false,
            kind: 'rename',
            newUri: 'file:///repo/src/renamed.ts',
            oldUri: 'file:///repo/src/old.ts',
            overwrite: false,
          },
        ],
        'file:///repo/src/old.ts',
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })
    expect(
      harness.store
        .getState()
        .getLiveEditorDocument(fileDocumentKey(filesystemPath('/repo/src/renamed.ts'))),
    ).toBeDefined()

    // Inverse order: op 0 renames renamed.ts -> old.ts on disk; op 1 fails writing disk.ts.
    failUndoSecondOp = true
    await expect(harness.service.undo()).resolves.toBe(false)
    expect(harness.service.getSnapshot().phase).toBe('partial')
    expect(
      harness.store
        .getState()
        .getLiveEditorDocument(fileDocumentKey(filesystemPath('/repo/src/renamed.ts'))),
    ).toBeDefined()

    const undoWriteId = harness.transport.requests.at(-1)!.writeId!
    expect(
      harness.service.isOwnEvent({
        oldPath: '/repo/src/renamed.ts',
        path: '/repo/src/old.ts',
        type: 'renamed',
        writeId: undoWriteId,
      }),
    ).toBe(false)
  })

  test('undoes and redoes a chained sequence of live renames (a -> b, b -> c, d -> b)', async () => {
    const harness = createHarness()
    const liveA = addLiveFile(harness, '/repo/src/a.ts', 'file-a')
    const liveD = addLiveFile(harness, '/repo/src/d.ts', 'file-d')
    addFile(harness, '/repo/src/a.ts', 'file-a')
    addFile(harness, '/repo/src/d.ts', 'file-d')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            ignoreIfExists: false,
            kind: 'rename',
            newUri: 'file:///repo/src/b.ts',
            oldUri: 'file:///repo/src/a.ts',
            overwrite: false,
          },
          {
            ignoreIfExists: false,
            kind: 'rename',
            newUri: 'file:///repo/src/c.ts',
            oldUri: 'file:///repo/src/b.ts',
            overwrite: false,
          },
          {
            ignoreIfExists: false,
            kind: 'rename',
            newUri: 'file:///repo/src/b.ts',
            oldUri: 'file:///repo/src/d.ts',
            overwrite: false,
          },
        ],
        'file:///repo/src/a.ts',
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })

    const docAt = (p: string) =>
      harness.store.getState().getLiveEditorDocument(fileDocumentKey(filesystemPath(p)))
    expect(docAt('/repo/src/c.ts')?.buffer).toBe(liveA.buffer)
    expect(docAt('/repo/src/b.ts')?.buffer).toBe(liveD.buffer)
    expect(docAt('/repo/src/a.ts')).toBeNull()
    expect(docAt('/repo/src/d.ts')).toBeNull()

    await expect(harness.service.undo()).resolves.toBe(true)
    expect(docAt('/repo/src/a.ts')?.buffer).toBe(liveA.buffer)
    expect(docAt('/repo/src/d.ts')?.buffer).toBe(liveD.buffer)
    expect(docAt('/repo/src/b.ts')).toBeNull()
    expect(docAt('/repo/src/c.ts')).toBeNull()

    await expect(harness.service.redo()).resolves.toBe(true)
    expect(docAt('/repo/src/c.ts')?.buffer).toBe(liveA.buffer)
    expect(docAt('/repo/src/b.ts')?.buffer).toBe(liveD.buffer)
    expect(docAt('/repo/src/a.ts')).toBeNull()
    expect(docAt('/repo/src/d.ts')).toBeNull()
  })

  test('aborts local move and leaves rename unclaimed when a dirty buffer opens at the undo destination mid-flight', async () => {
    let pauseUndo = false
    const enteredUndo = Promise.withResolvers<void>()
    const releaseUndo = Promise.withResolvers<void>()
    const harness = createHarness({
      beforeBatch: async () => {
        if (!pauseUndo) return
        enteredUndo.resolve()
        await releaseUndo.promise
      },
    })
    const liveA = addLiveFile(harness, '/repo/src/a.ts', 'orig-a')
    addFile(harness, '/repo/src/a.ts', 'orig-a')

    const pending = harness.service.onApplyWorkspaceEdit(
      lspRequest(
        [
          {
            ignoreIfExists: false,
            kind: 'rename',
            newUri: 'file:///repo/src/b.ts',
            oldUri: 'file:///repo/src/a.ts',
            overwrite: false,
          },
        ],
        'file:///repo/src/a.ts',
      ),
    )
    await waitForPhase(harness.service, 'awaiting-confirmation')
    harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
    await expect(pending).resolves.toEqual({ status: 'applied' })

    // Pause inverse rename b.ts -> a.ts, then open and dirty a different buffer at a.ts.
    pauseUndo = true
    const undoPromise = harness.service.undo()
    await enteredUndo.promise
    const intruder = addLiveFile(harness, '/repo/src/a.ts', 'new-a')
    createEditorBufferSession(intruder.buffer).applyText('!')
    const intruderText = intruder.buffer.materializeFullText()
    releaseUndo.resolve()

    await expect(undoPromise).resolves.toBe(false)
    expect(harness.service.getSnapshot()).toMatchObject({
      code: 'snapshot-drift',
      partial: { failed: { code: 'snapshot-drift', path: '/repo/src/a.ts' } },
      phase: 'partial',
    })
    const docAt = (p: string) =>
      harness.store.getState().getLiveEditorDocument(fileDocumentKey(filesystemPath(p)))
    expect(docAt('/repo/src/b.ts')?.buffer).toBe(liveA.buffer)
    expect(docAt('/repo/src/a.ts')?.buffer).toBe(intruder.buffer)
    expect(intruder.buffer.materializeFullText()).toBe(intruderText)

    const undoWriteId = harness.transport.requests.at(-1)!.writeId!
    expect(
      harness.service.isOwnEvent({
        oldPath: '/repo/src/b.ts',
        path: '/repo/src/a.ts',
        type: 'renamed',
        writeId: undoWriteId,
      }),
    ).toBe(false)
  })
})

type Harness = ReturnType<typeof createHarness>

function createHarness(
  options: {
    readonly beforeBatch?: (request: BatchEditRequest) => Promise<void>
    readonly failAtIndex?: number | ((request: BatchEditRequest, position: number) => boolean)
    readonly inspectPath?: NonNullable<
      ConstructorParameters<typeof WorkspaceEditService>[0]['inspectPath']
    >
    readonly root?: {
      readonly generation: number
      readonly path: ReturnType<typeof filesystemPath>
      readonly uriPath?: ReturnType<typeof filesystemPath>
      readonly workspacePath?: ReturnType<typeof filesystemPath>
    }
    readonly throwTransport?: boolean
  } = {},
) {
  const files = new Map<string, FileResult>()
  const store = createEditorDocumentStore({ environmentId: testScopedStorage.environmentId })
  const root = options.root ?? { generation: 1, path: filesystemPath(ROOT) }
  const transport = new MockBatchEditTransport(root.path, files, options)
  const queries = new QueryClient()
  const fileSync = new FileSyncService(store, queries, {
    applyBatchEdit: (request) => transport.applyBatchEdit(request),
    readFileContent: async (path, signal) => {
      signal.throwIfAborted()
      const file = files.get(path)
      if (!file) {
        throw createClientError({
          code: 'client.FILE_NOT_FOUND',
          fix: 'Verify the path exists.',
          internal: { path },
          message: `Missing ${path}`,
          status: 404,
          why: 'The test file does not exist.',
        })
      }
      return file
    },
    recreateFileContent: () => Promise.reject('Unexpected recreate'),
    writeFileContent: async (path, content) => treeEntry(path, content, 1),
  })
  const service = new WorkspaceEditService({
    createOperationId: () => OPERATION_ID,
    documentStore: store,
    fileSync,
    getRoot: () => root,
    inspectPath:
      options.inspectPath ??
      (async (path, signal) => {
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
      }),
    owner: { environmentId: null, machine: null },
  })
  onTestFinished(() => {
    service.dispose()
    store.getState().disposeEditorDocuments()
    queries.clear()
  })
  return { files, fileSync, queries, service, store, transport }
}

class MockBatchEditTransport {
  readonly requests: BatchEditRequest[] = []

  constructor(
    private readonly root: string,
    private readonly files: Map<string, FileResult>,
    private readonly options: {
      readonly beforeBatch?: (request: BatchEditRequest) => Promise<void>
      readonly failAtIndex?: number | ((request: BatchEditRequest, position: number) => boolean)
      readonly throwTransport?: boolean
    },
  ) {}

  async applyBatchEdit(request: BatchEditRequest): Promise<BatchEditResult> {
    this.requests.push(request)
    if (this.options.beforeBatch) await this.options.beforeBatch(request)
    if (this.options.throwTransport) throw new TypeError('Transport failed')

    const applied: BatchEditAppliedOperation[] = []
    const entries: BatchEditResult['entries'][number][] = []

    for (let position = 0; position < request.operations.length; position += 1) {
      const op = request.operations[position]!
      const shouldFail =
        typeof this.options.failAtIndex === 'function'
          ? this.options.failAtIndex(request, position)
          : this.options.failAtIndex === position
      if (shouldFail) {
        return {
          applied,
          entries,
          failed: {
            code: 'WORKSPACE_EDIT_IO_ERROR',
            index: op.index,
            kind: op.kind,
            message: 'Simulated failure',
            path: op.kind === 'rename' || op.kind === 'copy' ? op.newPath : op.path,
          },
          status: 'partial',
          unattempted: request.operations.slice(position + 1).map((item) => item.index),
          writeId: request.writeId ?? 'test-write',
        }
      }
      if (op.kind === 'rename') {
        const oldAbs = this.root ? `${this.root}/${op.oldPath}` : op.oldPath
        const newAbs = this.root ? `${this.root}/${op.newPath}` : op.newPath
        const prev = this.files.get(oldAbs)
        this.files.delete(oldAbs)
        const next = makeFileResult(newAbs, prev?.content ?? '', (prev?.mtimeMs ?? 10) + 1)
        this.files.set(newAbs, next)
        const opEntries: BatchEditResult['entries'][number][] = [
          { exists: false, path: op.oldPath },
          {
            exists: true,
            mtimeMs: next.mtimeMs,
            path: op.newPath,
            size: next.size,
            type: 'file',
            version: next.version,
          },
        ]
        applied.push({
          entries: opEntries,
          ignored: false,
          index: op.index,
          kind: 'rename',
          newPath: op.newPath,
          oldPath: op.oldPath,
          path: op.newPath,
        })
        entries.push(...opEntries)
        continue
      }
      if (op.kind !== 'write') continue
      const absPath = this.root ? `${this.root}/${op.path}` : op.path
      const prev = this.files.get(absPath)
      const next = makeFileResult(absPath, op.text, (prev?.mtimeMs ?? 10) + 1)
      this.files.set(absPath, next)
      const entry = {
        exists: true as const,
        mtimeMs: next.mtimeMs,
        path: op.path,
        size: next.size,
        type: 'file' as const,
        version: next.version,
      }
      applied.push({
        entries: [entry],
        ignored: false,
        index: op.index,
        kind: 'write',
        path: op.path,
      })
      entries.push(entry)
    }

    return { applied, entries, status: 'applied', writeId: request.writeId ?? 'test-write' }
  }
}

async function applyMultiLive(
  harness: Harness,
  targets: readonly {
    readonly buffer: EditorTextBuffer
    readonly path: string
    readonly text: string
  }[],
) {
  const pending = harness.service.onApplyWorkspaceEdit(
    lspRequest(
      targets.map((target) => ({
        edits: [
          {
            newText: target.text,
            range: range(0, 0, 0, target.buffer.materializeFullText().length),
          },
        ],
        kind: 'text-document',
        uri: `file://${target.path}`,
        version: target.buffer.getRevision(),
      })),
      `file://${targets[0]!.path}`,
      targets[0]!.buffer.getRevision(),
      targets.map((target) => provenance(`file://${target.path}`, target.buffer)),
    ),
  )
  await waitForPhase(harness.service, 'awaiting-confirmation')
  harness.service.confirmPreview(harness.service.getSnapshot().preview!.operationId)
  await expect(pending).resolves.toEqual({ status: 'applied' })
}

function addLiveFile(harness: Harness, path: string, content: string) {
  return harness.store.getState().ensureLiveEditorDocument(addFile(harness, path, content))
}

function addFile(harness: Harness, path: string, content: string): FileResult {
  const file = makeFileResult(path, content, 10)
  harness.files.set(path, file)
  return file
}

function makeFileResult(path: string, content: string, mtimeMs: number): FileResult {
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

function lspRequest(
  operations: readonly WorkspaceEditOperation[],
  originUri: string,
  originVersion = 0,
  documents: readonly WorkspaceTextDocumentProvenance[] = [],
  label = 'Workspace edit',
): ApplyWorkspaceEditRequest {
  const plan: ParsedWorkspaceEdit = { annotations: new Map(), operations }
  const currentUris = new Set([originUri].concat(documents.map((doc) => doc.uri)))
  return {
    guard: {
      documents,
      isCurrent: (uri) => currentUris.has(uri),
    },
    label,
    logicalRevisionScope: createDocumentLogicalRevisionScope(),
    originUri,
    originVersion,
    plan,
    serverId: 'test-lsp',
    signal: new AbortController().signal,
    source: 'rename',
  }
}

function range(startLine: number, startChar: number, endLine: number, endChar: number) {
  return {
    end: { character: endChar, line: endLine },
    start: { character: startChar, line: startLine },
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
