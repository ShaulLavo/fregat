import type { PickedFsEntry } from '@/lib/files/file-system-types'
import type { WorkbenchLayout } from '@/lib/workbench-layout/layout'
import type { WorkspaceUiMode } from '@/lib/application/ui-mode'

export type TitlebarModel = {
  readonly gridTemplateColumns: string
  readonly workspaceTitle: string
}

export function titlebarModel(
  rootFolder: PickedFsEntry | null,
  layout: WorkbenchLayout,
  uiMode: WorkspaceUiMode,
): TitlebarModel {
  if (!rootFolder) {
    return { gridTemplateColumns: 'minmax(0, 1fr) auto', workspaceTitle: 'Fregat' }
  }
  if (uiMode === 'chat') {
    return { gridTemplateColumns: 'minmax(0, 1fr) auto', workspaceTitle: rootFolder.name }
  }

  return {
    gridTemplateColumns: `${layout.outerLayout.sidebar}% minmax(0, 1fr) auto`,
    workspaceTitle: rootFolder.name,
  }
}
