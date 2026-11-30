import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import type { GitFileStatus } from '@workspace/contracts'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { minimumGroupSize } from '@/lib/documents/utils/group-layout'
import { EMPTY_GIT_FILES } from '@/lib/workbench-layout/tab-model'
import type { EditorTabConflictMap } from '@/lib/workbench-layout/tab-types'
import type { WorkbenchPanels } from '@/lib/workbench-layout/panels'
import { EditorGroup } from '@/features/workbench/components/editor/editor-group'
import { EditorGroupsLayout } from '@/features/workbench/components/editor/editor-groups-layout'
import { EditorGroupsDragProvider } from '@/features/workbench/components/editor/editor-groups-drag-provider'

export function CodePanel({
  conflicts,
  gitFiles = EMPTY_GIT_FILES,
  panels,
  rootPath,
}: {
  readonly conflicts: EditorTabConflictMap
  readonly gitFiles?: readonly GitFileStatus[]
  readonly panels: WorkbenchPanels
  readonly rootPath: FilesystemPath
}) {
  const { resizeEditorSplit } = useEditorCommands()
  const minimum = minimumGroupSize(panels.editorGroups.root)

  return (
    <EditorGroupsDragProvider key={rootPath}>
      <div className='h-full min-h-0 min-w-0 overflow-auto' data-editor-groups=''>
        <div
          className='h-full min-h-full min-w-full'
          style={{ minWidth: minimum.width, minHeight: minimum.height }}
        >
          <EditorGroupsLayout
            activeGroupId={panels.editorGroups.activeGroupId}
            node={panels.editorGroups.root}
            onResize={(input) => void resizeEditorSplit(input)}
            renderGroup={(group, active) => (
              <EditorGroup
                active={active}
                conflicts={conflicts}
                gitFiles={gitFiles}
                group={group}
                rootPath={rootPath}
              />
            )}
          />
        </div>
      </div>
    </EditorGroupsDragProvider>
  )
}
