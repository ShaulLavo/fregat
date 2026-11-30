import type { FsEntry } from '@/lib/files/file-system-types'
import type { UseQueryResult } from '@tanstack/react-query'

import { errorMessage } from '@/lib/errors/error-message'
import { loadingLoadState, type EntriesLoadState } from '@/features/file-picker/utils/model'

import type { DirectoryLoadData } from '@/features/file-picker/state/directory-query'

export function directoryLoadState(
  query: UseQueryResult<DirectoryLoadData>,
  enabled: boolean,
): EntriesLoadState {
  if (!enabled) return { status: 'loading' }
  if (query.isError)
    return {
      status: 'error',
      message: errorMessage(query.error, 'The folder could not be read.'),
    }
  if (query.isPlaceholderData && query.data) {
    return loadingLoadState({ status: 'ready', data: query.data.entries })
  }
  if (query.data) return { status: 'ready', data: query.data.entries }
  if (query.isPending) return { status: 'loading' }

  return { status: 'idle' }
}

export function entriesLoadState(
  query: UseQueryResult<FsEntry[]>,
  enabled: boolean,
): EntriesLoadState {
  if (!enabled) return { status: 'loading' }
  if (query.isError)
    return {
      status: 'error',
      message: errorMessage(query.error, 'The folder could not be read.'),
    }
  if (query.data) return { status: 'ready', data: query.data }
  if (query.isPending) return { status: 'loading' }

  return { status: 'idle' }
}

/**
 * What the list shows while recent folders lead it: loading until the folder and the recents have
 * both loaded, so rows appear together. An error shows at once; a recents failure leaves the
 * folder alone. `pending` says the rows are held back.
 */
export function leadingListState(
  folder: EntriesLoadState,
  recents: EntriesLoadState,
  leads: boolean,
): { readonly pending: boolean; readonly state: EntriesLoadState } {
  if (!leads || folder.status === 'error') return { pending: false, state: folder }
  const folderPending = folder.status === 'loading' && !folder.data
  if (!folderPending && recents.status !== 'loading') return { pending: false, state: folder }
  return { pending: true, state: { status: 'loading' } }
}
