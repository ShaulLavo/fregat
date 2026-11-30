import type { QueryClient } from '@tanstack/react-query'
import { useSettingsDocument } from '@/lib/settings-owner/hooks/use-settings-document'
import { useSettingsProjection } from '@/lib/settings-owner/hooks/use-settings-projection'
import { useSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'

export function useSettingsDisplay(owner?: QueryClient) {
  const settingsOwner = useSettingsOwner()
  const queryClient = owner ?? settingsOwner

  return {
    document: useSettingsDocument(queryClient),
    projection: useSettingsProjection(queryClient),
  }
}
