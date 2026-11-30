import type { WatchServerMessage } from './contracts'
import { FsError } from './errors'
import { statOptionalVia } from './mutation-target'
import { fileVersion } from './io/version'
import type {
  WorkspaceEditJournalManifest,
  WorkspaceEditPreparedLeg,
} from './workspace-edit-journal'
import { hashBytes, joinRelative, manifestReadMode } from './workspace-edit-resources'
import {
  fileOperationWriteId,
  isProvisionalWorkspaceEditState,
  type WorkspaceEditResult,
  type WorkspaceEditResultEntry,
} from '@workspace/contracts'

import type { FileChangeHub } from './watch/service'
import type { WorkspaceEditFileSystemDriver } from './workspace-edit-journal'
import type { WorkspaceEditResources } from './workspace-edit-resources'
export class WorkspaceEditPublication {
  private readonly driver: WorkspaceEditFileSystemDriver
  private readonly resources: WorkspaceEditResources
  private readonly changes: Pick<
    FileChangeHub,
    | 'beginTransaction'
    | 'finishTransaction'
    | 'forgetTransactionResults'
    | 'recordTransactionResults'
  >
  private readonly serverEpoch: string

  constructor(
    driver: WorkspaceEditFileSystemDriver,
    resources: WorkspaceEditResources,
    changes: Pick<
      FileChangeHub,
      | 'beginTransaction'
      | 'finishTransaction'
      | 'forgetTransactionResults'
      | 'recordTransactionResults'
    >,
    serverEpoch: string,
  ) {
    this.driver = driver
    this.resources = resources
    this.changes = changes
    this.serverEpoch = serverEpoch
  }

  async publishTransitionOutcome(next: WorkspaceEditJournalManifest) {
    if (isProvisionalWorkspaceEditState(next.state)) return
    if (next.state === 'released' || next.state === 'aborted') {
      this.changes.forgetTransactionResults(next.operationId)
    } else {
      await this.recordTransactionResults(next)
    }
    if (next.state === 'partial') {
      this.changes.finishTransaction(
        next.operationId,
        'publish',
        this.invalidationEvents(next, next.unrecoveredPaths),
      )
      return
    }
    if (next.eventPublication === 'published') {
      this.changes.finishTransaction(
        next.operationId,
        'publish',
        await this.safeSemanticEvents(next),
      )
      return
    }
    this.changes.finishTransaction(next.operationId, 'drop')
  }

  private async recordTransactionResults(manifest: WorkspaceEditJournalManifest) {
    const entries = await this.resultEntries(manifest, semanticOperationPaths(manifest.legs))
    const results = entries.map((entry) => ({
      exists: entry.exists,
      path: joinRelative(manifest.workspace, entry.path),
      version: entry.exists && entry.type === 'file' ? entry.version : undefined,
    }))
    this.changes.recordTransactionResults(manifest.operationId, manifest.generation, results)
  }

  private async safeSemanticEvents(manifest: WorkspaceEditJournalManifest) {
    try {
      return await this.semanticEvents(manifest)
    } catch {
      return this.invalidationEvents(manifest, manifest.affectedPaths)
    }
  }

  private invalidationEvents(
    manifest: WorkspaceEditJournalManifest,
    relativePaths: readonly string[],
  ) {
    return relativePaths.map((relativePath) => ({
      origin: 'workspace-edit' as const,
      path: joinRelative(manifest.workspace, relativePath),
      type: 'changed' as const,
      writeId: manifest.operationId,
    }))
  }

  async result(manifest: WorkspaceEditJournalManifest): Promise<WorkspaceEditResult> {
    return {
      affectedPaths: manifest.affectedPaths,
      entries: await this.resultEntries(manifest),
      eventPublication: manifest.eventPublication,
      generation: manifest.generation,
      operationId: manifest.operationId,
      recoveryTarget: manifest.recoveryTarget,
      rolledBackPaths: manifest.rolledBackPaths,
      serverEpoch: this.serverEpoch,
      state: manifest.state,
      unrecoveredPaths: manifest.unrecoveredPaths,
    }
  }

  private async resultEntries(
    manifest: WorkspaceEditJournalManifest,
    relativePaths: readonly string[] = manifest.affectedPaths,
  ) {
    const entries: WorkspaceEditResultEntry[] = []
    for (const relativePath of relativePaths) {
      const entry = await this.resultEntry(manifest, relativePath)
      if (entry) entries.push(entry)
    }
    return entries
  }

  private async resultEntry(
    manifest: WorkspaceEditJournalManifest,
    relativePath: string,
  ): Promise<WorkspaceEditResultEntry | null> {
    try {
      const target = await this.resources.resolveTarget(
        this.resources.workspaceAbsolute(manifest),
        relativePath,
      )
      const stats = await statOptionalVia(this.driver.lstat, target)
      if (!stats) return { exists: false, path: relativePath }
      if (stats.isSymbolicLink()) return null
      if (stats.isDirectory()) {
        return { exists: true, mtimeMs: stats.mtimeMs, path: relativePath, type: 'directory' }
      }
      if (!stats.isFile()) return null
      // A file operation never reads contents: its entries carry the stat version the tree uses.
      const version =
        manifestReadMode(manifest) === 'entry'
          ? fileVersion(stats)
          : hashBytes(await this.driver.readFile(target))
      return {
        exists: true,
        mtimeMs: stats.mtimeMs,
        path: relativePath,
        size: stats.size,
        type: 'file',
        version,
      }
    } catch {
      return null
    }
  }

  private async semanticEvents(manifest: WorkspaceEditJournalManifest) {
    if (manifest.category === 'file-operation') return this.fileOperationEvents(manifest)
    const semanticPaths = semanticOperationPaths(manifest.legs)
    const entries = await this.resultEntries(manifest, semanticPaths)
    if (entries.length !== semanticPaths.length) throw new FsError('WORKSPACE_EDIT_STALE')

    const initialByPath = new Map(manifest.guards.map((guard) => [guard.path, guard]))
    const workspacePrefix = manifest.workspace
    const events = []
    for (const entry of entries) {
      const relativePath = joinRelative(workspacePrefix, entry.path)
      const existedBefore = initialByPath.get(entry.path)?.exists ?? false
      if (!entry.exists && existedBefore) {
        events.push({
          origin: 'workspace-edit',
          path: relativePath,
          type: 'deleted' as const,
          writeId: manifest.operationId,
        })
        continue
      }
      if (!entry.exists) continue

      events.push({
        origin: 'workspace-edit',
        path: relativePath,
        type: existedBefore ? ('changed' as const) : ('created' as const),
        ...(entry.type === 'file' ? { version: entry.version } : {}),
        writeId: manifest.operationId,
      })
    }

    return events
  }

  /**
   * One event per leg in the direction that landed. A move is a `renamed` event, so a window
   * that has not moved its documents follows the file, and the one that has ignores it.
   */
  private async fileOperationEvents(manifest: WorkspaceEditJournalManifest) {
    const reverse = manifest.state === 'undone'
    const legs = reverse ? manifest.legs.toReversed() : manifest.legs
    const events: WatchServerMessage[] = []
    for (const change of legs.flatMap((leg) => legChanges(leg, reverse))) {
      const relativePath = joinRelative(manifest.workspace, change.path)
      const writeId = fileOperationWriteId(manifest.operationId, manifest.generation)
      if (change.type === 'renamed') {
        const oldPath = joinRelative(manifest.workspace, change.oldPath)
        events.push({
          oldPath,
          origin: 'workspace-edit',
          path: relativePath,
          type: 'renamed',
          writeId,
        })
        continue
      }
      if (change.type === 'deleted') {
        events.push({ origin: 'workspace-edit', path: relativePath, type: 'deleted', writeId })
        continue
      }
      const entry = await this.resultEntry(manifest, change.path)
      const version = entry?.exists && entry.type === 'file' ? { version: entry.version } : {}
      events.push({
        origin: 'workspace-edit',
        path: relativePath,
        type: 'created',
        writeId,
        ...version,
      })
    }

    return events
  }

  beginBarrier(manifest: WorkspaceEditJournalManifest) {
    this.changes.beginTransaction(
      manifest.operationId,
      manifest.affectedPaths.map((relativePath) => joinRelative(manifest.workspace, relativePath)),
    )
  }
}

type LegChange =
  | { readonly oldPath: string; readonly path: string; readonly type: 'renamed' }
  | { readonly path: string; readonly type: 'created' | 'deleted' }

function legChanges(leg: WorkspaceEditPreparedLeg, reverse: boolean): LegChange[] {
  const appeared = reverse ? 'deleted' : 'created'
  const vanished = reverse ? 'created' : 'deleted'
  if (leg.kind === 'write') return []
  if (leg.kind === 'copy') return [{ path: leg.newPath, type: appeared }]
  if (leg.noOp) return []
  if (leg.kind === 'create') return [{ path: leg.path, type: appeared }]
  if (leg.kind === 'delete') return [{ path: leg.path, type: vanished }]
  if (reverse) return [{ oldPath: leg.newPath, path: leg.oldPath, type: 'renamed' }]

  return [{ oldPath: leg.oldPath, path: leg.newPath, type: 'renamed' }]
}

export function semanticOperationPaths(legs: readonly WorkspaceEditPreparedLeg[]) {
  const paths = new Set<string>()
  for (const leg of legs) {
    if (leg.kind === 'write') {
      paths.add(leg.path)
      continue
    }
    if (leg.kind === 'copy') {
      paths.add(leg.newPath)
      continue
    }
    if (leg.noOp) continue
    if (leg.kind === 'rename') {
      paths.add(leg.oldPath)
      paths.add(leg.newPath)
      continue
    }

    paths.add(leg.path)
  }

  return Array.from(paths)
}
