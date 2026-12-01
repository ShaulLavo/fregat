import type { QueryFilters, QueryKey } from '@tanstack/react-query'

import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'

// Query keys used by one feature live in that feature; this module holds shared groups.
export const fileSystemKeys = {
  all: ['file-system'] as const,
  fileMetadataAll: () => [...fileSystemKeys.all, 'file-metadata'] as const,
  fileMetadata: (path: string) => [...fileSystemKeys.fileMetadataAll(), path] as const,
  fileSnapshots: () => [...fileSystemKeys.all, 'file-snapshots'] as const,
  fileSnapshot: (path: string) => [...fileSystemKeys.fileSnapshots(), path] as const,
  quickOpenFiles: (rootPath: string, query: string) =>
    [...fileSystemKeys.fileSnapshots(), 'quick-open', rootPath, query] as const,
  trees: () => [...fileSystemKeys.all, 'trees'] as const,
  tree: (rootPath: string) => [...fileSystemKeys.trees(), rootPath] as const,
  treeDirectory: (rootPath: string, treePath: string, path: string) =>
    [...fileSystemKeys.tree(rootPath), 'directory', treePath, path] as const,
  workspaceAddress: (path: string) => [...fileSystemKeys.all, 'workspace-address', path] as const,
}

export const appearanceKeys = {
  all: ['appearance'] as const,
  font: (ref: string) => [...appearanceKeys.all, 'font', ref] as const,
}

export const filePickerKeys = {
  all: ['file-picker'] as const,
  serverInfo: () => [...filePickerKeys.all, 'server-info'] as const,
  places: () => [...filePickerKeys.all, 'places'] as const,
  directories: () => [...filePickerKeys.all, 'directories'] as const,
  directory: (path: string, query: string, showHidden: boolean) =>
    [...filePickerKeys.directories(), { path, query, showHidden }] as const,
  recents: () => [...filePickerKeys.all, 'recents'] as const,
  recentList: (showHidden: boolean) =>
    [...filePickerKeys.recents(), 'list', { showHidden }] as const,
}

export const filePreviewKeys = {
  all: ['file-preview'] as const,
  imageReady: (src: string) => [...filePreviewKeys.all, 'image-ready', src] as const,
  file: (path: string) => [...filePreviewKeys.all, path] as const,
  preview: (path: string, maxBytes: number) => [...filePreviewKeys.file(path), maxBytes] as const,
}

export const gitKeys = {
  all: ['git'] as const,
  commitDetails: (path: string, commit: string) =>
    [...gitKeys.all, 'history-commit', path, commit] as const,
  branches: (path: string) => [...gitKeys.all, 'branches', path] as const,
  branchRemoteState: (path: string) => [...gitKeys.all, 'branch-remote-state', path] as const,
  pullRequestState: (path: string) => [...gitKeys.all, 'pull-request-state', path] as const,
  blobDiff: (query: {
    newObjectId?: string
    oldObjectId?: string
    oldPath?: string
    path: string
  }) => [...gitKeys.diffs(), 'blob', query] as const,
  diffs: () => [...gitKeys.all, 'diffs'] as const,
  checkpointDiff: (query: {
    filePath?: string
    fromTurnCount: number
    ignoreWhitespace?: boolean
    path?: string
    scope?: 'file' | 'session' | 'turn'
    sessionId: string
    toTurnCount: number
  }) => [...gitKeys.diffs(), 'checkpoint', query] as const,
  diff: (path: string, staged: boolean) => [...gitKeys.diffs(), path, staged] as const,
  file: (path: string, ref: string) => [...gitKeys.all, 'file', path, ref] as const,
  statuses: () => [...gitKeys.all, 'statuses'] as const,
  status: (path: string) => [...gitKeys.statuses(), path] as const,
}

export const documentSymbolKeys = {
  all: ['document-symbols'] as const,
  /** `flat` rows (the palette's `@`) and the nested `tree` (breadcrumbs) are different answers. */
  document: (rootPath: string, path: string, contentRevision: string, shape: 'flat' | 'tree') =>
    [...documentSymbolKeys.all, shape, rootPath, path, contentRevision] as const,
}

export const providerQueryKeys = {
  all: ['providers'] as const,
  list: () => [...providerQueryKeys.all, 'list'] as const,
}

export function isFileSnapshotQueryKey(
  queryKey: QueryKey,
): queryKey is ReturnType<typeof fileSystemKeys.fileSnapshot> {
  return (
    queryKey.length === 3 &&
    queryKey[0] === fileSystemKeys.all[0] &&
    queryKey[1] === fileSystemKeys.fileSnapshots()[1] &&
    typeof queryKey[2] === 'string'
  )
}

export function isFileMetadataQueryKey(
  queryKey: QueryKey,
): queryKey is ReturnType<typeof fileSystemKeys.fileMetadata> {
  return (
    queryKey.length === 3 &&
    queryKey[0] === fileSystemKeys.all[0] &&
    queryKey[1] === fileSystemKeys.fileMetadataAll()[1] &&
    typeof queryKey[2] === 'string'
  )
}

/** Every file-snapshot read, and no other query under the snapshot key family. */
export const fileSnapshotReads: QueryFilters = {
  predicate: (query) => isFileSnapshotQueryKey(query.queryKey),
}

export function fileSnapshotPathFromQueryKey(queryKey: QueryKey): FilesystemPath | null {
  if (!isFileSnapshotQueryKey(queryKey)) return null

  return filesystemPath(queryKey[2])
}
