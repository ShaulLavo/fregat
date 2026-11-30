import { UnsavedChangesDialog } from '@/features/editor/components/unsaved-changes-dialog'
import { allEditorTabs } from '@/lib/documents/utils/groups'
import { Button } from '@workspace/ui/components/button'
import { useDirtyTabCloseRequest } from '@/features/editor/hooks/use-dirty-tab-close'
import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'

export function SettingsLifecycle() {
  const close = useDirtyTabCloseRequest()
  const commands = useEditorCommands()
  const groups = useEditorWorkspaceState((state) => state.workbenchPanels.editorGroups)
  const tabs = allEditorTabs(groups)

  return (
    <div data-workbench=''>
      <Button onClick={() => void commands.openSettingsEditor()}>Open settings</Button>
      <Button onClick={() => close.requestCloseTabs(tabs.map((tab) => tab.id))}>
        Close all settings
      </Button>
      {tabs.map((tab) => (
        <Button key={tab.id} onClick={() => close.requestCloseTab(tab.id)}>
          Close {tab.id}
        </Button>
      ))}
      <output aria-label='Settings tab count'>{tabs.length}</output>
      <UnsavedChangesDialog {...close.closeDialog} />
    </div>
  )
}
