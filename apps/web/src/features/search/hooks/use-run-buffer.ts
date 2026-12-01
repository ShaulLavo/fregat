import { useQueryClient } from '@tanstack/react-query'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { useEffect } from 'react'

import { useSearchDocumentSource } from '@/features/search/state/document-source'
import { dirtySearchDocuments } from '@/features/search/state/dirty-documents'
import type { WorkspaceSearchQueryOptions } from '@/features/search/utils/buffer-query'
import { workspaceSearchQuery } from '@/features/search/utils/buffer-query'
import { useSearchBufferState, useSearchBufferStoreApi } from '@/features/search/state/buffer-state'
import {
  runSearch,
  shouldDeferInitialOpenBufferMatches,
  workspaceSearchProvider,
} from '@/features/search/state/buffer-runner'
import { shouldStartWorkspaceSearch } from '@/features/search/utils/run-state'
import { useRunDirtySearchBufferOverlay } from '@/features/search/hooks/use-run-dirty-buffer-overlay'

export function useRunSearchBuffer(
  rootPath: string,
  query: string,
  searchRevision: number,
  searchOptions: WorkspaceSearchQueryOptions,
) {
  const {
    capture,
    caseSensitive,
    excludeGlobText,
    filtersVisible,
    includeGlobText,
    matchMode,
    wholeWord,
  } = searchOptions
  const store = useSearchBufferStoreApi()
  const currentQuery = useSearchBufferState((state) =>
    state.active?.rootPath === rootPath ? state.active.query : '',
  )
  const client = clientForQueryClient(useQueryClient())
  const documentStore = useSearchDocumentSource()

  useEffect(() => {
    if (!query || query !== currentQuery) return

    const controller = new AbortController()
    const searchQuery = workspaceSearchQuery(rootPath, query, {
      capture,
      caseSensitive,
      excludeGlobText,
      filtersVisible,
      includeGlobText,
      matchMode,
      wholeWord,
    })
    const activeSnapshot = store.getState().active
    if (!shouldStartWorkspaceSearch(activeSnapshot, searchQuery)) return

    const documentState = documentStore.getState()
    const dirtyDocuments = dirtySearchDocuments(
      documentState.liveDocumentsByKey,
      documentState.dirtyDocumentKeys,
      rootPath,
    )
    const provider = workspaceSearchProvider(dirtyDocuments, client)
    const deferInitialOpenBufferMatches = shouldDeferInitialOpenBufferMatches(
      activeSnapshot,
      searchQuery,
    )
    const runId = store.getState().startSearch(searchQuery)

    void runSearch(provider, searchQuery, runId, store.getState(), controller.signal, {
      deferInitialOpenBufferMatches,
    })

    return () => controller.abort()
  }, [
    capture,
    client,
    currentQuery,
    documentStore,
    query,
    rootPath,
    searchRevision,
    caseSensitive,
    excludeGlobText,
    filtersVisible,
    includeGlobText,
    matchMode,
    wholeWord,
    store,
  ])

  useRunDirtySearchBufferOverlay(rootPath, query, searchOptions)
}
