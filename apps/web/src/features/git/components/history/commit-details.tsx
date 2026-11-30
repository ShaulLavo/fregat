import { blobDiffQueryOptions } from '@/lib/comparisons/blob-diff-query'
import { useHeldUntilReady } from '@/hooks/use-held-until-ready'
import { Spinner } from '@workspace/ui/components/spinner'
import { useListbox } from '@workspace/ui/patterns/use-listbox'
import { CaretDownIcon, CopyIcon, XIcon } from '@phosphor-icons/react'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@workspace/ui/components/collapsible'
import { cn } from '@workspace/ui/lib/utils'
import { useNavigation } from '@/hooks/use-navigation'
import { useRef, useLayoutEffect, useState } from 'react'
import { useHistoryView } from '@/features/git/hooks/history/use-history-view'
import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'
import type { HistoricalDiffOpen } from '@/lib/documents/utils/comparisons'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { PaneBar } from '@workspace/ui/components/pane-bar'
import { Button } from '@workspace/ui/components/button'
import { EmptyState } from '@workspace/ui/components/empty-state'
import { LoadingState } from '@workspace/ui/components/loading-state'
import { ToolbarButton } from '@/components/toolbar-button'
import { useCommitDetails } from '@/features/git/hooks/history/use-commit-details'
import { GitFileRow } from '@/components/files/git-file-row'
import { gitStatusSymbol } from '@/lib/comparisons/git-status-symbols'
import { copyTextToClipboard } from '@/lib/platform/clipboard'
import { clientErrorMessage } from '@/lib/errors/client-error-taxonomy'
import { historyMessageBody } from '@/features/git/utils/history-presentation'

export function CommitDetails({
  rootPath: nextRoot,
  commit: nextCommit,
  onClose,
  onOpen,
}: {
  rootPath: string
  commit: string
  onClose: () => void
  onOpen: (input: HistoricalDiffOpen) => void
}) {
  const requested = useCommitDetails(nextRoot, nextCommit)
  const ready = !requested.isPending && !requested.isPlaceholderData
  const rootPath = useHeldUntilReady(nextRoot, ready)
  const commit = useHeldUntilReady(nextCommit, ready)
  const details = useCommitDetails(rootPath, commit)
  const shownCommit = details.data?.id ?? commit
  const navigation = useNavigation()
  const panels = useEditorWorkspaceState((state) => state.workbenchPanels)
  const open = panels.gitCommitDetailsOpen
  const { view, updateView } = useHistoryView()
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollPosition = useRef({ rootPath, commit, top: view.detailsScrollTop })
  const [activeFile, setActiveFile] = useState<{
    rootPath: string
    commit: string
    path: string | null
  }>({ rootPath, commit, path: null })
  if (activeFile.rootPath !== rootPath || activeFile.commit !== commit)
    setActiveFile({ rootPath, commit, path: null })
  const activePath = activeFile.path
  function setActivePath(path: string | null) {
    setActiveFile({ rootPath, commit, path })
  }
  const fileList = useListbox({
    role: 'tree',
    items: (details.data?.files ?? []).map((file) => ({
      id: file.path,
      disabled: file.kind === 'submodule',
    })),
    activeId: activePath,
    onActiveChange: setActivePath,
    onSelect: setActivePath,
    onCommit: (path) => {
      const file = details.data?.files.find((file) => file.path === path)
      if (file && details.data)
        onOpen({ rootPath: filesystemPath(rootPath), details: details.data, file })
    },
  })
  const loadedCommit = details.data?.id
  useLayoutEffect(() => {
    if (!loadedCommit || !scrollRef.current) return
    if (
      scrollPosition.current.rootPath !== rootPath ||
      scrollPosition.current.commit !== loadedCommit
    )
      scrollPosition.current = { rootPath, commit: loadedCommit, top: 0 }
    scrollRef.current.scrollTop = scrollPosition.current.top
  }, [loadedCommit, rootPath])
  return (
    <Collapsible
      render={<section aria-label='Commit details' />}
      className='flex h-full min-h-0 flex-col'
      open={open}
      onOpenChange={(gitCommitDetailsOpen) => {
        void navigation.setWorkbenchPanels({ ...panels, gitCommitDetailsOpen })
      }}
    >
      <PaneBar>
        <CollapsibleTrigger
          aria-label='Commit information'
          className='focus-ring flex min-w-0 flex-1 items-center gap-1.5 text-left font-mono text-xs outline-none'
          title={shownCommit}
        >
          <CaretDownIcon
            className={cn(
              'size-(--icon-size-sm) shrink-0 transition-transform',
              !open && '-rotate-90',
            )}
          />
          {shownCommit.slice(0, 10)}
        </CollapsibleTrigger>
        {requested.isFetching ? <Spinner label='Loading selected commit' size='xs' /> : null}
        <ToolbarButton
          label='Copy commit hash'
          onClick={() => {
            void copyTextToClipboard(shownCommit, 'commit hash')
          }}
        >
          <CopyIcon />
        </ToolbarButton>
        <ToolbarButton label='Close commit details' onClick={onClose}>
          <XIcon />
        </ToolbarButton>
      </PaneBar>
      {details.isPending ? (
        <LoadingState label='Loading commit details' className='p-3'>
          <div className='skeleton-sweep h-3 w-3/4 rounded-md' />
        </LoadingState>
      ) : null}
      {details.isError ? (
        <div className='p-3'>
          <EmptyState
            tone='error'
            title='Could not load commit'
            description={clientErrorMessage(details.error)}
          />
          <Button
            size='sm'
            variant='outline'
            onClick={() => {
              void details.refetch()
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {details.data ? (
        <div
          ref={scrollRef}
          className='min-h-0 flex-1 overflow-auto'
          onScrollEnd={(event) => {
            void updateView({ detailsScrollTop: event.currentTarget.scrollTop })
          }}
        >
          <CollapsibleContent className='space-y-2 p-3'>
            <p className='text-sm font-semibold wrap-anywhere'>{details.data.subject}</p>
            <p className='text-muted-foreground text-xs wrap-anywhere'>
              {details.data.author}{' '}
              <span title={details.data.authorEmail}>&lt;{details.data.authorEmail}&gt;</span>
            </p>
            <p className='text-muted-foreground text-2xs font-mono tabular-nums'>
              {new Date(details.data.timestamp).toLocaleString()}
            </p>
            {details.data.message !== details.data.subject ? (
              <p className='text-xs wrap-anywhere whitespace-pre-wrap'>
                {historyMessageBody(details.data.message, details.data.subject)}
              </p>
            ) : null}
            <div className='text-2xs text-muted-foreground flex flex-wrap gap-1'>
              <span>
                {details.data.parents.length > 1 ? 'Merge · compared with first parent' : 'Parent'}
              </span>
              {details.data.parents.length === 0 ? <span>None · initial commit</span> : null}
              {details.data.parents.map((parent) => (
                <span key={parent} title={parent} className='font-mono'>
                  {parent.slice(0, 7)}
                </span>
              ))}
            </div>
            <Button
              variant='ghost'
              size='sm'
              onClick={() => {
                void copyTextToClipboard(details.data.message, 'commit message')
              }}
            >
              Copy message
            </Button>
          </CollapsibleContent>
          <PaneBar>
            <span className='text-xs font-medium'>Changed files</span>
            <span className='text-muted-foreground text-2xs font-mono tabular-nums'>
              {details.data.files.length}
            </span>
          </PaneBar>
          <div {...fileList.containerProps} aria-label='Commit files'>
            {details.data.files.map((file) => (
              <GitFileRow
                key={file.path}
                prefetch={file.kind === 'submodule' ? null : blobDiffQueryOptions(file)}
                rowProps={fileList.rowProps(file.path)}
                path={file.path}
                oldPath={file.oldPath}
                rootPath={rootPath}
                status={gitStatusSymbol(file.status, 'historical')}
                historical
                disabledReason={
                  file.kind === 'submodule' ? 'Submodule reference changed' : undefined
                }
                onOpen={() => {
                  if (details.data)
                    onOpen({ rootPath: filesystemPath(rootPath), details: details.data, file })
                }}
              />
            ))}
          </div>
          {details.data.files.length === 0 ? (
            <EmptyState title='No file changes' className='p-3' />
          ) : null}
        </div>
      ) : null}
    </Collapsible>
  )
}
