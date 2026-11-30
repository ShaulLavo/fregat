import { createContext, use } from 'react'
import { useStore } from 'zustand'
import type { StoreApi } from 'zustand/vanilla'
import type { DocumentKey } from '@/lib/documents/utils/types'
import type { LiveEditorDocument } from '@/lib/editor-documents/types'
import { requireContext } from '@/lib/errors/require-context'

export type SearchDocument = Pick<
  LiveEditorDocument,
  'buffer' | 'localRevision' | 'sync' | 'target'
>

type SearchDocuments = {
  readonly liveDocumentsByKey: Readonly<Record<DocumentKey, SearchDocument>>
  readonly dirtyDocumentKeys: ReadonlySet<DocumentKey>
  readonly documentContentRevisions: Readonly<Record<DocumentKey, string>>
}

type SearchDocumentSource = Pick<
  StoreApi<SearchDocuments>,
  'getState' | 'getInitialState' | 'subscribe'
>

export const SearchDocumentSourceContext = createContext<SearchDocumentSource | null>(null)

export function useSearchDocumentSource() {
  const source = use(SearchDocumentSourceContext)
  requireContext(source, 'Workspace search needs a document source.')
  return source
}

export function useSearchDocumentState<T>(selector: (state: SearchDocuments) => T): T {
  return useStore(useSearchDocumentSource(), selector)
}
