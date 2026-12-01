import { useContext } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SettingsOwner } from '@workspace/client-core/settings/owner'

import { SettingsOwnerContext } from '@/lib/settings-owner/providers/owner-context'
import { settingsOwnerFor } from '@/lib/settings-owner/state/owner-registry'

export function useSharedSettingsOwner(owner?: QueryClient): SettingsOwner {
  const contextOwner = useContext(SettingsOwnerContext)
  const fallbackQueryClient = useQueryClient()
  if (owner) return settingsOwnerFor(owner)
  if (contextOwner) {
    return contextOwner.isDisposed ? settingsOwnerFor(contextOwner.queryClient) : contextOwner
  }
  return settingsOwnerFor(fallbackQueryClient)
}

export function useSettingsOwner(): QueryClient {
  return useSharedSettingsOwner().queryClient
}
