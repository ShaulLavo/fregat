import { useMutationState } from '@tanstack/react-query'
import { settingsMutationKeys } from '@workspace/client-core/settings/mutation-keys'

import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import type { FontSettingId } from '@/features/settings/providers/font-preview-context'
import { recentFonts, writtenFont } from '@/features/settings/utils/recent-fonts'

/** The saved font, then the ones this session's settings writes chose before it. */
export function useRecentFonts(key: FontSettingId, saved: string): string[] {
  const settingsOwner = useSharedSettingsOwner()
  const written = useMutationState(
    {
      filters: { mutationKey: settingsMutationKeys.writes(settingsOwner.environmentId) },
      select: (mutation) => writtenFont(mutation.state.variables, key),
    },
    settingsOwner.queryClient,
  )
  return recentFonts(saved, written)
}
