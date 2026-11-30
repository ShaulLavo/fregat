import { atomicTemporaryPath, writeFileAtomic } from './io/atomic-write'
import { FsError } from './errors'
import { fsyncVia } from './io/fsync'
import { statOptionalVia } from './mutation-target'
import type {
  WorkspaceEditIntentPathGuard,
  WorkspaceEditJournalManifest,
  WorkspaceEditPreparedLeg,
  WorkspaceEditProgramStep,
  WorkspaceEditRecoveryStep,
} from './workspace-edit-journal'
import {
  hashBytes,
  joinRelative,
  occupiedError,
  type ReadMode,
  resourceType,
} from './workspace-edit-resources'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type { FileChangeHub } from './watch/service'
import type { WorkspaceEditFileSystemDriver, WorkspaceEditJournal } from './workspace-edit-journal'
import type { WorkspaceEditResources } from './workspace-edit-resources'
export class WorkspaceEditProgram {
  private readonly driver: WorkspaceEditFileSystemDriver
  private readonly resources: WorkspaceEditResources
  private readonly journalOf: (operationId: string) => WorkspaceEditJournal
  private readonly changes: Pick<FileChangeHub, 'addTransactionPaths'>

  constructor(
    driver: WorkspaceEditFileSystemDriver,
    resources: WorkspaceEditResources,
    journalOf: (operationId: string) => WorkspaceEditJournal,
    changes: Pick<FileChangeHub, 'addTransactionPaths'>,
  ) {
    this.driver = driver
    this.resources = resources
    this.journalOf = journalOf
    this.changes = changes
  }

  async forwardProgram(manifest: WorkspaceEditJournalManifest) {
    const steps: WorkspaceEditProgramStep[] = []

    for (const leg of manifest.legs) {
      if (leg.kind === 'write') {
        steps.push(writeStep(leg))
        continue
      }
      if (leg.kind === 'copy') {
        steps.push(await this.restoreOr(manifest, leg.undoSlot, leg.newPath, copyStep(leg)))
        continue
      }
      if (leg.noOp) continue
      if (leg.kind === 'create') {
        await this.addCreateForwardSteps(manifest, leg, steps)
        continue
      }
      if (leg.kind === 'rename') {
        this.addRenameForwardSteps(leg, steps)
        continue
      }

      steps.push({
        from: workspacePathRef(leg.path),
        kind: 'move',
        to: journalPathRef(leg.reservedPath!),
      })
    }

    return steps
  }

  private async addCreateForwardSteps(
    manifest: WorkspaceEditJournalManifest,
    leg: Extract<WorkspaceEditPreparedLeg, { kind: 'create' }>,
    steps: WorkspaceEditProgramStep[],
  ) {
    if (leg.destinationExists && leg.overwrite) {
      steps.push({
        from: workspacePathRef(leg.path),
        kind: 'move',
        to: journalPathRef(leg.reservedPath!),
      })
    }

    const create: WorkspaceEditProgramStep = leg.folder
      ? { folder: true, kind: 'create', path: leg.path }
      : { kind: 'create', path: leg.path }
    steps.push(await this.restoreOr(manifest, leg.undoSlot, leg.path, create))
  }

  /** A redo returns what the undo parked, edits and all; only the first forward creates afresh. */
  private async restoreOr(
    manifest: WorkspaceEditJournalManifest,
    undoSlot: string,
    relativePath: string,
    fresh: WorkspaceEditProgramStep,
  ): Promise<WorkspaceEditProgramStep> {
    if (!(await this.journalPathExists(manifest, undoSlot))) return fresh

    return { from: journalPathRef(undoSlot), kind: 'move', to: workspacePathRef(relativePath) }
  }

  private addRenameForwardSteps(
    leg: Extract<WorkspaceEditPreparedLeg, { kind: 'rename' }>,
    steps: WorkspaceEditProgramStep[],
  ) {
    if (leg.destinationExists && leg.overwrite) {
      steps.push({
        from: workspacePathRef(leg.newPath),
        kind: 'move',
        to: journalPathRef(leg.reservedPath!),
      })
    }

    steps.push({
      from: workspacePathRef(leg.oldPath),
      kind: 'move',
      to: workspacePathRef(leg.newPath),
    })
  }

  async reverseProgram(manifest: WorkspaceEditJournalManifest) {
    const steps: WorkspaceEditProgramStep[] = []

    for (const leg of manifest.legs.toReversed()) {
      if (leg.kind === 'write') {
        steps.push(writeStep(leg))
        continue
      }
      if (leg.kind === 'copy') {
        steps.push(parkStep(leg.newPath, leg.undoSlot))
        continue
      }
      if (leg.noOp) continue
      if (leg.kind === 'create') {
        steps.push(parkStep(leg.path, leg.undoSlot))
        if (leg.reservedPath && (await this.journalPathExists(manifest, leg.reservedPath))) {
          steps.push({
            from: journalPathRef(leg.reservedPath),
            kind: 'move',
            to: workspacePathRef(leg.path),
          })
        }
        continue
      }
      if (leg.kind === 'rename') {
        steps.push({
          from: workspacePathRef(leg.newPath),
          kind: 'move',
          to: workspacePathRef(leg.oldPath),
        })
        if (leg.reservedPath && (await this.journalPathExists(manifest, leg.reservedPath))) {
          steps.push({
            from: journalPathRef(leg.reservedPath),
            kind: 'move',
            to: workspacePathRef(leg.newPath),
          })
        }
        continue
      }

      steps.push({
        from: journalPathRef(leg.reservedPath!),
        kind: 'move',
        to: workspacePathRef(leg.path),
      })
    }

    return steps
  }

  async executeProgram(
    manifest: WorkspaceEditJournalManifest,
    steps: readonly WorkspaceEditProgramStep[],
    direction: 'forward' | 'reverse',
    transitionId: string,
  ): Promise<ProgramExecution> {
    const executed: WorkspaceEditRecoveryStep[] = []

    for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
      const step = steps[stepIndex]!
      const guards = await this.intentGuards(manifest, step, direction)
      await this.assertIntentGuards(manifest, guards.before)
      await this.journalOf(manifest.operationId).append(manifest.operationId, {
        after: guards.after,
        before: guards.before,
        direction,
        step,
        stepIndex,
        transitionId,
        type: 'intent',
      })
      executed.push({ direction, step })
      try {
        await this.applyStep(manifest, step, direction)
        await this.assertIntentGuards(manifest, guards.after)
        await this.journalOf(manifest.operationId).append(manifest.operationId, {
          stepIndex,
          transitionId,
          type: 'complete',
        })
      } catch (error) {
        const beforeStillMatches = await this.intentGuardsCurrentlyMatch(manifest, guards.before)
        const failedSteps = beforeStillMatches ? executed.slice(0, -1) : executed
        return { error, ok: false, remaining: steps.slice(stepIndex), steps: failedSteps }
      }
    }

    return { ok: true, steps: executed }
  }

  async compensate(
    manifest: WorkspaceEditJournalManifest,
    executed: readonly WorkspaceEditRecoveryStep[],
    transitionId: string,
  ): Promise<CompensationResult> {
    return this.executeRecoveryProgram(
      manifest,
      executed.map(invertRecoveryStep).reverse(),
      transitionId,
      true,
    )
  }

  async executeRecoveryProgram(
    manifest: WorkspaceEditJournalManifest,
    program: readonly WorkspaceEditRecoveryStep[],
    transitionId: string,
    reverseStepIndexes = false,
  ) {
    for (let index = 0; index < program.length; index += 1) {
      const current = program[index]!
      try {
        const guards = await this.intentGuards(manifest, current.step, current.direction)
        await this.assertIntentGuards(manifest, guards.before)
        await this.applyStep(manifest, current.step, current.direction)
        await this.assertIntentGuards(manifest, guards.after)
        await this.journalOf(manifest.operationId).append(manifest.operationId, {
          stepIndex: reverseStepIndexes ? program.length - index - 1 : index,
          transitionId,
          type: 'compensated',
        })
      } catch {
        return { ok: false as const, remaining: program.slice(index) }
      }
    }

    return { ok: true as const }
  }

  async preflightRecovery(
    manifest: WorkspaceEditJournalManifest,
    program: readonly WorkspaceEditRecoveryStep[],
  ) {
    await this.preflightProgram(manifest, program)
  }

  async preflightProgram(
    manifest: WorkspaceEditJournalManifest,
    program: readonly WorkspaceEditRecoveryStep[],
  ) {
    const existence = new Map<string, boolean>()
    for (const recovery of program) {
      await this.assertStepMutationPaths(manifest, recovery.step)
      await this.preflightStep(manifest, recovery, existence)
    }
  }

  private async preflightStep(
    manifest: WorkspaceEditJournalManifest,
    recovery: WorkspaceEditRecoveryStep,
    existence: Map<string, boolean>,
  ) {
    const step = recovery.step
    if (step.kind === 'write') {
      const target = this.resources.workspaceTarget(manifest, step.path)
      if (await this.virtualPathExists(target, existence)) return
      throw new FsError('WORKSPACE_EDIT_STALE')
    }
    if (step.kind === 'create') {
      const target = this.resources.workspaceTarget(manifest, step.path)
      if (await this.virtualPathExists(target, existence)) throw occupiedError(step.path)
      existence.set(target, true)
      return
    }
    if (step.kind === 'remove') {
      const target = this.resources.workspaceTarget(manifest, step.path)
      if (!(await this.virtualPathExists(target, existence))) {
        throw new FsError('WORKSPACE_EDIT_STALE')
      }
      existence.set(target, false)
      return
    }

    const source = this.resolvePathReference(manifest, step.from)
    const destination = this.resolvePathReference(manifest, step.to)
    if (!(await this.virtualPathExists(source, existence))) {
      throw new FsError('WORKSPACE_EDIT_STALE')
    }
    if (await this.virtualPathExists(destination, existence)) throw occupiedReferenceError(step.to)
    if (step.kind === 'move') existence.set(source, false)
    existence.set(destination, true)
  }

  private async virtualPathExists(target: string, existence: Map<string, boolean>) {
    const known = existence.get(target)
    if (known !== undefined) return known

    const exists = await this.resources.pathExists(target)
    existence.set(target, exists)
    return exists
  }

  private async applyStep(
    manifest: WorkspaceEditJournalManifest,
    step: WorkspaceEditProgramStep,
    direction: 'forward' | 'reverse',
  ) {
    await this.assertStepMutationPaths(manifest, step)
    if (step.kind === 'move') {
      await this.movePath(manifest, step)
      return
    }
    if (step.kind === 'copy') {
      await this.copyPath(manifest, step)
      return
    }
    if (step.kind === 'create') {
      await this.createEmptyPath(manifest, step.path, step.folder ?? false)
      return
    }
    if (step.kind === 'remove') {
      await this.removeWorkspacePath(manifest, step.path)
      return
    }

    await this.applyWrite(manifest, step, direction)
  }

  private async intentGuards(
    manifest: WorkspaceEditJournalManifest,
    step: WorkspaceEditProgramStep,
    direction: 'forward' | 'reverse',
  ) {
    const mode: ReadMode = step.kind === 'write' ? 'content' : 'entry'
    const references = stepReferences(step)
    const before = await Promise.all(
      references.map((reference) => this.intentPathGuard(manifest, reference, mode)),
    )
    const after = await this.expectedIntentAfter(manifest, step, direction, before)
    return { after, before }
  }

  private async expectedIntentAfter(
    manifest: WorkspaceEditJournalManifest,
    step: WorkspaceEditProgramStep,
    direction: 'forward' | 'reverse',
    before: readonly WorkspaceEditIntentPathGuard[],
  ): Promise<readonly WorkspaceEditIntentPathGuard[]> {
    if (step.kind === 'move') {
      const source = before[0]!
      const sameDevice = await this.movesWithinDevice(manifest, step)
      return [
        { exists: false, reference: step.from },
        sameDevice
          ? { ...source, reference: step.to }
          : { exists: true, reference: step.to, type: source.type },
      ]
    }
    if (step.kind === 'copy') {
      return [before[0]!, { exists: true, reference: step.to, type: before[0]!.type }]
    }
    if (step.kind === 'create' && step.folder) {
      return [{ exists: true, reference: workspacePathRef(step.path), type: 'directory' }]
    }
    if (step.kind === 'create') {
      return [
        {
          exists: true,
          reference: workspacePathRef(step.path),
          size: 0,
          type: 'file',
          version: hashBytes(new Uint8Array()),
        },
      ]
    }
    if (step.kind === 'remove') {
      return [{ exists: false, reference: workspacePathRef(step.path) }]
    }

    const stage = direction === 'forward' ? step.afterStage : step.beforeStage
    const bytes = await this.journalOf(manifest.operationId).readStage(manifest.operationId, stage)
    return [
      {
        exists: true,
        mode: direction === 'reverse' ? step.beforeMode : before[0]?.mode,
        reference: workspacePathRef(step.path),
        size: bytes.byteLength,
        type: 'file',
        version: hashBytes(bytes),
      },
    ]
  }

  private async intentPathGuard(
    manifest: WorkspaceEditJournalManifest,
    reference: string,
    mode: ReadMode,
  ): Promise<WorkspaceEditIntentPathGuard> {
    const target = reference.startsWith('workspace:')
      ? await this.resources.resolveTarget(
          this.resources.workspaceAbsolute(manifest),
          reference.slice('workspace:'.length),
        )
      : this.resolvePathReference(manifest, reference)
    const stats = await statOptionalVia(this.driver.lstat, target)
    if (!stats) return { exists: false, reference }
    const type = resourceType(stats)
    if (!type) throw new FsError('WORKSPACE_EDIT_STALE')
    if (mode === 'entry') return { dev: stats.dev, exists: true, ino: stats.ino, reference, type }
    if (type !== 'file') throw new FsError('WORKSPACE_EDIT_STALE')
    const bytes = await this.driver.readFile(target)
    return {
      dev: stats.dev,
      exists: true,
      ino: stats.ino,
      mode: stats.mode,
      mtimeMs: stats.mtimeMs,
      reference,
      size: stats.size,
      type,
      version: hashBytes(bytes),
    }
  }

  async intentGuardsCurrentlyMatch(
    manifest: WorkspaceEditJournalManifest,
    guards: readonly WorkspaceEditIntentPathGuard[],
  ) {
    try {
      await this.assertIntentGuards(manifest, guards)
      return true
    } catch {
      return false
    }
  }

  private async assertIntentGuards(
    manifest: WorkspaceEditJournalManifest,
    guards: readonly WorkspaceEditIntentPathGuard[],
  ) {
    for (const expected of guards) {
      const mode: ReadMode = expected.version === undefined ? 'entry' : 'content'
      const actual = await this.intentPathGuard(manifest, expected.reference, mode)
      if (!intentGuardMatches(expected, actual)) throw new FsError('WORKSPACE_EDIT_STALE')
    }
  }

  private async assertStepMutationPaths(
    manifest: WorkspaceEditJournalManifest,
    step: WorkspaceEditProgramStep,
  ) {
    const workspace = this.resources.workspaceAbsolute(manifest)
    for (const reference of stepReferences(step)) {
      if (reference.startsWith('workspace:')) {
        await this.resources.resolveTarget(workspace, reference.slice('workspace:'.length))
        continue
      }

      const target = this.resolvePathReference(manifest, reference)
      const parent = await this.driver.lstat(path.dirname(target))
      if (parent.isSymbolicLink() || !parent.isDirectory()) {
        throw new FsError('WORKSPACE_EDIT_STALE')
      }
      const stats = await statOptionalVia(this.driver.lstat, target)
      if (stats?.isSymbolicLink()) throw new FsError('WORKSPACE_EDIT_STALE')
    }
  }

  /** A rename keeps the inode; between drives the resource is copied, so only its type survives. */
  private async movesWithinDevice(
    manifest: WorkspaceEditJournalManifest,
    step: Extract<WorkspaceEditProgramStep, { kind: 'move' }>,
  ) {
    const from = this.resolvePathReference(manifest, step.from)
    const to = this.resolvePathReference(manifest, step.to)
    const source = await statOptionalVia(this.driver.lstat, from)
    if (!source) return true

    return source.dev === (await this.driver.stat(path.dirname(to))).dev
  }

  private async movePath(
    manifest: WorkspaceEditJournalManifest,
    step: Extract<WorkspaceEditProgramStep, { kind: 'move' }>,
  ) {
    const from = this.resolvePathReference(manifest, step.from)
    const to = this.resolvePathReference(manifest, step.to)
    if (await this.movesWithinDevice(manifest, step)) {
      await this.driver.rename(from, to)
    } else {
      await this.copyIntoPlace(manifest, from, to, step.to)
      await this.driver.rm(from, { force: false, recursive: true })
    }
    await this.fsyncDirectories(path.dirname(from), path.dirname(to))
  }

  private async copyPath(
    manifest: WorkspaceEditJournalManifest,
    step: Extract<WorkspaceEditProgramStep, { kind: 'copy' }>,
  ) {
    const from = this.resolvePathReference(manifest, step.from)
    const to = this.resolvePathReference(manifest, step.to)
    await this.copyIntoPlace(manifest, from, to, step.to)
    await fsyncVia(this.driver.open, path.dirname(to))
  }

  /** Copies beside the destination and renames into place, so a crash never leaves half a copy there. */
  private async copyIntoPlace(
    manifest: WorkspaceEditJournalManifest,
    from: string,
    to: string,
    toReference: string,
  ) {
    const temporary = path.join(path.dirname(to), `.${path.basename(to)}.${randomUUID()}.partial`)
    if (toReference.startsWith('workspace:')) {
      const relative = path.posix.join(
        path.posix.dirname(toReference.slice('workspace:'.length)),
        path.basename(temporary),
      )
      this.changes.addTransactionPaths(manifest.operationId, [
        joinRelative(manifest.workspace, relative),
      ])
    }
    let placed = false
    try {
      await this.driver.cp(from, temporary, {
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
        recursive: true,
        verbatimSymlinks: true,
      })
      await this.syncTree(temporary)
      await this.driver.rename(temporary, to)
      placed = true
    } finally {
      if (!placed) await this.driver.rm(temporary, { force: true, recursive: true })
    }
  }

  private async syncTree(target: string): Promise<void> {
    const stats = await this.driver.lstat(target)
    if (stats.isSymbolicLink()) return
    if (stats.isDirectory()) {
      const entries = await this.driver.readdir(target, { withFileTypes: true })
      for (const entry of entries) await this.syncTree(path.join(target, entry.name))
    }
    await fsyncVia(this.driver.open, target)
  }

  private async createEmptyPath(
    manifest: WorkspaceEditJournalManifest,
    relativePath: string,
    folder: boolean,
  ) {
    const target = this.resources.workspaceTarget(manifest, relativePath)
    if (folder) {
      await this.driver.mkdir(target, { mode: 0o755, recursive: false })
    } else {
      await this.driver.writeFile(target, new Uint8Array(), { flag: 'wx', mode: 0o600 })
    }
    await fsyncVia(this.driver.open, target)
    await fsyncVia(this.driver.open, path.dirname(target))
  }

  /** Compensation only: removes an empty created resource or a copy this operation made. */
  private async removeWorkspacePath(manifest: WorkspaceEditJournalManifest, relativePath: string) {
    const target = this.resources.workspaceTarget(manifest, relativePath)
    const stats = await this.driver.lstat(target)
    await this.driver.rm(target, { force: false, recursive: stats.isDirectory() })
    await fsyncVia(this.driver.open, path.dirname(target))
  }

  private async applyWrite(
    manifest: WorkspaceEditJournalManifest,
    step: Extract<WorkspaceEditProgramStep, { kind: 'write' }>,
    direction: 'forward' | 'reverse',
  ) {
    const target = this.resources.workspaceTarget(manifest, step.path)
    const stage = direction === 'forward' ? step.afterStage : step.beforeStage
    const bytes = await this.journalOf(manifest.operationId).readStage(manifest.operationId, stage)
    const current = await this.driver.lstat(target)
    if (!current.isFile() || current.isSymbolicLink()) throw new FsError('WORKSPACE_EDIT_STALE')
    const temporary = atomicTemporaryPath(target)
    const mode = direction === 'reverse' ? step.beforeMode : current.mode
    const temporaryRelativePath = path.posix.join(
      path.posix.dirname(step.path),
      path.basename(temporary),
    )
    this.changes.addTransactionPaths(manifest.operationId, [
      joinRelative(manifest.workspace, temporaryRelativePath),
    ])

    await writeFileAtomic(target, bytes, {
      driver: this.driver,
      durability: 'fsync-all',
      mode,
      temporary,
    })
    if (direction !== 'reverse') return
    const beforeTime = new Date(step.beforeMtimeMs)
    await this.driver.utimes(target, beforeTime, beforeTime)
    await fsyncVia(this.driver.open, target)
  }

  resolvePathReference(manifest: WorkspaceEditJournalManifest, reference: string) {
    if (reference.startsWith('workspace:')) {
      return this.resources.workspaceTarget(manifest, reference.slice('workspace:'.length))
    }
    if (reference.startsWith('journal:')) {
      return this.journalOf(manifest.operationId).storedPath(
        manifest.operationId,
        reference.slice('journal:'.length),
      )
    }

    throw new FsError('WORKSPACE_EDIT_INVALID')
  }

  private async journalPathExists(manifest: WorkspaceEditJournalManifest, relativePath: string) {
    return this.resources.pathExists(
      this.journalOf(manifest.operationId).storedPath(manifest.operationId, relativePath),
    )
  }

  private async fsyncDirectories(...targets: string[]) {
    for (const target of new Set(targets)) await fsyncVia(this.driver.open, target)
  }
}

export type ProgramExecution =
  | {
      ok: true
      steps: readonly WorkspaceEditRecoveryStep[]
    }
  | {
      error: unknown
      ok: false
      remaining: readonly WorkspaceEditProgramStep[]
      steps: readonly WorkspaceEditRecoveryStep[]
    }

type CompensationResult =
  | { ok: true }
  | { ok: false; remaining: readonly WorkspaceEditRecoveryStep[] }

function occupiedReferenceError(reference: string) {
  if (!reference.startsWith('workspace:')) return new FsError('WORKSPACE_EDIT_STALE')

  return occupiedError(reference.slice('workspace:'.length))
}

function writeStep(
  leg: Extract<WorkspaceEditPreparedLeg, { kind: 'write' }>,
): WorkspaceEditProgramStep {
  return {
    afterStage: leg.afterStage,
    beforeMode: leg.beforeMode,
    beforeMtimeMs: leg.beforeMtimeMs,
    beforeStage: leg.beforeStage,
    kind: 'write',
    path: leg.path,
  }
}

function copyStep(
  leg: Extract<WorkspaceEditPreparedLeg, { kind: 'copy' }>,
): WorkspaceEditProgramStep {
  return { from: workspacePathRef(leg.oldPath), kind: 'copy', to: workspacePathRef(leg.newPath) }
}

function parkStep(relativePath: string, undoSlot: string): WorkspaceEditProgramStep {
  return { from: workspacePathRef(relativePath), kind: 'move', to: journalPathRef(undoSlot) }
}

export function invertRecoveryStep(recovery: WorkspaceEditRecoveryStep): WorkspaceEditRecoveryStep {
  const direction = recovery.direction === 'forward' ? 'reverse' : 'forward'
  const step = recovery.step
  if (step.kind === 'move') {
    return { direction, step: { from: step.to, kind: 'move', to: step.from } }
  }
  if (step.kind === 'create') {
    return { direction, step: { kind: 'remove', path: step.path } }
  }
  if (step.kind === 'copy') {
    return { direction, step: { kind: 'remove', path: step.to.slice('workspace:'.length) } }
  }
  if (step.kind === 'remove') {
    return { direction, step: { kind: 'create', path: step.path } }
  }

  return { direction, step }
}

function stepReferences(step: WorkspaceEditProgramStep) {
  if (step.kind === 'move' || step.kind === 'copy') return [step.from, step.to]

  return [workspacePathRef(step.path)]
}

function intentGuardMatches(
  expected: WorkspaceEditIntentPathGuard,
  actual: WorkspaceEditIntentPathGuard,
) {
  if (expected.exists !== actual.exists) return false
  if (!expected.exists) return true
  if (!actual.exists) return false
  if (!optionalGuardFieldMatches(expected.dev, actual.dev)) return false
  if (!optionalGuardFieldMatches(expected.ino, actual.ino)) return false
  if (!optionalGuardFieldMatches(expected.mode, actual.mode)) return false
  if (!optionalGuardFieldMatches(expected.size, actual.size)) return false
  if (!optionalGuardFieldMatches(expected.version, actual.version)) return false
  if (!optionalGuardFieldMatches(expected.type, actual.type)) return false
  if (expected.mtimeMs === undefined) return true
  if (actual.mtimeMs === undefined) return false

  return Math.abs(expected.mtimeMs - actual.mtimeMs) <= 1
}

function optionalGuardFieldMatches<T>(expected: T | undefined, actual: T | undefined) {
  if (expected === undefined) return true

  return expected === actual
}

export function recoveryPaths(program: readonly WorkspaceEditRecoveryStep[]) {
  const paths = new Set<string>()
  for (const recovery of program) {
    const step = recovery.step
    if (step.kind === 'move' || step.kind === 'copy') {
      addWorkspaceReferencePath(paths, step.from)
      addWorkspaceReferencePath(paths, step.to)
      continue
    }

    paths.add(step.path)
  }

  return Array.from(paths).sort()
}

function addWorkspaceReferencePath(paths: Set<string>, reference: string) {
  if (!reference.startsWith('workspace:')) return
  paths.add(reference.slice('workspace:'.length))
}

function workspacePathRef(relativePath: string) {
  return `workspace:${relativePath}`
}

function journalPathRef(relativePath: string) {
  return `journal:${relativePath}`
}
