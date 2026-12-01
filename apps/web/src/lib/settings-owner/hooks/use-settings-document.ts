import { useQuery, type QueryClient } from '@tanstack/react-query'
import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'

/** The confirmed document exactly as the server last acknowledged it. */
export function useSettingsDocument(owner?: QueryClient) {
  const settingsOwner = useSharedSettingsOwner(owner)
  return useQuery(settingsOwner.documentQueryOptions(), settingsOwner.queryClient)
}
