import type { MutationOptions, QueryClient } from '@tanstack/react-query'

import type { FilesystemPath } from '@/lib/documents/utils/types'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { recordRecentEntry } from '@/lib/files/file-server'
import { filePickerKeys } from '@/lib/requests/query-keys'
import { recentFolderKeys } from '@/lib/files/recent-folders-query'
import { workspaceMutationKeys } from '@/features/workspace/utils/mutation-keys'

export function recordRecentMutationOptions(
  queryClient: QueryClient,
  path: FilesystemPath,
): MutationOptions<void, unknown, void> {
  return {
    mutationFn: async (_variables, { client }) => {
      await recordRecentEntry(path, clientForQueryClient(client))
    },
    mutationKey: workspaceMutationKeys.recordRecent(path),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: recentFolderKeys.all })
      await queryClient.invalidateQueries({ queryKey: filePickerKeys.recents() })
    },
  }
}
