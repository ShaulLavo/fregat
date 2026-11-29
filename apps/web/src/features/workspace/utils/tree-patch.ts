import { cloneTreeModel as cloneModel } from '@/lib/tree-model'
import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import type { TreeEntry } from '@/lib/file-system-types'
import { isDirectoryEntry } from '@/lib/file-system-types'
import { canonicalTreePath } from '@/lib/path-formatters'
import { moveTreeModelPaths, type TreeModel, type TreePathMove } from '@/lib/tree-model'

import {
  containerContentsLoaded,
  containerTreePath,
  entryName,
  workspacePathForTreePath,
} from '@/features/workspace/utils/entry-paths'

/** One filesystem change the tree shows before the server confirms it. Paths are tree paths. */
export type TreePatch =
  | {
      readonly kind: 'create'
      readonly rootPath: FilesystemPath
      readonly treePath: string
      readonly isFolder: boolean
    }
  | {
      readonly kind: 'move'
      readonly rootPath: FilesystemPath
      readonly moves: readonly TreePathMove[]
    }
  | {
      readonly kind: 'duplicate'
      readonly rootPath: FilesystemPath
      readonly from: string
      readonly to: string
      readonly isFolder: boolean
    }
  | {
      readonly kind: 'delete'
      readonly rootPath: FilesystemPath
      readonly treePaths: readonly string[]
    }

/** The model the server will hand back once the change has landed. */
export function applyTreePatch(model: TreeModel, patch: TreePatch): TreeModel {
  switch (patch.kind) {
    case 'create':
      return withEntry(model, patch.rootPath, patch.treePath, patch.isFolder ? 'directory' : 'file')
    case 'move':
      return moveTreeModelPaths(model, patch.rootPath, patch.moves)
    case 'duplicate':
      return withCopiedEntries(model, patch)
    case 'delete':
      return withoutEntries(model, patch.treePaths)
  }
}

/** Resource keys for supersession: every tree path the patch touches, scoped to its root. */
export function treePatchResources(patch: TreePatch): string[] {
  const paths = treePatchPaths(patch)
  return paths.map((treePath) => `${patch.rootPath}:${canonicalTreePath(treePath)}`)
}

export function treePatchPaths(patch: TreePatch): string[] {
  switch (patch.kind) {
    case 'create':
      return [patch.treePath]
    case 'delete':
      return Array.from(patch.treePaths)
    case 'move':
      return patch.moves.flatMap((move) => [move.fromTreePath, move.toTreePath])
    case 'duplicate':
      return [patch.from, patch.to]
  }
}

/**
 * Whether the confirmed model already shows the change. A destination inside a
 * directory the model has not loaded counts as settled: the server cannot list
 * it until that directory is expanded, and holding the intent would only time
 * it out.
 */
export function treePatchConfirmed(model: TreeModel, patch: TreePatch): boolean {
  switch (patch.kind) {
    case 'create':
      return destinationSettled(model, patch.treePath)
    case 'move':
      return patch.moves.every(
        (move) => !hasEntry(model, move.fromTreePath) && destinationSettled(model, move.toTreePath),
      )
    case 'duplicate':
      return destinationSettled(model, patch.to)
    case 'delete':
      return patch.treePaths.every((treePath) => !hasEntry(model, treePath))
  }
}

/** Reconciliation after response loss needs observed entries and observed absences. */
export function treePatchObserved(before: TreeModel, after: TreeModel, patch: TreePatch): boolean {
  const added = (path: string) => observedAbsent(before, path) && hasEntry(after, path)
  const removed = (path: string) => hasEntry(before, path) && observedAbsent(after, path)
  switch (patch.kind) {
    case 'create':
      return added(patch.treePath)
    case 'duplicate':
      return added(patch.to)
    case 'move':
      return patch.moves.every((move) => removed(move.fromTreePath) && added(move.toTreePath))
    case 'delete':
      return patch.treePaths.every(removed)
  }
}

function observedAbsent(model: TreeModel, treePath: string) {
  return (
    !hasEntry(model, treePath) &&
    containerContentsLoaded(model.loadedDirectoryPaths, containerTreePath(treePath, false))
  )
}

function destinationSettled(model: TreeModel, treePath: string) {
  if (hasEntry(model, treePath)) return true
  const container = containerTreePath(treePath, false)
  return !containerContentsLoaded(model.loadedDirectoryPaths, container)
}

function hasEntry(model: TreeModel, treePath: string) {
  return model.entriesByTreePath.has(canonicalTreePath(treePath))
}

function withEntry(
  model: TreeModel,
  rootPath: FilesystemPath,
  treePath: string,
  type: 'directory' | 'file',
): TreeModel {
  const canonicalPath = canonicalTreePath(treePath)
  if (model.entriesByTreePath.has(canonicalPath)) return model

  const next = cloneModel(model)
  next.entriesByTreePath.set(canonicalPath, syntheticEntry(rootPath, canonicalPath, type))
  next.paths.push(type === 'directory' ? `${canonicalPath}/` : canonicalPath)
  // An empty new folder has nothing to fetch, and a create inside it must not wait on a load.
  if (type === 'directory') next.loadedDirectoryPaths.add(canonicalPath)
  return next
}

function withCopiedEntries(
  model: TreeModel,
  patch: Extract<TreePatch, { kind: 'duplicate' }>,
): TreeModel {
  const from = canonicalTreePath(patch.from)
  const to = canonicalTreePath(patch.to)
  const source = model.entriesByTreePath.get(from)
  if (!source) return model
  if (model.entriesByTreePath.has(to)) return model

  const next = cloneModel(model)
  for (const [treePath, entry] of model.entriesByTreePath) {
    const copiedPath = copiedTreePath(treePath, from, to)
    if (!copiedPath) continue

    next.entriesByTreePath.set(copiedPath, copiedEntry(entry, patch.rootPath, copiedPath))
    next.paths.push(isDirectoryEntry(entry) ? `${copiedPath}/` : copiedPath)
    if (model.loadedDirectoryPaths.has(treePath)) next.loadedDirectoryPaths.add(copiedPath)
  }
  return next
}

function withoutEntries(model: TreeModel, treePaths: readonly string[]): TreeModel {
  const canonicalPaths = treePaths
    .map(canonicalTreePath)
    .filter((path) => model.entriesByTreePath.has(path))
  if (canonicalPaths.length === 0) return model

  const next = cloneModel(model)
  for (const path of model.entriesByTreePath.keys()) {
    if (!canonicalPaths.some((dir) => isSelfOrChild(path, dir))) continue

    next.entriesByTreePath.delete(path)
    next.loadedDirectoryPaths.delete(path)
    next.loadingDirectoryPaths.delete(path)
    next.errorByDirectoryPath.delete(path)
  }
  next.paths = next.paths.filter(
    (path) => !canonicalPaths.some((dir) => isSelfOrChild(canonicalTreePath(path), dir)),
  )
  return next
}

function copiedTreePath(treePath: string, from: string, to: string) {
  if (treePath === from) return to
  if (!treePath.startsWith(`${from}/`)) return null

  return `${to}${treePath.slice(from.length)}`
}

function copiedEntry(entry: TreeEntry, rootPath: FilesystemPath, treePath: string): TreeEntry {
  const { canonicalPath: _canonicalPath, children: _children, ...rest } = entry
  return {
    ...rest,
    name: entryName(treePath),
    path: workspacePathForTreePath(rootPath, treePath),
  }
}

function syntheticEntry(
  rootPath: FilesystemPath,
  treePath: string,
  type: 'directory' | 'file',
): TreeEntry {
  const now = Date.now()
  return {
    birthtimeMs: now,
    mtimeMs: now,
    name: entryName(treePath),
    path: filesystemPath(workspacePathForTreePath(rootPath, treePath)),
    size: 0,
    type,
    version: '',
  }
}

function isSelfOrChild(path: string, directoryPath: string) {
  return path === directoryPath || path.startsWith(`${directoryPath}/`)
}
