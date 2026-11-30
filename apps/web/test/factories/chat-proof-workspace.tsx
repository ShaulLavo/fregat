import { useEffect } from 'react'

import { useEditorWorkspaceStoreApi } from '@/lib/workbench-layout/workspace-store'
import type { WorkspaceRootFolder } from '@/lib/files/file-system-types'

export function ChatProofWorkspace({
  onReady,
}: {
  onReady: (selectRoot: (entry: WorkspaceRootFolder) => void) => void
}) {
  const workspace = useEditorWorkspaceStoreApi()
  useEffect(() => onReady(workspace.getState().switchWorkspace), [onReady, workspace])
  return null
}
