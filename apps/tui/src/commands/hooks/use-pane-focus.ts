import { useLayoutEffect } from 'react'
import { useStore } from 'zustand'
import type { FocusArea } from '@workspace/client-core/commands/focus'
import { useCommands } from '@/commands/hooks/use-commands'
import { useCommandFocus } from '@/commands/hooks/use-command-focus'

export function usePaneFocus({
  id,
  area,
  enabled,
  textEntry = false,
  autoFocus = false,
}: {
  readonly id: string
  readonly area: FocusArea
  readonly enabled: boolean
  readonly textEntry?: boolean
  readonly autoFocus?: boolean
}) {
  const { focus } = useCommands()
  // Whole snapshot on purpose: useCommandFocus refreshes availability and re-activates on every
  // render, and approvals and overlays depend on that happening for each focus change.
  const snapshot = useStore(focus.store)
  const target = snapshot.requested?.target ?? snapshot.current
  const focused = enabled && target?.widgetId === id
  const registration = useCommandFocus(
    {
      ...snapshot.scope,
      id,
      area,
      textEntry,
      available: enabled,
      focus: () => enabled,
    },
    focused,
  )
  useLayoutEffect(() => {
    const target = registration.current
    if (!autoFocus || !enabled || !target) return
    const { token } = focus.request({ kind: 'target', token: target })
    return () => focus.cancelRequest(token)
  }, [area, autoFocus, enabled, focus, id, registration, snapshot.scope, textEntry])
  return focused
}
