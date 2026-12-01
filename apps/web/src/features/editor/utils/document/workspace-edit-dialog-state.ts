import type { WorkspaceEditServiceSnapshot } from '@/features/editor/state/edit/workspace-edit-types'

export function selectWorkspaceEditPreview(
  snapshot: WorkspaceEditServiceSnapshot,
): WorkspaceEditServiceSnapshot | null {
  switch (snapshot.phase) {
    case 'preparing':
    case 'awaiting-confirmation':
    case 'applying':
    case 'stale':
    case 'partial':
      return snapshot
    default:
      return null
  }
}
