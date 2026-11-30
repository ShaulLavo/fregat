import { useSettingsProjection } from '@/lib/settings-owner/hooks/use-settings-projection'

export function useSettingsReady() {
  return useSettingsProjection() !== undefined
}
