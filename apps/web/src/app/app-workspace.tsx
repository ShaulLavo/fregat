import { useNavigation } from '@/hooks/use-navigation'
import { toClientError } from '@/lib/errors/client-error-taxonomy'
import { reportError } from '@/lib/error-feedback/client-error-feedback'
import { DeferredFirstWorkspace } from '@/features/onboarding/components/deferred-first-workspace'
import { LoadingState } from '@workspace/ui/components/loading-state'
import { ProjectPicker } from '@/features/environments/components/project-picker'
import { useConnectedMachines } from '@/hooks/use-connected-machines'
import { useQueryClient } from '@tanstack/react-query'
import { originForQueryClient } from '@/lib/environments/state/query-clients'
import { primaryServerOrigin } from '@/lib/environments/client'
import { FilePicker } from '@/components/files/file-picker'
import { WorkspaceView } from '@/app/workspace-view'
import { ShellBody } from '@/features/workspace/components/shell-body'
import { useDisplayedShell } from '@/app/use-displayed-shell'
import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'
import { useOpenWorkspaceRoot } from '@/features/workspace/hooks/use-open-root'
import { useValidateRootFolder } from '@/features/workspace/hooks/use-validate-root-folder'
import { useWorkspaceEvents } from '@/features/workspace/hooks/use-events'
import { log } from '@/lib/client-logging/client-logging'
import type { PickedFsEntry } from '@/lib/files/file-system-types'

export function AppWorkspace({ restoringWorkspace }: { readonly restoringWorkspace: boolean }) {
  const { openMachineProject } = useNavigation()
  const machines = useConnectedMachines()
  const origin = originForQueryClient(useQueryClient())
  const chooseMachine = machines.length > 1 || origin !== primaryServerOrigin()
  const pickerOpen = useEditorWorkspaceState((state) => state.pickerOpen)
  const rootFolder = useEditorWorkspaceState((state) => state.rootFolder)
  const setPickerOpen = useEditorWorkspaceState((state) => state.setPickerOpen)
  const openWorkspaceRoot = useOpenWorkspaceRoot()
  const { query } = useDisplayedShell()

  useValidateRootFolder()
  useWorkspaceEvents(rootFolder)

  const handlePick = (entry: PickedFsEntry) => {
    void openPickedWorkspaceRoot(entry, openWorkspaceRoot)
  }

  if (!rootFolder && restoringWorkspace) {
    return (
      <LoadingState label='Restoring workspace' className='flex h-full flex-col gap-3 p-6'>
        <div className='skeleton-sweep h-4 w-48 rounded-md' />
        <div className='skeleton-sweep h-4 w-32 rounded-md' />
      </LoadingState>
    )
  }

  return (
    <>
      <div className='flex h-full min-h-0 flex-col'>
        {rootFolder ? (
          <WorkspaceView rootFolder={rootFolder} />
        ) : (
          // The shell decides its own chrome before any workspace exists: a phone gets phone screens.
          <ShellBody query={query} rootPath={null}>
            <DeferredFirstWorkspace openProject={openMachineProject} />
          </ShellBody>
        )}
      </div>
      <FilePicker
        native
        onOpenChange={setPickerOpen}
        onPick={handlePick}
        open={pickerOpen && !chooseMachine}
        value={rootFolder}
      />
      {pickerOpen && chooseMachine ? (
        <ProjectPicker
          machines={machines}
          onClose={() => setPickerOpen(false)}
          onPick={(machine, path) => {
            void openMachineProject(machine, path).catch((error: unknown) => {
              reportError(toClientError(error))
            })
          }}
        />
      ) : null}
    </>
  )
}

async function openPickedWorkspaceRoot(
  entry: PickedFsEntry,
  openWorkspaceRoot: ReturnType<typeof useOpenWorkspaceRoot>,
) {
  const result = await openWorkspaceRoot(entry.path)
  if (result !== 'opened' && result !== 'already-open') return

  log.info({
    action: 'workspace.root_selected',
    area: 'workspace',
    entryType: entry.type,
    path: entry.path,
  })
}
