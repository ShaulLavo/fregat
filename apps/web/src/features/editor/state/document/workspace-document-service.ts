import { isPdfFile } from '@/lib/content/pdf-format'
import { pdfError } from '@/lib/content/pdf-viewer/structured-errors'
import {
  materializeFileSnapshotDocumentText,
  materializeFileSnapshotText,
  supportsTextFile,
} from '@/lib/files/file-snapshot'
import { scrollPositionsEqual } from '@/lib/ui/scroll-positions'
import { markEditorOpenBenchmark } from '@/lib/files/editor-open-benchmark-mark'
import { createHistoryBuffer } from '@/features/editor/state/history/history-buffer'
import { createBinaryFileError, createClientInvariantError } from '@/lib/errors/structured-errors'

import { editorBufferIncarnation } from '@/lib/editor-documents/buffer-incarnation'
import { contentRevisionForText, fileContentRevision } from '@/lib/editor-documents/text-snapshot'
import { textSnapshotEqualsText } from '@/lib/editor-documents/text-snapshot-equality'
import type {
  FileOpenIntentPreparationSource,
  FileOpenIntentPreparationSourceInput,
  FileOpenIntentPreparedLease,
} from '@/lib/file-open-intent/state/service'
import { documentKey, fileDocument, fileDocumentKey } from '@/lib/documents/utils/identity'
import { filesystemResource } from '@/lib/documents/utils/capabilities'
import { tabDocuments } from '@/lib/documents/utils/tabs'
import type {
  DocumentKey,
  FilesystemPath,
  ReopenScrollPosition,
  EditorViewScrollPosition,
  SettingsDocumentRef,
  TabId,
} from '@/lib/documents/utils/types'

import type { FileSnapshot } from '@/lib/files/file-snapshot'
import type { EnvironmentId } from '@workspace/contracts'
import {
  createEditorViewSession,
  type EditorTextBuffer,
  type EditorTextBufferChange,
} from '@singapore-editor/core/document'
import {
  createEditorDocumentAnalysis,
  type EditorDocumentAnalysis,
  type EditorScrollPosition,
} from '@singapore-editor/core/editor'

import type {
  LiveEditorDocument,
  EditorDocumentView,
  LiveEditorViewDocument,
  WorkspaceDocumentTargetStamp,
  WorkspaceDocumentPathStamp,
  UnsyncedLiveEditorDocumentInput,
  LiveDocumentSync,
} from '@/lib/editor-documents/types'
import {
  WorkspaceDocumentComparisons,
  type WorkspaceDocumentComparisonState,
} from '@/features/editor/state/document/workspace-document-comparisons'

export type WorkspaceDocumentServiceState = WorkspaceDocumentComparisonState & {
  readonly environmentId: EnvironmentId | null
  documentContentRevisions: Readonly<Record<DocumentKey, string>>
  dirtyContentRevision: number
  dirtyDocumentKeys: ReadonlySet<DocumentKey>
  liveDocumentsByKey: Readonly<Record<DocumentKey, LiveEditorDocument>>
  pathOwnershipRevision: number
  scrollPositionByTabId: Readonly<Record<TabId, EditorScrollPosition>>
  viewsByTabId: Readonly<Record<TabId, EditorDocumentView>>
}

export class WorkspaceDocumentService {
  readonly comparisons: WorkspaceDocumentComparisons
  private documentContentRevisions: Readonly<Record<DocumentKey, string>> = {}
  private dirtyDocumentKeys: ReadonlySet<DocumentKey> = new Set()
  private dirtyContentRevision = 0
  private pathOwnershipRevision = 0
  private readonly liveDocumentsByKey = new Map<DocumentKey, LiveEditorDocument>()
  private readonly preparationPins = new Map<EditorTextBuffer, Set<object>>()
  private readonly analysisListeners = new Set<() => void>()
  private readonly documentKeysByBuffer = new Map<EditorTextBuffer, DocumentKey>()
  private readonly unsubscribeByBuffer = new Map<EditorTextBuffer, () => void>()
  private readonly ownershipRevisionByPath = new Map<FilesystemPath, number>()
  private readonly viewsByTabId = new Map<TabId, EditorDocumentView>()
  /**
   * Last known scroll position per document, seeded from the workspace cache.
   * Read when a view is created, so a reopened file (or a refreshed app)
   * lands where it was; updated on every scroll write.
   */
  private readonly viewScrollPositionSeeds = new Map<TabId, EditorScrollPosition>()
  private readonly scrollPositionSeeds = new Map<DocumentKey, EditorScrollPosition>()
  private disposed = false
  private cachedState: WorkspaceDocumentServiceState | null = null

  constructor(
    private readonly onStateChange: () => void = () => undefined,
    private readonly environmentId: EnvironmentId | null = null,
  ) {
    this.comparisons = new WorkspaceDocumentComparisons(
      {
        getDocument: (key) => this.getLiveDocument(key),
        isDirty: (key) => this.isDirtyDocument(key),
        pin: (key) => this.acquireFilePreparation({ kind: 'live-document', documentKey: key }),
      },
      onStateChange,
      environmentId,
    )
  }

  dispose(): void {
    this.disposed = true
    this.comparisons.dispose()
    const views = Array.from(this.viewsByTabId.values())
    this.viewsByTabId.clear()
    for (const view of views) view.prepared?.release()
    for (const key of this.liveDocumentsByKey.keys()) this.deleteLiveDocument(key)
    this.viewScrollPositionSeeds.clear()
    this.scrollPositionSeeds.clear()
    this.ownershipRevisionByPath.clear()
    this.preparationPins.clear()
    this.analysisListeners.clear()
  }

  /**
   * The documents `retain` keeps whatever the keep set says — dirty buffers,
   * non-`file` syncs, and paths it cannot reach. Their text is unavoidable, so the
   * retention budget has to charge it before admitting anything optional.
   *
   * Shares one predicate with `retain` deliberately: two copies would drift, and a
   * budget that disagrees with the eviction it is meant to bound is the defect.
   */
  unevictableDocumentKeys(): ReadonlySet<DocumentKey> {
    const keys = new Set<DocumentKey>()
    for (const documentKey of this.liveDocumentsByKey.keys()) {
      if (this.isUnevictableDocument(documentKey)) keys.add(documentKey)
    }

    return keys
  }

  private isUnevictableDocument(documentKey: DocumentKey): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return false
    if (this.preparationPins.has(document.buffer)) return true
    if (this.comparisons.retainsBuffer(document.buffer)) return true
    if (this.isDirtyDocument(documentKey)) return true
    if (document.sync.kind !== 'file' || document.sync.orphaned) return true

    return !filesystemResource(document.target)
  }

  /**
   * Retained text size per live document. Every one, not only the evictable: an
   * unevictable document still occupies memory. `length` is a retained field.
   */
  documentSizes(): ReadonlyMap<DocumentKey, number> {
    const sizes = new Map<DocumentKey, number>()
    for (const [documentKey, document] of this.liveDocumentsByKey) {
      sizes.set(documentKey, document.buffer.getTextSnapshot().length)
    }

    return sizes
  }

  /**
   * The single eviction path. Drops every live document and view outside the keep
   * sets, and nothing else — dirty buffers and unsynced documents (conflict and
   * search buffers, which have no disk backing) are never evictable, so switching
   * projects can no longer destroy unrecoverable content.
   *
   * Deleting through deleteLiveDocument is mandatory, not stylistic: it removes
   * every view bound to the document. A view outliving its document is a hard
   * crash through getRequiredLiveDocument.
   */
  retain({
    documentKeys,
    tabIds,
  }: {
    documentKeys: ReadonlySet<DocumentKey>
    tabIds: ReadonlySet<TabId>
  }): { evictedDocumentKeys: DocumentKey[]; evictedTabIds: TabId[] } {
    this.comparisons.retainTabs(tabIds)
    const evictedDocumentKeys: DocumentKey[] = []
    for (const documentKey of this.liveDocumentsByKey.keys()) {
      if (documentKeys.has(documentKey)) continue
      if (this.isUnevictableDocument(documentKey)) continue

      this.deleteLiveDocument(documentKey)
      evictedDocumentKeys.push(documentKey)
    }

    // After the document pass: deleteLiveDocument has already removed the views
    // belonging to evicted documents, so anything left here is a kept document
    // whose tab is simply gone.
    const evictedTabIds: TabId[] = []
    for (const tabId of this.viewsByTabId.keys()) {
      if (tabIds.has(tabId)) continue

      this.viewsByTabId.get(tabId)?.prepared?.release()
      this.viewsByTabId.delete(tabId)
      evictedTabIds.push(tabId)
    }

    return { evictedDocumentKeys, evictedTabIds }
  }

  deleteLiveDocument(documentKey: DocumentKey): { hadLiveDocument: boolean; wasDirty: boolean } {
    const document = this.liveDocumentsByKey.get(documentKey)
    const resource = filesystemResource(document?.target)
    const wasDirty = this.isDirtyDocument(documentKey)
    const hadLiveDocument = this.liveDocumentsByKey.delete(documentKey)
    if (hadLiveDocument) this.notifyEditorAnalyses()
    if (document) this.detachPreviousBuffer(document)
    if (hadLiveDocument) {
      this.pathOwnershipRevision += 1
      if (resource) this.advancePathOwnership(resource.path)
    }

    this.deleteDirtyKey(documentKey)
    this.documentContentRevisions = omitKey(this.documentContentRevisions, documentKey)
    this.comparisons.refreshLiveComparison(documentKey)

    for (const [tabId, view] of this.viewsByTabId) {
      if (view.documentKey !== documentKey) continue

      view.prepared?.release()
      this.viewsByTabId.delete(tabId)
    }

    return { hadLiveDocument, wasDirty }
  }

  ensureLiveDocument(file: FileSnapshot): LiveEditorDocument {
    assertTextFile(file)
    const existing = this.liveDocumentsByKey.get(fileDocumentKey(file.path))
    if (existing?.sync.kind === 'file' && existing.sync.fileVersion === file.version) {
      if (existing.sync.mtimeMs === file.mtimeMs) return existing
      // Save checks the timestamp too; identical disk bytes can advance it while edits stay dirty.
      const refreshed = {
        ...existing,
        sync: { ...existing.sync, mtimeMs: file.mtimeMs },
      }
      this.setLiveDocument(refreshed)
      return refreshed
    }
    if (existing?.buffer.isDirty()) return existing

    // A touched file with the same bytes keeps its buffer, so the undo history survives.
    const record = existing
      ? this.replacementDocument(file, existing)
      : this.createFileDocument(file)
    this.installLiveDocument(record)
    if (record.buffer !== existing?.buffer) this.rebindViewsForDocument(record.key)
    return this.getRequiredLiveDocument(record.key)
  }

  acquireFilePreparation(
    input: FileOpenIntentPreparationSourceInput,
  ): FileOpenIntentPreparationSource | null {
    if (this.disposed) return null
    const acquired =
      input.kind === 'live-document'
        ? this.liveDocumentsByKey.get(input.documentKey)
        : this.ensureLiveDocument(input.file)
    if (!acquired) return null
    const document = this.liveDocumentsByKey.get(acquired.key)
    if (!document || document.buffer !== acquired.buffer) return null
    const { buffer } = document
    const token = {}
    const pins = this.preparationPins.get(buffer) ?? new Set<object>()
    pins.add(token)
    this.preparationPins.set(buffer, pins)
    return {
      document,
      release: () => {
        if (!pins.delete(token)) return
        if (pins.size === 0 && this.preparationPins.get(buffer) === pins)
          this.preparationPins.delete(buffer)
      },
    }
  }

  *enumerateEditorAnalyses(): Iterable<EditorDocumentAnalysis> {
    for (const document of this.liveDocumentsByKey.values()) yield document.analysis
  }

  subscribeEditorAnalyses(listener: () => void): () => void {
    this.analysisListeners.add(listener)
    return () => this.analysisListeners.delete(listener)
  }

  private notifyEditorAnalyses(): void {
    for (const listener of this.analysisListeners) listener()
  }

  ensureView(
    tabId: TabId,
    file: FileSnapshot,
    prepared: FileOpenIntentPreparedLease | null = null,
  ): LiveEditorViewDocument {
    try {
      const document = this.ensureLiveDocument(file)
      return this.attachViewForDocument(tabId, document.key, prepared)
    } catch (error) {
      prepared?.release()
      throw error
    }
  }

  ensureUnsyncedDocument(input: UnsyncedLiveEditorDocumentInput): LiveEditorDocument {
    const key = documentKey(input.target)
    const existing = this.liveDocumentsByKey.get(key)
    if (existing?.buffer.isDirty()) return existing
    if (existing && textSnapshotEqualsText(existing.buffer.getTextSnapshot(), input.content)) {
      return existing
    }

    const record = this.createUnsyncedDocument(input)
    this.installLiveDocument(record)
    this.rebindViewsForDocument(key)
    return this.getRequiredLiveDocument(key)
  }

  ensureSettingsDocument(
    target: SettingsDocumentRef,
    snapshot: { readonly content: string; readonly revision: string },
  ): LiveEditorDocument {
    const key = documentKey(target)
    const existing = this.liveDocumentsByKey.get(key)
    if (existing) return existing
    const buffer = createHistoryBuffer(snapshot.content)
    buffer.markClean()
    const record: LiveEditorDocument = {
      analysis: createEditorDocumentAnalysis({ buffer, documentId: key }),
      buffer,
      contentRevision: contentRevisionForText(snapshot.content),
      key,
      localRevision: buffer.getRevision(),
      target,
      sync: { kind: 'settings', revision: snapshot.revision, state: 'idle' },
    }
    this.installLiveDocument(record)
    return this.getRequiredLiveDocument(key)
  }

  ensureViewForDocument(
    tabId: TabId,
    documentKey: DocumentKey,
    prepared: FileOpenIntentPreparedLease | null = null,
  ): LiveEditorViewDocument {
    try {
      return this.attachViewForDocument(tabId, documentKey, prepared)
    } catch (error) {
      prepared?.release()
      throw error
    }
  }

  private attachViewForDocument(
    tabId: TabId,
    documentKey: DocumentKey,
    joined: FileOpenIntentPreparedLease | null,
  ): LiveEditorViewDocument {
    const document = this.getRequiredLiveDocument(documentKey)
    const prepared = preparedLeaseForDocument(document, joined)
    const existing = this.viewsByTabId.get(tabId)
    if (existing?.documentKey === document.key) {
      // A repeated join of the same preparation keeps the view's existing hold.
      if (!prepared || prepared.document === existing.prepared?.document) {
        prepared?.release()
        return this.viewDocumentProjection(existing)
      }
      existing.prepared?.release()
      this.viewsByTabId.set(tabId, { ...existing, prepared })
      return this.viewDocumentProjection(this.viewsByTabId.get(tabId)!)
    }

    const scrollPosition =
      existing?.scrollPosition ??
      this.viewScrollPositionSeeds.get(tabId) ??
      this.scrollPositionSeeds.get(document.key)
    const view = createEditorViewSession(document.buffer, `tab:${tabId}`)
    view.setScrollPosition(scrollPosition)
    const nextView: EditorDocumentView = {
      reopenScrollPosition: this.scrollPositionSeeds.get(document.key) ?? scrollPosition,
      documentKey: document.key,
      prepared,
      scrollPosition,
      tabId,
      view,
    }
    this.viewsByTabId.set(tabId, nextView)

    return this.viewDocumentProjection(nextView)
  }

  removeView(tabId: TabId): boolean {
    this.comparisons.removeTab(tabId)
    const view = this.viewsByTabId.get(tabId)
    if (!view) return false

    view.prepared?.release()
    this.viewsByTabId.delete(tabId)
    return true
  }

  forceReplaceLiveDocument(file: FileSnapshot): { changed: boolean; wasDirty: boolean } {
    assertTextFile(file)
    const wasDirty = this.isDirtyDocument(fileDocumentKey(file.path))
    const existing = this.liveDocumentsByKey.get(fileDocumentKey(file.path))
    if (existing && !wasDirty && fileSyncVersion(existing) === file.version) {
      if (
        textSnapshotEqualsText(existing.buffer.getTextSnapshot(), materializeFileSnapshotText(file))
      ) {
        return { changed: false, wasDirty: false }
      }
    }

    const record = this.replacementDocument(file, existing)

    this.installLiveDocument(record)
    if (record.buffer !== existing?.buffer) this.rebindViewsForDocument(record.key)
    return { changed: true, wasDirty }
  }

  getLiveDocument(documentKey: DocumentKey): LiveEditorDocument | null {
    return this.liveDocumentsByKey.get(documentKey) ?? null
  }

  getView(tabId: TabId): EditorDocumentView | null {
    return this.viewsByTabId.get(tabId) ?? null
  }

  getViewDocument(tabId: TabId): LiveEditorViewDocument | null {
    const record = this.viewsByTabId.get(tabId)
    if (!record) return null

    return this.viewDocumentProjection(record)
  }

  prepareTargetStamp(documentKey: DocumentKey): WorkspaceDocumentTargetStamp | null {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document || document.target.kind !== 'file') return null

    return {
      buffer: document.buffer,
      bufferRevision: document.buffer.getRevision(),
      contentRevision: document.contentRevision,
      dirty: this.isDirtyDocument(documentKey),
      documentKey,
      localRevision: document.localRevision,
      path: document.target.resource.path,
      snapshot: document.buffer.getSnapshot(),
      sync: document.sync,
    }
  }

  isTargetStampCurrent(stamp: WorkspaceDocumentTargetStamp): boolean {
    const document = this.liveDocumentsByKey.get(stamp.documentKey)
    if (!document) return false
    if (document.buffer !== stamp.buffer) return false
    if (document.buffer.getRevision() !== stamp.bufferRevision) return false
    if (document.buffer.getSnapshot() !== stamp.snapshot) return false
    if (document.localRevision !== stamp.localRevision) return false
    if (document.contentRevision !== stamp.contentRevision) return false
    if (filesystemResource(document.target)?.path !== stamp.path || document.sync !== stamp.sync)
      return false
    return this.isDirtyDocument(stamp.documentKey) === stamp.dirty
  }

  preparePathStamp(path: FilesystemPath): WorkspaceDocumentPathStamp {
    return {
      canonicalPath: path,
      expectedDocumentKey: this.liveDocumentsByKey.has(fileDocumentKey(path))
        ? fileDocumentKey(path)
        : null,
      expectedPathOwnershipRevision: this.pathOwnershipRevisionFor(path),
    }
  }

  hasLiveDocument(documentKey: DocumentKey): boolean {
    return this.liveDocumentsByKey.has(documentKey)
  }

  setFileOrphaned(documentKey: DocumentKey, orphaned: boolean): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document || document.sync.kind !== 'file') return false
    if (document.sync.orphaned === orphaned) return false
    this.setLiveDocument({ ...document, sync: { ...document.sync, orphaned } })
    return true
  }

  markSaved({
    fileVersion,
    documentKey,
    mtimeMs,
    savedBufferIncarnation,
    savedBufferRevision,
    savedContentRevision,
    savedText,
  }: {
    fileVersion: string
    documentKey: DocumentKey
    mtimeMs: number
    savedBufferIncarnation?: string
    savedBufferRevision?: number
    savedContentRevision: string
    savedText: string
  }): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return false
    if (document.sync.kind !== 'file') return false
    if (
      savedBufferIncarnation !== undefined &&
      editorBufferIncarnation(document.buffer) !== savedBufferIncarnation
    ) {
      return false
    }

    return this.applySaved(
      document,
      {
        ...document.sync,
        fileVersion,
        mtimeMs,
        orphaned: false,
        savedBufferRevision: savedBufferRevision ?? document.buffer.getRevision(),
        state: 'idle',
      },
      savedContentRevision,
      savedText,
    )
  }

  /**
   * The raw settings write landed. `revision` is the file's new hash, which the
   * next save guards on — without advancing it every subsequent save of the same
   * buffer refuses itself as stale.
   */
  markSettingsSaved({
    documentKey,
    revision,
    savedContentRevision,
    savedText,
  }: {
    documentKey: DocumentKey
    revision: string
    savedContentRevision: string
    savedText: string
  }): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return false
    if (document.sync.kind !== 'settings') return false

    return this.applySaved(
      document,
      { kind: 'settings', revision, state: 'idle' },
      savedContentRevision,
      savedText,
    )
  }

  markSettingsConflict(
    documentKey: DocumentKey,
    confirmedText: string | null,
    revision: string | null,
  ): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return false
    if (document.sync.kind !== 'settings') return false

    this.setLiveDocument({
      ...document,
      sync: {
        confirmedText,
        kind: 'settings',
        revision,
        state: 'conflict',
      },
    })
    return true
  }

  reloadSettingsDocument(documentKey: DocumentKey): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return false
    if (document.sync.kind !== 'settings' || document.sync.state !== 'conflict') return false
    if (document.sync.confirmedText === null || document.sync.revision === null) return false

    const { confirmedText, revision } = document.sync
    return this.resetDocumentText(document, confirmedText, {
      kind: 'settings',
      revision,
      state: 'idle',
    })
  }

  /**
   * Re-seeds an unsynced buffer from text it did not produce.
   *
   * A raw settings save is not always byte-preserving: the server lifts a
   * provider credential out of the document into the secret store and rewrites
   * that subtree, so what is on disk afterwards is not what was posted. Leaving
   * the buffer holding the old text would show a secret that is no longer in the
   * file, and the next save would put it back.
   */
  replaceUnsyncedDocumentText(documentKey: DocumentKey, text: string): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return false
    if (document.sync.kind === 'file') return false
    if (textSnapshotEqualsText(document.buffer.getTextSnapshot(), text)) return false

    return this.resetDocumentText(document, text)
  }

  /**
   * Brings a settings buffer back in step with the file.
   *
   * The buffer guards its save on the revision it was seeded from, and only a
   * successful save advances that. Without this, any other write to the same
   * layer — a toggle on the settings form, another window, a hand-edit — leaves
   * the buffer holding a revision the server has moved past, and every save from
   * then on refuses itself as stale with no way back. Documents also outlive
   * their tab (`retain` only evicts file-backed ones), so a reopened settings tab
   * would otherwise show whatever the bytes were when it was last opened.
   *
   * A dirty buffer is left alone on purpose: the user is mid-edit, and replacing
   * their text is worse than the conflict they get on save, which at least says
   * what happened.
   */
  reconcileSettingsDocument(documentKey: DocumentKey, text: string, revision: string): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return false
    if (document.sync.kind !== 'settings') return false
    if (document.sync.revision === revision) return false
    if (document.sync.state === 'conflict') {
      return this.markSettingsConflict(documentKey, text, revision)
    }
    if (document.buffer.isDirty()) return false

    return this.resetDocumentText(document, text, { kind: 'settings', revision, state: 'idle' })
  }

  private resetDocumentText(
    document: LiveEditorDocument,
    text: string,
    sync = document.sync,
  ): boolean {
    const buffer = createHistoryBuffer(text)
    buffer.markClean()
    const contentRevision = contentRevisionForText(text)
    this.installLiveDocument({
      ...document,
      analysis: createEditorDocumentAnalysis({ buffer, documentId: document.key }),
      buffer,
      contentRevision,
      localRevision: buffer.getRevision(),
      sync,
    })
    this.rebindViewsForDocument(document.key)
    return true
  }

  private applySaved(
    document: LiveEditorDocument,
    sync: LiveDocumentSync,
    savedContentRevision: string,
    savedText: string,
  ): boolean {
    // The write already landed on disk, so the sync metadata advances even
    // when in-flight edits make the content checks below fail.
    const racedSync: LiveDocumentSync =
      sync.kind === 'file' ? { ...sync, cleanPointMatchesDisk: false } : sync
    const synced: LiveEditorDocument = { ...document, sync: racedSync }
    this.setLiveDocument(synced)
    if (document.contentRevision !== savedContentRevision) return false
    if (!textSnapshotEqualsText(document.buffer.getTextSnapshot(), savedText)) return false

    document.buffer.markClean()
    const cleanSync: LiveDocumentSync =
      sync.kind === 'file' ? { ...sync, cleanPointMatchesDisk: true } : sync
    const cleanContentRevision =
      cleanSync.kind === 'file'
        ? fileContentRevision(cleanSync.fileVersion)
        : synced.contentRevision
    this.setLiveDocument({
      ...synced,
      contentRevision: cleanContentRevision,
      localRevision: document.buffer.getRevision(),
      sync: cleanSync,
    })
    this.setContentRevision(document.key, cleanContentRevision)
    this.deleteDirtyKey(document.key)
    return true
  }

  renameLiveDocument(from: FilesystemPath, to: FilesystemPath): { wasDirty: boolean } {
    const fromKey = fileDocumentKey(from)
    const toKey = fileDocumentKey(to)
    const wasDirty = this.isDirtyDocument(fromKey)
    const document = this.liveDocumentsByKey.get(fromKey)
    const contentRevision = this.documentContentRevisions[fromKey]

    this.liveDocumentsByKey.delete(fromKey)
    if (document) this.preparationPins.delete(document.buffer)
    this.documentContentRevisions = omitKey(this.documentContentRevisions, fromKey)
    this.renameDirtyKey(fromKey, toKey)

    if (contentRevision !== undefined) this.setContentRevision(toKey, contentRevision)
    if (document) {
      const renamed = {
        ...document,
        key: toKey,
        target: fileDocument({ path: to }),
      }
      this.liveDocumentsByKey.set(toKey, renamed)
      this.documentKeysByBuffer.set(document.buffer, toKey)
      this.notifyEditorAnalyses()
      this.pathOwnershipRevision += 1
      this.advancePathOwnership(from)
      this.advancePathOwnership(to)
    }

    for (const [tabId, view] of this.viewsByTabId) {
      if (view.documentKey !== fromKey) continue

      view.prepared?.release()
      this.viewsByTabId.set(tabId, { ...view, documentKey: toKey, prepared: null })
    }

    this.comparisons.refreshLiveComparison(fromKey)
    this.comparisons.refreshLiveComparison(toKey)
    return { wasDirty }
  }

  setDirty(documentKey: DocumentKey, dirty: boolean): void {
    if (dirty) {
      this.addDirtyKey(documentKey)
      return
    }

    this.deleteDirtyKey(documentKey)
  }

  setViewScrollPosition(
    tabId: TabId,
    scrollPosition: EditorScrollPosition,
    reopenScrollPosition: EditorScrollPosition = scrollPosition,
  ): boolean {
    const view = this.viewsByTabId.get(tabId)
    if (!view) return false
    if (
      scrollPositionsEqual(view.scrollPosition, scrollPosition) &&
      scrollPositionsEqual(view.reopenScrollPosition, reopenScrollPosition)
    )
      return false

    this.viewsByTabId.set(tabId, { ...view, scrollPosition, reopenScrollPosition })
    this.scrollPositionSeeds.set(view.documentKey, reopenScrollPosition)
    view.view.setScrollPosition(scrollPosition)
    return true
  }

  seedViewScrollPositions(entries: readonly EditorViewScrollPosition[]): void {
    this.viewScrollPositionSeeds.clear()
    for (const entry of entries) this.viewScrollPositionSeeds.set(entry.tabId, entry.position)
  }

  copyView(from: TabId, to: TabId): void {
    this.comparisons.copyTab(from, to)
    const source = this.viewsByTabId.get(from)
    if (!source || this.viewsByTabId.has(to)) return
    const destination = this.ensureViewForDocument(to, source.documentKey)
    destination.view.acceptBufferSelections(source.view.getSelections())
    destination.view.setFoldState(source.view.getFoldState())
    const position = source.view.getScrollPosition() ?? source.scrollPosition
    if (position) this.setViewScrollPosition(to, position, source.reopenScrollPosition ?? position)
  }

  seedScrollPositions(entries: readonly ReopenScrollPosition[]): void {
    this.scrollPositionSeeds.clear()
    for (const { content, position } of entries) {
      for (const target of tabDocuments(content))
        this.scrollPositionSeeds.set(documentKey(target), position)
    }
  }

  /**
   * Documents and views are replaced on write, never mutated in place, so an
   * unchanged entry keeps its identity for free and a slice is reused wholesale
   * when every entry survives. That is what lets high-frequency writes
   * (per-frame scroll position updates) notify the store without re-rendering
   * subscribers of unrelated slices.
   */
  state(): WorkspaceDocumentServiceState {
    const previous = this.cachedState
    const viewsByTabId = recordFromMap(this.viewsByTabId, previous?.viewsByTabId)
    const next: WorkspaceDocumentServiceState = {
      environmentId: this.environmentId,
      ...this.comparisons.state(),
      documentContentRevisions: this.documentContentRevisions,
      dirtyContentRevision: this.dirtyContentRevision,
      dirtyDocumentKeys: this.dirtyDocumentKeys,
      liveDocumentsByKey: recordFromMap(this.liveDocumentsByKey, previous?.liveDocumentsByKey),
      pathOwnershipRevision: this.pathOwnershipRevision,
      scrollPositionByTabId: this.scrollPositionsState(
        viewsByTabId,
        previous?.scrollPositionByTabId,
      ),
      viewsByTabId,
    }
    this.cachedState = next
    return next
  }

  private scrollPositionsState(
    viewsByTabId: Readonly<Record<TabId, EditorDocumentView>>,
    previous: Readonly<Record<string, EditorScrollPosition>> | undefined,
  ): Readonly<Record<string, EditorScrollPosition>> {
    let count = 0
    let unchanged = previous !== undefined
    const next: Record<string, EditorScrollPosition> = {}
    for (const [tabId, view] of Object.entries(viewsByTabId)) {
      if (view.scrollPosition === undefined) continue
      next[tabId] = view.scrollPosition
      count += 1
      if (previous?.[tabId] !== view.scrollPosition) unchanged = false
    }
    if (unchanged && previous && Object.keys(previous).length === count) return previous
    return next
  }

  private createFileDocument(file: FileSnapshot): LiveEditorDocument {
    markEditorOpenBenchmark('editor.file_open.buffer_built', file.path)
    const buffer = createHistoryBuffer(materializeFileSnapshotDocumentText(file))
    const target = fileDocument({ path: file.path })
    buffer.markClean()

    return {
      analysis: createEditorDocumentAnalysis({ buffer, documentId: documentKey(target) }),
      buffer,
      contentRevision: fileContentRevision(file.version),
      key: documentKey(target),
      localRevision: buffer.getRevision(),
      target,
      sync: {
        fileVersion: file.version,
        kind: 'file',
        orphaned: false,
        mtimeMs: file.mtimeMs,
        savedBufferRevision: buffer.getRevision(),
        state: 'idle',
      },
    }
  }

  private createUnsyncedDocument(input: UnsyncedLiveEditorDocumentInput): LiveEditorDocument {
    const buffer = createHistoryBuffer(input.content)
    buffer.markClean()

    return {
      analysis: createEditorDocumentAnalysis({ buffer, documentId: documentKey(input.target) }),
      buffer,
      contentRevision: contentRevisionForText(input.content),
      key: documentKey(input.target),
      localRevision: buffer.getRevision(),
      target: input.target,
      sync: { kind: 'none' },
    }
  }

  private replacementDocument(
    file: FileSnapshot,
    existing: LiveEditorDocument | undefined,
  ): LiveEditorDocument {
    if (!existing) return this.createFileDocument(file)
    if (
      !textSnapshotEqualsText(existing.buffer.getTextSnapshot(), materializeFileSnapshotText(file))
    ) {
      return this.createFileDocument(file)
    }

    existing.buffer.markClean()
    return {
      ...existing,
      contentRevision: fileContentRevision(file.version),
      localRevision: existing.buffer.getRevision(),
      sync: {
        cleanPointMatchesDisk: true,
        fileVersion: file.version,
        kind: 'file',
        orphaned: false,
        mtimeMs: file.mtimeMs,
        savedBufferRevision: existing.buffer.getRevision(),
        state: 'idle',
      },
    }
  }

  private rebindViewsForDocument(documentKey: DocumentKey): void {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return

    for (const [tabId, view] of this.viewsByTabId) {
      if (view.documentKey !== documentKey) continue

      const nextView = createEditorViewSession(document.buffer, `tab:${tabId}`)
      nextView.setScrollPosition(view.scrollPosition)
      this.viewsByTabId.set(tabId, {
        ...view,
        prepared: null,
        view: nextView,
      })
      view.prepared?.release()
    }
  }

  private viewDocumentProjection(view: EditorDocumentView): LiveEditorViewDocument {
    const document = this.getRequiredLiveDocument(view.documentKey)

    return {
      ...document,
      preparedDocument: view.prepared?.document ?? null,
      scrollPosition: view.scrollPosition,
      tabId: view.tabId,
      view: view.view,
    }
  }

  private getRequiredLiveDocument(documentKey: DocumentKey): LiveEditorDocument {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) {
      throw createClientInvariantError(`Missing live document ${documentKey}`)
    }

    return document
  }

  isDirtyDocument(documentKey: DocumentKey): boolean {
    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document) return this.dirtyDocumentKeys.has(documentKey)
    if (this.dirtyDocumentKeys.has(document.key)) return true

    return document.buffer.isDirty()
  }

  private pathOwnershipRevisionFor(path: FilesystemPath): number {
    return this.ownershipRevisionByPath.get(path) ?? 0
  }

  private advancePathOwnership(path: FilesystemPath): void {
    this.ownershipRevisionByPath.set(path, this.pathOwnershipRevisionFor(path) + 1)
  }

  private renameDirtyKey(from: DocumentKey, to: DocumentKey): void {
    if (!this.dirtyDocumentKeys.has(from)) return

    const next = new Set(this.dirtyDocumentKeys)
    next.delete(from)
    next.add(to)
    this.dirtyDocumentKeys = next
  }

  private addDirtyKey(path: DocumentKey): void {
    if (this.dirtyDocumentKeys.has(path)) return

    const next = new Set(this.dirtyDocumentKeys)
    next.add(path)
    this.dirtyDocumentKeys = next
  }

  private deleteDirtyKey(path: DocumentKey): void {
    if (!this.dirtyDocumentKeys.has(path)) return

    const next = new Set(this.dirtyDocumentKeys)
    next.delete(path)
    this.dirtyDocumentKeys = next
  }

  private setContentRevision(documentKey: DocumentKey, contentRevision: string): void {
    this.documentContentRevisions = {
      ...this.documentContentRevisions,
      [documentKey]: contentRevision,
    }
  }

  private installLiveDocument(document: LiveEditorDocument): void {
    this.setContentRevision(document.key, document.contentRevision)
    this.setDirty(document.key, document.buffer.isDirty())
    this.setLiveDocument(document)
  }

  private setLiveDocument(document: LiveEditorDocument): void {
    const previous = this.liveDocumentsByKey.get(document.key)
    this.liveDocumentsByKey.set(document.key, document)
    if (!previous) {
      this.pathOwnershipRevision += 1
      const resource = filesystemResource(document.target)
      if (resource) this.advancePathOwnership(resource.path)
    }
    this.documentKeysByBuffer.set(document.buffer, document.key)
    if (!this.unsubscribeByBuffer.has(document.buffer)) {
      const unsubscribe = document.buffer.subscribe((event) =>
        this.acceptBufferChange(document.buffer, event),
      )
      this.unsubscribeByBuffer.set(document.buffer, unsubscribe)
    }
    this.comparisons.refreshLiveComparison(document.key)
    if (previous?.analysis !== document.analysis) this.notifyEditorAnalyses()
    if (previous?.buffer !== document.buffer) this.detachPreviousBuffer(previous)
  }

  private detachPreviousBuffer(document: LiveEditorDocument | undefined): void {
    if (!document) return
    this.preparationPins.delete(document.buffer)
    document.analysis.dispose()
    this.detachBuffer(document.buffer)
  }

  private detachBuffer(buffer: EditorTextBuffer): void {
    this.unsubscribeByBuffer.get(buffer)?.()
    this.unsubscribeByBuffer.delete(buffer)
    this.documentKeysByBuffer.delete(buffer)
  }

  private acceptBufferChange(buffer: EditorTextBuffer, event: EditorTextBufferChange): void {
    const documentKey = this.documentKeysByBuffer.get(buffer)
    if (!documentKey) return

    const document = this.liveDocumentsByKey.get(documentKey)
    if (!document || document.buffer !== buffer) return

    const localRevision = event.revisionAfter
    if (localRevision <= document.localRevision) return

    if (event.change.kind === 'synchronize') {
      this.liveDocumentsByKey.set(documentKey, { ...document, localRevision })
      this.comparisons.refreshLiveComparison(documentKey, {
        revision: event.revisionAfter,
        syncPoint: event.syncPointAfter,
        snapshot: event.change.textSnapshot,
      })
      this.onStateChange()
      return
    }

    this.acceptTextRevision(document, localRevision, event.change.isDirty)
    this.comparisons.refreshLiveComparison(documentKey, {
      revision: event.revisionAfter,
      syncPoint: event.syncPointAfter,
      snapshot: event.change.textSnapshot,
    })
    this.onStateChange()
  }

  private acceptTextRevision(
    document: LiveEditorDocument,
    localRevision: number,
    isDirty = document.buffer.isDirty(),
  ): void {
    this.dirtyContentRevision += 1
    const contentRevision = editedContentRevision(this.dirtyContentRevision)
    this.liveDocumentsByKey.set(document.key, { ...document, contentRevision, localRevision })
    this.setContentRevision(document.key, contentRevision)
    if (isDirty) {
      this.addDirtyKey(document.key)
      return
    }
    this.deleteDirtyKey(document.key)
  }
}

function editedContentRevision(revision: number) {
  return `e:${revision.toString(36)}`
}

function fileSyncVersion(document: LiveEditorDocument | undefined) {
  if (!document) return null
  if (document.sync.kind !== 'file') return null

  return document.sync.fileVersion
}

function preparedLeaseForDocument(
  document: LiveEditorDocument,
  prepared: FileOpenIntentPreparedLease | null,
): FileOpenIntentPreparedLease | null {
  if (!prepared) return null
  if (preparedLeaseMatchesDocument(document, prepared)) return prepared

  prepared.release()
  return null
}

function preparedLeaseMatchesDocument(
  document: LiveEditorDocument,
  prepared: FileOpenIntentPreparedLease,
): boolean {
  if (filesystemResource(document.target)?.path !== prepared.path) return false
  if (document.buffer !== prepared.buffer) return false
  if (document.buffer.getSnapshot() !== prepared.snapshot) return false
  if (document.key !== prepared.documentKey) return false
  if (document.localRevision !== prepared.localRevision) return false
  if (prepared.fileVersion === null) return true
  if (document.sync.kind !== 'file') return false

  return document.sync.fileVersion === prepared.fileVersion
}

function omitKey(
  record: Readonly<Record<string, string>>,
  key: string,
): Readonly<Record<string, string>> {
  if (!(key in record)) return record

  const next = { ...record }
  delete next[key]
  return next
}

/**
 * A Map rendered as a plain record for zustand selectors. Values are passed
 * through untouched — the Map already holds the only representation — and the
 * previous record is reused wholesale when every entry survived, so a
 * high-frequency write (per-frame scroll position) does not invalidate
 * subscribers of unrelated slices.
 */
function recordFromMap<T>(
  source: Map<string, T>,
  previous: Readonly<Record<string, T>> | undefined,
): Readonly<Record<string, T>> {
  let unchanged = previous !== undefined && Object.keys(previous).length === source.size
  const next: Record<string, T> = {}
  for (const [key, value] of source) {
    next[key] = value
    if (previous?.[key] !== value) unchanged = false
  }
  if (unchanged && previous) return previous
  return next
}

function assertTextFile(file: FileSnapshot): void {
  if (supportsTextFile(file)) return
  if (isPdfFile(file.path)) throw pdfError('TEXT_UNAVAILABLE', file.size, 'registration')
  throw createBinaryFileError(file.size)
}
