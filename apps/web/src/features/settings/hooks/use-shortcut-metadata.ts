import { useQuery } from '@tanstack/react-query'
import { shortcutMetadataQueryOptions } from '@/features/settings/utils/keybindings/shortcut-metadata-query'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

export function useShortcutMetadata() {
  return useQuery(shortcutMetadataQueryOptions(), resourceQueryClient)
}
