import { useContext, useSyncExternalStore } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SettingsOwner } from '@workspace/client-core/settings/owner'

import { SettingsOwnerContext } from '@/lib/settings-owner/providers/owner-context'
import { settingsOwnerFor, subscribeSettingsOwner } from '@/lib/settings-owner/state/owner-registry'

export function useSharedSettingsOwner(owner?: QueryClient): SettingsOwner {
  const contextOwner = useContext(SettingsOwnerContext)
  const fallbackQueryClient = useQueryClient()
  const target = owner ?? contextOwner?.queryClient ?? fallbackQueryClient
  return useSyncExternalStore(
    (onStoreChange) => subscribeSettingsOwner(target, onStoreChange),
    () => settingsOwnerFor(target),
  )
}

export function useSettingsOwner(): QueryClient {
  const contextOwner = useContext(SettingsOwnerContext)
  const fallbackQueryClient = useQueryClient()
  return contextOwner?.queryClient ?? fallbackQueryClient
}
