import { BottomPanel } from '@/features/workbench/components/bottom-panel'
import { CodePanel } from '@/features/workbench/components/code-panel'
import { SidebarPanel } from '@/features/workbench/components/sidebar-panel'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { EMPTY_GIT_FILES } from '@/lib/workbench-layout/tab-model'
import { useEditorConflictState } from '@/features/editor/state/conflict-state'
import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'
import { useStatus } from '@/features/git/hooks/use-status'
import { WorkbenchLayout } from '@/features/workbench/components/layout'

export function EditorSurfaceLayoutView({ rootPath }: { readonly rootPath: FilesystemPath }) {
  const conflicts = useEditorConflictState((state) => state.conflicts)
  const gitStatus = useStatus(rootPath)
  const gitFiles = gitStatus.data?.files ?? EMPTY_GIT_FILES
  const panels = useEditorWorkspaceState((state) => state.workbenchPanels)
  const layout = useEditorWorkspaceState((state) => state.workbenchLayout)
  const setWorkbenchLayout = useEditorWorkspaceState((state) => state.setWorkbenchLayout)

  return (
    <WorkbenchLayout
      bottom={<BottomPanel panels={panels} rootPath={rootPath} />}
      editor={
        <CodePanel conflicts={conflicts} gitFiles={gitFiles} panels={panels} rootPath={rootPath} />
      }
      sidebar={<SidebarPanel panels={panels} rootPath={rootPath} />}
      layout={layout}
      panels={panels}
      onLayoutChange={setWorkbenchLayout}
    />
  )
}
