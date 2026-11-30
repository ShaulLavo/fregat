import {
  boundedPreviewPrefix,
  samePreviewScope,
  type PreviewSourceRead,
  type PreviewSourceLease,
  type LivePreviewRequest,
  type DiskHeadInput,
  type AttachmentTextCapture,
} from '@/lib/file-preview/utils/source'
import { serverEndpoint } from '@/lib/environments/client'
import {
  filesystemComparisonSubject,
  sameFilesystemCapture,
  settingsComparisonSubject,
} from '@/lib/comparisons/snapshot-comparison'
import {
  sameCheckpointCapture,
  promoteCheckpointCapture,
  sameHistoryCapture,
  sameOperationCapture,
  operationComparisonSubject,
} from '@/lib/comparisons/snapshot-comparison'
import { createClientInvariantError } from '@/lib/errors/structured-errors'

import { sameGitInputRevision } from '@/lib/documents/utils/comparisons'
import type { FileOpenIntentPreparationSource } from '@/lib/file-open-intent/state/service'
import { documentKey, fileDocumentKey } from '@/lib/documents/utils/identity'
import type { DocumentKey, FilesystemPath, TabId } from '@/lib/documents/utils/types'

import type {
  SnapshotComparisonInput,
  SnapshotComparisonLease,
  SnapshotComparisonRead,
  SnapshotComparisonRequest,
  SnapshotComparisonRefresh,
  SettingsComparisonInput,
  SettingsComparisonRequest,
} from '@/lib/comparisons/snapshot-comparison'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import type { EnvironmentId } from '@workspace/contracts'
import type {
  SavedComparisonLease,
  SavedComparisonRead,
  SavedComparisonRequest,
  SavedComparisonScope,
  SavedComparisonRefresh,
} from '@/lib/comparisons/saved-comparison'
import {
  createStringTextSnapshot,
  type EditorTextBuffer,
  type DocumentSyncPoint,
  type DocumentTextSnapshot,
} from '@singapore-editor/core/document'

import type { LiveEditorDocument } from '@/lib/editor-documents/types'

type SnapshotComparisonGroup = {
  current: Extract<SnapshotComparisonRead, { kind: 'ready' }>
  readonly interests: Map<SnapshotComparisonLease, SnapshotComparisonInterest>
  refresh: SnapshotComparisonRefresh | null
}
type SnapshotComparisonInterest = {
  current: SnapshotComparisonRead
  group: SnapshotComparisonGroup | null
  refresh: SnapshotComparisonRefresh | null
  stop: () => void
}

type SavedComparisonInterest = {
  readonly path: FilesystemPath
  readonly scope: SavedComparisonScope
  current: SavedComparisonRead
  savedRefresh: SavedComparisonRefresh | null
  stop: () => void
}

export type CommittedLiveRevision = {
  readonly revision: number
  readonly syncPoint: DocumentSyncPoint
  readonly snapshot: DocumentTextSnapshot
}

type PreviewInterest = {
  current: PreviewSourceRead
  readonly key: DocumentKey | null
  readonly buffer: EditorTextBuffer | null
  readonly maxBytes: number
  readonly releasePin: () => void
  stop: () => void
}

export type WorkspaceDocumentComparisonState = {
  previewScope: import('@/lib/documents/utils/snapshot-comparison').SnapshotComparisonScope | null
  previewSources: ReadonlyMap<PreviewSourceLease, PreviewSourceRead>
  snapshotComparisonTabs: ReadonlyMap<TabId, SnapshotComparisonLease>
  snapshotComparisons: ReadonlyMap<SnapshotComparisonLease, SnapshotComparisonRead>
  savedComparisonTabs: ReadonlyMap<TabId, SavedComparisonLease>
  savedComparisons: ReadonlyMap<SavedComparisonLease, SavedComparisonRead>
}

type DocumentComparisonSource = {
  readonly getDocument: (key: DocumentKey) => LiveEditorDocument | null
  readonly isDirty: (key: DocumentKey) => boolean
  readonly pin: (key: DocumentKey) => FileOpenIntentPreparationSource | null
}

export class WorkspaceDocumentComparisons {
  private previewScope:
    | import('@/lib/documents/utils/snapshot-comparison').SnapshotComparisonScope
    | null = null
  private previewOrigin: string | null = null
  private previewSources: ReadonlyMap<PreviewSourceLease, PreviewSourceRead> = new Map()
  private readonly previewInterests = new Map<PreviewSourceLease, PreviewInterest>()

  private snapshotComparisonTabs: ReadonlyMap<TabId, SnapshotComparisonLease> = new Map()
  private snapshotComparisons: ReadonlyMap<SnapshotComparisonLease, SnapshotComparisonRead> =
    new Map()
  private readonly snapshotGroups = new Map<string, Set<SnapshotComparisonGroup>>()
  private readonly snapshotInterests = new Map<
    SnapshotComparisonLease,
    SnapshotComparisonInterest
  >()
  private savedComparisonTabs: ReadonlyMap<TabId, SavedComparisonLease> = new Map()
  private savedComparisons: ReadonlyMap<SavedComparisonLease, SavedComparisonRead> = new Map()
  private readonly comparisonInterests = new Map<SavedComparisonLease, SavedComparisonInterest>()
  private sourceOwnerDisposed = false

  constructor(
    private readonly documents: DocumentComparisonSource,
    private readonly onStateChange: () => void,
    private readonly environmentId: EnvironmentId | null,
  ) {}

  state(): WorkspaceDocumentComparisonState {
    return {
      previewScope: this.previewScope,
      previewSources: this.previewSources,
      snapshotComparisonTabs: this.snapshotComparisonTabs,
      snapshotComparisons: this.snapshotComparisons,
      savedComparisonTabs: this.savedComparisonTabs,
      savedComparisons: this.savedComparisons,
    }
  }

  dispose(): void {
    this.sourceOwnerDisposed = true
    for (const lease of Array.from(this.previewInterests.keys()))
      this.endPreview(lease, { kind: 'released', reason: 'owner-disposed' })
    for (const lease of this.snapshotInterests.keys())
      this.releaseSnapshotComparison(lease, 'owner-disposed')
    for (const lease of this.comparisonInterests.keys())
      this.releaseSavedComparison(lease, 'owner-disposed')
  }

  retainTabs(tabIds: ReadonlySet<TabId>): void {
    for (const [tabId, lease] of this.snapshotComparisonTabs) {
      if (!tabIds.has(tabId)) lease.release()
    }
    for (const [tabId, lease] of this.savedComparisonTabs) {
      if (!tabIds.has(tabId)) lease.release()
    }
  }

  copyTab(from: TabId, to: TabId): void {
    const snapshot = this.snapshotComparisonTabs.get(from)?.read()
    if (snapshot?.kind === 'ready')
      this.prepareSnapshotComparisonTab(to, {
        input: snapshot.input,
        signal: new AbortController().signal,
      })
    const comparison = this.savedComparisonTabs.get(from)?.read()
    if (comparison && comparison.kind !== 'released')
      this.prepareSavedComparisonTab(to, {
        scope: comparison.scope,
        saved: comparison.saved.snapshot,
        signal: new AbortController().signal,
      })
  }

  removeTab(tabId: TabId): void {
    this.snapshotComparisonTabs.get(tabId)?.release()
    this.savedComparisonTabs.get(tabId)?.release()
  }

  retainsBuffer(buffer: EditorTextBuffer): boolean {
    for (const input of this.savedComparisons.values()) {
      if (input.kind === 'ready' && input.live.buffer === buffer) return true
    }
    return false
  }

  setPreviewScope(rootPath: FilesystemPath | null, origin: string): void {
    if (this.sourceOwnerDisposed) return
    const next =
      rootPath !== null && this.environmentId !== null
        ? { environmentId: this.environmentId, rootPath }
        : null
    if (samePreviewScope(next, this.previewScope) && origin === this.previewOrigin) return
    this.previewScope = next
    const originChanged = origin !== this.previewOrigin
    this.previewOrigin = origin
    for (const [lease, interest] of Array.from(this.previewInterests)) {
      if (!originChanged && interest.current.kind === 'attachment') continue
      this.endPreview(lease, { kind: 'released', reason: 'interest-ended' })
    }
    this.onStateChange()
  }

  acquireLivePreview({
    scope,
    key,
    maxBytes,
    signal,
  }: LivePreviewRequest): PreviewSourceLease | null {
    this.assertPreviewScope(scope)
    if (this.sourceOwnerDisposed || signal.aborted)
      return this.createPreviewInterest(
        {
          kind: 'released',
          reason: this.sourceOwnerDisposed ? 'owner-disposed' : 'interest-ended',
        },
        signal,
      )
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      throw createClientInvariantError('Preview budget must be bounded bytes', {
        validBudget: false,
      })
    const document = this.documents.getDocument(key)
    if (!document || document.target.kind !== 'file') return null
    const pin = this.documents.pin(key)
    if (!pin || pin.document.buffer !== document.buffer) {
      pin?.release()
      return null
    }
    const read: PreviewSourceRead = {
      kind: 'live',
      scope,
      key,
      buffer: document.buffer,
      revision: document.buffer.getRevision(),
      syncPoint: document.buffer.getDocumentSyncPoint(),
      snapshot: document.buffer.getTextSnapshot(),
      ...boundedPreviewPrefix(document.buffer.getTextSnapshot(), maxBytes),
      maxBytes,
      dirty: this.documents.isDirty(key),
    }
    return this.createPreviewInterest(read, signal, {
      key,
      buffer: document.buffer,
      maxBytes,
      releasePin: pin.release,
    })
  }

  adoptPreviewCapture({
    input,
    signal,
  }: {
    readonly input: DiskHeadInput | AttachmentTextCapture
    readonly signal: AbortSignal
  }): PreviewSourceLease {
    if (input.kind === 'attachment') {
      if (
        input.environmentId !== this.environmentId ||
        this.previewOrigin === null ||
        input.origin !== serverEndpoint(this.previewOrigin)
      )
        throw createClientInvariantError('Attachment capture belongs to a different owner', {
          environmentMatches: input.environmentId === this.environmentId,
          originMatches:
            this.previewOrigin !== null && input.origin === serverEndpoint(this.previewOrigin),
        })
      return this.createPreviewInterest({ kind: 'attachment', input }, signal)
    }
    this.assertPreviewScope(input.scope)
    if (input.origin !== this.previewOrigin)
      throw createClientInvariantError('Preview capture belongs to a different origin', {
        originMatches: false,
      })
    return this.createPreviewInterest({ kind: 'disk', input }, signal)
  }

  private assertPreviewScope(
    scope: import('@/lib/documents/utils/snapshot-comparison').SnapshotComparisonScope,
  ): void {
    if (samePreviewScope(scope, this.previewScope)) return
    throw createClientInvariantError('Preview source belongs to a different namespace', {
      environmentMatches: scope.environmentId === this.environmentId,
      rootMatches: scope.rootPath === this.previewScope?.rootPath,
    })
  }

  private createPreviewInterest(
    read: PreviewSourceRead,
    signal: AbortSignal,
    live?: Pick<PreviewInterest, 'key' | 'buffer' | 'maxBytes' | 'releasePin'>,
  ): PreviewSourceLease {
    const entry: PreviewInterest = {
      current: read,
      key: live?.key ?? null,
      buffer: live?.buffer ?? null,
      maxBytes: live?.maxBytes ?? 0,
      releasePin: live?.releasePin ?? (() => undefined),
      stop: () => undefined,
    }
    const lease: PreviewSourceLease = {
      read: () => entry.current,
      release: () => this.endPreview(lease, { kind: 'released', reason: 'interest-ended' }),
    }
    if (this.sourceOwnerDisposed || signal.aborted) {
      entry.releasePin()
      entry.current = {
        kind: 'released',
        reason: this.sourceOwnerDisposed ? 'owner-disposed' : 'interest-ended',
      }
      return lease
    }
    const abort = () => lease.release()
    signal.addEventListener('abort', abort, { once: true })
    entry.stop = () => signal.removeEventListener('abort', abort)
    this.previewInterests.set(lease, entry)
    this.previewSources = new Map(this.previewSources).set(lease, read)
    this.onStateChange()
    return lease
  }

  private endPreview(
    lease: PreviewSourceLease,
    terminal: Extract<PreviewSourceRead, { kind: 'released' | 'unavailable' }>,
  ): void {
    const entry = this.previewInterests.get(lease)
    if (!entry) return
    this.previewInterests.delete(lease)
    entry.stop()
    entry.current = terminal
    const reads = new Map(this.previewSources)
    reads.delete(lease)
    this.previewSources = reads
    entry.releasePin()
    if (!this.sourceOwnerDisposed) this.onStateChange()
  }

  private refreshPreviewSources(key: DocumentKey, committed?: CommittedLiveRevision): void {
    for (const [lease, entry] of Array.from(this.previewInterests)) {
      if (
        this.previewInterests.get(lease) !== entry ||
        entry.key !== key ||
        entry.current.kind !== 'live'
      )
        continue
      const document = this.documents.getDocument(key)
      if (!document || document.buffer !== entry.buffer) {
        this.endPreview(lease, { kind: 'unavailable', reason: 'live-ended' })
        continue
      }
      if (committed && committed.revision < entry.current.revision) continue
      const snapshot = committed?.snapshot ?? document.buffer.getTextSnapshot()
      entry.current = {
        ...entry.current,
        revision: committed?.revision ?? document.buffer.getRevision(),
        syncPoint: committed?.syncPoint ?? document.buffer.getDocumentSyncPoint(),
        snapshot,
        ...boundedPreviewPrefix(snapshot, entry.maxBytes),
        dirty: document.buffer.isDirty(),
      }
      this.previewSources = new Map(this.previewSources).set(lease, entry.current)
    }
  }

  acquireSettingsComparison({
    scope,
    key,
    signal,
  }: SettingsComparisonRequest): SnapshotComparisonLease {
    this.assertComparisonOwner(scope)
    if (this.sourceOwnerDisposed || signal.aborted)
      return endedSettingsComparison(this.sourceOwnerDisposed ? 'owner-disposed' : 'interest-ended')
    const document = this.documents.getDocument(key)
    if (!document || document.target.kind !== 'settings-json' || document.sync.kind !== 'settings')
      throw createClientInvariantError(
        'Settings comparison requires the current settings document',
        {
          documentAvailable: Boolean(document),
          targetMatches: document?.target.kind === 'settings-json',
        },
      )
    const groups = this.snapshotGroups.get(
      JSON.stringify(['settings', scope.environmentId, scope.rootPath, key]),
    )
    const previous = [...(groups ?? [])].find(
      (group) =>
        group.current.input.kind === 'settings' &&
        group.current.input.local.buffer === document.buffer,
    )?.current.input
    const input = this.settingsComparisonInput(
      scope,
      key,
      undefined,
      previous?.kind === 'settings' ? previous : undefined,
    )
    if (!input)
      throw createClientInvariantError('Settings comparison document ended during acquisition', {
        documentAvailable: this.documents.getDocument(key) !== null,
      })
    return this.createSnapshotComparisonInterest({ input, signal })
  }

  acquireSnapshotComparison(request: SnapshotComparisonRequest): SnapshotComparisonLease {
    if (request.input.kind === 'settings')
      throw createClientInvariantError('Settings comparison uses current owner acquisition', {
        sourceKind: request.input.kind,
      })
    return this.createSnapshotComparisonInterest(request)
  }

  private createSnapshotComparisonInterest(
    { input, signal }: SnapshotComparisonRequest,
    tabId?: TabId,
  ): SnapshotComparisonLease {
    this.assertComparisonOwner(input.scope)
    if (!validSnapshotCapture(input))
      throw createClientInvariantError('Comparison capture does not match its target', {
        rootMatches: comparisonRoot(input) === input.scope.rootPath,
      })
    const entry: SnapshotComparisonInterest = {
      current: {
        kind: 'released',
        reason: this.sourceOwnerDisposed ? 'owner-disposed' : 'interest-ended',
      },
      group: null,
      refresh: null,
      stop: () => undefined,
    }
    const lease: SnapshotComparisonLease = {
      read: () => entry.current,
      requestRefresh: () => {
        const request = { lease }
        if (entry.group) {
          entry.refresh = request
          entry.group.refresh = request
        }
        return request
      },
      refresh: (next, request) => this.refreshSnapshotComparison(lease, next, request),
      release: () => this.releaseSnapshotComparison(lease, 'interest-ended'),
    }
    if (this.sourceOwnerDisposed || signal.aborted) return lease
    const key = snapshotGroupKey(input)
    const groups = this.snapshotGroups.get(key) ?? new Set<SnapshotComparisonGroup>()
    const retained =
      input.kind === 'history' ||
      input.kind === 'operation' ||
      input.kind === 'filesystem' ||
      input.kind === 'settings'
        ? [...groups].find((candidate) => compatibleCapture(candidate.current.input, input))
        : groups.values().next().value
    const group = retained ?? {
      current: { kind: 'ready' as const, input },
      interests: new Map(),
      refresh: null,
    }
    groups.add(group)
    this.snapshotGroups.set(key, groups)
    if (group.current.input !== input && compatibleCapture(group.current.input, input))
      this.publishSnapshotInput(group, input)
    entry.group = group
    entry.current = group.current
    group.interests.set(lease, entry)
    this.snapshotInterests.set(lease, entry)
    const release = () => lease.release()
    signal.addEventListener('abort', release, { once: true })
    entry.stop = () => signal.removeEventListener('abort', release)
    this.snapshotComparisons = new Map(this.snapshotComparisons).set(lease, entry.current)
    if (tabId) this.snapshotComparisonTabs = new Map(this.snapshotComparisonTabs).set(tabId, lease)
    this.onStateChange()
    return lease
  }

  prepareSnapshotComparisonTab(
    tabId: TabId,
    request: SnapshotComparisonRequest,
  ): SnapshotComparisonLease {
    if (request.input.kind === 'settings')
      throw createClientInvariantError('Settings comparison uses current owner acquisition', {
        sourceKind: request.input.kind,
      })
    this.assertComparisonOwner(request.input.scope)
    if (!validSnapshotCapture(request.input))
      throw createClientInvariantError('Comparison capture does not match its target', {
        rootMatches: comparisonRoot(request.input) === request.input.scope.rootPath,
      })
    if (this.sourceOwnerDisposed || request.signal.aborted)
      return this.acquireSnapshotComparison(request)
    const previous = this.snapshotComparisonTabs.get(tabId)
    const read = previous?.read()
    if (
      previous &&
      read?.kind === 'ready' &&
      snapshotGroupKey(read.input) === snapshotGroupKey(request.input) &&
      compatibleCapture(read.input, request.input)
    ) {
      if (read.input !== request.input) previous.refresh(request.input, previous.requestRefresh())
      return previous
    }
    previous?.release()
    return this.createSnapshotComparisonInterest(request, tabId)
  }

  acquireSavedComparison({ scope, saved, signal }: SavedComparisonRequest): SavedComparisonLease {
    this.assertComparisonOwner(scope)
    if (saved.seemsBinary)
      throw createClientInvariantError('Comparison source requires text', { sourceKind: 'binary' })
    const entry: SavedComparisonInterest = {
      path: saved.path,
      scope,
      current: this.comparisonRead(scope, saved),
      savedRefresh: null,
      stop: (): void => undefined,
    }
    const lease: SavedComparisonLease = {
      read: () => entry.current,
      requestSavedRefresh: () => this.requestSavedRefresh(lease),
      refreshSaved: (snapshot, request) => this.refreshSavedComparison(lease, snapshot, request),
      release: () => this.releaseSavedComparison(lease, 'interest-ended'),
    }
    if (this.sourceOwnerDisposed || signal.aborted) {
      entry.current = {
        kind: 'released',
        reason: this.sourceOwnerDisposed ? 'owner-disposed' : 'interest-ended',
      }
      return lease
    }
    const release = () => lease.release()
    signal.addEventListener('abort', release, { once: true })
    entry.stop = () => signal.removeEventListener('abort', release)
    this.comparisonInterests.set(lease, entry)
    this.publishComparison(lease, entry.current)
    this.onStateChange()
    return lease
  }

  prepareSavedComparisonTab(tabId: TabId, request: SavedComparisonRequest): SavedComparisonLease {
    this.assertComparisonOwner(request.scope)
    if (this.sourceOwnerDisposed || request.signal.aborted)
      return this.acquireSavedComparison(request)
    const previous = this.savedComparisonTabs.get(tabId)
    const read = previous?.read()
    if (
      previous &&
      read &&
      read.kind !== 'released' &&
      read.saved.snapshot.path === request.saved.path &&
      read.scope.rootPath === request.scope.rootPath
    ) {
      if (read.saved.snapshot !== request.saved)
        previous.refreshSaved(request.saved, previous.requestSavedRefresh())
      return previous
    }
    previous?.release()
    const lease = this.acquireSavedComparison(request)
    if (lease.read().kind === 'released') return lease
    this.savedComparisonTabs = new Map(this.savedComparisonTabs).set(tabId, lease)
    this.onStateChange()
    return lease
  }

  private refreshSnapshotComparison(
    lease: SnapshotComparisonLease,
    input: SnapshotComparisonInput,
    request: SnapshotComparisonRefresh,
  ): boolean {
    const entry = this.snapshotInterests.get(lease)
    if (
      !entry?.group ||
      entry.refresh !== request ||
      entry.group.refresh !== request ||
      request.lease !== lease
    )
      return false
    if (
      input.scope.environmentId !== this.environmentId ||
      !validSnapshotCapture(input) ||
      !compatibleCapture(entry.group.current.input, input) ||
      snapshotGroupKey(input) !== snapshotGroupKey(entry.group.current.input)
    )
      return false
    if (input.kind === 'settings' && input !== entry.group.current.input) return false
    entry.refresh = null
    entry.group.refresh = null
    this.publishSnapshotInput(entry.group, input)
    this.onStateChange()
    return true
  }

  private publishSnapshotInput(
    group: SnapshotComparisonGroup,
    input: SnapshotComparisonInput,
  ): void {
    if (group.current.input.kind === 'checkpoint' && input.kind === 'checkpoint') {
      const promoted = promoteCheckpointCapture(group.current.input, input)
      if (!promoted) return
      input = promoted
    }
    group.refresh = null
    const read = { kind: 'ready' as const, input }
    group.current = read
    const reads = new Map(this.snapshotComparisons)
    for (const [interest, member] of group.interests) {
      member.current = read
      reads.set(interest, read)
    }
    this.snapshotComparisons = reads
  }

  private releaseSnapshotComparison(
    lease: SnapshotComparisonLease,
    reason: 'interest-ended' | 'owner-disposed',
  ): void {
    const entry = this.snapshotInterests.get(lease)
    if (!entry?.group) return
    entry.stop()
    const group = entry.group
    if (group.refresh?.lease === lease) group.refresh = null
    group.interests.delete(lease)
    if (group.interests.size === 0) {
      const key = snapshotGroupKey(group.current.input)
      const groups = this.snapshotGroups.get(key)
      groups?.delete(group)
      if (groups?.size === 0) this.snapshotGroups.delete(key)
    }
    entry.group = null
    entry.refresh = null
    entry.current = { kind: 'released', reason }
    this.snapshotInterests.delete(lease)
    const reads = new Map(this.snapshotComparisons)
    reads.delete(lease)
    this.snapshotComparisons = reads
    const tabs = new Map(this.snapshotComparisonTabs)
    for (const [tabId, interest] of tabs) {
      if (interest === lease) tabs.delete(tabId)
    }
    this.snapshotComparisonTabs = tabs
    if (!this.sourceOwnerDisposed) this.onStateChange()
  }

  private comparisonRead(
    scope: SavedComparisonScope,
    saved: FileSnapshot,
    committed?: { readonly revision: number; readonly snapshot: DocumentTextSnapshot },
  ): Exclude<SavedComparisonRead, { kind: 'released' }> {
    const document = this.documents.getDocument(fileDocumentKey(saved.path))
    const savedInput = { kind: 'saved-file' as const, snapshot: saved }
    if (!document) return { kind: 'unavailable', scope, saved: savedInput }
    return {
      kind: 'ready',
      scope,
      saved: savedInput,
      live: {
        kind: 'live-buffer',
        key: document.key,
        buffer: document.buffer,
        analysis: document.analysis,
        revision: committed?.revision ?? document.buffer.getRevision(),
        snapshot: committed?.snapshot ?? document.buffer.getTextSnapshot(),
      },
    }
  }

  private assertComparisonOwner(scope: SavedComparisonScope): void {
    if (scope.environmentId === this.environmentId) return
    throw createClientInvariantError('Comparison source belongs to a different environment', {
      ownerAvailable: this.environmentId !== null,
      environmentMatches: scope.environmentId === this.environmentId,
    })
  }

  private publishComparison(lease: SavedComparisonLease, read: SavedComparisonRead): void {
    this.savedComparisons = new Map(this.savedComparisons).set(lease, read)
  }

  private settingsComparisonInput(
    scope: SettingsComparisonRequest['scope'],
    key: DocumentKey,
    committed?: { readonly revision: number; readonly snapshot: DocumentTextSnapshot },
    previous?: SettingsComparisonInput,
  ): SettingsComparisonInput | null {
    const document = this.documents.getDocument(key)
    if (!document || document.target.kind !== 'settings-json' || document.sync.kind !== 'settings')
      return null
    const local = {
      buffer: document.buffer,
      revision: committed?.revision ?? document.buffer.getRevision(),
      snapshot: committed?.snapshot ?? document.buffer.getTextSnapshot(),
    }
    const sync = document.sync
    let confirmed: SettingsComparisonInput['confirmed'] = { kind: 'pending' }
    if (sync.state === 'conflict' && sync.revision !== null && sync.confirmedText !== null) {
      const retained = previous?.confirmed
      confirmed =
        retained?.kind === 'confirmed' &&
        retained.revision === sync.revision &&
        retained.reader.materializeFullText() === sync.confirmedText
          ? retained
          : {
              kind: 'confirmed',
              revision: sync.revision,
              reader: createStringTextSnapshot(sync.confirmedText),
            }
    } else if (previous?.confirmed.kind === 'pending') confirmed = previous.confirmed
    if (
      previous &&
      previous.local.buffer === local.buffer &&
      previous.local.revision === local.revision &&
      previous.local.snapshot === local.snapshot &&
      previous.confirmed === confirmed
    )
      return previous
    return { kind: 'settings', scope, key, target: document.target.target, local, confirmed }
  }

  private refreshSettingsComparisons(
    key: DocumentKey,
    committed?: { readonly revision: number; readonly snapshot: DocumentTextSnapshot },
  ): void {
    for (const groups of this.snapshotGroups.values()) {
      for (const group of groups) this.refreshSettingsGroup(group, key, committed)
    }
  }

  private refreshSettingsGroup(
    group: SnapshotComparisonGroup,
    key: DocumentKey,
    committed?: { readonly revision: number; readonly snapshot: DocumentTextSnapshot },
  ): void {
    const previous = group.current.input
    if (previous.kind !== 'settings' || previous.key !== key) return
    const document = this.documents.getDocument(key)
    if (!document || document.buffer !== previous.local.buffer) {
      // Release publishes and can mutate the group's interests.
      for (const lease of Array.from(group.interests.keys()))
        this.releaseSnapshotComparison(lease, 'interest-ended')
      return
    }
    if (committed && committed.revision < previous.local.revision) return
    const input = this.settingsComparisonInput(previous.scope, key, committed, previous)
    if (input && input !== previous) this.publishSnapshotInput(group, input)
  }

  refreshLiveComparison(key: DocumentKey, committed?: CommittedLiveRevision): void {
    this.refreshPreviewSources(key, committed)
    this.refreshSettingsComparisons(key, committed)
    for (const [lease, entry] of this.comparisonInterests) {
      if (fileDocumentKey(entry.path) !== key || entry.current.kind === 'released') continue
      entry.current = {
        ...this.comparisonRead(entry.scope, entry.current.saved.snapshot, committed),
        saved: entry.current.saved,
      }
      this.publishComparison(lease, entry.current)
    }
  }

  private refreshSavedComparison(
    lease: SavedComparisonLease,
    snapshot: FileSnapshot,
    request: SavedComparisonRefresh,
  ): boolean {
    const entry = this.comparisonInterests.get(lease)
    if (!entry || entry.savedRefresh !== request || request.lease !== lease) return false
    if (snapshot.path !== entry.path || snapshot.seemsBinary)
      throw createClientInvariantError('Comparison saved input identity changed', {
        pathMatches: snapshot.path === entry.path,
        sourceKind: snapshot.seemsBinary ? 'binary' : 'text',
      })
    if (entry.current.kind === 'released') return false
    entry.savedRefresh = null
    entry.current = { ...entry.current, saved: { kind: 'saved-file', snapshot } }
    this.publishComparison(lease, entry.current)
    this.onStateChange()
    return true
  }

  private requestSavedRefresh(lease: SavedComparisonLease): SavedComparisonRefresh {
    const request = { lease }
    const entry = this.comparisonInterests.get(lease)
    if (entry) entry.savedRefresh = request
    return request
  }

  private releaseSavedComparison(
    lease: SavedComparisonLease,
    reason: 'interest-ended' | 'owner-disposed',
  ): void {
    const entry = this.comparisonInterests.get(lease)
    if (!entry) return
    entry.stop()
    entry.current = { kind: 'released', reason }
    this.comparisonInterests.delete(lease)
    const remaining = new Map(this.savedComparisons)
    remaining.delete(lease)
    this.savedComparisons = remaining
    const tabs = new Map(this.savedComparisonTabs)
    for (const [tabId, owned] of tabs) {
      if (owned === lease) tabs.delete(tabId)
    }
    this.savedComparisonTabs = tabs
    if (!this.sourceOwnerDisposed) this.onStateChange()
  }
}

function snapshotGroupKey(input: SnapshotComparisonInput): string {
  switch (input.kind) {
    case 'settings':
      return settingsComparisonSubject(input)
    case 'filesystem':
      return filesystemComparisonSubject(input.capture)
    case 'operation':
      return operationComparisonSubject(input)
    case 'history':
      return JSON.stringify(['history', input.scope.rootPath, input.subject])
    case 'checkpoint':
      return JSON.stringify([
        input.scope.rootPath,
        input.subject,
        input.files.map((file) => [file.path, file.revision, file.hunks.map((hunk) => hunk.id)]),
      ])
    case 'snapshot':
      return JSON.stringify([input.scope.rootPath, input.subject])
  }
  const exhaustive: never = input
  return exhaustive
}

function validSnapshotCapture(input: SnapshotComparisonInput): boolean {
  switch (input.kind) {
    case 'settings':
      return input.local.buffer !== null && input.local.snapshot !== null
    case 'filesystem': {
      const { capture, display } = input
      if (
        capture.scope.environmentId !== input.scope.environmentId ||
        capture.scope.rootPath !== input.scope.rootPath
      )
        return false
      const { local, incoming } = capture
      if (display.kind === 'no-text') {
        if (incoming.kind === 'binary' || incoming.kind === 'unsupported')
          return display.reason === incoming.kind
        return local.kind === 'missing' && display.reason === 'local-missing'
      }
      if (local.kind !== 'text' || (incoming.kind !== 'text' && incoming.kind !== 'deleted'))
        return false
      const path = incoming.kind === 'text' ? incoming.file.path : incoming.path
      return display.file.oldPath === local.path && display.file.newPath === path
    }
    case 'operation':
      return (
        input.subject === operationComparisonSubject(input) &&
        input.root.path === input.scope.rootPath &&
        input.old.snapshot === input.segment.snapshotBefore &&
        input.new.snapshot === input.segment.snapshotAfter &&
        input.segment.steps.some((step) => step.operationIndex === input.operationIndex) &&
        input.display.oldPath === input.path &&
        input.display.newPath === input.path
      )
    case 'history':
      return input.subject === documentKey({ kind: 'history', file: { path: input.path } })
    case 'checkpoint':
      return (
        input.comparison.owner === input.scope.rootPath &&
        input.subject === documentKey({ kind: 'git-diff', source: input.comparison })
      )
    case 'snapshot': {
      const target = input.comparison.target
      return (
        target.rootPath === input.scope.rootPath &&
        input.subject === documentKey({ kind: 'git-diff', source: input.comparison }) &&
        (target.kind === 'moving' || sameGitInputRevision(target.revision, input.revision))
      )
    }
  }
  const exhaustive: never = input
  return exhaustive
}

function comparisonRoot(input: SnapshotComparisonInput): FilesystemPath {
  switch (input.kind) {
    case 'settings':
      return input.scope.rootPath
    case 'filesystem':
      return input.capture.scope.rootPath
    case 'operation':
      return input.root.path
    case 'history':
      return input.scope.rootPath
    case 'checkpoint':
      return input.comparison.owner
    case 'snapshot':
      return input.comparison.target.rootPath
  }
  const exhaustive: never = input
  return exhaustive
}

function compatibleCapture(left: SnapshotComparisonInput, right: SnapshotComparisonInput): boolean {
  switch (left.kind) {
    case 'settings':
      return (
        right.kind === 'settings' &&
        left.key === right.key &&
        left.target === right.target &&
        left.local.buffer === right.local.buffer &&
        left.scope.environmentId === right.scope.environmentId &&
        left.scope.rootPath === right.scope.rootPath
      )
    case 'filesystem':
      return right.kind === 'filesystem' && sameFilesystemCapture(left, right)
    case 'operation':
      return right.kind === 'operation' && sameOperationCapture(left, right)
    case 'history':
      return right.kind === 'history' && sameHistoryCapture(left, right)
    case 'checkpoint':
      return right.kind === 'checkpoint' && sameCheckpointCapture(left, right)
    case 'snapshot':
      return right.kind === 'snapshot'
  }
  const exhaustive: never = left
  return exhaustive
}

function endedSettingsComparison(
  reason: 'interest-ended' | 'owner-disposed',
): SnapshotComparisonLease {
  const read: SnapshotComparisonRead = { kind: 'released', reason }
  const lease: SnapshotComparisonLease = {
    read: () => read,
    requestRefresh: () => ({ lease }),
    refresh: () => false,
    release: () => undefined,
  }
  return lease
}
