import {
  preparedDocumentLease,
  preparedLeaseFor,
} from '../../../../test/factories/prepared-document'
import { filesystemPath, tabId } from '@/lib/documents/utils/identity'
import { testDocumentKey, testScrollPositions } from '../../../../test/factories/document-targets'
import { describe } from 'vitest'

import { expect, test as it } from '../../../../test/fixtures'

import { editorBufferIncarnation } from '@/lib/editor-documents/buffer-incarnation'
import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { supportsTextFile } from '@/lib/files/file-snapshot'
import type { FileResult } from '@/lib/files/file-system-types'
import { createEditorBufferSession } from '@singapore-editor/core/document'

describe('editor document store state identity', () => {
  it('rejects ASCII-only PDF registration before constructing a text buffer', () => {
    const store = createEditorDocumentStore()
    const pdf = { ...fileResult('/repo/pages.PDF'), seemsBinary: false }
    expect(supportsTextFile(pdf)).toBe(false)
    expect(() => store.getState().ensureEditorView(tabId('pdf'), pdf)).toThrow()
    expect(() => store.getState().ensureLiveEditorDocument(pdf)).toThrow()
    expect(() => store.getState().forceReplaceLiveEditorDocument(pdf)).toThrow()
    expect(store.getState().liveDocumentsByKey).toEqual({})
    expect(store.getState().viewsByTabId).toEqual({})
    expect(store.getState().dirtyDocumentKeys.size).toBe(0)
  })

  it('rejects binary file registration and replacement without a text buffer or dirty state', () => {
    const store = createEditorDocumentStore()
    const binary = { ...fileResult('/repo/data.txt'), seemsBinary: true }
    expect(() => store.getState().ensureEditorView(tabId('binary'), binary)).toThrow()
    expect(() => store.getState().ensureLiveEditorDocument(binary)).toThrow()
    expect(() => store.getState().forceReplaceLiveEditorDocument(binary)).toThrow()
    expect(store.getState().liveDocumentsByKey).toEqual({})
    expect(store.getState().viewsByTabId).toEqual({})
    expect(store.getState().dirtyDocumentKeys.size).toBe(0)
  })

  it('keeps unrelated slices referentially stable across scroll updates', () => {
    const store = createEditorDocumentStore()
    store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))
    store.getState().ensureEditorView(tabId('tab-2'), fileResult('/repo/b.ts'))
    const before = store.getState()

    store.getState().setEditorViewScrollPosition(tabId('tab-1'), { left: 0, top: 120 })
    const after = store.getState()

    expect(after.scrollPositionByTabId[tabId('tab-1')]).toEqual({ left: 0, top: 120 })
    expect(after.documentContentRevisions).toBe(before.documentContentRevisions)
    expect(after.dirtyDocumentKeys).toBe(before.dirtyDocumentKeys)
    expect(after.liveDocumentsByKey).toBe(before.liveDocumentsByKey)

    // Only the scrolled tab's view projection is replaced; its stable fields
    // and the other tab's projection keep their identity.
    expect(after.viewsByTabId[tabId('tab-1')]).not.toBe(before.viewsByTabId[tabId('tab-1')])
    expect(after.viewsByTabId[tabId('tab-1')]?.view).toBe(before.viewsByTabId[tabId('tab-1')]?.view)
    expect(after.viewsByTabId[tabId('tab-2')]).toBe(before.viewsByTabId[tabId('tab-2')])
  })

  it('keeps other document projections stable across text changes', () => {
    const store = createEditorDocumentStore()
    store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))
    store.getState().ensureEditorView(tabId('tab-2'), fileResult('/repo/b.ts'))
    const before = store.getState()

    const document = store.getState().getLiveEditorDocument(testDocumentKey('/repo/a.ts'))!
    createEditorBufferSession(document.buffer).applyText('!')
    const after = store.getState()

    expect(after.liveDocumentsByKey).not.toBe(before.liveDocumentsByKey)
    expect(after.liveDocumentsByKey[testDocumentKey('/repo/a.ts')]).not.toBe(
      before.liveDocumentsByKey[testDocumentKey('/repo/a.ts')],
    )
    expect(after.liveDocumentsByKey[testDocumentKey('/repo/b.ts')]).toBe(
      before.liveDocumentsByKey[testDocumentKey('/repo/b.ts')],
    )
    expect(after.viewsByTabId).toBe(before.viewsByTabId)
  })

  it('records one dirty revision for one buffer transaction observed by two views', () => {
    const store = createEditorDocumentStore()
    const first = store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))
    store.getState().ensureEditorView(tabId('tab-2'), fileResult('/repo/a.ts'))
    const before = store.getState()
    let publications = 0
    const unsubscribe = store.subscribe(() => {
      publications += 1
    })

    createEditorBufferSession(first.buffer, first.view).applyText('!')

    const after = store.getState()
    expect(after.dirtyContentRevision).toBe(before.dirtyContentRevision + 1)
    expect(after.liveDocumentsByKey[testDocumentKey('/repo/a.ts')]?.localRevision).toBe(
      first.buffer.getRevision(),
    )
    expect(after.dirtyDocumentKeys.has(testDocumentKey('/repo/a.ts'))).toBe(true)
    expect(publications).toBe(1)
    unsubscribe()
  })

  it('keeps duplicate tab views and scroll independent while sharing a renamed buffer', () => {
    const store = createEditorDocumentStore()
    const first = store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))
    const second = store.getState().ensureEditorView(tabId('tab-2'), fileResult('/repo/a.ts'))
    store.getState().setEditorViewScrollPosition(tabId('tab-1'), { left: 3, top: 120 })
    store.getState().setEditorViewScrollPosition(tabId('tab-2'), { left: 9, top: 480 })
    createEditorBufferSession(first.buffer, first.view).applyText(' shared')

    expect(second.buffer).toBe(first.buffer)
    expect(second.view).not.toBe(first.view)
    expect(second.buffer.materializeFullText()).toBe('contents of /repo/a.ts shared')
    expect(first.view.getScrollPosition()).toEqual({ left: 3, top: 120 })
    expect(second.view.getScrollPosition()).toEqual({ left: 9, top: 480 })

    store
      .getState()
      .renameLiveEditorDocumentPath(
        filesystemPath('/repo/a.ts'),
        filesystemPath('/repo/renamed.ts'),
      )

    expect(store.getState().getLiveEditorDocument(testDocumentKey('/repo/a.ts'))).toBeNull()
    expect(
      store.getState().getLiveEditorDocument(testDocumentKey('/repo/renamed.ts'))?.buffer,
    ).toBe(first.buffer)
    expect(store.getState().getEditorView(tabId('tab-1'))).toMatchObject({
      documentKey: testDocumentKey('/repo/renamed.ts'),
      scrollPosition: { left: 3, top: 120 },
      view: first.view,
    })
    expect(store.getState().getEditorView(tabId('tab-2'))).toMatchObject({
      documentKey: testDocumentKey('/repo/renamed.ts'),
      scrollPosition: { left: 9, top: 480 },
      view: second.view,
    })
    expect(store.getState().dirtyDocumentKeys).toEqual(
      new Set(['/repo/renamed.ts'].map((path) => testDocumentKey(path))),
    )
  })

  it('keeps the buffer and its undo history when only the file version changes', () => {
    const store = createEditorDocumentStore()
    const file = fileResult('/repo/a.ts')
    const view = store.getState().ensureEditorView(tabId('tab-1'), file)
    createEditorBufferSession(view.buffer).applyText('!')
    view.buffer.markClean()
    expect(view.buffer.canUndo()).toBe(true)

    const touched = { ...file, content: view.buffer.materializeFullText(), version: 'touched' }
    const next = store.getState().ensureLiveEditorDocument(touched)

    expect(next.buffer).toBe(view.buffer)
    expect(next.buffer.canUndo()).toBe(true)
    expect(next.sync).toMatchObject({ fileVersion: 'touched', kind: 'file' })
    expect(store.getState().getEditorView(tabId('tab-1'))?.view).toBe(view.view)

    const rewritten = { ...touched, content: 'rewritten', version: 'rewritten' }
    const replaced = store.getState().ensureLiveEditorDocument(rewritten)
    expect(replaced.buffer).not.toBe(view.buffer)
    expect(replaced.buffer.canUndo()).toBe(false)
  })

  it('commits two buffers synchronously with one final WDS publication', () => {
    const store = createEditorDocumentStore()
    const first = store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))
    const second = store.getState().ensureLiveEditorDocument(fileResult('/repo/b.ts'))
    const bufferEvents: string[] = []
    first.buffer.subscribe(() => bufferEvents.push('a'))
    second.buffer.subscribe(() => bufferEvents.push('b'))
    let publications = 0
    const unsubscribe = store.subscribe(() => {
      publications += 1
    })

    store.getState().runWorkspaceDocumentBatch(() => {
      createEditorBufferSession(first.buffer).applyText('A')
      createEditorBufferSession(second.buffer).applyText('B')
    })

    expect(bufferEvents).toEqual(['a', 'b'])
    expect(publications).toBe(1)
    expect(store.getState().dirtyDocumentKeys).toEqual(
      new Set(['/repo/a.ts', '/repo/b.ts'].map((path) => testDocumentKey(path))),
    )
    unsubscribe()
  })

  it('prepares an exact live target stamp and rejects it after buffer drift', () => {
    const store = createEditorDocumentStore()
    const document = store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))
    const stamp = store.getState().prepareWorkspaceDocumentTarget(document.key)

    expect(stamp).toMatchObject({
      buffer: document.buffer,
      bufferRevision: document.buffer.getRevision(),
      contentRevision: document.contentRevision,
      dirty: false,
      documentKey: document.key,
      localRevision: document.localRevision,
      path: filesystemPath('/repo/a.ts'),
      snapshot: document.buffer.getSnapshot(),
      sync: document.sync,
    })
    expect(store.getState().isWorkspaceDocumentTargetCurrent(stamp!)).toBe(true)

    createEditorBufferSession(document.buffer).applyText('!')

    expect(store.getState().isWorkspaceDocumentTargetCurrent(stamp!)).toBe(false)
  })

  it('preserves a dirty buffer and views across exact-file rename', () => {
    const store = createEditorDocumentStore()
    const view = store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))
    createEditorBufferSession(view.buffer, view.view).applyText('!')

    store
      .getState()
      .renameLiveEditorDocumentPath(filesystemPath('/repo/a.ts'), filesystemPath('/repo/b.ts'))
    const renamed = store.getState().getLiveEditorDocument(testDocumentKey('/repo/b.ts'))!
    expect(renamed.buffer).toBe(view.buffer)
    expect(store.getState().getEditorView(tabId('tab-1'))?.view).toBe(view.view)
    expect(store.getState().dirtyDocumentKeys).toEqual(
      new Set(['/repo/b.ts'].map((path) => testDocumentKey(path))),
    )

    store
      .getState()
      .renameLiveEditorDocumentPath(filesystemPath('/repo/b.ts'), filesystemPath('/repo/a.ts'))
    const restored = store.getState().getLiveEditorDocument(testDocumentKey('/repo/a.ts'))!
    expect(restored.buffer).toBe(view.buffer)
    expect(store.getState().getEditorView(tabId('tab-1'))?.view).toBe(view.view)
    expect(store.getState().dirtyDocumentKeys).toEqual(
      new Set(['/repo/a.ts'].map((path) => testDocumentKey(path))),
    )
  })

  it('restores the seeded scroll position when a view is created', () => {
    const store = createEditorDocumentStore({
      scrollPositionSeeds: testScrollPositions({ '/repo/a.ts': { left: 0, top: 480 } }),
    })

    const view = store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))

    expect(view.scrollPosition).toEqual({ left: 0, top: 480 })
    expect(view.view.getScrollPosition()).toEqual({ left: 0, top: 480 })
  })

  it('reopens a closed tab at its last scroll position', () => {
    const store = createEditorDocumentStore()
    store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))
    store.getState().setEditorViewScrollPosition(tabId('tab-1'), { left: 0, top: 240 })
    store.getState().removeEditorView(tabId('tab-1'))

    const reopened = store.getState().ensureEditorView(tabId('tab-2'), fileResult('/repo/a.ts'))

    expect(reopened.scrollPosition).toEqual({ left: 0, top: 240 })
  })

  it('hands back the same document object through both read paths', () => {
    const store = createEditorDocumentStore()

    const returned = store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))

    expect(store.getState().getLiveEditorDocument(testDocumentKey('/repo/a.ts'))).toBe(returned)
    expect(store.getState().liveDocumentsByKey[testDocumentKey('/repo/a.ts')]).toBe(returned)
  })

  it('hands back the same view object through both read paths', () => {
    const store = createEditorDocumentStore()
    store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))

    const view = store.getState().getEditorView(tabId('tab-1'))

    expect(view).not.toBeNull()
    expect(store.getState().viewsByTabId[tabId('tab-1')]).toBe(view)
  })

  it('installs a joined preparation once and keeps the view hold on a repeated join', () => {
    const store = createEditorDocumentStore()
    const file = fileResult('/repo/a.ts')
    const live = store.getState().ensureLiveEditorDocument(file)
    const joined = preparedLeaseFor(live, file.path, preparedDocumentLease(), file.version)

    const view = store.getState().ensureEditorView(tabId('tab-1'), file, joined)
    const repeated = preparedLeaseFor(live, file.path, joined.document, file.version)
    const again = store.getState().ensureEditorView(tabId('tab-1'), file, repeated)

    expect(view.buffer).toBe(live.buffer)
    expect(view.preparedDocument).toBe(joined.document)
    expect(again.preparedDocument).toBe(joined.document)
    expect(store.getState().viewsByTabId[tabId('tab-1')]?.prepared).toBe(joined)
    expect(joined.release).not.toHaveBeenCalled()
    expect(repeated.release).toHaveBeenCalledOnce()
    store.getState().removeEditorView(tabId('tab-1'))
    expect(joined.release).toHaveBeenCalledOnce()
  })

  it('keeps dirty live content ahead of a stale clean joined preparation', () => {
    const store = createEditorDocumentStore()
    const file = fileResult('/repo/a.ts')
    const live = store.getState().ensureLiveEditorDocument(file)
    const stale = preparedLeaseFor(live, file.path, preparedDocumentLease(), file.version)
    createEditorBufferSession(live.buffer).applyText('!')

    const view = store.getState().ensureEditorView(tabId('tab-1'), file, stale)

    expect(view.buffer).toBe(live.buffer)
    expect(view.preparedDocument).toBeNull()
    expect(stale.release).toHaveBeenCalledOnce()
    expect(stale.document.dispose).not.toHaveBeenCalled()
  })

  it('names clean file revisions from the opaque server version after an unraced save', () => {
    const store = createEditorDocumentStore()
    const document = store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))
    const session = createEditorBufferSession(document.buffer)
    session.applyText('!')
    const saving = store.getState().getLiveEditorDocument(document.key)!
    const savedText = saving.buffer.materializeFullText()

    expect(
      store.getState().markLiveEditorDocumentSaved({
        documentKey: document.key,
        fileVersion: 'opaque-next',
        mtimeMs: 200,
        savedContentRevision: saving.contentRevision,
        savedText,
      }),
    ).toBe(true)

    expect(store.getState().getLiveEditorDocument(document.key)?.contentRevision).toBe(
      'f:opaque-next',
    )
  })

  it('keeps an edited revision when another edit races a completed save', () => {
    const store = createEditorDocumentStore()
    const document = store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))
    const session = createEditorBufferSession(document.buffer)
    session.applyText('first')
    const saving = store.getState().getLiveEditorDocument(document.key)!
    const savedText = saving.buffer.materializeFullText()
    session.applyText('second')

    expect(
      store.getState().markLiveEditorDocumentSaved({
        documentKey: document.key,
        fileVersion: 'opaque-next',
        mtimeMs: 200,
        savedContentRevision: saving.contentRevision,
        savedText,
      }),
    ).toBe(false)

    const raced = store.getState().getLiveEditorDocument(document.key)!
    expect(raced.contentRevision).toMatch(/^e:/)
    expect(raced.sync).toMatchObject({ fileVersion: 'opaque-next' })
  })

  it('ignores a delayed save acknowledgement after the live buffer was replaced', () => {
    const store = createEditorDocumentStore()
    const first = store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))
    const firstIncarnation = editorBufferIncarnation(first.buffer)

    store.getState().disposeEditorDocuments()
    const replacement = store.getState().ensureLiveEditorDocument({
      ...fileResult('/repo/a.ts'),
      content: 'foo new\n',
      mtimeMs: 300,
      version: 'digest-new',
    })

    expect(
      store.getState().markLiveEditorDocumentSaved({
        documentKey: replacement.key,
        fileVersion: 'digest-old',
        mtimeMs: 200,
        savedBufferIncarnation: firstIncarnation,
        savedBufferRevision: 0,
        savedContentRevision: first.contentRevision,
        savedText: 'foo old\n',
      }),
    ).toBe(false)

    const current = store.getState().getLiveEditorDocument(replacement.key)!
    expect(current.sync).toMatchObject({ fileVersion: 'digest-new', mtimeMs: 300 })
  })

  it('exposes one document object at the new path after a rename', () => {
    const store = createEditorDocumentStore()
    store.getState().ensureEditorView(tabId('tab-1'), fileResult('/repo/a.ts'))

    store
      .getState()
      .renameLiveEditorDocumentPath(filesystemPath('/repo/a.ts'), filesystemPath('/repo/b.ts'))

    const renamed = store.getState().getLiveEditorDocument(testDocumentKey('/repo/b.ts'))
    expect(renamed?.target).toEqual({ kind: 'file', resource: { path: '/repo/b.ts' } })
    expect(store.getState().liveDocumentsByKey[testDocumentKey('/repo/b.ts')]).toBe(renamed)
    expect(store.getState().getLiveEditorDocument(testDocumentKey('/repo/a.ts'))).toBeNull()
    expect(store.getState().hasLiveEditorDocument(testDocumentKey('/repo/a.ts'))).toBe(false)
  })

  it('advances path ownership once per gain loss or remap', () => {
    const store = createEditorDocumentStore()
    expect(store.getState().pathOwnershipRevision).toBe(0)

    store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))
    expect(store.getState().pathOwnershipRevision).toBe(1)
    store.getState().ensureLiveEditorDocument(fileResult('/repo/a.ts'))
    expect(store.getState().pathOwnershipRevision).toBe(1)

    store
      .getState()
      .renameLiveEditorDocumentPath(filesystemPath('/repo/a.ts'), filesystemPath('/repo/b.ts'))
    expect(store.getState().pathOwnershipRevision).toBe(2)
    store.getState().deleteLiveEditorDocument(testDocumentKey('/repo/b.ts'))
    expect(store.getState().pathOwnershipRevision).toBe(3)
  })
})

function fileResult(path: string): FileResult {
  return {
    content: `contents of ${path}`,
    mtimeMs: 100,
    path: filesystemPath(path),
    size: 20,
    version: `test:${path}`,
  }
}
