import { isStagedStatus, isWorktreeStatus, type GitFileStatus } from '@workspace/contracts'
import type {
  EditorTabConflictMap,
  EditorTabDiffSource,
  EditorTabModel,
} from '@/lib/workbench-layout/tab-types'
import { gitStatusSymbol, type GitSymbolSource } from '@/lib/comparisons/git-status-symbols'

import { iconForEntry } from '@/lib/files/file-icons'
import { toTreePath } from '@/lib/documents/utils/path-formatters'
import { documentSourcePath, tabFileResource } from '@/lib/documents/utils/capabilities'
import {
  comparisonShortHash,
  tabCopyPath,
  tabIconName,
  tabLabel,
  tabTitle,
} from '@/lib/documents/utils/labels'
import type {
  EditorTabRecord,
  GitComparison,
  TabContent,
  TabId,
  WorkspaceRoot,
} from '@/lib/documents/utils/types'

export const EMPTY_GIT_FILES: readonly GitFileStatus[] = []

export function editorTabModel({
  conflicts,
  gitFiles,
  rootPath,
  selectedTabId,
  tab,
}: {
  conflicts: EditorTabConflictMap
  gitFiles: readonly GitFileStatus[]
  rootPath: WorkspaceRoot
  selectedTabId: TabId | null
  tab: EditorTabRecord
}): EditorTabModel {
  const content = tab.content
  const diffChange = tabDiffChange(content, gitFiles, rootPath)
  const diffStatus = diffChange ? gitStatusSymbol(diffChange.status, diffChange.source) : null
  const diffHash =
    content.kind === 'document' && content.document.kind === 'git-diff'
      ? comparisonShortHash(content.document.source)
      : ''
  const copyPath = tabCopyPath(content)

  return {
    active: tab.id === selectedTabId,
    content,
    copyPath,
    copyRelativePath: tabRelativeCopyPath(copyPath, rootPath),
    diffSource: tabDiffSource(content, conflicts, diffChange, gitFiles, rootPath),
    diffStatus,
    diffSuffix: tabDiffSuffix(diffHash, diffStatus?.label),
    id: tab.id,
    icon: iconForEntry({ name: tabIconName(content), type: 'file' }),
    mergeConflicts: tabMergeConflicts(content, gitFiles, rootPath),
    name: tabLabel(content),
    title: tabTitle(content),
  }
}

function tabRelativeCopyPath(path: string, rootPath: string) {
  const normalizedRoot = normalizedCopyPath(rootPath)
  // toTreePath answers 'Root' for an empty path under an empty root; a copy wants ''.
  if (!normalizedRoot) return normalizedCopyPath(path)

  return toTreePath(normalizedCopyPath(path), normalizedRoot)
}

function normalizedCopyPath(path: string) {
  if (path === '/') return path

  return path.replace(/\/+$/u, '')
}

function tabMergeConflicts(
  content: TabContent,
  files: readonly GitFileStatus[],
  rootPath: string,
): boolean {
  if (content.kind !== 'document') return false
  if (content.document.kind === 'conflict') return true
  const path = tabFileResource(content)?.path
  if (!path) return false
  return files.some(
    (file) => file.status === 'conflicted' && pathSetsOverlap([path], statusPaths(file), rootPath),
  )
}

type TabDiffChange = {
  source: GitSymbolSource
  status: GitFileStatus['index'] | GitFileStatus['worktree']
}

function tabDiffChange(
  content: TabContent,
  files: readonly GitFileStatus[],
  rootPath: string,
): TabDiffChange | null {
  if (content.kind !== 'document' || content.document.kind !== 'git-diff') return null
  const diff = content.document.source

  if (diff.kind === 'snapshot' && diff.target.kind !== 'moving')
    return { source: 'historical', status: diff.target.revision.status }
  const file = files.find((file) => diffStatusMatchesFile(diff, file, rootPath))
  const live = file ? liveChangeForDiff(diff, file) : null
  if (live) return live
  return null
}

function tabDiffSource(
  content: TabContent,
  conflicts: EditorTabConflictMap,
  change: TabDiffChange | null,
  files: readonly GitFileStatus[],
  rootPath: string,
): EditorTabDiffSource | null {
  const conflict = conflictForTab(content, conflicts)
  if (conflict) return { onDisk: true, path: conflict.remotePath }
  if (content.kind !== 'document' || content.document.kind !== 'git-diff') return null
  const path = documentSourcePath(content.document)
  if (path === null) return null
  const source = content.document.source
  const file = files.find((entry) => diffStatusMatchesFile(source, entry, rootPath))
  const current = file ? liveChangeForDiff(source, file) : null
  return { onDisk: (current ?? change)?.status !== 'deleted', path }
}

function conflictForTab(content: TabContent, conflicts: EditorTabConflictMap) {
  if (content.kind !== 'document' || content.document.kind !== 'conflict') return null
  return conflicts[content.document.conflictId] ?? null
}

function tabDiffSuffix(hash: string, status: string | undefined) {
  if (!hash) return ''
  if (!status) return `(${hash})`

  return `(${hash} ${status})`
}

function diffStatusMatchesFile(diff: GitComparison, file: GitFileStatus, rootPath: string) {
  return pathSetsOverlap(diffStatusPaths(diff), statusPaths(file), rootPath)
}

function liveChangeForDiff(diff: GitComparison, file: GitFileStatus): TabDiffChange | null {
  const preferred =
    diff.kind === 'snapshot' && diff.target.kind === 'moving' ? diff.target.changeSource : undefined
  const source = liveSymbolSource(file, preferred)
  if (!source) return null

  return { source, status: statusForSymbolSource(file, source) }
}

function liveSymbolSource(
  file: GitFileStatus,
  preferred: GitSymbolSource | undefined,
): GitSymbolSource | null {
  if (preferred === 'staged' && isStagedStatus(file.index)) return 'staged'
  if (preferred === 'worktree' && isWorktreeStatus(file.worktree)) return 'worktree'
  if (isStagedStatus(file.index)) return 'staged'
  if (isWorktreeStatus(file.worktree)) return 'worktree'

  return null
}

function statusForSymbolSource(file: GitFileStatus, source: GitSymbolSource) {
  if (source === 'staged') return file.index
  if (source === 'worktree') return file.worktree

  return file.status
}

function diffStatusPaths(diff: GitComparison) {
  return [documentSourcePath({ kind: 'git-diff', source: diff }), diffOldPath(diff)].filter(
    isPresentPath,
  )
}

function diffOldPath(diff: GitComparison) {
  if (diff.kind !== 'snapshot') return diff.oldPath
  return diff.target.kind === 'moving' ? undefined : diff.target.revision.oldPath
}

function statusPaths(file: GitFileStatus) {
  return [file.path, file.oldPath].filter(isPresentPath)
}

function isPresentPath<T extends string>(path: T | null | undefined): path is T {
  return Boolean(path)
}

function pathSetsOverlap(left: readonly string[], right: readonly string[], rootPath: string) {
  const normalizedRight = new Set(right.flatMap((path) => comparablePaths(path, rootPath)))

  return left.some((path) =>
    comparablePaths(path, rootPath).some((candidate) => normalizedRight.has(candidate)),
  )
}

function comparablePaths(path: string, rootPath: string) {
  const normalized = normalizePath(path)
  const root = normalizePath(rootPath)
  const paths = [normalized, stripLeadingSlash(normalized)]
  const rootPrefix = `${root}/`

  if (root && normalized.startsWith(rootPrefix)) {
    paths.push(normalized.slice(rootPrefix.length))
  }

  return Array.from(new Set(paths.filter(Boolean)))
}

function normalizePath(path: string) {
  return path.replace(/\/+/gu, '/').replace(/\/$/u, '')
}

function stripLeadingSlash(path: string) {
  return path.startsWith('/') ? path.slice(1) : path
}
