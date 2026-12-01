import { useEffect } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type {
  SettingsStreamDependencies,
  SettingsStreamStop,
} from '@workspace/client-core/settings/stream'

import { startPageSubscription } from '@/lib/state/page-subscription'
import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { settingsOwnerFor } from '@/lib/settings-owner/state/owner-registry'
import {
  dismissSettingsStreamStopped,
  notifySettingsStreamStopped,
} from '@/features/settings/utils/notify-stream-stopped'

export function useSettingsStream() {
  const settingsOwner = useSharedSettingsOwner()
  useEffect(() => {
    return startPageSubscription(() => {
      let stopped = false
      let stopStream: () => void = () => undefined
      // The toast's action closes it, so only a departure with the toast up dismisses it.
      const run = () => {
        stopped = false
        stopStream = settingsOwner.start({}, (stop) => {
          stopped = true
          notifySettingsStreamStopped(stop, run)
        })
      }
      run()
      return () => {
        stopStream()
        if (stopped) dismissSettingsStreamStopped()
      }
    })
  }, [settingsOwner])
}

export function superviseSettingsStream(
  queryClient: QueryClient,
  signal: AbortSignal,
  overrides: Partial<SettingsStreamDependencies> = {},
  stopped?: (stop: SettingsStreamStop) => void,
) {
  return settingsOwnerFor(queryClient).superviseStream(signal, overrides, stopped)
}
