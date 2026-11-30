import { FsError } from './errors'
import { statOptionalVia } from './mutation-target'
import { isSameOrDescendant, toPosix } from './path'
import type {
  WorkspaceEditJournalGuard,
  WorkspaceEditJournalManifest,
} from './workspace-edit-journal'
import type { WorkspaceResourceType } from '@workspace/contracts'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import path from 'node:path'

import type { WorkspacePaths } from './path'
import type { WorkspaceEditFileSystemDriver } from './workspace-edit-journal'
import type { WorkspaceEditJournals } from './workspace-edit-journals'
export class WorkspaceEditResources {
  private readonly paths: WorkspacePaths
  private readonly driver: WorkspaceEditFileSystemDriver
  private readonly journals: WorkspaceEditJournals

  constructor(
    paths: WorkspacePaths,
    driver: WorkspaceEditFileSystemDriver,
    journals: WorkspaceEditJournals,
  ) {
    this.paths = paths
    this.driver = driver
    this.journals = journals
  }

  async readActual(
    workspaceAbsolute: string,
    relativePath: string,
    mode: ReadMode = 'content',
  ): Promise<ActualResource> {
    const absolutePath = await this.resolveTarget(workspaceAbsolute, relativePath)
    const stats = await statOptionalVia(this.driver.lstat, absolutePath)
    if (!stats) return { exists: false, path: relativePath }
    if (stats.isSymbolicLink()) throw new FsError('WORKSPACE_EDIT_INVALID')
    if (mode === 'entry') return entryResource(relativePath, stats)
    if (!stats.isFile()) throw new FsError('WORKSPACE_EDIT_INVALID')

    const bytes = await this.driver.readFile(absolutePath)
    return {
      bytes,
      dev: stats.dev,
      exists: true,
      ino: stats.ino,
      mode: stats.mode,
      mtimeMs: stats.mtimeMs,
      path: relativePath,
      size: stats.size,
      type: 'file',
      version: hashBytes(bytes),
    }
  }

  async resolveWorkspace(input: string) {
    const target = this.paths.resolve(input)
    const stats = await this.driver.lstat(target.absolutePath)
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw new FsError('WORKSPACE_EDIT_INVALID')
    const canonical = await this.driver.realpath(target.absolutePath)
    this.paths.assertRealInside(canonical)
    const expected = toPosix(path.relative(this.paths.workspaceRootReal, canonical))
    if (expected !== target.relativePath) throw new FsError('WORKSPACE_EDIT_INVALID')

    return canonical
  }

  async resolveTarget(workspaceAbsolute: string, relativePath: string) {
    assertRelativeWorkspaceEditPath(relativePath)
    const target = path.resolve(workspaceAbsolute, relativePath)
    assertInside(workspaceAbsolute, target)
    await this.assertNotJournalTarget(target)
    await this.assertRealParentInside(workspaceAbsolute, target)
    return target
  }

  canonicalMutationPath(input: string) {
    const absolutePath = path.resolve(input)
    assertInside(this.paths.workspaceRootReal, absolutePath)
    return absolutePath
  }

  /** A journal must never be staged into itself, nor a resource moved inside one. */
  private async assertNotJournalTarget(target: string) {
    if (target.split(path.sep).some((segment) => this.journals.internalNames.includes(segment))) {
      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
    for (const journal of this.journals.known()) {
      const journalRoot = await this.driver.realpath(journal.root).catch(() => journal.root)
      if (!pathsOverlap(journalRoot, target)) continue

      throw new FsError('WORKSPACE_EDIT_INVALID')
    }
  }

  private async assertRealParentInside(workspaceAbsolute: string, target: string) {
    let candidate = target

    while (true) {
      const stats = await statOptionalVia(this.driver.lstat, candidate)
      if (stats) {
        if (stats.isSymbolicLink()) throw new FsError('WORKSPACE_EDIT_INVALID')
        // ENOTDIR reads as missing, so a path under a file is refused here, before prepare stages it.
        if (candidate !== target && !stats.isDirectory())
          throw ancestorNotDirectoryError(workspaceAbsolute, candidate)
        const canonical = await this.driver.realpath(candidate)
        assertInside(workspaceAbsolute, canonical)
      }

      if (candidate === workspaceAbsolute) return
      candidate = path.dirname(candidate)
    }
  }

  async revalidateGuards(manifest: WorkspaceEditJournalManifest) {
    await this.assertGuardsMatch(manifest, manifest.guards)
  }

  private async assertGuardsMatch(
    manifest: WorkspaceEditJournalManifest,
    guards: readonly WorkspaceEditJournalGuard[],
  ) {
    const workspace = this.workspaceAbsolute(manifest)
    for (const guard of guards) {
      const mode = guardReadMode(guard, manifestReadMode(manifest))
      const actual = await this.readActual(workspace, guard.path, mode)
      if (!guard.exists && actual.exists) throw occupiedError(guard.path)
      if (!guardMatches(guard, actual)) throw new FsError('WORKSPACE_EDIT_STALE')
    }
  }

  async revalidateRecordedGuards(
    manifest: WorkspaceEditJournalManifest,
    guards: readonly WorkspaceEditJournalGuard[],
  ) {
    if (guards.length === 0 && manifest.affectedPaths.length > 0) {
      throw new FsError('WORKSPACE_EDIT_STALE')
    }

    await this.assertGuardsMatch(manifest, guards)
  }

  async snapshotCurrentGuards(manifest: WorkspaceEditJournalManifest) {
    const workspace = this.workspaceAbsolute(manifest)
    const mode = manifestReadMode(manifest)
    const guards: WorkspaceEditJournalGuard[] = []
    for (const relativePath of manifest.affectedPaths) {
      guards.push(actualGuard(await this.readActual(workspace, relativePath, mode)))
    }

    return guards
  }

  async snapshotRecoveryGuards(manifest: WorkspaceEditJournalManifest) {
    try {
      return await this.snapshotCurrentGuards(manifest)
    } catch {
      return []
    }
  }

  workspaceTarget(manifest: WorkspaceEditJournalManifest, relativePath: string) {
    const workspace = this.workspaceAbsolute(manifest)
    const target = path.resolve(workspace, relativePath)
    assertInside(workspace, target)
    return target
  }

  workspaceAbsolute(manifest: WorkspaceEditJournalManifest) {
    const workspace = path.resolve(this.paths.workspaceRootReal, manifest.workspace)
    assertInside(this.paths.workspaceRootReal, workspace)
    return workspace
  }

  async pathExists(target: string) {
    return (await statOptionalVia(this.driver.lstat, target)) !== null
  }

  /** Stops walking once past `limit`: the quota check only needs to know it was exceeded. */
  async measureTree(absolutePath: string, limit: number) {
    let total = 0
    const pending = [absolutePath]
    while (pending.length > 0) {
      const directory = pending.pop()!
      for (const entry of await this.driver.readdir(directory, { withFileTypes: true })) {
        const child = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          pending.push(child)
          continue
        }
        total += (await this.driver.lstat(child)).size
        if (total > limit) return total
      }
    }

    return total
  }
}

export type ActualResource =
  | {
      exists: false
      path: string
    }
  | {
      bytes: Buffer
      dev: number
      exists: true
      ino: number
      mode: number
      mtimeMs: number
      path: string
      size: number
      type: 'file'
      version: string
    }
  | EntryResource

/** A resource read for identity only: no bytes, so a directory or a large file costs one lstat. */
type EntryResource = {
  bytes?: undefined
  dev: number
  entry: true
  exists: true
  ino: number
  mode: number
  mtimeMs: number
  path: string
  size: number
  type: WorkspaceResourceType
  version?: undefined
}

export type ReadMode = 'content' | 'entry'

export function actualGuard(actual: ActualResource): WorkspaceEditJournalGuard {
  if (!actual.exists) return { exists: false, path: actual.path }
  if (actual.version === undefined) {
    return { exists: true, guard: 'entry', path: actual.path, type: actual.type }
  }

  return {
    dev: actual.dev,
    exists: true,
    ino: actual.ino,
    mode: actual.mode,
    mtimeMs: actual.mtimeMs,
    path: actual.path,
    size: actual.size,
    version: actual.version,
  }
}

function guardMatches(guard: WorkspaceEditJournalGuard, actual: ActualResource) {
  if (!guard.exists) return !actual.exists
  if (!actual.exists) return false
  if ('guard' in guard) return guard.type === actual.type
  if (guard.dev !== actual.dev || guard.ino !== actual.ino) return false
  if (guard.mode !== actual.mode || guard.size !== actual.size) return false
  if (guard.version !== actual.version) return false

  return Math.abs(guard.mtimeMs - actual.mtimeMs) <= 1
}

function entryResource(relativePath: string, stats: Stats): EntryResource {
  const type = resourceType(stats)
  if (!type) throw new FsError('WORKSPACE_EDIT_INVALID')

  return {
    dev: stats.dev,
    entry: true,
    exists: true,
    ino: stats.ino,
    mode: stats.mode,
    mtimeMs: stats.mtimeMs,
    path: relativePath,
    size: stats.size,
    type,
  }
}

export function resourceType(stats: Stats): WorkspaceResourceType | null {
  if (stats.isSymbolicLink()) return null
  if (stats.isDirectory()) return 'directory'
  if (stats.isFile()) return 'file'

  return null
}

/** File operations guard on identity; everything else guards on content. */
export function manifestReadMode(manifest: WorkspaceEditJournalManifest): ReadMode {
  return manifest.category === 'file-operation' ? 'entry' : 'content'
}

function guardReadMode(guard: WorkspaceEditJournalGuard, fallback: ReadMode): ReadMode {
  if (!guard.exists) return fallback
  return 'guard' in guard ? 'entry' : 'content'
}

function ancestorNotDirectoryError(workspaceAbsolute: string, ancestor: string) {
  return new FsError('WORKSPACE_EDIT_INVALID', undefined, undefined, {
    internal: { ancestorNotDirectory: toPosix(path.relative(workspaceAbsolute, ancestor)) },
  })
}

export function occupiedError(relativePath: string) {
  return new FsError(
    'WORKSPACE_EDIT_TARGET_OCCUPIED',
    `${relativePath} already exists`,
    undefined,
    {
      fix: `Move or rename ${relativePath}, then try again.`,
      why: 'Nothing is ever overwritten to restore or place a file.',
    },
  )
}

export function hashBytes(bytes: Uint8Array) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

function assertRelativeWorkspaceEditPath(input: string) {
  if (!input || input.includes('\\') || input.includes('\0')) {
    throw new FsError('WORKSPACE_EDIT_INVALID')
  }
  if (path.posix.isAbsolute(input) || input === '.' || input === '..') {
    throw new FsError('WORKSPACE_EDIT_INVALID')
  }
  if (input.startsWith('../') || path.posix.normalize(input) !== input) {
    throw new FsError('WORKSPACE_EDIT_INVALID')
  }
}

function assertInside(root: string, target: string) {
  if (isSameOrDescendant(root, target)) return

  throw new FsError('WORKSPACE_EDIT_INVALID')
}

export function pathsOverlap(left: string, right: string) {
  return isSameOrDescendant(left, right) || isSameOrDescendant(right, left)
}

export function joinRelative(prefix: string, relativePath: string) {
  if (!prefix) return relativePath
  return `${prefix}/${relativePath}`
}
