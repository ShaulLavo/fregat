import { useContext, useEffect } from 'react'

import { PhoneShellSlotsContext } from '@/features/phone/providers/shell-slots-context'
import type { PhoneLevel } from '@/features/phone/utils/level'

/**
 * Loads the closed dialogs' code once the first screen settles, whichever level the phone opened
 * on. The session list warms them itself once its rows are in (`SessionsScreen`). Repeat calls
 * reuse the cached module queries, so each overlay downloads once per page.
 */
export function useWarmOverlays(level: PhoneLevel, shown: boolean) {
  const warmOverlays = useContext(PhoneShellSlotsContext)?.warmOverlays
  useEffect(() => {
    if (!shown || level === 'sessions' || !warmOverlays) return
    if (!('requestIdleCallback' in window)) {
      const timer = setTimeout(warmOverlays, 2000)
      return () => clearTimeout(timer)
    }
    const handle = window.requestIdleCallback(warmOverlays)
    return () => window.cancelIdleCallback(handle)
  }, [level, shown, warmOverlays])
}
