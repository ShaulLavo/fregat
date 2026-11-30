import { useEffect, useEffectEvent } from 'react'

import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'
import { rememberDeskMode } from '@/lib/platform/shell/state/store'

/** A narrowed desktop window returns to its previous mode when it widens. */
export function useStart() {
  const uiMode = useEditorWorkspaceState((state) => state.uiMode)
  const start = useEffectEvent(() => {
    rememberDeskMode(uiMode)
  })

  useEffect(() => start(), [])
}
