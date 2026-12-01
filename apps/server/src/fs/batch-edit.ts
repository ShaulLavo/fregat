import type { Stats } from 'node:fs'
import {
  chmod,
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
    const canonicalToRequested = new Map<string, string>()
    const planned: PlannedOp[] = []
    let totalTextBytes = 0

    for (const operation of body.operations) {
      totalTextBytes += this.validateTextBudget(operation, totalTextBytes)
      const plan = await this.preflightOperation(
        operation,
        workspaceAbs,
        virtual,
        canonicalToRequested,
      )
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
    canonicalToRequested: Map<string, string>,
  ): Promise<PlannedOp> {
    if (operation.kind === 'write') {
      return this.preflightWrite(operation, workspaceAbs, virtual, canonicalToRequested)
    }
    if (operation.kind === 'create') {
      return this.preflightCreate(operation, workspaceAbs, virtual, canonicalToRequested)
    }
    if (operation.kind === 'rename') {
      return this.preflightRename(operation, workspaceAbs, virtual, canonicalToRequested)
    }
    if (operation.kind === 'copy') {
      return this.preflightCopy(operation, workspaceAbs, virtual, canonicalToRequested)
    }
    return this.preflightDelete(operation, workspaceAbs, virtual, canonicalToRequested)
  }

  private async resolveCheckedPath(
    workspaceAbs: string,
    relPath: string,
    precondition: WorkspaceResourcePrecondition,
    virtual: Map<string, VirtualNode>,
    canonicalToRequested: Map<string, string>,
    useContentHash: boolean,
  ): Promise<{ readonly abs: string; readonly node: VirtualNode }> {
    const abs = await this.resolveAndTrackPath(workspaceAbs, relPath, canonicalToRequested)
    const node = await this.checkPrecondition(relPath, abs, precondition, virtual, useContentHash)
    return { abs, node }
  }

  private async resolvePairSource(
    workspaceAbs: string,
    oldPath: string,
    newPath: string,
    sourcePrecondition: WorkspaceResourcePrecondition,
    virtual: Map<string, VirtualNode>,
    canonicalToRequested: Map<string, string>,
  ): Promise<{
    readonly newAbs: string
    readonly oldAbs: string
    readonly source: VirtualNode
    readonly useContent: boolean
  }> {
    const oldAbs = await this.resolveAndTrackPath(workspaceAbs, oldPath, canonicalToRequested)
    const newAbs = await this.resolveAndTrackPath(workspaceAbs, newPath, canonicalToRequested)
    const useContent = preconditionUsesContentHash(sourcePrecondition)
    const source = await this.checkPrecondition(
      oldPath,
      oldAbs,
      sourcePrecondition,
      virtual,
      useContent,
    )
    if (!source.exists || !source.type) throw new FsError('WORKSPACE_EDIT_STALE')
    return { newAbs, oldAbs, source, useContent }
  }

  private async preflightWrite(
    operation: Extract<BatchEditOperation, { kind: 'write' }>,
    workspaceAbs: string,
    virtual: Map<string, VirtualNode>,
    canonicalToRequested: Map<string, string>,
  ): Promise<PlannedOp> {
    const { abs, node } = await this.resolveCheckedPath(
      workspaceAbs,
      operation.path,
      operation.expected,
      virtual,
      canonicalToRequested,
      true,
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
    canonicalToRequested: Map<string, string>,
  ): Promise<PlannedOp> {
    const { abs, node } = await this.resolveCheckedPath(
      workspaceAbs,
      operation.path,
      operation.destination,
      virtual,
      canonicalToRequested,
      false,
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
    canonicalToRequested: Map<string, string>,
  ): Promise<PlannedOp> {
    const { newAbs, oldAbs, source, useContent } = await this.resolvePairSource(
      workspaceAbs,
      operation.oldPath,
      operation.newPath,
      operation.source,
      virtual,
      canonicalToRequested,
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
    const dest = await this.checkPrecondition(
      operation.newPath,
      newAbs,
      operation.destination,
      virtual,
      false,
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
    canonicalToRequested: Map<string, string>,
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
      canonicalToRequested,
    )
    if (source.type === 'directory' && !operation.recursive) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    const dest = await this.checkPrecondition(
      operation.newPath,
      newAbs,
      operation.destination,
      virtual,
      false,
    )
    if (dest.exists) throw new FsError('ALREADY_EXISTS')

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
    canonicalToRequested: Map<string, string>,
  ): Promise<PlannedOp> {
    const abs = await this.resolveAndTrackPath(workspaceAbs, operation.path, canonicalToRequested)
    const useContent = preconditionUsesContentHash(operation.expected)
    const node = await this.checkPrecondition(
      operation.path,
      abs,
      operation.expected,
      virtual,
      useContent,
    )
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

  private async resolveAndTrackPath(
    workspaceAbs: string,
    relativePath: string,
    canonicalToRequested: Map<string, string>,
  ): Promise<string> {
    const abs = await this.resolveTarget(workspaceAbs, relativePath)
    const stats = await statOptionalVia(this.driver.lstat, abs)
    if (stats) {
      const canonical = await this.driver.realpath(abs)
      if (!isSameOrDescendant(workspaceAbs, canonical)) {
        throw new FsError('PATH_OUTSIDE_WORKSPACE')
      }
      const canonicalRel = toPosix(path.relative(workspaceAbs, canonical))
      if (canonicalRel !== relativePath) throw new FsError('WORKSPACE_EDIT_INVALID')
      const seen = canonicalToRequested.get(canonicalRel)
      if (seen && seen !== relativePath) throw new FsError('WORKSPACE_EDIT_INVALID')
      canonicalToRequested.set(canonicalRel, relativePath)
    }
    return abs
  }

  private async checkPrecondition(
    relativePath: string,
    abs: string,
    precondition: WorkspaceResourcePrecondition,
    virtual: Map<string, VirtualNode>,
    readContent: boolean,
  ): Promise<VirtualNode> {
    if (precondition.kind === 'prior') {
      const current = virtual.get(relativePath)
      if (!current || current.lastOpIndex !== precondition.operationIndex) {
        throw new FsError('WORKSPACE_EDIT_INVALID')
      }
      return current
    }
    if (virtual.has(relativePath)) throw new FsError('WORKSPACE_EDIT_INVALID')
    assertNoMovedOrDeletedAncestor(relativePath, virtual)

    const needEmpty = precondition.kind === 'present' && precondition.empty === true
    const disk = await this.readDiskState(
      abs,
      readContent || preconditionUsesContentHash(precondition),
      needEmpty,
    )
    assertPreconditionMatchesDisk(precondition, disk)
    const node = virtualFromDisk(disk)
    virtual.set(relativePath, node)
    return node
  }

  private async readDiskState(
    abs: string,
    readContent: boolean,
    checkEmpty: boolean,
  ): Promise<DiskState> {
    const stats = await statOptionalVia(this.driver.lstat, abs)
    if (!stats) return { exists: false }
    if (stats.isSymbolicLink()) throw new FsError('WORKSPACE_EDIT_INVALID')
    if (stats.isDirectory()) {
      const empty = checkEmpty ? (await this.driver.readdir(abs)).length === 0 : undefined
      return { empty, exists: true, mtimeMs: stats.mtimeMs, type: 'directory' }
    }
    if (!stats.isFile()) throw new FsError('WORKSPACE_EDIT_INVALID')
    if (!readContent) {
      return {
        exists: true,
        mode: stats.mode,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        type: 'file',
        version: fileVersion(stats),
      }
    }
    if (stats.size > this.maxTextFileBytes) throw new FsError('LOSSY_WRITE_BLOCKED')
    const bytes = await this.driver.readFile(abs)
    return {
      bytes,
      exists: true,
      mode: stats.mode,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      type: 'file',
      version: textFileVersion(bytes),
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

    for (let position = 0; position < planned.length; position += 1) {
      const item = planned[position]!
      if (item.noOp) {
        const entry = await this.observeEntry(item.resolvedPath, item.operation)
        const opEntries = entry ? [entry] : []
        for (const itemEntry of opEntries) entriesByPath.set(itemEntry.path, itemEntry)
        applied.push(appliedRecord(item.operation, opEntries, true))
        continue
      }

      try {
        const opEntries = await this.executeOne(body, workspaceAbs, item, events)
        for (const itemEntry of opEntries) entriesByPath.set(itemEntry.path, itemEntry)
        applied.push(appliedRecord(item.operation, opEntries, false))
      } catch (error) {
        const fsError = mapBatchError(error)
        const mayBePartial = isRecursiveStructuralOp(item)
        if (applied.length === 0 && !mayBePartial) throw fsError
        if (mayBePartial) {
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
    }

    return {
      applied,
      entries: Array.from(entriesByPath.values()),
      status: 'applied',
      writeId: body.writeId,
    }
  }

  private async executeOne(
    body: BatchEditBody,
    workspaceAbs: string,
    item: PlannedOp,
    events: WatchServerMessage[],
  ): Promise<BatchEditResultEntry[]> {
    const op = item.operation
    if (op.kind === 'write') return this.executeWrite(body, item, op, events)
    if (op.kind === 'create') return this.executeCreate(body, item, op, events)
    if (op.kind === 'rename') return this.executeRename(body, workspaceAbs, item, op, events)
    if (op.kind === 'copy') return this.executeCopy(body, item, op, events)
    return this.executeDelete(body, item, op, events)
  }

  private async stageAndCommitAtomicFile(
    targetAbs: string,
    bytes: Buffer,
    beforeCommit: () => Promise<void>,
    mode?: number,
  ): Promise<void> {
    const temp = temporaryWritePath(targetAbs)
    let committed = false
    await stageAtomicWrite(temp, bytes, {
      driver: this.driver,
      durability: 'fsync-file',
      mode,
    })
    try {
      await beforeCommit()
      await commitAtomicWrite(temp, targetAbs, { driver: this.driver, durability: 'rename' })
      committed = true
    } finally {
      if (!committed) {
        await this.driver.rm(temp, { force: true, recursive: false }).catch(() => undefined)
      }
    }
  }

  private async executeWrite(
    body: BatchEditBody,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'write' }>,
    events: WatchServerMessage[],
  ): Promise<BatchEditResultEntry[]> {
    const bytes = Buffer.from(op.text, 'utf8')
    await this.stageAndCommitAtomicFile(
      item.resolvedPath,
      bytes,
      () => this.recheckExternalPrecondition(item.resolvedPath, op.expected),
      item.sourceMode,
    )

    const version = textFileVersion(bytes)
    const stats = await this.driver.lstat(item.resolvedPath)
    const entry = fileResultEntry(op.path, stats, version)
    const fullPath = joinRelative(body.workspace, op.path)
    events.push({
      entry: treeEntryFromResult(fullPath, stats, version),
      origin: 'workspace-edit',
      path: fullPath,
      type: 'changed',
      version,
      writeId: body.writeId,
    })
    return [entry]
  }

  private async executeCreate(
    body: BatchEditBody,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'create' }>,
    events: WatchServerMessage[],
  ): Promise<BatchEditResultEntry[]> {
    await this.recheckExternalPrecondition(item.resolvedPath, op.destination)
    await this.driver.mkdir(path.dirname(item.resolvedPath), { recursive: true })
    const fullPath = joinRelative(body.workspace, op.path)

    if (op.folder) {
      await this.driver.mkdir(item.resolvedPath)
      const stats = await this.driver.lstat(item.resolvedPath)
      events.push({
        entry: entryFromStat({ ...statsSummary(fullPath, stats, 'directory') }),
        origin: 'workspace-edit',
        path: fullPath,
        type: 'created',
        writeId: body.writeId,
      })
      return [{ exists: true, mtimeMs: stats.mtimeMs, path: op.path, type: 'directory' }]
    }

    const bytes = Buffer.from(op.content ?? '', 'utf8')
    const existed = (await statOptionalVia(this.driver.lstat, item.resolvedPath)) !== null
    if (op.overwrite && existed) {
      await this.stageAndCommitAtomicFile(item.resolvedPath, bytes, () =>
        this.recheckExternalPrecondition(item.resolvedPath, op.destination),
      )
    } else {
      await this.driver.writeFile(item.resolvedPath, bytes, { flag: 'wx' })
    }

    const version = textFileVersion(bytes)
    const stats = await this.driver.lstat(item.resolvedPath)
    events.push({
      entry: treeEntryFromResult(fullPath, stats, version),
      origin: 'workspace-edit',
      path: fullPath,
      type: existed ? 'changed' : 'created',
      version,
      writeId: body.writeId,
    })
    return [fileResultEntry(op.path, stats, version)]
  }

  private async executeRename(
    body: BatchEditBody,
    _workspaceAbs: string,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'rename' }>,
    events: WatchServerMessage[],
  ): Promise<BatchEditResultEntry[]> {
    const newAbs = item.resolvedNewPath!
    await this.recheckExternalPrecondition(item.resolvedPath, op.source)
    await this.recheckExternalPrecondition(newAbs, op.destination)
    await this.driver.mkdir(path.dirname(newAbs), { recursive: true })
    if (op.overwrite) {
      const existingDest = await statOptionalVia(this.driver.lstat, newAbs)
      if (existingDest?.isDirectory()) {
        await this.driver.rm(newAbs, { force: false, recursive: true })
      }
    }
    await this.driver.rename(item.resolvedPath, newAbs)

    const stats = await this.driver.lstat(newAbs)
    const oldFull = joinRelative(body.workspace, op.oldPath)
    const newFull = joinRelative(body.workspace, op.newPath)
    if (stats.isDirectory()) {
      events.push({
        entry: entryFromStat(statsSummary(newFull, stats, 'directory')),
        oldPath: oldFull,
        origin: 'workspace-edit',
        path: newFull,
        type: 'renamed',
        writeId: body.writeId,
      })
      return [
        { exists: false, path: op.oldPath },
        { exists: true, mtimeMs: stats.mtimeMs, path: op.newPath, type: 'directory' },
      ]
    }

    const version = item.useContentVersion
      ? textFileVersion(await this.driver.readFile(newAbs))
      : fileVersion(stats)
    events.push({
      entry: treeEntryFromResult(newFull, stats, version),
      oldPath: oldFull,
      origin: 'workspace-edit',
      path: newFull,
      type: 'renamed',
      version,
      writeId: body.writeId,
    })
    return [{ exists: false, path: op.oldPath }, fileResultEntry(op.newPath, stats, version)]
  }

  private async executeCopy(
    body: BatchEditBody,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'copy' }>,
    events: WatchServerMessage[],
  ): Promise<BatchEditResultEntry[]> {
    const destAbs = item.resolvedNewPath!
    await this.recheckExternalPrecondition(item.resolvedPath, op.source)
    await this.recheckExternalPrecondition(destAbs, op.destination)
    await this.driver.mkdir(path.dirname(destAbs), { recursive: true })
    const destFull = joinRelative(body.workspace, op.newPath)

    if (item.sourceType === 'directory') {
      await this.driver.cp(item.resolvedPath, destAbs, {
        dereference: false,
        errorOnExist: true,
        force: false,
        recursive: true,
      })
      const stats = await this.driver.lstat(destAbs)
      events.push({
        entry: entryFromStat(statsSummary(destFull, stats, 'directory')),
        origin: 'workspace-edit',
        path: destFull,
        type: 'created',
        writeId: body.writeId,
      })
      return [{ exists: true, mtimeMs: stats.mtimeMs, path: op.newPath, type: 'directory' }]
    }

    const bytes = await this.driver.readFile(item.resolvedPath)
    await this.stageAndCommitAtomicFile(
      destAbs,
      bytes,
      async () => {
        const existingDest = await statOptionalVia(this.driver.lstat, destAbs)
        if (existingDest) throw new FsError('ALREADY_EXISTS')
      },
      item.sourceMode,
    )

    const version = textFileVersion(bytes)
    const stats = await this.driver.lstat(destAbs)
    events.push({
      entry: treeEntryFromResult(destFull, stats, version),
      origin: 'workspace-edit',
      path: destFull,
      type: 'created',
      version,
      writeId: body.writeId,
    })
    return [fileResultEntry(op.newPath, stats, version)]
  }

  private async executeDelete(
    body: BatchEditBody,
    item: PlannedOp,
    op: Extract<BatchEditOperation, { kind: 'delete' }>,
    events: WatchServerMessage[],
  ): Promise<BatchEditResultEntry[]> {
    await this.recheckExternalPrecondition(item.resolvedPath, op.expected)
    const requiresEmpty = op.expected.kind === 'present' && op.expected.empty === true
    if (requiresEmpty) {
      await this.driver.rmdir(item.resolvedPath)
    } else {
      await this.driver.rm(item.resolvedPath, { force: false, recursive: op.recursive })
    }
    const fullPath = joinRelative(body.workspace, op.path)
    events.push({
      origin: 'workspace-edit',
      path: fullPath,
      type: 'deleted',
      writeId: body.writeId,
    })
    return [{ exists: false, path: op.path }]
  }

  private async recheckExternalPrecondition(
    abs: string,
    precondition: WorkspaceResourcePrecondition,
  ): Promise<void> {
    if (precondition.kind === 'prior') return
    const needEmpty = precondition.kind === 'present' && precondition.empty === true
    const disk = await this.readDiskState(abs, preconditionUsesContentHash(precondition), needEmpty)
    assertPreconditionMatchesDisk(precondition, disk)
  }

  private async observeEntry(
    abs: string,
    operation: BatchEditOperation,
  ): Promise<BatchEditResultEntry | null> {
    const targetPath = primaryPath(operation)
    const stats = await statOptionalVia(this.driver.lstat, abs)
    if (!stats) return { exists: false, path: targetPath }
    if (stats.isDirectory()) {
      return { exists: true, mtimeMs: stats.mtimeMs, path: targetPath, type: 'directory' }
    }
    if (!stats.isFile()) return null
    return fileResultEntry(targetPath, stats, fileVersion(stats))
  }
}

function assertPreconditionMatchesDisk(
  precondition: Exclude<WorkspaceResourcePrecondition, { kind: 'prior' }>,
  disk: DiskState,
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
  if (disk.bytes && !isByteExactText(disk.bytes)) throw new FsError('LOSSY_WRITE_BLOCKED')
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

function assertNoMovedOrDeletedAncestor(
  relativePath: string,
  virtual: ReadonlyMap<string, VirtualNode>,
): void {
  const parts = relativePath.split('/')
  for (let depth = 1; depth < parts.length; depth += 1) {
    const ancestor = parts.slice(0, depth).join('/')
    const state = virtual.get(ancestor)
    if (!state || state.lastOpIndex === undefined) continue
    if (!state.exists || state.movedDir) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
  }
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
  if (item.operation.kind === 'delete')
    return item.operation.recursive && item.sourceType === 'directory'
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
