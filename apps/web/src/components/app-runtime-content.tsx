import { UnsavedChangesDialog } from '@/features/editor/components/unsaved-changes-dialog'
import { AppShell } from '@/components/app-shell'
import { useDirtyTabCloseRequest } from '@/features/editor/hooks/use-dirty-tab-close'
import { EditorTabActionsProvider } from '@/features/editor/providers/tab-actions-provider'
import { useRestoreRecentWorkspaceRoot } from '@/features/workspace/hooks/use-restore-recent-root'
import { useAutoSave } from '@/features/editor/hooks/use-auto-save'
import { CommandProvider } from '@/keymap/providers/command-provider'
import { ComposerAttachProvider } from '@/providers/composer-attach-provider'
import { DiagnosticFixProvider } from '@/providers/diagnostic-fix-provider'
import { useDisplayedShell } from '@/features/workspace/hooks/use-displayed-shell'
import { PresentationContext } from '@workspace/ui/patterns/sheet'
import { WorkspaceEditPreviewDialog } from '@/features/editor/components/workspace-edit-preview-dialog'

export function AppRuntimeContent() {
  const { closeDialog, requestCloseTab, requestCloseTabs } = useDirtyTabCloseRequest()

  useAutoSave()
  const restoringWorkspace = useRestoreRecentWorkspaceRoot()
  const shell = useDisplayedShell().kind

  return (
    // Above the command provider, whose dialogs (settings, palette, pickers) render beside the shell.
    // The phone presents pickers, popovers and menus as bottom sheets.
    <PresentationContext value={shell === 'phone' ? 'sheet' : 'anchored'}>
      <EditorTabActionsProvider
        requestCloseTab={requestCloseTab}
        requestCloseTabs={requestCloseTabs}
      >
        <CommandProvider>
          <WorkspaceEditPreviewDialog />
          <ComposerAttachProvider>
            <DiagnosticFixProvider>
              <AppShell
                dirtyTabCloseDialog={<UnsavedChangesDialog {...closeDialog} />}
                restoringWorkspace={restoringWorkspace}
              />
            </DiagnosticFixProvider>
          </ComposerAttachProvider>
        </CommandProvider>
      </EditorTabActionsProvider>
    </PresentationContext>
  )
}
