import { streamWorkspaceSearch } from '@workspace/client-core/files/search-client'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { fetchTree, statPath } from '@/lib/files/file-server'
import type { Client } from '@/lib/environments/client'
import { clientErrors } from '@/lib/errors/structured-errors'
import { basename, type DirectoryFsEntry } from '@/features/file-picker/utils/model'
import { streamPickerSearchEntries } from '@/features/file-picker/state/search'
import { visiblePickerEntries } from '@/features/file-picker/utils/data-helpers'
import type { FsEntry } from '@/lib/files/file-system-types'
import { filePickerKeys } from '@/lib/requests/query-keys'
import { queryOptions, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'

export const DIRECTORY_QUERY_STALE_MS = 10_000

export function directoryQueryOptions({
  path,
  query,
  showHidden,
}: {
  path: string
  query: string
  showHidden: boolean
}) {
  const queryKey = filePickerKeys.directory(path, query, showHidden)
  const baseQueryKey = filePickerKeys.directory(path, '', showHidden)

  return queryOptions<DirectoryLoadData>({
    queryFn: ({ signal, client }) =>
      loadDirectoryData(
        path,
        query,
        signal,
        (entries) => {
          if (signal.aborted) return

          writeStreamedDirectoryEntries({ baseQueryKey, entries, queryClient: client, queryKey })
        },
        showHidden,
        clientForQueryClient(client),
      ),
    queryKey,
    staleTime: DIRECTORY_QUERY_STALE_MS,
  })
}

export function writeStreamedDirectoryEntries({
  baseQueryKey,
  entries,
  queryClient,
  queryKey,
}: {
  baseQueryKey: QueryKey
  entries: FsEntry[]
  queryClient: QueryClient
  queryKey: QueryKey
}) {
  queryClient.setQueryData<DirectoryLoadData>(
    queryKey,
    (current) => ({
      currentEntry:
        current?.currentEntry ??
        queryClient.getQueryData<DirectoryLoadData>(baseQueryKey)?.currentEntry ??
        null,
      entries,
    }),
    // Streamed prefixes must refetch if their request is aborted.
    { updatedAt: 0 },
  )
}

export type DirectoryLoadData = {
  currentEntry: DirectoryFsEntry | null
  entries: readonly FsEntry[]
}

async function loadDirectoryData(
  path: string,
  query: string,
  signal: AbortSignal,
  onEntries: (entries: FsEntry[]) => void,
  showHidden: boolean,
  client: Client,
): Promise<DirectoryLoadData> {
  const [currentEntry, entries] = await Promise.all([
    fetchCurrentEntry(path, signal, client),
    loadEntries(path, query, showHidden, signal, onEntries, client),
  ])

  return { currentEntry, entries }
}

async function loadEntries(
  path: string,
  query: string,
  showHidden: boolean,
  signal: AbortSignal,
  onEntries: (entries: FsEntry[]) => void,
  client: Client,
) {
  const trimmedQuery = query.trim()
  if (!trimmedQuery) return fetchTreeEntries(path, showHidden, signal, client)

  const entries = await streamPickerSearchEntries(
    path,
    trimmedQuery,
    signal,
    (next) => {
      onEntries(visiblePickerEntries(next, path, showHidden))
    },
    { showHidden, search: (query, signal) => streamWorkspaceSearch(query, signal, client) },
  )

  return visiblePickerEntries(entries, path, showHidden)
}

async function fetchCurrentEntry(
  path: string,
  signal: AbortSignal,
  client: Client,
): Promise<DirectoryFsEntry> {
  const entry = await statPath(filesystemPath(path), signal, client)
  const named = { ...entry, name: basename(entry.path) }
  if (entry.type === 'directory') return { ...named, type: entry.type }
  if (entry.type === 'symlink' && entry.targetType === 'directory')
    return { ...named, type: entry.type, targetType: entry.targetType }
  throw clientErrors.CURRENT_PATH_NOT_FOLDER({ internal: { entryType: entry.type } })
}

async function fetchTreeEntries(
  path: string,
  showHidden: boolean,
  signal: AbortSignal,
  client: Client,
) {
  const result = await fetchTree(filesystemPath(path), signal, client)
  return visiblePickerEntries(result.entries, path, showHidden)
}
