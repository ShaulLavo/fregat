import type { QueryClient } from '@tanstack/react-query'
import { settingsKeys } from '@workspace/client-core/settings/query-keys'
import { DEFAULT_SETTING_VALUES, type SettingsSnapshot } from '@workspace/contracts'

import { gitKeys } from '@/lib/requests/query-keys'

export function installGitBudgetInvalidation(queryClient: QueryClient) {
  const initial = queryClient.getQueriesData<SettingsSnapshot>({
    queryKey: settingsKeys.documents(),
  })[0]?.[1]
  let budget =
    initial?.values['git.maxDiffFileSizeMiB'] ?? DEFAULT_SETTING_VALUES['git.maxDiffFileSizeMiB']
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryKey[0] !== 'settings' || event.query.queryKey[1] !== 'document') return
    const snapshot = event.query.state.data as SettingsSnapshot | undefined
    const next =
      snapshot?.values['git.maxDiffFileSizeMiB'] ?? DEFAULT_SETTING_VALUES['git.maxDiffFileSizeMiB']
    if (next === budget) return
    budget = next
    // Blob ids stay the same when a size policy changes; discard policy-dependent cached text too.
    void queryClient.resetQueries({ queryKey: gitKeys.diffs() })
  })
}
