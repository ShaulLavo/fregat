import { useEffect } from 'react'

import {
  useSearchDocumentSource,
  useSearchDocumentState,
} from '@/features/search/state/document-source'
import {
  dirtySearchDocuments,
  dirtySearchRevisionKey,
  savedDiskVersionForOpenBuffer,
} from '@/features/search/state/dirty-documents'
import type { WorkspaceSearchQueryOptions } from '@/features/search/utils/buffer-query'
import { workspaceSearchQuery } from '@/features/search/utils/buffer-query'
import { useSearchBufferStoreApi } from '@/features/search/state/buffer-state'
import { useDebouncedValue } from '@tanstack/react-pacer/debouncer'

import { clientOnlyWorkspaceSearchProvider, runSearch } from '@/features/search/state/buffer-runner'

const DIRTY_BUFFER_DEBOUNCE_MS = 220

export function useRunDirtySearchBufferOverlay(
  rootPath: string,
  query: string,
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
  const documentStore = useSearchDocumentSource()
  const dirtyRevisionKey = useSearchDocumentState((state) =>
    query
      ? dirtySearchRevisionKey(
          state.liveDocumentsByKey,
          state.dirtyDocumentKeys,
          state.documentContentRevisions,
          rootPath,
        )
      : '',
  )
  const [debouncedDirtyRevisionKey] = useDebouncedValue(dirtyRevisionKey, {
    wait: DIRTY_BUFFER_DEBOUNCE_MS,
  })
  useEffect(() => {
    if (!query) return

    const searchQuery = workspaceSearchQuery(rootPath, query, {
      capture,
      caseSensitive,
      excludeGlobText,
      filtersVisible,
      includeGlobText,
      matchMode,
      wholeWord,
    })
    const documentState = documentStore.getState()
    const dirtyDocuments = dirtySearchDocuments(
      documentState.liveDocumentsByKey,
      documentState.dirtyDocumentKeys,
      rootPath,
    )
    const provider = clientOnlyWorkspaceSearchProvider(
      store.getState().active,
      dirtyDocuments,
      searchQuery,
      (path, provenance) =>
        savedDiskVersionForOpenBuffer(documentState.liveDocumentsByKey, path, provenance),
    )
    if (!provider) return

    const controller = new AbortController()
    const runId = store.getState().startSearch(searchQuery)

    void runSearch(provider, searchQuery, runId, store.getState(), controller.signal)

    return () => controller.abort()
  }, [
    capture,
    debouncedDirtyRevisionKey,
    documentStore,
    query,
    rootPath,
    caseSensitive,
    excludeGlobText,
    filtersVisible,
    includeGlobText,
    matchMode,
    wholeWord,
    store,
  ])
}
