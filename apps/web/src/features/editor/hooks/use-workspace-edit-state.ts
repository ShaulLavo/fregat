import { useSyncExternalStore } from 'react'

import { useWorkspaceEditService } from '@/features/editor/state/edit/workspace-edit-context'
import type { WorkspaceEditServiceSnapshot } from '@/features/editor/state/edit/workspace-edit-types'

export function useWorkspaceEditState<T>(select: (snapshot: WorkspaceEditServiceSnapshot) => T): T {
  const service = useWorkspaceEditService()
  const getSnapshot = () => select(service.getSnapshot())
  return useSyncExternalStore(service.subscribe, getSnapshot, getSnapshot)
}
