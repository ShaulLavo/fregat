import { resolveThemeSettings } from '@workspace/contracts'
import { useSystemColorMode } from '@/lib/settings-owner/hooks/use-system-color-mode'
import { settingsIntentStore } from '@workspace/client-core/settings/intent-store'
import { useStore } from 'zustand'
import type { QueryClient } from '@tanstack/react-query'
import { useSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import {
  projectSettings,
  type SettingsProjection,
} from '@workspace/client-core/settings/projection'

import { useSettingsDocument } from '@/lib/settings-owner/hooks/use-settings-document'

/** Effective settings after replaying local semantic intent over confirmed state. */
export function useSettingsProjection(owner?: QueryClient): SettingsProjection | undefined {
  const systemMode = useSystemColorMode()
  const settingsOwner = useSettingsOwner()
  const queryClient = owner ?? settingsOwner
  const document = useSettingsDocument(queryClient)
  const active = useStore(settingsIntentStore, (state) => state.active)
  if (!document.data) return undefined

  const projected = projectSettings(
    document.data,
    active.filter((entry) => entry.patch.owner === queryClient),
  )
  return {
    ...projected,
    values: resolveThemeSettings(projected.values, systemMode, projected.layers),
  }
}
