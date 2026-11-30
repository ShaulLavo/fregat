import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import type { LoadState } from '@/lib/requests/load-state'
import { fetchQuickOpenFiles } from '@/lib/files/file-server'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import type { TreeModel } from '@/lib/files/tree-model'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useLayoutEffect, useState, type RefObject } from 'react'

import type { QuickAccessMode } from '@/features/command-palette/utils/types'
import {
  filePaletteItems,
  highlightedFileItem,
  searchFilePaletteItems,
  selectedFileCommandValue,
} from '@/features/command-palette/utils/query'
import { useActiveRowFileIntent } from '@/lib/file-open-intent/hooks/use-active-row-file-intent'

type UseCommandPaletteFilesOptions = {
  readonly listRef: RefObject<HTMLElement | null>
  readonly mode: QuickAccessMode
  readonly open: boolean
  readonly query: string
  readonly rootPath: FilesystemPath | null
  readonly treeState: LoadState<TreeModel>
}

export function useFiles({
  listRef,
  mode,
  open,
  query,
  rootPath,
  treeState,
}: UseCommandPaletteFilesOptions) {
  const [selectedFileItemValue, setSelectedFileItemValue] = useState<string | null>(null)
  const fileQuery = query.trim()
  const baseFileItems = filePaletteItems(treeState)
  const fileSearchEnabled = open && mode === 'files' && rootPath !== null && fileQuery.length > 0
  const fileSearchQuery = useQuery({
    enabled: fileSearchEnabled,
    queryFn: ({ signal, client }) =>
      fetchQuickOpenFiles(
        {
          path: rootPath ?? filesystemPath(''),
          query: fileQuery,
          signal,
        },
        clientForQueryClient(client),
      ),
    // Never cached: a remembered miss would hide a file created since the last search.
    gcTime: 0,
    // The last rows stay up until the new ones land, so typing never blanks the list.
    placeholderData: keepPreviousData,
    queryKey: fileSystemKeys.quickOpenFiles(rootPath ?? '', fileQuery),
    staleTime: 0,
  })
  const searchedFileItems = searchFilePaletteItems(fileSearchQuery.data ?? [], rootPath ?? '')
  const fileSearchHasRows = fileSearchEnabled && fileSearchQuery.data !== undefined
  const visibleFileItems = fileSearchHasRows ? searchedFileItems : baseFileItems
  // Unsettled means the rows on screen answer an older query, so "no matches" is not yet a verdict.
  const fileSearchUnsettled =
    fileSearchEnabled && (fileSearchQuery.isPending || fileSearchQuery.isPlaceholderData)
  const selectedCommandValue =
    mode === 'files' ? selectedFileCommandValue(selectedFileItemValue, visibleFileItems) : undefined
  const highlighted = open ? highlightedFileItem(visibleFileItems, selectedCommandValue) : null
  useActiveRowFileIntent(highlighted?.entry.path ?? null, 'quick-open', highlighted?.entry.size)

  // New rows start from the top; a list left scrolled would hide the best match.
  useLayoutEffect(() => {
    if (!open || mode !== 'files') return

    listRef.current?.scrollTo({ top: 0 })
  }, [fileQuery, fileSearchQuery.data, listRef, mode, open])

  return {
    fileQuery,
    fileSearchQuery,
    fileSearchUnsettled,
    selectedCommandValue,
    setSelectedFileItemValue,
    visibleFileItems,
  }
}
