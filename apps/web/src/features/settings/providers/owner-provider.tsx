import type { ReactNode } from 'react'
import type { QueryClient } from '@tanstack/react-query'

import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { SettingsOwnerContext } from '@/lib/settings-owner/providers/owner-context'

export function SettingsOwnerProvider({
  children,
  queryClient,
}: {
  readonly children: ReactNode
  readonly queryClient: QueryClient
}) {
  const owner = useSharedSettingsOwner(queryClient)
  return <SettingsOwnerContext value={owner}>{children}</SettingsOwnerContext>
}
