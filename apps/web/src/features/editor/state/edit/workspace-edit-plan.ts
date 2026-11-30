import { fileDocumentKey, filesystemPath } from '@/lib/documents/utils/identity'
import type {
  TextChangePreparation,
  TextChangeRequest,
  TextChangeSource,
  TextChangeTarget,
} from '@/lib/workspace-edits/utils/types'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type {
  WorkspaceEditOperation,
  WorkspaceTextReplaySegmentInput,
} from '@singapore-editor/lsp-plugin/workspace-edit'
import { prepareWorkspaceTextReplay } from '@singapore-editor/lsp-plugin/workspace-edit'
import {
  createDocumentLogicalRevisionScope,
  offsetToPoint,
  documentTextRoundTripStatus,
  pieceTableDocumentText,
  type EditorTextBuffer,
} from '@singapore-editor/core/document'
import type { WorkspaceResourcePrecondition } from '@workspace/contracts'
import type { LiveEditorDocument } from '@/features/editor/state/document/document-state'
import type { WorkspaceDocumentPathReservationRequest } from '@/lib/editor-documents/types'
import type { WorkspaceFileSnapshot } from '@/features/editor/state/document/file-sync-service'
import { fileUriForPath } from '@workspace/contracts'
import { createHistoryBuffer } from '@/features/editor/state/history/history-buffer'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import {
  workspaceDocumentPath,
  workspaceEditRelativePath,
  workspaceEditRequestPath,
  workspaceEditUriPath,
} from '@/lib/workspace-edits/utils/paths'
import type {
  WorkspacePersistenceOperation,
  WorkspaceEditPathInspection,
  WorkspaceEditPlanPorts,
  SourceEvidence,
  WorkspaceEditApplicationRequest,
  ResolvedTextOperation,
  ResolvedResourceOperation,
  ResolvedOperation,
  PreparedTarget,
  PreparedWorkspaceEdit,
} from '@/features/editor/state/edit/workspace-edit-types'
import type { WorkspaceEditRoot } from '@/lib/workspace-edits/utils/types'
import { workspaceEditError } from '@/features/editor/state/edit/workspace-edit-errors'

type DraftTarget = Omit<PreparedTarget, 'prepared'> & {
  prepared: PreparedTarget['prepared']
  segmentCount: number
}

type VirtualNode = {
  readonly initialPath: FilesystemPath
  readonly initiallyExists: boolean
  pendingText: boolean
  snapshot: WorkspaceFileSnapshot | null
  target: DraftTarget | null
}

class WorkspaceEditPreparationBuilder {
  private readonly inspectedPathByCanonicalPath = new Map<FilesystemPath, string>()
  private readonly initialDiskContents = new Map<FilesystemPath, string>()
  private readonly externalGuards = new Map<FilesystemPath, WorkspaceResourcePrecondition>()
  private readonly inspections = new Map<FilesystemPath, WorkspaceEditPathInspection>()
  private readonly nodesByPath = new Map<FilesystemPath, VirtualNode>()
  private readonly operations: ResolvedOperation[] = []
  private readonly rawUriByPath = new Map<FilesystemPath, string>()
  private readonly targets = new Set<DraftTarget>()
  private readonly initialPathRequests = new Map<
    FilesystemPath,
    WorkspaceDocumentPathReservationRequest
  >()

  constructor(
    private readonly options: WorkspaceEditPlanPorts,
    private readonly inspectPath: (
      path: FilesystemPath,
      signal: AbortSignal,
    ) => Promise<WorkspaceEditPathInspection>,
    private readonly request: WorkspaceEditApplicationRequest,
    private readonly root: WorkspaceEditRoot,
    private readonly signal: AbortSignal,
  ) {}

  async build(operationId: string): Promise<PreparedWorkspaceEdit> {
    for (let index = 0; index < this.request.plan.operations.length; index += 1) {
      this.signal.throwIfAborted()
      await this.resolveOperation(this.request.plan.operations[index]!, index)
    }

    const immediate = this.isImmediateCandidate()
    const operations = immediate
      ? collapseImmediateTextOperations(this.operations)
      : this.operations
    prepareTextTargets(this.targets, operations, this.request)
    const persistence = buildPersistenceOperations(operations, this.externalGuards, this.root.path)
    const projectionAfterContents = projectionContentsAfter(this.initialDiskContents, operations)
    const affectedPaths = affectedWorkspacePaths(operations)
    const pathRequests = affectedPaths.map(
      (path) =>
        this.initialPathRequests.get(path) ??
        this.options.documentStore.getState().prepareWorkspaceDocumentPathReservation(path),
    )

    return {
      affectedPaths,
      immediate,
      operationId,
      operations,
      pathRequests,
      persistence,
      projectionAfterContents,
      projectionBeforeContents: new Map(this.initialDiskContents),
      request: this.request,
      root: this.root,
      targets: Array.from(this.targets),
    }
  }

  private async resolveOperation(operation: WorkspaceEditOperation, index: number): Promise<void> {
    if (operation.kind === 'text-document') {
      await this.resolveTextOperation(operation, index)
      return
    }
    if (operation.kind === 'create') {
      await this.resolveCreateOperation(operation, index)
      return
    }
    if (operation.kind === 'rename') {
      await this.resolveRenameOperation(operation, index)
      return
    }
    await this.resolveDeleteOperation(operation, index)
  }

  private async resolveTextOperation(
    operation: Extract<WorkspaceEditOperation, { readonly kind: 'text-document' }>,
    index: number,
  ): Promise<void> {
    const path = this.resolveUri(operation.uri)
    const node = await this.existingNode(path)
    if (!node) throw workspaceEditError('missing-target', 'Text target does not exist')
    const target = await this.ensureTextTarget(node, path)
    if (this.request.kind === 'computed-text') {
      const evidence = this.request.sources.get(path)
      if (!evidence) throw workspaceEditError('invalid-source', 'Text source is missing')
      assertSourceCurrent(this.options, evidence)
      if (evidence.kind === 'disk' && evidence.snapshot.version !== node.snapshot?.version) {
        throw workspaceEditError('snapshot-drift', 'The file changed after the edit was prepared')
      }
    } else {
      validateDirtyTargetProvenance(this.request, operation, target)
    }

    const segmentIndex = target.segmentCount
    target.segmentCount += 1
    node.pendingText = operation.edits.length > 0
    this.operations.push({ index, kind: 'text', operation, path, segmentIndex, target })
  }

  private async resolveCreateOperation(
    operation: Extract<WorkspaceEditOperation, { readonly kind: 'create' }>,
    index: number,
  ): Promise<void> {
    const path = this.resolveUri(operation.uri)
    const current = await this.nodeAt(path)
    if (current) await this.ensureResourceSnapshot(current, path)
    let ignored = false
    if (current && operation.overwrite) this.assertNotDestructiveLiveTarget(current)
    if (current && !operation.overwrite && operation.ignoreIfExists) ignored = true
    if (current && !operation.overwrite && !operation.ignoreIfExists) {
      throw workspaceEditError('resource-exists', 'Create target already exists')
    }

    let target: DraftTarget | null = null
    if (!ignored) {
      const node: VirtualNode = {
        initialPath: path,
        initiallyExists: false,
        pendingText: false,
        snapshot: null,
        target: transientTarget(path, ''),
      }
      target = node.target
      if (target) this.targets.add(target)
      this.nodesByPath.set(path, node)
    }
    this.operations.push({
      ignored,
      index,
      kind: 'resource',
      operation,
      path,
      projection: null,
      target,
    })
  }

  private async resolveRenameOperation(
    operation: Extract<WorkspaceEditOperation, { readonly kind: 'rename' }>,
    index: number,
  ): Promise<void> {
    const fromPath = this.resolveUri(operation.oldUri)
    const toPath = this.resolveUri(operation.newUri)
    const source = await this.existingNode(fromPath)
    if (!source) throw workspaceEditError('missing-target', 'Rename source does not exist')
    await this.ensureResourceSnapshot(source, fromPath)

    if (fromPath === toPath) {
      this.operations.push({
        fromPath,
        ignored: true,
        index,
        kind: 'resource',
        operation,
        path: fromPath,
        projection: null,
        target: source.target,
        toPath,
      })
      return
    }

    const destination = await this.nodeAt(toPath)
    if (destination) await this.ensureResourceSnapshot(destination, toPath)
    let ignored = false
    if (destination && operation.overwrite) this.assertNotDestructiveLiveTarget(destination)
    if (destination && !operation.overwrite && operation.ignoreIfExists) ignored = true
    if (destination && !operation.overwrite && !operation.ignoreIfExists) {
      throw workspaceEditError('resource-exists', 'Rename destination already exists')
    }

    if (!ignored) {
      this.nodesByPath.delete(fromPath)
      this.nodesByPath.set(toPath, source)
    }
    this.operations.push({
      fromPath,
      ignored,
      index,
      kind: 'resource',
      operation,
      path: fromPath,
      projection: null,
      target: source.target,
      toPath,
    })
  }

  private async resolveDeleteOperation(
    operation: Extract<WorkspaceEditOperation, { readonly kind: 'delete' }>,
    index: number,
  ): Promise<void> {
    const path = this.resolveUri(operation.uri)
    const node = await this.nodeAt(path)
    if (!node && !operation.ignoreIfNotExists) {
      throw workspaceEditError('missing-target', 'Delete target does not exist')
    }
    const ignored = node === null
    if (node) await this.ensureResourceSnapshot(node, path)
    if (node && (node.pendingText || node.target?.dirtyInitially)) {
      throw workspaceEditError(
        'dirty-destructive-target',
        'Deleting this file would lose its unsaved changes',
      )
    }
    if (node) this.nodesByPath.delete(path)
    this.operations.push({
      ignored,
      index,
      kind: 'resource',
      operation,
      path,
      projection: null,
      target: node?.target ?? null,
    })
  }

  private async nodeAt(path: FilesystemPath): Promise<VirtualNode | null> {
    if (this.nodesByPath.has(path)) return this.nodesByPath.get(path) ?? null
    return this.loadExternalNode(path)
  }

  private async existingNode(path: FilesystemPath): Promise<VirtualNode | null> {
    return this.nodeAt(path)
  }

  private async loadExternalNode(path: FilesystemPath): Promise<VirtualNode | null> {
    await this.assertSupportedPath(path)
    const live = this.options.documentStore.getState().getLiveEditorDocument(fileDocumentKey(path))
    if (live) {
      const node = this.liveNode(live)
      this.nodesByPath.set(path, node)
      return node
    }

    const inspected = await this.inspect(path)
    if (!inspected.exists) {
      this.externalGuards.set(path, { kind: 'missing' })
      return null
    }
    if (inspected.type !== 'file') {
      throw workspaceEditError(
        'unsupported-resource-type',
        'Workspace edits support regular files only',
      )
    }
    this.externalGuards.set(path, snapshotPrecondition(inspected))
    const node: VirtualNode = {
      initialPath: path,
      initiallyExists: true,
      pendingText: false,
      snapshot: null,
      target: null,
    }
    this.nodesByPath.set(path, node)
    return node
  }

  private liveNode(document: LiveEditorDocument): VirtualNode {
    if (document.sync.kind !== 'file' || document.target.kind !== 'file') {
      throw workspaceEditError(
        'unsupported-target',
        'Synthetic documents cannot receive workspace edits',
      )
    }
    this.externalGuards.set(document.target.resource.path, {
      kind: 'snapshot',
      mtimeMs: document.sync.mtimeMs,
      version: document.sync.fileVersion,
    })
    const stamp = this.options.documentStore.getState().prepareWorkspaceDocumentTarget(document.key)
    if (!stamp)
      throw workspaceEditError(
        'snapshot-drift',
        'An open file changed while the edit was being prepared',
      )
    const target: DraftTarget = {
      buffer: document.buffer,
      dirtyInitially: stamp.dirty,
      initialPath: document.target.resource.path,
      initialSnapshot: document.buffer.getTextSnapshot(),
      initialSyncPoint: document.buffer.getDocumentSyncPoint(),
      kind: stamp.dirty ? 'dirty' : 'open',
      liveStamp: stamp,
      prepared: null,
      segmentCount: 0,
    }
    this.targets.add(target)
    return {
      initialPath: document.target.resource.path,
      initiallyExists: true,
      pendingText: false,
      snapshot: null,
      target,
    }
  }

  private async ensureTextTarget(node: VirtualNode, path: FilesystemPath): Promise<DraftTarget> {
    if (node.target) return node.target
    const snapshot = node.snapshot ?? (await this.readWorkspaceSnapshot(node, path))
    assertSafeRoundTrip(snapshot)
    const target = transientTarget(path, snapshot.text)
    node.target = target
    this.targets.add(target)
    this.externalGuards.set(path, snapshotPrecondition(snapshot))
    return target
  }

  private async ensureResourceSnapshot(node: VirtualNode, path: FilesystemPath): Promise<void> {
    if (!node.initiallyExists || node.snapshot) return
    await this.readWorkspaceSnapshot(node, path)
  }

  private async readWorkspaceSnapshot(
    node: VirtualNode,
    path: FilesystemPath,
  ): Promise<WorkspaceFileSnapshot> {
    const snapshot = await this.options.fileSync.readWorkspaceSnapshot(path, this.signal)
    assertSafeRoundTrip(snapshot)
    node.snapshot = snapshot
    this.initialDiskContents.set(path, snapshot.text)
    this.externalGuards.set(path, snapshotPrecondition(snapshot))
    return snapshot
  }

  private assertNotDestructiveLiveTarget(node: VirtualNode): void {
    if (!node.target?.liveStamp) return
    throw workspaceEditError('open-overwrite-target', 'Cannot replace a file that is open')
  }

  private resolveUri(uri: string): FilesystemPath {
    const path = workspacePathFromFileUri(uri, this.root)
    if (!this.initialPathRequests.has(path)) {
      this.initialPathRequests.set(
        path,
        this.options.documentStore.getState().prepareWorkspaceDocumentPathReservation(path),
      )
    }
    const existing = this.rawUriByPath.get(path)
    if (existing && existing !== uri) {
      throw workspaceEditError('ambiguous-resource-alias', 'Multiple URIs resolve to one path')
    }
    this.rawUriByPath.set(path, uri)
    return path
  }

  private async assertSupportedPath(path: FilesystemPath): Promise<void> {
    const relative = workspaceEditRelativePath(this.root.path, path)
    if (!relative || relative === '.') {
      throw workspaceEditError('unsupported-target', 'Workspace root is not a file target')
    }
    const segments = relative.split('/')
    let current = this.root.path
    for (const segment of segments) {
      const next = workspaceDocumentPath(current, segment)
      if (!next) {
        throw workspaceEditError('outside-workspace', 'Workspace target path is invalid')
      }
      current = next
      const inspected = await this.inspect(current)
      if (!inspected.exists) return
      if (inspected.type === 'symlink') {
        throw workspaceEditError('symlink-target', 'Workspace edits do not follow symlinks')
      }
    }
  }

  private async inspect(path: FilesystemPath): Promise<WorkspaceEditPathInspection> {
    const cached = this.inspections.get(path)
    if (cached) return cached
    const inspected = await this.inspectPath(path, this.signal)
    this.assertCanonicalInspection(path, inspected)
    this.inspections.set(path, inspected)
    return inspected
  }

  private assertCanonicalInspection(
    path: FilesystemPath,
    inspected: WorkspaceEditPathInspection,
  ): void {
    if (!inspected.exists) return
    if (inspected.path !== inspected.canonicalPath) {
      throw workspaceEditError(
        'ambiguous-resource-alias',
        'Workspace path spelling is not canonical',
      )
    }
    const existing = this.inspectedPathByCanonicalPath.get(inspected.canonicalPath)
    if (existing && existing !== path) {
      throw workspaceEditError(
        'ambiguous-resource-alias',
        'Multiple workspace paths resolve to one resource',
      )
    }
    this.inspectedPathByCanonicalPath.set(inspected.canonicalPath, path)
  }

  private isImmediateCandidate(): boolean {
    if (this.operations.length === 0) return true
    if (this.request.kind === 'computed-text') return false
    if (this.operations.some((operation) => operation.kind !== 'text')) return false
    const targets = new Set(this.operations.map((operation) => operation.target))
    if (targets.size !== 1) return false
    const target = this.operations[0]?.target
    if (!target?.liveStamp) return false
    if (
      Array.from(this.request.plan.annotations.values()).some(
        (annotation) => annotation.needsConfirmation,
      )
    ) {
      return false
    }
    const originPath = workspacePathFromFileUri(this.request.originUri, this.root)
    if (originPath !== target.initialPath) return false
    return exactProvenanceForTarget(this.request, this.request.originUri, target)
  }
}

export async function prepareWorkspaceEdit(
  options: WorkspaceEditPlanPorts,
  inspectPath: (path: FilesystemPath, signal: AbortSignal) => Promise<WorkspaceEditPathInspection>,
  request: WorkspaceEditApplicationRequest,
  signal: AbortSignal,
  operationId: string,
  root: WorkspaceEditRoot,
): Promise<PreparedWorkspaceEdit> {
  const builder = new WorkspaceEditPreparationBuilder(options, inspectPath, request, root, signal)
  return builder.build(operationId)
}

class TextChangeSources implements TextChangePreparation {
  private open = true
  private readonly issued = new WeakMap<TextChangeSource, SourceEvidence>()
  private readonly reads = new Map<FilesystemPath, Promise<TextChangeSource>>()

  constructor(
    private readonly options: WorkspaceEditPlanPorts,
    private readonly root: WorkspaceEditRoot,
    private readonly signal: AbortSignal,
  ) {}

  readonly readText = (path: FilesystemPath): Promise<TextChangeSource> => {
    this.assertOpen()
    const canonical = workspacePathFromFileUri(fileUriForPath(path), this.root)
    const previous = this.reads.get(canonical)
    if (previous) return previous
    const pending = this.capture(canonical)
    this.reads.set(canonical, pending)
    return pending
  }

  close(): void {
    this.open = false
  }

  accept(targets: readonly TextChangeTarget[]): {
    sources: ReadonlyMap<FilesystemPath, SourceEvidence>
    operations: readonly WorkspaceEditOperation[]
  } {
    const sources = new Map<FilesystemPath, SourceEvidence>()
    const operations: WorkspaceEditOperation[] = []
    for (const target of targets) {
      const evidence = this.issued.get(target.source)
      if (!evidence)
        throw workspaceEditError('invalid-source', 'Text source was not issued by this operation')
      if (sources.has(evidence.source.path))
        throw workspaceEditError('duplicate-target', 'Text targets must be unique')
      assertSourceCurrent(this.options, evidence)
      sources.set(evidence.source.path, evidence)
      operations.push(sourceTextOperation(evidence, target.edits))
    }
    return { sources, operations }
  }

  private assertOpen(): void {
    if (!this.open) throw workspaceEditError('preparation-closed', 'Text preparation has finished')
    assertCapturedRootCurrent(this.options, this.root, this.signal)
  }

  private async capture(path: FilesystemPath): Promise<TextChangeSource> {
    const state = this.options.documentStore.getState()
    const pathRequest = state.prepareWorkspaceDocumentPathReservation(path)
    const live = state.getLiveEditorDocument(fileDocumentKey(path))
    if (live) {
      const stamp = state.prepareWorkspaceDocumentTarget(live.key)
      if (!stamp || live.target.kind !== 'file')
        throw workspaceEditError(
          'snapshot-drift',
          'A file changed while the edit was being prepared',
        )
      const source = issueTextSource(path, live.buffer)
      this.issued.set(source, { kind: 'live', buffer: live.buffer, pathRequest, source, stamp })
      return source
    }
    const snapshot = await this.options.fileSync.readWorkspaceSnapshot(path, this.signal)
    this.assertOpen()
    assertSafeRoundTrip(snapshot)
    const buffer = createHistoryBuffer(snapshot.text)
    const source = issueTextSource(path, buffer)
    const evidence: SourceEvidence = { kind: 'disk', buffer, pathRequest, snapshot, source }
    assertSourceCurrent(this.options, evidence)
    this.issued.set(source, evidence)
    return source
  }
}

function issueTextSource(path: FilesystemPath, buffer: EditorTextBuffer): TextChangeSource {
  return Object.freeze({ path, textSnapshot: buffer.getTextSnapshot() }) as TextChangeSource
}

function sourceTextOperation(
  evidence: SourceEvidence,
  edits: TextChangeTarget['edits'],
): WorkspaceEditOperation {
  const snapshot = evidence.buffer.getSnapshot()
  return {
    kind: 'text-document',
    uri: fileUriForPath(evidence.source.path),
    version: null,
    edits: edits.map((edit) => {
      const start = offsetToPoint(snapshot, edit.from)
      const end = offsetToPoint(snapshot, edit.to)
      return {
        newText: edit.text,
        range: {
          start: { line: start.row, character: start.column },
          end: { line: end.row, character: end.column },
        },
      }
    }),
  }
}

export async function prepareTextChangeRequest(
  options: WorkspaceEditPlanPorts,
  root: WorkspaceEditRoot,
  signal: AbortSignal,
  request: TextChangeRequest,
): Promise<WorkspaceEditApplicationRequest> {
  const reader = new TextChangeSources(options, root, signal)
  try {
    const planned = await abortablePreparation(() => request.prepare(reader), signal)
    reader.close()
    const accepted = reader.accept(planned.targets)
    return {
      kind: 'computed-text',
      source: request.source,
      label: planned.label,
      signal,
      logicalRevisionScope: createDocumentLogicalRevisionScope(),
      requireConfirmation: planned.requireConfirmation,
      sources: accepted.sources,
      plan: { annotations: new Map(), operations: accepted.operations },
    }
  } finally {
    reader.close()
  }
}

function abortablePreparation<T>(prepare: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted()
        return prepare()
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

export function assertCapturedRootCurrent(
  options: WorkspaceEditPlanPorts,
  root: WorkspaceEditRoot,
  signal: AbortSignal,
): void {
  signal.throwIfAborted()
  const current = options.getRoot()
  if (current && sameWorkspaceEditRoot(current, root)) return
  throw workspaceEditError('workspace-root-changed', 'The folder changed after the edit started')
}

function assertSourceCurrent(options: WorkspaceEditPlanPorts, evidence: SourceEvidence): void {
  const state = options.documentStore.getState()
  const current = state.prepareWorkspaceDocumentPathReservation(evidence.source.path)
  if (!samePathReservationRequest(current, evidence.pathRequest)) {
    throw workspaceEditError('snapshot-drift', 'Text source ownership changed')
  }
  if (evidence.kind !== 'live') return
  if (
    state.isWorkspaceDocumentTargetCurrent(evidence.stamp) &&
    evidence.buffer.getTextSnapshot() === evidence.source.textSnapshot
  )
    return
  throw workspaceEditError('snapshot-drift', 'A file changed after the edit was prepared')
}

function collapseImmediateTextOperations(
  operations: readonly ResolvedOperation[],
): readonly ResolvedOperation[] {
  return operations.map((operation) => {
    if (operation.kind !== 'text') return operation
    return { ...operation, segmentIndex: 0 }
  })
}

function prepareTextTargets(
  targets: ReadonlySet<DraftTarget>,
  operations: readonly ResolvedOperation[],
  request: WorkspaceEditApplicationRequest,
): void {
  const segmentsByTarget = collectTextSegments(operations)
  for (const target of targets) {
    const segments = segmentsByTarget.get(target) ?? []
    if (segments.length === 0) continue

    const prepared = prepareWorkspaceTextReplay({
      logicalRevisionScope: request.logicalRevisionScope,
      provenance: request.kind === 'language-server' ? request.guard.documents : [],
      segments,
      target: {
        buffer: target.buffer,
        expectedRevision: target.liveStamp?.bufferRevision ?? target.buffer.getRevision(),
        initialSnapshot: target.initialSnapshot,
        initialSyncPoint: target.initialSyncPoint,
      },
    })
    if (!prepared.ok) {
      throw workspaceEditError(prepared.error.code, workspaceReplayFailureMessage(prepared.error))
    }
    target.prepared = prepared
  }
}

function collectTextSegments(
  operations: readonly ResolvedOperation[],
): Map<PreparedTarget, WorkspaceTextReplaySegmentInput[]> {
  const entries = new Map<
    PreparedTarget,
    Map<
      number,
      { operations: WorkspaceTextReplaySegmentInput['operations'][number][]; uri: string }
    >
  >()
  for (const resolved of operations) {
    if (resolved.kind !== 'text') continue
    let targetEntries = entries.get(resolved.target)
    if (!targetEntries) {
      targetEntries = new Map()
      entries.set(resolved.target, targetEntries)
    }
    let segment = targetEntries.get(resolved.segmentIndex)
    if (!segment) {
      segment = { operations: [], uri: resolved.operation.uri }
      targetEntries.set(resolved.segmentIndex, segment)
    }
    segment.operations.push({ operation: resolved.operation, operationIndex: resolved.index })
  }

  const result = new Map<PreparedTarget, WorkspaceTextReplaySegmentInput[]>()
  for (const [target, targetEntries] of entries) {
    const segments = Array.from(targetEntries, ([segmentIndex, segment]) => ({
      operations: segment.operations,
      segmentIndex,
      uri: segment.uri,
    })).sort((left, right) => left.segmentIndex - right.segmentIndex)
    result.set(target, segments)
  }
  return result
}

function workspaceReplayFailureMessage(error: {
  readonly editIndex?: number
  readonly operationIndex?: number
  readonly reason: string
}): string {
  const positions: string[] = []
  if (error.operationIndex !== undefined) positions.push(`operation ${error.operationIndex}`)
  if (error.editIndex !== undefined) positions.push(`edit ${error.editIndex}`)
  if (positions.length === 0) return error.reason
  return `${error.reason} (${positions.join(', ')})`
}

function buildPersistenceOperations(
  operations: readonly ResolvedOperation[],
  initialGuards: ReadonlyMap<FilesystemPath, WorkspaceResourcePrecondition>,
  rootPath: FilesystemPath,
): readonly WorkspacePersistenceOperation[] {
  const guards = new Map(initialGuards)
  const persistence: WorkspacePersistenceOperation[] = []
  for (const resolved of operations) {
    if (resolved.kind === 'text') {
      appendPersistenceWrite(persistence, guards, resolved, rootPath)
      continue
    }
    appendPersistenceResource(persistence, guards, resolved, rootPath)
  }
  return persistence
}

function projectionContentsAfter(
  before: ReadonlyMap<FilesystemPath, string>,
  operations: readonly ResolvedOperation[],
): ReadonlyMap<FilesystemPath, string> {
  const after = new Map(before)
  for (const resolved of operations) {
    if (resolved.kind === 'text') {
      projectTextContent(after, resolved)
      continue
    }
    projectResourceContent(after, resolved)
  }
  return after
}

function projectTextContent(
  contents: Map<FilesystemPath, string>,
  resolved: ResolvedTextOperation,
): void {
  if (resolved.target.kind !== 'unopened') return
  const segment = preparedSegment(resolved)
  if (!segment || segment.logicalRevisionCount === 0) return
  contents.set(resolved.path, pieceTableDocumentText(segment.snapshotAfter))
}

function projectResourceContent(
  contents: Map<FilesystemPath, string>,
  resolved: ResolvedResourceOperation,
): void {
  if (resolved.ignored) return
  if (resolved.operation.kind === 'create') {
    contents.set(resolved.path, '')
    return
  }
  if (resolved.operation.kind === 'delete') {
    contents.delete(resolved.path)
    return
  }
  const from = requiredPath(resolved.fromPath)
  const to = requiredPath(resolved.toPath)
  const content = contents.get(from)
  contents.delete(from)
  if (content !== undefined) contents.set(to, content)
}

function appendPersistenceWrite(
  persistence: WorkspacePersistenceOperation[],
  guards: Map<FilesystemPath, WorkspaceResourcePrecondition>,
  resolved: ResolvedTextOperation,
  rootPath: FilesystemPath,
): void {
  if (resolved.target.kind !== 'unopened') return
  const segment = preparedSegment(resolved)
  if (!segment || segment.logicalRevisionCount === 0) return
  const expected = requiredExistingGuard(guards, resolved.path)
  persistence.push({
    expected,
    index: resolved.index,
    kind: 'write',
    path: requiredRelativePath(rootPath, resolved.path),
    text: pieceTableDocumentText(segment.snapshotAfter),
  })
  guards.set(resolved.path, transactionGuard(resolved.index))
}

function appendPersistenceResource(
  persistence: WorkspacePersistenceOperation[],
  guards: Map<FilesystemPath, WorkspaceResourcePrecondition>,
  resolved: ResolvedResourceOperation,
  rootPath: FilesystemPath,
): void {
  const operation = resolved.operation
  if (operation.kind === 'create') {
    persistence.push({
      destination: requiredGuard(guards, resolved.path),
      ignoreIfExists: operation.ignoreIfExists,
      index: resolved.index,
      kind: 'create',
      overwrite: operation.overwrite,
      path: requiredRelativePath(rootPath, resolved.path),
    })
    guards.set(resolved.path, transactionGuard(resolved.index))
    return
  }
  if (operation.kind === 'rename') {
    const fromPath = requiredPath(resolved.fromPath)
    const toPath = requiredPath(resolved.toPath)
    persistence.push({
      destination: requiredGuard(guards, toPath),
      ignoreIfExists: operation.ignoreIfExists,
      index: resolved.index,
      kind: 'rename',
      newPath: requiredRelativePath(rootPath, toPath),
      oldPath: requiredRelativePath(rootPath, fromPath),
      overwrite: operation.overwrite,
      source: requiredExistingGuard(guards, fromPath),
    })
    guards.set(fromPath, transactionGuard(resolved.index))
    guards.set(toPath, transactionGuard(resolved.index))
    return
  }
  persistence.push({
    expected: requiredGuard(guards, resolved.path),
    ignoreIfNotExists: operation.ignoreIfNotExists,
    index: resolved.index,
    kind: 'delete',
    path: requiredRelativePath(rootPath, resolved.path),
    recursive: operation.recursive,
  })
  guards.set(resolved.path, transactionGuard(resolved.index))
}

export function preparedSegment(resolved: ResolvedTextOperation) {
  return resolved.target.prepared?.segments.find(
    (segment) => segment.segmentIndex === resolved.segmentIndex,
  )
}

function requiredGuard(
  guards: ReadonlyMap<FilesystemPath, WorkspaceResourcePrecondition>,
  path: FilesystemPath,
): WorkspaceResourcePrecondition {
  const guard = guards.get(path)
  if (guard) return guard
  throw workspaceEditError('invalid-resource-plan', 'Resource plan has no guarded path state')
}

/** Language-server edits guard on content, never on bare presence. */
function requiredExistingGuard(
  guards: ReadonlyMap<FilesystemPath, WorkspaceResourcePrecondition>,
  path: FilesystemPath,
): Exclude<WorkspaceResourcePrecondition, { readonly kind: 'missing' | 'present' }> {
  const guard = requiredGuard(guards, path)
  if (guard.kind !== 'missing' && guard.kind !== 'present') return guard
  throw workspaceEditError('missing-target', 'Text or rename source does not exist')
}

function transactionGuard(afterOperation: number): WorkspaceResourcePrecondition {
  return { afterOperation, kind: 'transaction' }
}

function requiredRelativePath(rootPath: FilesystemPath, path: FilesystemPath): FilesystemPath {
  const relative = workspaceEditRelativePath(rootPath, path)
  if (relative && relative !== '.') return relative
  throw workspaceEditError('outside-workspace', 'Workspace edit target is outside the workspace')
}

function sameWorkspaceEditRoot(left: WorkspaceEditRoot, right: WorkspaceEditRoot): boolean {
  if (left.generation !== right.generation) return false
  if (left.path !== right.path) return false
  if (workspaceEditUriPath(left) !== workspaceEditUriPath(right)) return false
  return workspaceEditRequestPath(left) === workspaceEditRequestPath(right)
}

export function requiredPath(path: FilesystemPath | undefined): FilesystemPath {
  if (path) return path
  throw createClientInvariantError('Resolved workspace resource path is missing')
}

function affectedWorkspacePaths(
  operations: readonly ResolvedOperation[],
): readonly FilesystemPath[] {
  const paths = new Set<FilesystemPath>()
  for (const operation of operations) {
    paths.add(operation.path)
    if (operation.kind === 'text') continue
    if (operation.fromPath) paths.add(operation.fromPath)
    if (operation.toPath) paths.add(operation.toPath)
  }
  return Array.from(paths).sort()
}

function transientTarget(path: FilesystemPath, text: string): DraftTarget {
  const buffer = createHistoryBuffer(text)
  buffer.markClean()
  return {
    buffer,
    dirtyInitially: false,
    initialPath: path,
    initialSnapshot: buffer.getTextSnapshot(),
    initialSyncPoint: buffer.getDocumentSyncPoint(),
    kind: 'unopened',
    liveStamp: null,
    prepared: null,
    segmentCount: 0,
  }
}

function validateDirtyTargetProvenance(
  request: WorkspaceEditApplicationRequest,
  operation: Extract<WorkspaceEditOperation, { readonly kind: 'text-document' }>,
  target: PreparedTarget,
): void {
  const known =
    request.kind === 'language-server' &&
    request.guard.documents.some((entry) => entry.uri === operation.uri)
  if (!known && !target.dirtyInitially && operation.version === null) return
  const provenance = currentExactProvenance(request, operation.uri, target)
  if (!provenance) {
    throw workspaceEditError('version-mismatch', 'No current lane provenance matches live text')
  }
  if (operation.version === null || operation.version === provenance.version) return
  throw workspaceEditError('version-mismatch', 'Workspace edit version does not match live text')
}

function exactProvenanceForTarget(
  request: WorkspaceEditApplicationRequest,
  uri: string,
  target: PreparedTarget,
): boolean {
  return currentExactProvenance(request, uri, target) !== null
}

function currentExactProvenance(
  request: WorkspaceEditApplicationRequest,
  uri: string,
  target: PreparedTarget,
) {
  if (request.kind !== 'language-server' || !request.guard.isCurrent(uri)) return null
  return (
    request.guard.documents.find(
      (entry) =>
        entry.uri === uri &&
        entry.sourceRevision === target.initialSyncPoint.revision &&
        entry.sourceSegment === target.initialSyncPoint.segment,
    ) ?? null
  )
}

function snapshotPrecondition(snapshot: {
  readonly mtimeMs: number
  readonly version: string
}): WorkspaceResourcePrecondition {
  return { kind: 'snapshot', mtimeMs: snapshot.mtimeMs, version: snapshot.version }
}

function assertSafeRoundTrip(snapshot: WorkspaceFileSnapshot): void {
  const status = documentTextRoundTripStatus(snapshot.text)
  if (status.ok) return
  throw workspaceEditError(
    'unsafe-text-round-trip',
    `Text cannot round-trip safely: ${status.issues.join(', ')}`,
  )
}

function workspacePathFromFileUri(uri: string, root: WorkspaceEditRoot): FilesystemPath {
  if (!uri.startsWith('file:///')) {
    throw workspaceEditError('unsupported-uri', 'Workspace edits require a local file URI')
  }
  if (uri.includes('?') || uri.includes('#')) {
    throw workspaceEditError('unsupported-uri', 'Workspace file URIs cannot include query or hash')
  }
  const rawPath = uri.slice('file://'.length)
  if (/%2f|%5c/i.test(rawPath)) {
    throw workspaceEditError('unsupported-uri', 'Encoded path separators are not supported')
  }

  const decodedSegments = decodeUriPathSegments(rawPath)
  if (decodedSegments.some((segment) => segment === '.' || segment === '..')) {
    throw workspaceEditError('outside-workspace', 'Workspace file URI contains a dot segment')
  }
  if (decodedSegments.slice(1).some((segment) => segment.length === 0)) {
    throw workspaceEditError('unsupported-uri', 'Workspace file URI is not canonical')
  }
  const decodedPath = decodedSegments.join('/')
  if (!decodedPath.startsWith('/') || decodedPath.includes('\\') || decodedPath.includes('\0')) {
    throw workspaceEditError('unsupported-uri', 'Workspace file URI has an invalid path')
  }
  const path = filesystemPath(decodedPath)
  const relative = workspaceEditRelativePath(workspaceEditUriPath(root), path)
  if (!relative) {
    throw workspaceEditError('outside-workspace', 'Workspace edit target is outside the workspace')
  }
  const documentPath = workspaceDocumentPath(root.path, relative)
  if (documentPath) return documentPath
  throw workspaceEditError('outside-workspace', 'Workspace edit target is outside the workspace')
}

function decodeUriPathSegments(rawPath: string): string[] {
  try {
    return rawPath.split('/').map((segment) => decodeURIComponent(segment))
  } catch (cause) {
    throw workspaceEditError('unsupported-uri', 'Workspace file URI has malformed escaping', cause)
  }
}

export function assertPreparedRequestCurrent(
  options: WorkspaceEditPlanPorts,
  prepared: PreparedWorkspaceEdit,
): void {
  assertCapturedRootCurrent(options, prepared.root, prepared.request.signal)
  if (prepared.request.kind === 'computed-text') {
    for (const evidence of prepared.request.sources.values()) assertSourceCurrent(options, evidence)
  }

  const state = options.documentStore.getState()
  for (const target of prepared.targets) {
    if (!target.liveStamp) continue
    if (!state.isWorkspaceDocumentTargetCurrent(target.liveStamp)) {
      throw workspaceEditError('snapshot-drift', 'An open file changed after the edit was prepared')
    }
  }
  for (const request of prepared.pathRequests) {
    const current = state.prepareWorkspaceDocumentPathReservation(request.canonicalPath)
    if (samePathReservationRequest(current, request)) continue
    throw workspaceEditError('snapshot-drift', 'Workspace document ownership changed')
  }
  assertWorkspaceEditProvenanceCurrent(prepared)
}

function samePathReservationRequest(
  left: WorkspaceDocumentPathReservationRequest,
  right: WorkspaceDocumentPathReservationRequest,
): boolean {
  return (
    left.canonicalPath === right.canonicalPath &&
    left.expectedDocumentKey === right.expectedDocumentKey &&
    left.expectedPathOwnershipRevision === right.expectedPathOwnershipRevision
  )
}

function assertWorkspaceEditProvenanceCurrent(prepared: PreparedWorkspaceEdit): void {
  if (prepared.request.kind === 'computed-text') return
  if (!prepared.request.guard.isCurrent(prepared.request.originUri)) {
    throw workspaceEditError('version-mismatch', 'Originating language snapshot changed')
  }
  const affectedUris = new Set(
    prepared.request.plan.operations.flatMap((operation) =>
      operation.kind === 'rename' ? [operation.oldUri, operation.newUri] : [operation.uri],
    ),
  )
  for (const document of prepared.request.guard.documents) {
    if (!affectedUris.has(document.uri)) continue
    if (prepared.request.guard.isCurrent(document.uri)) continue
    throw workspaceEditError('version-mismatch', 'Affected language snapshot changed')
  }
  for (const resolved of prepared.operations) {
    if (resolved.kind !== 'text' || !resolved.target.liveStamp) continue
    const known = prepared.request.guard.documents.some(
      (entry) => entry.uri === resolved.operation.uri,
    )
    const requiresExact =
      known ||
      prepared.immediate ||
      resolved.target.dirtyInitially ||
      resolved.operation.version !== null
    if (!requiresExact) continue
    if (exactProvenanceForTarget(prepared.request, resolved.operation.uri, resolved.target))
      continue
    throw workspaceEditError('version-mismatch', 'Originating language snapshot changed')
  }
}
