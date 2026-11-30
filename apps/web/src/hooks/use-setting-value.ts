import { useContext } from 'react'
import { AppearancePreviewContext } from '@/lib/settings-owner/providers/appearance-preview-context'
import type { SettingId, SettingsValues } from '@workspace/contracts'

import { useSettingsProjection } from '@/lib/settings-owner/hooks/use-settings-projection'
import { readSettingBootValue } from '@/lib/application/settings-boot-mirror'
import { APPEARANCE_BOOT_KEYS } from '@workspace/contracts/html-bootstrap'

/** One setting from the appearance preview, scoped projection, or validated boot mirror. */
export function useSettingValue<K extends SettingId>(key: K): SettingsValues[K] {
  const preview = useContext(AppearancePreviewContext)
  const projection = useSettingsProjection()

  const previewValue = APPEARANCE_BOOT_KEYS.some((appearance) => appearance === key)
    ? preview?.[key]
    : undefined
  return previewValue ?? projection?.values[key] ?? readSettingBootValue(key)
}
