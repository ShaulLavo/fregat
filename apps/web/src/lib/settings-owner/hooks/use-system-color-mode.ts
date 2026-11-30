import { useSyncExternalStore } from 'react'
import {
  subscribeSystemColorMode,
  systemColorMode,
} from '@/lib/settings-owner/state/system-color-mode'

export function useSystemColorMode() {
  return useSyncExternalStore(subscribeSystemColorMode, systemColorMode)
}
