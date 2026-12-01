import { constants as fsConstants, type Stats } from 'node:fs'
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import {
  nodeErrorCode,
  type BatchEditAppliedOperation,
  type BatchEditFailureDetail,
  type BatchEditOperation,
  type BatchEditResult,
  type BatchEditResultEntry,
  type WorkspaceResourcePrecondition,
  type WorkspaceResourceType,
} from '@workspace/contracts'
import { isByteExactText } from '@workspace/contracts/text-encoding'
import { slashPathsOverlap } from '@workspace/utils/slash-paths'
import type { BatchEditBody, WatchServerMessage } from './contracts'
import { entryFromStat } from './entry'
import { FsError, mapNodeError } from './errors'
import { commitAtomicWrite, stageAtomicWrite, type AtomicWriteDriver } from './io/atomic-write'
import { fileVersion, textFileVersion } from './io/version'
import { statOptionalVia } from './mutation-target'
import { isSameOrDescendant, toPosix, type WorkspacePaths } from './path'
import type { FileChangeHub } from './watch/service'
import { temporaryWritePath } from './write'

const MAX_BATCH_TEXT_BYTES = 128 * 1024 * 1024

export type BatchEditDriver = AtomicWriteDriver & {
  copyFile: typeof copyFile
  cp: typeof cp
  lstat: typeof lstat
  mkdir: typeof mkdir
  readdir: typeof readdir
  readFile: typeof readFile
  realpath: typeof realpath
  rmdir: typeof rmdir
}

export const defaultBatchEditDriver: BatchEditDriver = {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
}

type BatchEditOptions = {
  readonly changes: Pick<FileChangeHub, 'beginWrite' | 'finishBatchWrite'>
  readonly driver?: Partial<BatchEditDriver>
  readonly maxTextFileBytes: number
  readonly paths: WorkspacePaths
}

type DiskState =
  | { readonly exists: false }
  | {
      readonly bytes?: Uint8Array
      readonly exists: true
      readonly mode: number
      readonly mtimeMs: number
      readonly size: number
      readonly type: 'file'
      readonly version: string
    }
  | {
      readonly empty?: boolean
      readonly exists: true
      readonly mtimeMs: number
      readonly type: 'directory'
    }

type VirtualNode = {
  readonly byteExact?: boolean
  readonly empty?: boolean
  readonly exists: boolean
  readonly lastOpIndex?: number
  readonly mode?: number
  readonly movedDir?: boolean
  readonly mtimeMs?: number
  readonly type?: WorkspaceResourceType
  readonly version?: string
}

type PlannedOp = {
  readonly noOp: boolean
  readonly operation: BatchEditOperation
  readonly resolvedPath: string
  readonly resolvedNewPath?: string
  readonly sourceMode?: number
  readonly sourceType?: WorkspaceResourceType
  readonly useContentVersion?: boolean
}

type RuntimeOutput =
  | { readonly exists: false }
  | { readonly exists: true; readonly mtimeMs: number; readonly type: 'directory' }
  | {
      readonly exists: true
      readonly mtimeMs: number
      readonly size: number
      readonly type: 'file'
      readonly version: string
    }

type ExecutionTracker = {
  landedEvent: WatchServerMessage | null
}

type ExecutionStepResult = {
  readonly entries: readonly BatchEditResultEntry[]
  readonly event: WatchServerMessage
}

type CheckOptions = {
  readonly checkEmpty?: boolean
  readonly requireByteExactText?: boolean
}

export class BatchEditService {
  private readonly changes: BatchEditOptions['changes']
  private readonly driver: BatchEditDriver
  private readonly maxTextFileBytes: number
  private readonly paths: WorkspacePaths

  constructor(options: BatchEditOptions) {
    this.changes = options.changes
    this.driver = { ...defaultBatchEditDriver, ...options.driver }
    this.maxTextFileBytes = options.maxTextFileBytes
    this.paths = options.paths
  }

  async apply(body: BatchEditBody): Promise<BatchEditResult> {
    const workspaceAbs = await this.resolveWorkspace(body.workspace)
    const planned = await this.preflight(body, workspaceAbs)
    const watchPaths = collectWatchPaths(body.workspace, body.operations)
    const barrier = this.changes.beginWrite(watchPaths)
    const events: WatchServerMessage[] = []
    try {
      return await this.execute(body, workspaceAbs, planned, events)
    } finally {
      this.changes.finishBatchWrite(barrier, events)
    }
  }

  private async resolveWorkspace(workspace: string): Promise<string> {
    const target = this.paths.resolve(workspace)
    const stats = await statOptionalVia(this.driver.lstat, target.absolutePath)
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    const canonical = await this.driver.realpath(target.absolutePath)
    this.paths.assertRealInside(canonical)
    const expected = toPosix(path.relative(this.paths.workspaceRootReal, canonical))
    if (expected !== target.relativePath) throw new FsError('WORKSPACE_EDIT_INVALID')
    return canonical
  }

  private async resolveTarget(workspaceAbs: string, relativePath: string): Promise<string> {
    const absolute = path.resolve(workspaceAbs, relativePath)
    if (!isSameOrDescendant(workspaceAbs, absolute) || absolute === workspaceAbs) {
      throw new FsError('PATH_OUTSIDE_WORKSPACE')
    }
    await this.assertSafeAncestors(workspaceAbs, absolute)
    return absolute
  }

  private async assertSafeAncestors(workspaceAbs: string, target: string): Promise<void> {
    let candidate = target
    while (candidate !== workspaceAbs) {
      await this.assertSafeAncestor(workspaceAbs, target, candidate)
      candidate = path.dirname(candidate)
    }
  }

  private async assertSafeAncestor(
    workspaceAbs: string,
    target: string,
    candidate: string,
  ): Promise<void> {
    const stats = await statOptionalVia(this.driver.lstat, candidate)
    if (!stats) return
    if (stats.isSymbolicLink()) {
      const canonical = await this.driver.realpath(candidate).catch(() => null)
      if (canonical && !isSameOrDescendant(workspaceAbs, canonical)) {
        throw new FsError('PATH_OUTSIDE_WORKSPACE')
      }
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    if (candidate !== target && !stats.isDirectory()) {
      throw new FsError('NOT_A_DIRECTORY')
    }
    const canonical = await this.driver.realpath(candidate)
    if (!isSameOrDescendant(workspaceAbs, canonical)) {
      throw new FsError('PATH_OUTSIDE_WORKSPACE')
    }
  }

  private async preflight(body: BatchEditBody, workspaceAbs: string): Promise<PlannedOp[]> {
    const virtual = new Map<string, VirtualNode>()
    const planned: PlannedOp[] = []
    let totalTextBytes = 0

    for (const operation of body.operations) {
      totalTextBytes += this.validateTextBudget(operation, totalTextBytes)
      const plan = await this.preflightOperation(operation, workspaceAbs, virtual)
      planned.push(plan)
    }
    return planned
  }

  private validateTextBudget(operation: BatchEditOperation, currentTotal: number): number {
    let text: string | undefined
    if (operation.kind === 'write') text = operation.text
    if (operation.kind === 'create') text = operation.content
    if (text === undefined) return 0
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.maxTextFileBytes) {
      throw new FsError('FILE_TOO_LARGE', undefined, undefined, {
        internal: { maxBytes: this.maxTextFileBytes, size: bytes },
      })
    }
    if (currentTotal + bytes > MAX_BATCH_TEXT_BYTES) {
      throw new FsError('FILE_TOO_LARGE', undefined, undefined, {
        internal: { maxBytes: MAX_BATCH_TEXT_BYTES, size: currentTotal + bytes },
      })
    }
    return bytes
  }

  private async preflightOperation(
    operation: BatchEditOperation,
    workspaceAbs: string,
    virtual: Map<string, VirtualNode>,
  ): Promise<PlannedOp> {
    if (operation.kind === 'write') return this.preflightWrite(operation, workspaceAbs, virtual)
    if (operation.kind === 'create') return this.preflightCreate(operation, workspaceAbs, virtual)
    if (operation.kind === 'rename') return this.preflightRename(operation, workspaceAbs, virtual)
    if (operation.kind === 'copy') return this.preflightCopy(operation, workspaceAbs, virtual)
    return this.preflightDelete(operation, workspaceAbs, virtual)
  }

  private async resolveCheckedPath(
    workspaceAbs: string,
    relPath: string,
    precondition: WorkspaceResourcePrecondition,
    virtual: Map<string, VirtualNode>,
    options: CheckOptions = {},
  ): Promise<{ readonly abs: string; readonly node: VirtualNode }> {
    const abs = await this.resolveCanonicalPath(workspaceAbs, relPath)
    const node = await this.checkPrecondition(relPath, abs, precondition, virtual, options)
    return { abs, node }
  }

  private async resolvePairSource(
    workspaceAbs: string,
    oldPath: string,
    newPath: string,
    sourcePrecondition: WorkspaceResourcePrecondition,
    virtual: Map<string, VirtualNode>,
  ): Promise<{
    readonly newAbs: string
    readonly oldAbs: string
    readonly source: VirtualNode
    readonly useContent: boolean
  }> {
    const oldAbs = await this.resolveCanonicalPath(workspaceAbs, oldPath)
    const newAbs = await this.resolveCanonicalPath(workspaceAbs, newPath)
    const useContent = preconditionUsesContentHash(sourcePrecondition)
    const source = await this.checkPrecondition(oldPath, oldAbs, sourcePrecondition, virtual)
    if (!source.exists || !source.type) throw new FsError('WORKSPACE_EDIT_STALE')
    return { newAbs, oldAbs, source, useContent }
  }

  private async preflightWrite(
    operation: Extract<BatchEditOperation, { kind: 'write' }>,
    workspaceAbs: string,
    virtual: Map<string, VirtualNode>,
  ): Promise<PlannedOp> {
    const { abs, node } = await this.resolveCheckedPath(
      workspaceAbs,
      operation.path,
      operation.expected,
      virtual,
      { requireByteExactText: true },
    )
    if (!node.exists || node.type !== 'file') throw new FsError('WORKSPACE_EDIT_STALE')
    if (node.byteExact === false) throw new FsError('LOSSY_WRITE_BLOCKED')

    virtual.set(operation.path, {
      byteExact: true,
      exists: true,
      lastOpIndex: operation.index,
      mode: node.mode,
      type: 'file',
      version: textFileVersion(operation.text),
    })
    return {
      noOp: false,
      operation,
      resolvedPath: abs,
      sourceMode: node.mode,
      sourceType: 'file',
      useContentVersion: true,
    }
  }

  private async preflightCreate(
    operation: Extract<BatchEditOperation, { kind: 'create' }>,
    workspaceAbs: string,
    virtual: Map<string, VirtualNode>,
  ): Promise<PlannedOp> {
    const { abs, node } = await this.resolveCheckedPath(
      workspaceAbs,
      operation.path,
      operation.destination,
      virtual,
    )
    if (node.exists && !operation.overwrite && operation.ignoreIfExists) {
      virtual.set(operation.path, { ...node, lastOpIndex: operation.index })
      return { noOp: true, operation, resolvedPath: abs, sourceType: node.type }
    }
    if (node.exists && !operation.overwrite) throw new FsError('ALREADY_EXISTS')
    if (node.exists && operation.folder) throw new FsError('ALREADY_EXISTS')
    if (node.exists && node.type === 'directory') throw new FsError('NOT_A_FILE')
    if (operation.folder && operation.content !== undefined) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    if (!operation.folder) assertNoVirtualDescendants(operation.path, virtual)

    const type: WorkspaceResourceType = operation.folder ? 'directory' : 'file'
    virtual.set(operation.path, {
      byteExact: !operation.folder,
      empty: operation.folder ? true : undefined,
      exists: true,
      lastOpIndex: operation.index,
      type,
      version: operation.folder ? undefined : textFileVersion(operation.content ?? ''),
    })
    return { noOp: false, operation, resolvedPath: abs, sourceType: type }
  }

  private async preflightRename(
    operation: Extract<BatchEditOperation, { kind: 'rename' }>,
    workspaceAbs: string,
    virtual: Map<string, VirtualNode>,
  ): Promise<PlannedOp> {
    const { newAbs, oldAbs, source, useContent } = await this.resolvePairSource(
      workspaceAbs,
      operation.oldPath,
      operation.newPath,
      operation.source,
      virtual,
    )
    if (operation.oldPath === operation.newPath) {
      virtual.set(operation.oldPath, { ...source, lastOpIndex: operation.index })
      return {
        noOp: true,
        operation,
        resolvedNewPath: newAbs,
        resolvedPath: oldAbs,
        sourceType: source.type,
        useContentVersion: useContent,
      }
    }
    if (slashPathsOverlap(operation.oldPath, operation.newPath)) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    const checkDestEmpty = operation.overwrite && source.type === 'directory'
    const dest = await this.checkPrecondition(
      operation.newPath,
      newAbs,
      operation.destination,
      virtual,
      { checkEmpty: checkDestEmpty },
    )
    if (dest.exists && !operation.overwrite && operation.ignoreIfExists) {
      virtual.set(operation.oldPath, { ...source, lastOpIndex: operation.index })
      virtual.set(operation.newPath, { ...dest, lastOpIndex: operation.index })
      return {
        noOp: true,
        operation,
        resolvedNewPath: newAbs,
        resolvedPath: oldAbs,
        sourceType: source.type,
        useContentVersion: useContent,
      }
    }
    if (dest.exists && !operation.overwrite) throw new FsError('ALREADY_EXISTS')
    if (dest.exists && dest.type !== source.type) throw new FsError('WORKSPACE_EDIT_INVALID')
    if (dest.exists && dest.type === 'directory' && dest.empty !== true) {
      throw new FsError('WORKSPACE_EDIT_STALE', undefined, undefined, {
        why: 'The destination directory is not empty.',
      })
    }
    if (source.type === 'file') assertNoVirtualDescendants(operation.newPath, virtual)

    moveVirtualSubtree(virtual, operation.oldPath, operation.newPath, source, operation.index)
    return {
      noOp: false,
      operation,
      resolvedNewPath: newAbs,
      resolvedPath: oldAbs,
      sourceMode: source.mode,
      sourceType: source.type,
      useContentVersion: useContent,
    }
  }

  private async preflightCopy(
    operation: Extract<BatchEditOperation, { kind: 'copy' }>,
    workspaceAbs: string,
    virtual: Map<string, VirtualNode>,
  ): Promise<PlannedOp> {
    if (slashPathsOverlap(operation.oldPath, operation.newPath)) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    const { newAbs, oldAbs, source, useContent } = await this.resolvePairSource(
      workspaceAbs,
      operation.oldPath,
      operation.newPath,
      operation.source,
      virtual,
    )
    if (source.type === 'directory' && !operation.recursive) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    const dest = await this.checkPrecondition(
      operation.newPath,
      newAbs,
      operation.destination,
      virtual,
    )
    if (dest.exists) throw new FsError('ALREADY_EXISTS')
    if (source.type === 'file') assertNoVirtualDescendants(operation.newPath, virtual)

    virtual.set(operation.oldPath, { ...source, lastOpIndex: operation.index })
    virtual.set(operation.newPath, {
      ...source,
      lastOpIndex: operation.index,
      movedDir: source.type === 'directory',
    })
    return {
      noOp: false,
      operation,
      resolvedNewPath: newAbs,
      resolvedPath: oldAbs,
      sourceMode: source.mode,
      sourceType: source.type,
      useContentVersion: useContent,
    }
  }

  private async preflightDelete(
    operation: Extract<BatchEditOperation, { kind: 'delete' }>,
    workspaceAbs: string,
    virtual: Map<string, VirtualNode>,
  ): Promise<PlannedOp> {
    const abs = await this.resolveCanonicalPath(workspaceAbs, operation.path)
    const node = await this.checkPrecondition(operation.path, abs, operation.expected, virtual)
    if (!node.exists && operation.ignoreIfNotExists) {
      virtual.set(operation.path, { exists: false, lastOpIndex: operation.index })
      return { noOp: true, operation, resolvedPath: abs }
    }
    if (!node.exists) throw new FsError('NOT_FOUND')
    const requiresEmpty = operation.expected.kind === 'present' && operation.expected.empty === true
    if (node.type === 'directory' && !operation.recursive && !requiresEmpty) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }

    deleteVirtualSubtree(virtual, operation.path, operation.index)
    return { noOp: false, operation, resolvedPath: abs, sourceType: node.type }
  }

  private async resolveCanonicalPath(workspaceAbs: string, relativePath: string): Promise<string> {
    const abs = await this.resolveTarget(workspaceAbs, relativePath)
    const stats = await statOptionalVia(this.driver.lstat, abs)
    if (stats) {
      const canonical = await this.driver.realpath(abs)
      if (!isSameOrDescendant(workspaceAbs, canonical)) {
        throw new FsError('PATH_OUTSIDE_WORKSPACE')
      }
      const canonicalRel = toPosix(path.relative(workspaceAbs, canonical))
      if (canonicalRel !== relativePath) throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    return abs
  }

  private async checkPrecondition(
    relativePath: string,
    abs: string,
    precondition: WorkspaceResourcePrecondition,
    virtual: Map<string, VirtualNode>,
    options: CheckOptions = {},
  ): Promise<VirtualNode> {
    assertVirtualAncestors(relativePath, virtual, precondition.kind === 'prior')
    if (precondition.kind === 'prior') {
      const current = virtual.get(relativePath)
      if (!current || current.lastOpIndex !== precondition.operationIndex) {
        throw new FsError('WORKSPACE_EDIT_INVALID')
      }
      if (options.checkEmpty && current.exists && current.type === 'directory') {
        return current.empty !== undefined
          ? current
          : { ...current, empty: hasNoVirtualDescendants(relativePath, virtual) }
      }
      return current
    }
    if (virtual.has(relativePath)) throw new FsError('WORKSPACE_EDIT_INVALID')

    const needEmpty =
      Boolean(options.checkEmpty) ||
      (precondition.kind === 'present' && precondition.empty === true)
    const requireByteExactText = Boolean(options.requireByteExactText)
    const useContentHash = preconditionUsesContentHash(precondition)
    const disk = await this.readDiskState(abs, {
      checkEmpty: needEmpty,
      requireByteExactText,
      useContentHash,
    })
    assertPreconditionMatchesDisk(precondition, disk, requireByteExactText)
    const node = virtualFromDisk(disk)
    virtual.set(relativePath, node)
    return node
  }

  private async readDiskState(
    abs: string,
    options: {
      readonly checkEmpty: boolean
      readonly requireByteExactText: boolean
      readonly useContentHash: boolean
    },
  ): Promise<DiskState> {
    const stats = await statOptionalVia(this.driver.lstat, abs)
    if (!stats) return { exists: false }
    if (stats.isSymbolicLink()) throw new FsError('WORKSPACE_EDIT_INVALID')
    if (stats.isDirectory()) {
      const empty = options.checkEmpty ? (await this.driver.readdir(abs)).length === 0 : undefined
      return { empty, exists: true, mtimeMs: stats.mtimeMs, type: 'directory' }
    }
    if (!stats.isFile()) throw new FsError('WORKSPACE_EDIT_INVALID')

    const readBytes = options.useContentHash || options.requireByteExactText
    if (!readBytes) {
      return {
        exists: true,
        mode: stats.mode,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        type: 'file',
        version: fileVersion(stats),
      }
    }
    if (options.requireByteExactText && stats.size > this.maxTextFileBytes) {
      throw new FsError('LOSSY_WRITE_BLOCKED')
    }
    const bytes = await this.driver.readFile(abs)
    return {
      bytes,
      exists: true,
      mode: stats.mode,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      type: 'file',
      version: options.useContentHash ? textFileVersion(bytes) : fileVersion(stats),
    }
  }

  private async execute(
    body: BatchEditBody,
    workspaceAbs: string,
    planned: readonly PlannedOp[],
    events: WatchServerMessage[],
  ): Promise<BatchEditResult> {
    const applied: BatchEditAppliedOperation[] = []
    const entriesByPath = new Map<string, BatchEditResultEntry>()
    const runtimeOutputs = new Map<string, RuntimeOutput>()

    for (let position = 0; position < planned.length; position += 1) {
      const item = planned[position]!
      if (item.noOp) {
        const opEntries = await this.observeNoOpEntries(item)
        recordAppliedStep(item.operation, opEntries, true, applied, entriesByPath, runtimeOutputs)
        continue
      }

      const tracker: ExecutionTracker = { landedEvent: null }
      try {
        const step = await this.executeOne(body, workspaceAbs, item, runtimeOutputs, tracker)
        events.push(step.event)
        recordAppliedStep(
          item.operation,
          step.entries,
          false,
          applied,
          entriesByPath,
          runtimeOutputs,
        )
      } catch (error) {
        return this.handleStepError(
          body,
          planned,
          position,
          item,
          tracker,
          error,
          applied,
          entriesByPath,
          events,
        )
      }
    }

    return {
      applied,
      entries: Array.from(entriesByPath.values()),
      status: 'applied',
      writeId: body.writeId,
    }
  }

  private handleStepError(
    body: BatchEditBody,
    planned: readonly PlannedOp[],
    position: number,
    item: PlannedOp,
    tracker: ExecutionTracker,
    error: unknown,
    applied: BatchEditAppliedOperation[],
    entriesByPath: ReadonlyMap<string, BatchEditResultEntry>,
    events: WatchServerMessage[],
  ): BatchEditResult {
    const fsError = mapBatchError(error)
    if (tracker.landedEvent) {
      events.push(tracker.landedEvent)
      applied.push(appliedRecord(item.operation, [], false))
    }
    const mayBePartial = isRecursiveStructuralOp(item)
    if (applied.length === 0 && !mayBePartial) throw fsError
    if (!tracker.landedEvent && mayBePartial) {
      events.push({
        origin: 'workspace-edit',
        path: joinRelative(body.workspace, primaryPath(item.operation)),
        type: 'changed',
        writeId: body.writeId,
      })
    }
    return {
      applied,
      entries: Array.from(entriesByPath.values()),
      failed: failureDetail(item.operation, fsError),
      status: 'partial',
      unattempted: planned.slice(position + 1).map((next) => next.operation.index),
      writeId: body.writeId,
    }
  }

  private async executeOne(
    body: BatchEditBody,
    workspaceAbs: string,
    item: PlannedOp,
    runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
    tracker: ExecutionTracker,
  ): Promise<ExecutionStepResult> {
    const op = item.operation
    if (op.kind === 'write') {
      return this.executeWrite(body, workspaceAbs, item, op, runtimeOutputs, tracker)
    }
    if (op.kind === 'create') {
      return this.executeCreate(body, workspaceAbs, item, op, runtimeOutputs, tracker)
    }
    if (op.kind === 'rename') {
      return this.executeRename(body, workspaceAbs, item, op, runtimeOutputs, tracker)
    }
    if (op.kind === 'copy') {
      return this.executeCopy(body, workspaceAbs, item, op, runtimeOutputs, tracker)
    }
    return this.executeDelete(body, workspaceAbs, item, op, runtimeOutputs, tracker)
  }

  private async stageAndCommitTempFile(
    targetAbs: string,
    stageTemp: (temp: string) => Promise<void>,
    beforeCommit: () => Promise<void>,
  ): Promise<void> {
    const temp = temporaryWritePath(targetAbs)
    let committed = false
    try {
      await stageTemp(temp)
      await beforeCommit()
      await commitAtomicWrite(temp, targetAbs, { driver: this.driver, durability: 'rename' })
      committed = true
    } finally {
      if (!committed) {
        await this.driver.rm(temp, { force: true, recursive: false }).catch(() => undefined)
      }
    }
  }

  private async stageAndCommitAtomicFile(
    targetAbs: string,
    bytes: Buffer,
    beforeCommit: () => Promise<void>,
    mode?: number,
  ): Promise<void> {
    await this.stageAndCommitTempFile(
      targetAbs,
      (temp) =>
        stageAtomicWrite(temp, bytes, {
          driver: this.driver,
          durability: 'fsync-file',
          mode,
        }),
      beforeCommit,
    )
  }

  private async stageAndCommitCopiedFile(
    sourceAbs: string,
    targetAbs: string,
    beforeCommit: () => Promise<void>,
    mode?: number,
  ): Promise<void> {
    await this.stageAndCommitTempFile(
      targetAbs,
      async (temp) => {
        await this.driver.copyFile(sourceAbs, temp, fsConstants.COPYFILE_EXCL)
        if (mode !== undefined) await this.driver.chmod(temp, mode & 0o777)
        const handle = await this.driver.open(temp, 'r+')
        try {
          await handle.sync()
        } finally {
          await handle.close()
        }
      },
      beforeCommit,
    )
  }

  private async finalizeFileStep(params: {
    fullPath: string
    path: string
    resolvedPath: string
    tracker: ExecutionTracker
    type: 'changed' | 'created'
    version: string
    writeId: string
  }): Promise<ExecutionStepResult> {
    params.tracker.landedEvent = {
      origin: 'workspace-edit',
      path: params.fullPath,
      type: params.type,
      version: params.version,
      writeId: params.writeId,
    }

    const stats = await this.driver.lstat(params.resolvedPath)
    return {
      entries: [fileResultEntry(params.path, stats, params.version)],
      event: {
        entry: treeEntryFromResult(params.fullPath, stats, params.version),
        origin: 'workspace-edit',
        path: params.fullPath,
        type: params.type,
        version: params.version,
        writeId: params.writeId,
      },
    }
  }

  private async executeWrite(
    body: BatchEditBody,
    workspaceAbs: string,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'write' }>,
    runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
    tracker: ExecutionTracker,
  ): Promise<ExecutionStepResult> {
    const bytes = Buffer.from(op.text, 'utf8')
    const version = textFileVersion(bytes)
    await this.stageAndCommitAtomicFile(
      item.resolvedPath,
      bytes,
      () =>
        this.recheckPrecondition(workspaceAbs, op.path, op.expected, runtimeOutputs, {
          requireByteExactText: true,
        }),
      item.sourceMode,
    )
    return this.finalizeFileStep({
      fullPath: joinRelative(body.workspace, op.path),
      path: op.path,
      resolvedPath: item.resolvedPath,
      tracker,
      type: 'changed',
      version,
      writeId: body.writeId,
    })
  }

  private async executeCreate(
    body: BatchEditBody,
    workspaceAbs: string,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'create' }>,
    runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
    tracker: ExecutionTracker,
  ): Promise<ExecutionStepResult> {
    await this.recheckPrecondition(workspaceAbs, op.path, op.destination, runtimeOutputs)
    await this.driver.mkdir(path.dirname(item.resolvedPath), { recursive: true })
    const fullPath = joinRelative(body.workspace, op.path)

    if (op.folder) {
      await this.driver.mkdir(item.resolvedPath)
      tracker.landedEvent = {
        origin: 'workspace-edit',
        path: fullPath,
        type: 'created',
        writeId: body.writeId,
      }
      const stats = await this.driver.lstat(item.resolvedPath)
      return {
        entries: [{ exists: true, mtimeMs: stats.mtimeMs, path: op.path, type: 'directory' }],
        event: {
          entry: entryFromStat({ ...statsSummary(fullPath, stats, 'directory') }),
          origin: 'workspace-edit',
          path: fullPath,
          type: 'created',
          writeId: body.writeId,
        },
      }
    }

    const bytes = Buffer.from(op.content ?? '', 'utf8')
    const version = textFileVersion(bytes)
    const existed = (await statOptionalVia(this.driver.lstat, item.resolvedPath)) !== null
    if (op.overwrite && existed) {
      await this.stageAndCommitAtomicFile(item.resolvedPath, bytes, () =>
        this.recheckPrecondition(workspaceAbs, op.path, op.destination, runtimeOutputs),
      )
    } else {
      await this.driver.writeFile(item.resolvedPath, bytes, { flag: 'wx' })
    }
    return this.finalizeFileStep({
      fullPath,
      path: op.path,
      resolvedPath: item.resolvedPath,
      tracker,
      type: existed ? 'changed' : 'created',
      version,
      writeId: body.writeId,
    })
  }

  private async executeRename(
    body: BatchEditBody,
    workspaceAbs: string,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'rename' }>,
    runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
    tracker: ExecutionTracker,
  ): Promise<ExecutionStepResult> {
    const newAbs = item.resolvedNewPath!
    await this.recheckPrecondition(workspaceAbs, op.oldPath, op.source, runtimeOutputs)
    await this.recheckPrecondition(workspaceAbs, op.newPath, op.destination, runtimeOutputs, {
      checkEmpty: op.overwrite && item.sourceType === 'directory',
    })
    await this.driver.mkdir(path.dirname(newAbs), { recursive: true })
    await this.driver.rename(item.resolvedPath, newAbs)

    const oldFull = joinRelative(body.workspace, op.oldPath)
    const newFull = joinRelative(body.workspace, op.newPath)
    tracker.landedEvent = {
      oldPath: oldFull,
      origin: 'workspace-edit',
      path: newFull,
      type: 'renamed',
      writeId: body.writeId,
    }

    const stats = await this.driver.lstat(newAbs)
    if (stats.isDirectory()) {
      return {
        entries: [
          { exists: false, path: op.oldPath },
          { exists: true, mtimeMs: stats.mtimeMs, path: op.newPath, type: 'directory' },
        ],
        event: {
          entry: entryFromStat(statsSummary(newFull, stats, 'directory')),
          oldPath: oldFull,
          origin: 'workspace-edit',
          path: newFull,
          type: 'renamed',
          writeId: body.writeId,
        },
      }
    }

    const version = item.useContentVersion
      ? textFileVersion(await this.driver.readFile(newAbs))
      : fileVersion(stats)
    return {
      entries: [{ exists: false, path: op.oldPath }, fileResultEntry(op.newPath, stats, version)],
      event: {
        entry: treeEntryFromResult(newFull, stats, version),
        oldPath: oldFull,
        origin: 'workspace-edit',
        path: newFull,
        type: 'renamed',
        version,
        writeId: body.writeId,
      },
    }
  }

  private async executeCopy(
    body: BatchEditBody,
    workspaceAbs: string,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'copy' }>,
    runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
    tracker: ExecutionTracker,
  ): Promise<ExecutionStepResult> {
    const destAbs = item.resolvedNewPath!
    await this.recheckPrecondition(workspaceAbs, op.oldPath, op.source, runtimeOutputs)
    await this.recheckPrecondition(workspaceAbs, op.newPath, op.destination, runtimeOutputs)
    await this.driver.mkdir(path.dirname(destAbs), { recursive: true })
    const destFull = joinRelative(body.workspace, op.newPath)

    if (item.sourceType === 'directory') {
      await this.driver.cp(item.resolvedPath, destAbs, {
        dereference: false,
        errorOnExist: true,
        force: false,
        recursive: true,
      })
    } else {
      await this.stageAndCommitCopiedFile(
        item.resolvedPath,
        destAbs,
        async () => {
          await this.recheckPrecondition(workspaceAbs, op.oldPath, op.source, runtimeOutputs)
          await this.recheckPrecondition(workspaceAbs, op.newPath, op.destination, runtimeOutputs)
        },
        item.sourceMode,
      )
    }

    tracker.landedEvent = {
      origin: 'workspace-edit',
      path: destFull,
      type: 'created',
      writeId: body.writeId,
    }
    const [sourceStats, destStats] = await Promise.all([
      this.driver.lstat(item.resolvedPath),
      this.driver.lstat(destAbs),
    ])

    if (item.sourceType === 'directory') {
      return {
        entries: [
          { exists: true, mtimeMs: sourceStats.mtimeMs, path: op.oldPath, type: 'directory' },
          { exists: true, mtimeMs: destStats.mtimeMs, path: op.newPath, type: 'directory' },
        ],
        event: {
          entry: entryFromStat(statsSummary(destFull, destStats, 'directory')),
          origin: 'workspace-edit',
          path: destFull,
          type: 'created',
          writeId: body.writeId,
        },
      }
    }

    const sourceVersion = fileVersion(sourceStats)
    const destVersion = fileVersion(destStats)
    return {
      entries: [
        fileResultEntry(op.oldPath, sourceStats, sourceVersion),
        fileResultEntry(op.newPath, destStats, destVersion),
      ],
      event: {
        entry: treeEntryFromResult(destFull, destStats, destVersion),
        origin: 'workspace-edit',
        path: destFull,
        type: 'created',
        version: destVersion,
        writeId: body.writeId,
      },
    }
  }

  private async executeDelete(
    body: BatchEditBody,
    workspaceAbs: string,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'delete' }>,
    runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
    tracker: ExecutionTracker,
  ): Promise<ExecutionStepResult> {
    await this.recheckPrecondition(workspaceAbs, op.path, op.expected, runtimeOutputs)
    const requiresEmpty = op.expected.kind === 'present' && op.expected.empty === true
    if (requiresEmpty) {
      await this.driver.rmdir(item.resolvedPath)
    } else {
      await this.driver.rm(item.resolvedPath, { force: false, recursive: op.recursive })
    }
    const fullPath = joinRelative(body.workspace, op.path)
    const event: WatchServerMessage = {
      origin: 'workspace-edit',
      path: fullPath,
      type: 'deleted',
      writeId: body.writeId,
    }
    tracker.landedEvent = event
    return {
      entries: [{ exists: false, path: op.path }],
      event,
    }
  }

  private async recheckPrecondition(
    workspaceAbs: string,
    relativePath: string,
    precondition: WorkspaceResourcePrecondition,
    runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
    options: CheckOptions = {},
  ): Promise<void> {
    const abs = await this.resolveCanonicalPath(workspaceAbs, relativePath)
    const effective = resolveRuntimePrecondition(precondition, relativePath, runtimeOutputs)
    const needEmpty =
      Boolean(options.checkEmpty) || (effective.kind === 'present' && effective.empty === true)
    const requireByteExactText = Boolean(options.requireByteExactText)
    const useContentHash = preconditionUsesContentHash(effective)
    const disk = await this.readDiskState(abs, {
      checkEmpty: needEmpty,
      requireByteExactText,
      useContentHash,
    })
    assertPreconditionMatchesDisk(effective, disk, requireByteExactText)
    if (options.checkEmpty && disk.exists && disk.type === 'directory' && disk.empty !== true) {
      throw new FsError('WORKSPACE_EDIT_STALE', undefined, undefined, {
        why: 'The destination directory is not empty.',
      })
    }
  }

  private async observeNoOpEntries(item: PlannedOp): Promise<BatchEditResultEntry[]> {
    const op = item.operation
    if (op.kind === 'rename' && op.oldPath !== op.newPath) {
      const [oldEntry, newEntry] = await Promise.all([
        this.observePathEntry(item.resolvedPath, op.oldPath),
        this.observePathEntry(item.resolvedNewPath!, op.newPath),
      ])
      return [oldEntry, newEntry].filter((entry): entry is BatchEditResultEntry => entry !== null)
    }
    const entry = await this.observePathEntry(item.resolvedPath, primaryPath(op))
    return entry ? [entry] : []
  }

  private async observePathEntry(
    abs: string,
    targetPath: string,
  ): Promise<BatchEditResultEntry | null> {
    const stats = await statOptionalVia(this.driver.lstat, abs)
    if (!stats) return { exists: false, path: targetPath }
    if (stats.isDirectory()) {
      return { exists: true, mtimeMs: stats.mtimeMs, path: targetPath, type: 'directory' }
    }
    if (!stats.isFile()) return null
    return fileResultEntry(targetPath, stats, fileVersion(stats))
  }
}

function recordAppliedStep(
  operation: BatchEditOperation,
  opEntries: readonly BatchEditResultEntry[],
  ignored: boolean,
  applied: BatchEditAppliedOperation[],
  entriesByPath: Map<string, BatchEditResultEntry>,
  runtimeOutputs: Map<string, RuntimeOutput>,
): void {
  for (const entry of opEntries) {
    entriesByPath.set(entry.path, entry)
    runtimeOutputs.set(runtimeOutputKey(operation.index, entry.path), runtimeOutputFromEntry(entry))
  }
  applied.push(appliedRecord(operation, opEntries, ignored))
}

function runtimeOutputKey(operationIndex: number, relativePath: string): string {
  return `${operationIndex}:${relativePath}`
}

function runtimeOutputFromEntry(entry: BatchEditResultEntry): RuntimeOutput {
  if (!entry.exists) return { exists: false }
  if (entry.type === 'directory') {
    return { exists: true, mtimeMs: entry.mtimeMs, type: 'directory' }
  }
  return {
    exists: true,
    mtimeMs: entry.mtimeMs,
    size: entry.size,
    type: 'file',
    version: entry.version,
  }
}

function resolveRuntimePrecondition(
  precondition: WorkspaceResourcePrecondition,
  relativePath: string,
  runtimeOutputs: ReadonlyMap<string, RuntimeOutput>,
): Exclude<WorkspaceResourcePrecondition, { kind: 'prior' }> {
  if (precondition.kind !== 'prior') return precondition
  const output = runtimeOutputs.get(runtimeOutputKey(precondition.operationIndex, relativePath))
  if (!output) throw new FsError('WORKSPACE_EDIT_STALE')
  if (!output.exists) return { kind: 'missing' }
  if (output.type === 'directory') return { kind: 'present', type: 'directory' }
  return { kind: 'snapshot', mtimeMs: output.mtimeMs, version: output.version }
}

function assertPreconditionMatchesDisk(
  precondition: Exclude<WorkspaceResourcePrecondition, { kind: 'prior' }>,
  disk: DiskState,
  requireByteExactText: boolean,
): void {
  if (precondition.kind === 'missing') {
    if (disk.exists) throw new FsError('WORKSPACE_EDIT_STALE')
    return
  }
  if (precondition.kind === 'present') {
    if (!disk.exists || disk.type !== precondition.type) throw new FsError('WORKSPACE_EDIT_STALE')
    if (precondition.empty && disk.type === 'directory' && disk.empty !== true) {
      throw new FsError('WORKSPACE_EDIT_STALE', undefined, undefined, {
        why: 'The directory is no longer empty.',
      })
    }
    return
  }
  if (!disk.exists || disk.type !== 'file') throw new FsError('WORKSPACE_EDIT_STALE')
  if (requireByteExactText && disk.bytes && !isByteExactText(disk.bytes)) {
    throw new FsError('LOSSY_WRITE_BLOCKED')
  }
  if (disk.version !== precondition.version) throw new FsError('WORKSPACE_EDIT_STALE')
  if (precondition.mtimeMs !== undefined && Math.abs(disk.mtimeMs - precondition.mtimeMs) > 1) {
    throw new FsError('WORKSPACE_EDIT_STALE')
  }
}

function virtualFromDisk(disk: DiskState): VirtualNode {
  if (!disk.exists) return { exists: false }
  if (disk.type === 'directory') {
    return { empty: disk.empty, exists: true, mtimeMs: disk.mtimeMs, type: 'directory' }
  }
  return {
    byteExact: disk.bytes ? isByteExactText(disk.bytes) : undefined,
    exists: true,
    mode: disk.mode,
    mtimeMs: disk.mtimeMs,
    type: 'file',
    version: disk.version,
  }
}

function assertVirtualAncestors(
  relativePath: string,
  virtual: ReadonlyMap<string, VirtualNode>,
  allowPriorAncestors: boolean,
): void {
  const parts = relativePath.split('/')
  for (let depth = 1; depth < parts.length; depth += 1) {
    const ancestor = parts.slice(0, depth).join('/')
    const state = virtual.get(ancestor)
    if (!state) continue
    if (state.exists && state.type !== 'directory') {
      throw new FsError('NOT_A_DIRECTORY')
    }
    if (
      !allowPriorAncestors &&
      state.lastOpIndex !== undefined &&
      (!state.exists || state.movedDir)
    ) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
  }
}

function assertNoVirtualDescendants(
  relativePath: string,
  virtual: ReadonlyMap<string, VirtualNode>,
): void {
  if (!hasNoVirtualDescendants(relativePath, virtual)) {
    throw new FsError('NOT_A_FILE')
  }
}

function hasNoVirtualDescendants(
  relativePath: string,
  virtual: ReadonlyMap<string, VirtualNode>,
): boolean {
  const prefix = `${relativePath}/`
  for (const [entryPath, node] of virtual) {
    if (node.exists && entryPath.startsWith(prefix)) return false
  }
  return true
}

function moveVirtualSubtree(
  virtual: Map<string, VirtualNode>,
  oldPath: string,
  newPath: string,
  source: VirtualNode,
  opIndex: number,
): void {
  const prefix = `${oldPath}/`
  const movedChildren: Array<[string, VirtualNode]> = []
  for (const [entryPath, node] of virtual) {
    if (!entryPath.startsWith(prefix)) continue
    movedChildren.push([
      `${newPath}/${entryPath.slice(prefix.length)}`,
      { ...node, lastOpIndex: opIndex },
    ])
    virtual.set(entryPath, { exists: false, lastOpIndex: opIndex })
  }
  virtual.set(oldPath, { exists: false, lastOpIndex: opIndex })
  virtual.set(newPath, {
    ...source,
    lastOpIndex: opIndex,
    movedDir: source.type === 'directory',
  })
  for (const [childPath, node] of movedChildren) virtual.set(childPath, node)
}

function deleteVirtualSubtree(
  virtual: Map<string, VirtualNode>,
  targetPath: string,
  opIndex: number,
): void {
  const prefix = `${targetPath}/`
  for (const entryPath of virtual.keys()) {
    if (entryPath.startsWith(prefix)) {
      virtual.set(entryPath, { exists: false, lastOpIndex: opIndex })
    }
  }
  virtual.set(targetPath, { exists: false, lastOpIndex: opIndex })
}

function preconditionUsesContentHash(precondition: WorkspaceResourcePrecondition): boolean {
  return precondition.kind === 'snapshot' && precondition.version.startsWith('sha256:')
}

function isRecursiveStructuralOp(item: PlannedOp): boolean {
  if (item.operation.kind === 'copy') return item.sourceType === 'directory'
  if (item.operation.kind === 'delete') {
    return item.operation.recursive && item.sourceType === 'directory'
  }
  return false
}

function mapBatchError(error: unknown): FsError {
  if (error instanceof FsError) return error
  const code = nodeErrorCode(error)
  if (code === 'EXDEV') return new FsError('WORKSPACE_EDIT_DEVICE_UNSUPPORTED', undefined, error)
  if (code === 'ENOTEMPTY') {
    return new FsError('WORKSPACE_EDIT_STALE', undefined, error, {
      why: 'The directory is no longer empty.',
    })
  }
  return mapNodeError(error)
}

function primaryPath(operation: BatchEditOperation): string {
  if (operation.kind === 'rename' || operation.kind === 'copy') return operation.newPath
  return operation.path
}

function appliedRecord(
  operation: BatchEditOperation,
  entries: readonly BatchEditResultEntry[],
  ignored: boolean,
): BatchEditAppliedOperation {
  const paths =
    operation.kind === 'rename' || operation.kind === 'copy'
      ? { newPath: operation.newPath, oldPath: operation.oldPath, path: operation.newPath }
      : { path: operation.path }
  return {
    entries,
    ...(ignored ? { ignored: true } : {}),
    index: operation.index,
    kind: operation.kind,
    ...paths,
  }
}

function failureDetail(operation: BatchEditOperation, error: FsError): BatchEditFailureDetail {
  const paths =
    operation.kind === 'rename' || operation.kind === 'copy'
      ? { newPath: operation.newPath, oldPath: operation.oldPath, path: operation.newPath }
      : { path: operation.path }
  return {
    code: error.code,
    ...(error.fix ? { fix: error.fix } : {}),
    index: operation.index,
    kind: operation.kind,
    message: error.message,
    ...paths,
    ...(error.why ? { why: error.why } : {}),
  }
}

function fileResultEntry(pathValue: string, stats: Stats, version: string): BatchEditResultEntry {
  return {
    exists: true,
    mtimeMs: stats.mtimeMs,
    path: pathValue,
    size: stats.size,
    type: 'file',
    version,
  }
}

function treeEntryFromResult(fullPath: string, stats: Stats, version: string) {
  return {
    ...entryFromStat(statsSummary(fullPath, stats, 'file')),
    version,
  }
}

function statsSummary(fullPath: string, stats: Stats, type: WorkspaceResourceType) {
  return {
    birthtimeMs: stats.birthtimeMs,
    mtimeMs: stats.mtimeMs,
    name: path.basename(fullPath),
    path: fullPath,
    size: stats.size,
    type,
    version: fileVersion(stats),
  }
}

function collectWatchPaths(workspace: string, operations: readonly BatchEditOperation[]): string[] {
  const set = new Set<string>()
  for (const op of operations) {
    if (op.kind === 'rename' || op.kind === 'copy') {
      set.add(joinRelative(workspace, op.oldPath))
      set.add(joinRelative(workspace, op.newPath))
      continue
    }
    set.add(joinRelative(workspace, op.path))
  }
  return Array.from(set)
}

function joinRelative(workspace: string, relativePath: string): string {
  return workspace ? `${workspace}/${relativePath}` : relativePath
}
