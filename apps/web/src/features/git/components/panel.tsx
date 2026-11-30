import { useEditorRuntime } from '@/features/editor/hooks/use-runtime'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { StateContext } from '@/features/git/state/store'
import { TickerNumber } from '@/components/feedback/ticker-number'
import { Spinner } from '@workspace/ui/components/spinner'
import { disabledDiffQueryKey } from '@/features/git/utils/query-keys'
import type { GitFileStatus } from '@workspace/contracts'
import { EmptyState } from '@workspace/ui/components/empty-state'
import { cn } from '@workspace/ui/lib/utils'
import { Activity, type ComponentProps } from 'react'
import { useIsFetching } from '@tanstack/react-query'
import { Button } from '@workspace/ui/components/button'
import { Tabs, TabsList, TabsTab } from '@workspace/ui/components/tabs'
import { PaneBar } from '@workspace/ui/components/pane-bar'
import { GitBranchIcon, GitDiffIcon } from '@phosphor-icons/react'
import { History } from '@/features/git/components/history'
import { useNavigation } from '@/hooks/use-navigation'

import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'
import { clientErrorMessage } from '@/lib/errors/client-error-taxonomy'
import { useStatusDisplay } from '@/features/git/hooks/use-status-display'

import { changeRows } from '@/features/git/utils/change-rows'
import { ChangesList } from '@/features/git/components/changes-list'
import { ToolPane } from '@workspace/ui/patterns/tool-pane'
import { CommitControls } from '@/features/git/components/history/commit-controls'
import { SubmodulesNotice } from '@/features/git/components/submodules-notice'
import { AutoPullStatus } from '@/features/git/components/auto-pull-status'
import { DiscardDialog } from '@/features/git/components/discard-dialog'
import { PanelLoading } from '@/features/git/components/panel-loading'
import { diffDocumentQueryKey } from '@/features/git/utils/diff-document-query'
import { FocusablePanel } from '@/components/panes/focusable-panel'
import { queryHasNoData } from '@/lib/requests/query-state'
import { StaleNotice } from '@/lib/environments/components/stale-notice'

const EMPTY_FILES: readonly GitFileStatus[] = []

export function Panel({ className, rootPath }: ComponentProps<'section'> & { rootPath: string }) {
  const runtime = useEditorRuntime()
  const store = runtime.gitStoreForRoot(filesystemPath(rootPath))
  const navigation = useNavigation()
  const panels = useEditorWorkspaceState((state) => state.workbenchPanels)
  const view = panels.activeGitTab

  function setView(activeGitTab: typeof view) {
    void navigation.setWorkbenchPanels({ ...panels, activeGitTab })
  }
  const status = useStatusDisplay(rootPath)
  const files = status.data?.files ?? EMPTY_FILES
  const repository = status.data?.repository ?? null
  const rows = changeRows(files)
  const hasLocalChanges = rows.staged.length > 0 || rows.worktree.length > 0

  const selectedContent = useEditorWorkspaceState((state) => state.selectedTabContent)
  const selectedDiff =
    selectedContent?.kind === 'document' && selectedContent.document.kind === 'git-diff'
      ? selectedContent.document.source
      : null
  const selectedDiffQueryKey = selectedDiff
    ? diffDocumentQueryKey(selectedDiff)
    : disabledDiffQueryKey
  const selectedDiffPending =
    useIsFetching({
      exact: true,
      predicate: queryHasNoData,
      queryKey: selectedDiffQueryKey,
    }) > 0
  const loadingDiff = selectedDiffPending && selectedDiff?.kind === 'snapshot' ? selectedDiff : null

  return (
    <StateContext value={store}>
      <FocusablePanel
        area='git'
        target={{ kind: 'git', rootPath }}
        aria-label='Git panel'
        className={cn('flex h-full min-h-0 flex-col text-foreground', className)}
      >
        <StaleNotice />
        <ToolPane
          bodyClassName='flex flex-col'
          scroll={false}
          state={{
            pending: view !== 'graph' && status.isPending,
            error: status.isError && !status.data,
            empty: !status.isPending && !repository,
          }}
          loading={<PanelLoading />}
          errorState={
            <EmptyState
              align='start'
              className='min-h-0 flex-1'
              action={
                <Button
                  disabled={status.isFetching}
                  onClick={() => void status.refetch()}
                  size='sm'
                  variant='outline'
                >
                  {status.isFetching ? <Spinner /> : null}Retry
                </Button>
              }
              description={clientErrorMessage(status.error)}
              title='Git is unavailable'
              tone='error'
            />
          }
          emptyState={
            <EmptyState align='start' className='min-h-0 flex-1' title='No Git repository' />
          }
          header={
            <PaneBar>
              <Tabs value={view} onValueChange={(next: typeof view) => setView(next)}>
                <TabsList aria-label='Git view'>
                  <TabsTab value='changes'>
                    <GitDiffIcon />
                    Changes
                    <span className='text-muted-foreground text-2xs tabular-nums'>
                      <TickerNumber value={files.length} />
                    </span>
                  </TabsTab>
                  <TabsTab value='graph'>
                    <GitBranchIcon />
                    Graph
                  </TabsTab>
                </TabsList>
              </Tabs>
            </PaneBar>
          }
        >
          <Activity mode={view === 'graph' ? 'visible' : 'hidden'}>
            <History rootPath={rootPath} />
          </Activity>
          <Activity mode={view === 'changes' ? 'visible' : 'hidden'}>
            {repository ? (
              <CommitControls
                hasLocalChanges={hasLocalChanges}
                repository={repository}
                rootPath={rootPath}
              />
            ) : null}
            <AutoPullStatus rootPath={rootPath} />
            <SubmodulesNotice rootPath={rootPath} />
            <ChangesList
              rootPath={rootPath}
              staged={rows.staged}
              worktree={rows.worktree}
              loadingPath={loadingDiff?.target.path}
              loadingSection={
                loadingDiff?.target.kind === 'moving' ? loadingDiff.target.changeSource : undefined
              }
            />
          </Activity>
        </ToolPane>
        <DiscardDialog rootPath={rootPath} />
      </FocusablePanel>
    </StateContext>
  )
}
