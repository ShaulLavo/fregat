import { recordRequestContext } from '../observability'
import { FsError } from './errors'
import {
  MAX_WORKSPACE_EDIT_OPERATION_BYTES,
  type WorkspaceEditJournalGuard,
  type WorkspaceEditPreparedLeg,
} from './workspace-edit-journal'
import type { WorkspaceEditJournalPlacement } from './workspace-edit-journals'
import {
  actualGuard,
  type ActualResource,
  hashBytes,
  occupiedError,
  type ReadMode,
} from './workspace-edit-resources'
import type {
  WorkspaceEditPrepareRequest,
  WorkspacePersistenceOperation,
  WorkspaceResourcePrecondition,
} from '@workspace/contracts'
import { isByteExactText } from '@workspace/contracts/text-encoding'
import { slashPathsOverlap } from '@workspace/utils/slash-paths'
import { randomUUID } from 'node:crypto'

import type { WorkspaceEditResources } from './workspace-edit-resources'
export class WorkspaceEditPlanner {
  private readonly resources: WorkspaceEditResources

  constructor(resources: WorkspaceEditResources) {
    this.resources = resources
  }

  async preparePlan(
    body: WorkspaceEditPrepareRequest,
    workspaceAbsolute: string,
    placement: WorkspaceEditJournalPlacement,
  ): Promise<PreparedPlan> {
    const context: PrepareContext = {
      guards: new Map(),
      legs: [],
      operationId: body.operationId,
      placement,
      readMode: body.category === 'file-operation' ? 'entry' : 'content',
      stagedResourceBytes: 0,
      stagingModes: new Set(),
      virtual: new Map(),
      workspaceAbsolute,
    }
    const blobs: StagedBlob[] = []
    const affectedPaths = new Set<string>()

    for (const operation of body.operations) {
      await this.prepareOperation(operation, context, blobs)
      addAffectedPaths(affectedPaths, operation)
    }
    recordRequestContext({
      workspaceEdit: {
        category: body.category,
        journalKind: placement.kind,
        journalRoot: placement.journal.root,
        stagingModes: Array.from(context.stagingModes),
      },
    })

    const blobBytes = blobs.reduce((total, blob) => total + blob.bytes.byteLength, 0)
    return {
      affectedPaths: Array.from(affectedPaths),
      blobs,
      guards: Array.from(context.guards.values()),
      legs: context.legs,
      placement,
      stagedBytes: blobBytes + context.stagedResourceBytes,
      workspaceAbsolute,
    }
  }

  private async prepareOperation(
    operation: WorkspacePersistenceOperation,
    context: PrepareContext,
    blobs: StagedBlob[],
  ) {
    if (operation.kind === 'write') {
      await this.prepareWrite(operation, context, blobs)
      return
    }
    if (operation.kind === 'create') {
      await this.prepareCreate(operation, context)
      return
    }
    if (operation.kind === 'rename') {
      await this.prepareRename(operation, context)
      return
    }
    if (operation.kind === 'copy') {
      await this.prepareCopy(operation, context)
      return
    }

    await this.prepareDelete(operation, context)
  }

  private async prepareWrite(
    operation: Extract<WorkspacePersistenceOperation, { kind: 'write' }>,
    context: PrepareContext,
    blobs: StagedBlob[],
  ) {
    const current = await this.virtualResource(
      operation.path,
      operation.expected,
      operation.index,
      context,
    )
    if (!current.exists) throw new FsError('WORKSPACE_EDIT_STALE')
    if (!current.bytes) throw new FsError('WORKSPACE_EDIT_INVALID')
    // Same round-trip rule as `/fs/write`: an edit is computed against decoded text, so committing
    // it over bytes that do not decode losslessly would write substitutions nobody reviewed.
    if (!isByteExactText(current.bytes)) throw new FsError('LOSSY_WRITE_BLOCKED')
    const beforeName = `write-${operation.index}-before`
    const afterName = `write-${operation.index}-after`
    const after = Buffer.from(operation.text, 'utf8')
    blobs.push({ bytes: current.bytes, name: beforeName }, { bytes: after, name: afterName })
    context.legs.push({
      afterStage: `stage/${afterName}`,
      beforeMode: current.mode,
      beforeMtimeMs: current.mtimeMs,
      beforeStage: `stage/${beforeName}`,
      index: operation.index,
      kind: 'write',
      path: operation.path,
    })
    context.virtual.set(operation.path, {
      ...current,
      bytes: after,
      generation: operation.index,
      size: after.byteLength,
      version: hashBytes(after),
    })
  }

  private async prepareCreate(
    operation: Extract<WorkspacePersistenceOperation, { kind: 'create' }>,
    context: PrepareContext,
  ) {
    const destination = await this.virtualResource(
      operation.path,
      operation.destination,
      operation.index,
      context,
    )
    const noOp = destination.exists && !operation.overwrite && operation.ignoreIfExists
    if (destination.exists && !noOp && !operation.overwrite) throw occupiedError(operation.path)
    const folder = operation.folder ?? false
    if (folder && operation.overwrite) throw new FsError('WORKSPACE_EDIT_INVALID')

    const reservedPath = operation.overwrite
      ? await this.reserveStage(context, `resource-${operation.index}`)
      : undefined
    if (destination.exists && operation.overwrite) {
      await this.stageResource(context, operation.path, destination)
    }
    context.legs.push({
      destinationExists: destination.exists,
      folder,
      index: operation.index,
      kind: 'create',
      noOp,
      overwrite: operation.overwrite,
      path: operation.path,
      reservedPath,
      undoSlot: await this.reserveStage(context, `undo-${operation.index}`),
    })
    context.virtual.set(
      operation.path,
      noOp
        ? { ...destination, generation: operation.index }
        : createdVirtual(operation.path, operation.index, folder),
    )
  }

  private async prepareRename(
    operation: Extract<WorkspacePersistenceOperation, { kind: 'rename' }>,
    context: PrepareContext,
  ) {
    const source = await this.transferSource(operation, context)
    if (operation.oldPath === operation.newPath) {
      context.legs.push({ ...operation, destinationExists: true, kind: 'rename', noOp: true })
      context.virtual.set(operation.oldPath, { ...source, generation: operation.index })
      return
    }

    const destination = await this.virtualResource(
      operation.newPath,
      operation.destination,
      operation.index,
      context,
    )
    if (sameIdentity(source, destination)) throw new FsError('WORKSPACE_EDIT_INVALID')
    const noOp = destination.exists && !operation.overwrite && operation.ignoreIfExists
    if (destination.exists && !noOp && !operation.overwrite) throw occupiedError(operation.newPath)
    const reservedPath = operation.overwrite
      ? await this.reserveStage(context, `resource-${operation.index}`)
      : undefined
    if (destination.exists && operation.overwrite) {
      await this.stageResource(context, operation.newPath, destination)
    }
    context.legs.push({
      destinationExists: destination.exists,
      index: operation.index,
      kind: 'rename',
      newPath: operation.newPath,
      noOp,
      oldPath: operation.oldPath,
      overwrite: operation.overwrite,
      reservedPath,
    })
    if (noOp) {
      context.virtual.set(operation.oldPath, { ...source, generation: operation.index })
      context.virtual.set(operation.newPath, { ...destination, generation: operation.index })
      return
    }

    context.virtual.set(operation.oldPath, {
      exists: false,
      generation: operation.index,
      path: operation.oldPath,
    })
    context.virtual.set(operation.newPath, {
      ...source,
      generation: operation.index,
      path: operation.newPath,
    })
  }

  /** Rename and copy both read an existing source, and neither may target its own alias. */
  private async transferSource(
    operation: Extract<WorkspacePersistenceOperation, { kind: 'copy' | 'rename' }>,
    context: PrepareContext,
  ) {
    if (isPathAlias(operation.oldPath, operation.newPath)) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    const source = await this.virtualResource(
      operation.oldPath,
      operation.source,
      operation.index,
      context,
    )
    if (source.exists) return source

    throw new FsError('WORKSPACE_EDIT_STALE')
  }

  private async prepareCopy(
    operation: Extract<WorkspacePersistenceOperation, { kind: 'copy' }>,
    context: PrepareContext,
  ) {
    const source = await this.transferSource(operation, context)
    const destination = await this.virtualResource(
      operation.newPath,
      operation.destination,
      operation.index,
      context,
    )
    if (destination.exists) throw occupiedError(operation.newPath)

    context.legs.push({
      index: operation.index,
      kind: 'copy',
      newPath: operation.newPath,
      oldPath: operation.oldPath,
      undoSlot: await this.reserveStage(context, `undo-${operation.index}`),
    })
    context.virtual.set(operation.oldPath, { ...source, generation: operation.index })
    context.virtual.set(operation.newPath, {
      ...source,
      dev: -1,
      generation: operation.index,
      ino: -1,
      path: operation.newPath,
    })
  }

  private async prepareDelete(
    operation: Extract<WorkspacePersistenceOperation, { kind: 'delete' }>,
    context: PrepareContext,
  ) {
    const current = await this.virtualResource(
      operation.path,
      operation.expected,
      operation.index,
      context,
    )
    const noOp = !current.exists && operation.ignoreIfNotExists
    if (!current.exists && !noOp) throw new FsError('WORKSPACE_EDIT_STALE')
    if (current.exists && current.type === 'directory' && !operation.recursive) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    if (current.exists) await this.stageResource(context, operation.path, current)
    const reservedPath = current.exists
      ? await this.reserveStage(context, `resource-${operation.index}`)
      : undefined
    context.legs.push({
      index: operation.index,
      kind: 'delete',
      noOp,
      path: operation.path,
      reservedPath,
    })
    context.virtual.set(operation.path, {
      exists: false,
      generation: operation.index,
      path: operation.path,
    })
  }

  private async reserveStage(context: PrepareContext, name: string) {
    const reservedPath = `stage/${name}-${randomUUID()}`
    await context.placement.journal.assertReservedPathMissing(context.operationId, reservedPath)
    return reservedPath
  }

  /** Records how a resource about to move into the journal gets there, and what it will hold. */
  private async stageResource(
    context: PrepareContext,
    relativePath: string,
    resource: Extract<VirtualResource, { exists: true }>,
  ) {
    if (resource.dev < 0) return
    context.stagingModes.add(resource.dev === context.placement.device ? 'rename' : 'copy')
    const absolutePath = await this.resources.resolveTarget(context.workspaceAbsolute, relativePath)
    const remaining = MAX_WORKSPACE_EDIT_OPERATION_BYTES - context.stagedResourceBytes
    context.stagedResourceBytes += await this.measureResource(absolutePath, resource, remaining)
  }

  private async measureResource(
    absolutePath: string,
    resource: Extract<VirtualResource, { exists: true }>,
    limit: number,
  ) {
    if (resource.type !== 'directory') return resource.size
    return this.resources.measureTree(absolutePath, limit)
  }

  private async virtualResource(
    relativePath: string,
    precondition: WorkspaceResourcePrecondition,
    operationIndex: number,
    context: PrepareContext,
  ) {
    if (precondition.kind === 'transaction') {
      const current = context.virtual.get(relativePath)
      if (!current || current.generation !== precondition.afterOperation) {
        throw new FsError('WORKSPACE_EDIT_INVALID')
      }
      if (precondition.afterOperation >= operationIndex) throw new FsError('WORKSPACE_EDIT_INVALID')

      return current
    }
    if (context.virtual.has(relativePath)) throw new FsError('WORKSPACE_EDIT_INVALID')

    const mode = preconditionReadMode(precondition, context.readMode)
    const actual = await this.resources.readActual(context.workspaceAbsolute, relativePath, mode)
    assertPrecondition(actual, precondition)
    context.virtual.set(relativePath, actual)
    context.guards.set(relativePath, actualGuard(actual))
    return actual
  }
}

type VirtualResource = ActualResource & {
  generation?: number
}

export type StagedBlob = {
  bytes: Buffer
  name: string
}

export type PreparedPlan = {
  affectedPaths: readonly string[]
  blobs: readonly StagedBlob[]
  guards: readonly WorkspaceEditJournalGuard[]
  legs: readonly WorkspaceEditPreparedLeg[]
  placement: WorkspaceEditJournalPlacement
  stagedBytes: number
  workspaceAbsolute: string
}

type PrepareContext = {
  readonly guards: Map<string, WorkspaceEditJournalGuard>
  readonly legs: WorkspaceEditPreparedLeg[]
  readonly operationId: string
  readonly placement: WorkspaceEditJournalPlacement
  readonly readMode: ReadMode
  /** Bytes staged by moving a workspace resource into the journal. */
  stagedResourceBytes: number
  readonly stagingModes: Set<'copy' | 'rename'>
  readonly virtual: Map<string, VirtualResource>
  readonly workspaceAbsolute: string
}

function assertPrecondition(actual: ActualResource, expected: WorkspaceResourcePrecondition) {
  if (expected.kind === 'transaction') throw new FsError('WORKSPACE_EDIT_INVALID')
  if (expected.kind === 'missing') {
    if (actual.exists) throw occupiedError(actual.path)
    return
  }
  if (!actual.exists) throw new FsError('WORKSPACE_EDIT_STALE')
  if (expected.kind === 'present') {
    if (actual.type === expected.type) return
    throw new FsError('WORKSPACE_EDIT_STALE')
  }
  if (actual.version !== expected.version) throw new FsError('WORKSPACE_EDIT_STALE')
  if (Math.abs(actual.mtimeMs - expected.mtimeMs) <= 1) return

  throw new FsError('WORKSPACE_EDIT_STALE')
}

function createdVirtual(
  relativePath: string,
  generation: number,
  folder: boolean,
): VirtualResource {
  if (folder) {
    return {
      dev: -1,
      entry: true,
      exists: true,
      generation,
      ino: -1,
      mode: 0o40755,
      mtimeMs: 0,
      path: relativePath,
      size: 0,
      type: 'directory',
    }
  }
  const bytes = Buffer.alloc(0)
  return {
    bytes,
    dev: -1,
    exists: true,
    generation,
    ino: -1,
    mode: 0o100600,
    mtimeMs: 0,
    path: relativePath,
    size: 0,
    type: 'file',
    version: hashBytes(bytes),
  }
}

function preconditionReadMode(
  precondition: WorkspaceResourcePrecondition,
  fallback: ReadMode,
): ReadMode {
  if (precondition.kind === 'present') return 'entry'
  if (precondition.kind === 'snapshot') return 'content'

  return fallback
}

/** One operation's resources may not nest: a later leg would read a path an earlier one moved. */
export function assertDisjointResourcePaths(operations: readonly WorkspacePersistenceOperation[]) {
  const paths = Array.from(new Set(operations.flatMap(operationPaths)))
  for (const left of paths) {
    for (const right of paths) {
      if (left !== right && slashPathsOverlap(left, right)) {
        throw new FsError('WORKSPACE_EDIT_INVALID', undefined, undefined, {
          internal: { nestedPaths: [left, right] },
        })
      }
    }
  }
}

function operationPaths(operation: WorkspacePersistenceOperation) {
  if (operation.kind === 'rename' || operation.kind === 'copy') {
    return [operation.oldPath, operation.newPath]
  }

  return [operation.path]
}

function sameIdentity(left: VirtualResource, right: VirtualResource) {
  if (!left.exists || !right.exists) return false
  if (left.dev < 0 || right.dev < 0) return false

  return left.dev === right.dev && left.ino === right.ino
}

function isPathAlias(left: string, right: string) {
  if (left === right) return false
  return (
    left.normalize('NFC').toLocaleLowerCase('en-US') ===
    right.normalize('NFC').toLocaleLowerCase('en-US')
  )
}

function addAffectedPaths(paths: Set<string>, operation: WorkspacePersistenceOperation) {
  if (operation.kind === 'rename' || operation.kind === 'copy') {
    paths.add(operation.oldPath)
    paths.add(operation.newPath)
    return
  }

  paths.add(operation.path)
}
