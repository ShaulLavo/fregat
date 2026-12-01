import { scopedProjectKey } from '@workspace/contracts'
import { Button } from '@workspace/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@workspace/ui/components/dropdown-menu'
import { EmptyState } from '@workspace/ui/components/empty-state'
import { Spinner } from '@workspace/ui/components/spinner'
import { WorktreeManagerRow } from '@/features/chat-mode/components/lifecycle/worktree-manager-row'
import { useRailEnvironments } from '@/lib/chat-session/hooks/use-rail-environments'
import { useChatLifecycleDialogStore } from '@/features/chat-mode/state/lifecycle-dialog-store'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'

export function WorktreeManager() {
  const ref = useChatLifecycleDialogStore((state) =>
    state.dialog?.kind === 'worktree-manager' ? state.dialog.project : null,
  )
  const dismiss = useChatLifecycleDialogStore((state) => state.dismiss)
  const close = () => dismiss('worktree-manager')
  const open = useChatLifecycleDialogStore((state) => state.openWorktreeManager)
  const environments = useRailEnvironments()
  const projection = useChatProjectionStore((state) =>
    ref ? selectChatProjectionSlice(state, ref.environmentId) : null,
  )
  const project = ref ? projection?.projectById[ref.projectId] : null
  const worktrees =
    projection?.worktreeIds.flatMap((id) => {
      const worktree = projection.worktreeById[id]
      return worktree?.projectId === ref?.projectId ? [worktree] : []
    }) ?? []
  return (
    <Dialog
      open={ref !== null}
      onOpenChange={(value) => {
        if (!value) close()
      }}
    >
      <DialogContent className='max-h-[80vh] max-w-xl overflow-y-auto overscroll-contain'>
        <DialogHeader>
          <DialogTitle>Worktrees</DialogTitle>
          <DialogDescription>
            Each worktree is a separate copy of the project that sessions work in. Cleaning one up
            keeps its branch and commits.
          </DialogDescription>
        </DialogHeader>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant='outline'>{project?.title ?? 'Choose project'}</Button>}
          />
          <DropdownMenuContent>
            {environments.flatMap((environment) =>
              environment.projects.map((project) => {
                const target = { environmentId: environment.environmentId, projectId: project.id }
                return (
                  <DropdownMenuItem key={scopedProjectKey(target)} onClick={() => open(target)}>
                    {project.title}
                    {environments.length > 1
                      ? ` · ${environment.label ?? environment.environmentId}`
                      : ''}
                  </DropdownMenuItem>
                )
              }),
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {!projection?.bootstrapComplete ? <Spinner label='Loading worktrees' /> : null}
        {projection?.bootstrapComplete && worktrees.length === 0 ? (
          <EmptyState
            title='No worktrees'
            description='Sessions started in a new worktree show up here.'
          />
        ) : null}
        {ref && project ? (
          <ul aria-label='Project worktrees'>
            {worktrees.map((worktree) => (
              <WorktreeManagerRow
                key={`${ref.environmentId}:${worktree.id}`}
                environmentId={ref.environmentId}
                project={project}
                worktree={worktree}
              />
            ))}
          </ul>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
