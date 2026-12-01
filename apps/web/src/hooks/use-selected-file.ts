import { isPdfFile } from '@/lib/content/pdf-format'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { clientErrorMessage } from '@/lib/errors/client-error-taxonomy'
import { isStaleFileSnapshotReadError } from '@/lib/errors/structured-errors'
import { retryUnlessClientError } from '@/lib/environments/utils/query-retry'
import { statPath } from '@/lib/files/file-server'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import type { StatResult } from '@/lib/files/file-system-types'
import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { fileStatVersion } from '@/lib/files/file-version'
import { fileSnapshotQueryOptions } from '@/lib/files/file-snapshot-query-cache'
import { idleState, type LoadState } from '@/lib/requests/load-state'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'

export function useSelectedFile(filePath: FilesystemPath | null) {
  const queryClient = useQueryClient()
  const query = useQuery<FileSnapshot>({
    ...fileSnapshotQueryOptions(filePath ?? filesystemPath('')),
    enabled: Boolean(filePath) && !isPdfFile(filePath ?? ''),
    placeholderData: (previousFile) => previousFile,
    retry: (failureCount, error) =>
      isStaleFileSnapshotReadError(error)
        ? failureCount < 2
        : retryUnlessClientError(failureCount, error),
    retryDelay: (attemptIndex, error) =>
      isStaleFileSnapshotReadError(error) ? 0 : Math.min(1000 * 2 ** attemptIndex, 30_000),
  })
  const { data, error, isError, isPending } = query
  const metadataQuery = useQuery<StatResult>({
    enabled: Boolean(filePath),
    gcTime: 0,
    queryFn: ({ signal, client }) =>
      statPath(filePath ?? filesystemPath(''), signal, clientForQueryClient(client)),
    queryKey: fileSystemKeys.fileMetadata(filePath ?? filesystemPath('')),
    refetchOnMount: 'always',
  })
  // Manual keys: the compiler would also key this on the metadata query, which refetches on every
  // mount, so consumers would see a new `fileState` for a stat that changed nothing.
  const fileState = useMemo(
    () => (filePath ? fileLoadState({ data, error, isError, isPending }, filePath) : idleState),
    [data, error, filePath, isError, isPending],
  )
  const metadata = metadataQuery.isFetching ? undefined : metadataQuery.data
  const fileVersion = selectedFileVersion(filePath, fileState, metadata)

  function resetFileLoad() {
    if (!filePath) return

    queryClient.removeQueries({
      exact: true,
      queryKey: fileSystemKeys.fileSnapshot(filePath),
    })
  }

  const readError = fileState.status === 'ready' && isError ? clientErrorMessage(error) : null

  return { fileState, fileVersion, readError, resetFileLoad }
}

function selectedFileVersion(
  filePath: FilesystemPath | null,
  fileState: LoadState<FileSnapshot>,
  metadata: StatResult | undefined,
): string | null {
  if (!filePath) return null
  if (fileState.status === 'ready') return fileStatVersion(fileState.data)
  if (metadata?.path === filePath) return metadata.version

  return null
}

export function fileLoadState(
  query: {
    data: FileSnapshot | undefined
    error: Error | null
    isError: boolean
    isPending: boolean
  },
  selectedFilePath: FilesystemPath,
): LoadState<FileSnapshot> {
  if (query.data?.path === selectedFilePath) {
    return { status: 'ready', data: query.data }
  }
  if (query.isError) return { status: 'error', message: clientErrorMessage(query.error) }
  if (query.data) return idleState
  if (query.isPending) return { status: 'loading' }

  return idleState
}
