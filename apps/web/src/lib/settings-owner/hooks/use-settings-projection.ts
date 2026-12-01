import type { QueryClient } from '@tanstack/react-query'
import { useStore } from 'zustand'
import type { SettingsProjection } from '@workspace/client-core/settings/projection'

import { useSettingsDocument } from '@/lib/settings-owner/hooks/use-settings-document'
import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { useSystemColorMode } from '@/lib/settings-owner/hooks/use-system-color-mode'
import { resolveProjectedTheme } from '@/lib/settings-owner/utils/resolve-projected-theme'

/** Effective settings after replaying local semantic intent over confirmed state. */
export function useSettingsProjection(owner?: QueryClient): SettingsProjection | undefined {
  const systemMode = useSystemColorMode()
  const settingsOwner = useSharedSettingsOwner(owner)
  const document = useSettingsDocument(settingsOwner.queryClient)
  const projection = useStore(settingsOwner.store, (state) => state.projection)
  if (!document.data || !projection) return undefined

  return resolveProjectedTheme(projection, systemMode)
}
