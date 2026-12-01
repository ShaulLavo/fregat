import { useMutationState, type QueryClient } from '@tanstack/react-query'
import { settingsMutationKeys } from '@workspace/client-core/settings/mutation-keys'

import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'

/** True while a settings write is in flight for the owner on screen. */
export function useSettingsSaving(queryClient?: QueryClient) {
  const settingsOwner = useSharedSettingsOwner(queryClient)
  const pending = useMutationState(
    {
      filters: {
        mutationKey: settingsMutationKeys.writes(settingsOwner.environmentId),
        status: 'pending',
      },
      select: () => true,
    },
    settingsOwner.queryClient,
  )
  return pending.length > 0
}
