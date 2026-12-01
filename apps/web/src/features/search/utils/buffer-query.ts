import type { WorkspaceSearchMatchMode, WorkspaceSearchQuery } from '@workspace/contracts'
import { workspaceSearchGlobPatterns } from '@workspace/contracts'
import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'

export type WorkspaceSearchQueryOptions = {
  capture?: boolean
  caseSensitive: boolean
  excludeGlobText: string
  filtersVisible: boolean
  includeGlobText: string
  matchMode: WorkspaceSearchMatchMode
  wholeWord: boolean
}

export function workspaceSearchQuery(
  rootPath: string,
  query: string,
  options: Partial<WorkspaceSearchQueryOptions> = {},
): WorkspaceSearchQuery {
  const filtersVisible = options.filtersVisible === true

  return {
    capture: options.capture === true,
    caseSensitive: options.caseSensitive === true,
    excludeGlobs: filtersVisible ? workspaceSearchGlobPatterns(options.excludeGlobText) : [],
    entryType: 'file',
    fileLimit: readSettingsMirror()['search.maxResultFiles'],
    includeContent: true,
    includeGlobs: filtersVisible ? workspaceSearchGlobPatterns(options.includeGlobText) : [],
    includeNames: false,
    limit: readSettingsMirror()['search.maxResults'],
    matchMode: options.matchMode ?? 'literal',
    path: rootPath,
    query,
    wholeWord: options.wholeWord === true,
  }
}

export function sameWorkspaceSearchQuery(
  left: WorkspaceSearchQuery | null,
  right: WorkspaceSearchQuery | null,
) {
  if (!left || !right) return left === right
  return left.query === right.query && sameWorkspaceSearchScope(left, right)
}

export function sameWorkspaceSearchScope(left: WorkspaceSearchQuery, right: WorkspaceSearchQuery) {
  if ((left.capture === true) !== (right.capture === true)) return false
  if (left.caseSensitive !== right.caseSensitive) return false
  if (left.entryType !== right.entryType) return false
  if (left.fileLimit !== right.fileLimit) return false
  if (left.includeContent !== right.includeContent) return false
  if (left.includeNames !== right.includeNames) return false
  if (left.limit !== right.limit) return false
  if (left.matchMode !== right.matchMode) return false
  if (left.maxDepth !== right.maxDepth) return false
  if (left.path !== right.path) return false
  if (left.useWorkspaceIndex !== right.useWorkspaceIndex) return false
  if (left.wholeWord !== right.wholeWord) return false
  if (!sameStringList(left.includeGlobs, right.includeGlobs)) return false

  return sameStringList(left.excludeGlobs, right.excludeGlobs)
}

function sameStringList(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  const leftList = left ?? []
  const rightList = right ?? []
  if (leftList.length !== rightList.length) return false

  return leftList.every((value, index) => value === rightList[index])
}
