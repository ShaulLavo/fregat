import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'

export function inactiveAnalysisEntryLimitFromSettings(): number {
  return readSettingsMirror()['editor.inactiveAnalysisEntryLimit']
}
