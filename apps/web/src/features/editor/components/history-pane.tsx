import { useHeldUntilReady } from '@/hooks/use-held-until-ready'
import { ToolPane } from '@workspace/ui/patterns/tool-pane'
import type { DocumentKey, FilesystemPath, TabId } from '@/lib/documents/utils/types'
import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react'
import type {
  EditorHistoryGraphNode,
  EditorTextBuffer,
  HistoryComparison,
  HistoryNodeId,
  HistoryViewer,
} from '@singapore-editor/core/document'
import { useIsMutating, useMutation } from '@tanstack/react-query'
import { Button } from '@workspace/ui/components/button'
import { EmptyState } from '@workspace/ui/components/empty-state'
import { LoadingState } from '@workspace/ui/components/loading-state'
import { PaneBar } from '@workspace/ui/components/pane-bar'
import { Spinner } from '@workspace/ui/components/spinner'
import { useEffect, useState, type KeyboardEvent } from 'react'

import { historyDiffAttachment, type DiffAttachment } from '@/lib/comparisons/diff-attachment'
import { DiffEditor } from '@/features/editor/components/diff-editor'
import { HistoryClearDialog } from '@/features/editor/components/history-clear-dialog'
import { HistoryGraphStrip } from '@/features/editor/components/history-graph-strip'
import { useHistoryViewer } from '@/features/editor/hooks/use-history-viewer'
import {
  historyClearMutationOptions,
  historyRestoreMutationOptions,
} from '@/features/editor/state/history/history-mutations'
import type { HistoryComparisonResult } from '@/features/editor/utils/document/history-compare'
import {
  historyStateExcerpt,
  historyStateLabel,
  historyStateSource,
  historyStateSummary,
  relativeTimeLabel,
} from '@/features/editor/utils/document/history-state-label'
import { editorMutationKeys } from '@/features/editor/utils/mutation-keys'
import { useSettingValue } from '@/hooks/use-setting-value'
import { useFocusTarget } from '@/lib/focus/hooks/use-target'

const CLOCK_TICK_MS = 30_000

export function HistoryPane({
  buffer,
  documentKey,
  path,
  rootPath,
  tabId,
  onLeave,
}: {
  buffer: EditorTextBuffer
  documentKey: DocumentKey
  path: FilesystemPath
  rootPath: FilesystemPath
  tabId: TabId
  /** Escape with nothing selected: hand focus back to the file's own editor. */
  onLeave?: () => void
}) {
  const mode = useSettingValue('editor.diff.viewMode')
  const snapshot = useHistoryViewer(buffer, path, rootPath, tabId)
  const viewer = snapshot?.viewer ?? null
  const nextState = snapshot?.state ?? null
  const restore = useMutation(historyRestoreMutationOptions(documentKey, buffer))
  const clear = useMutation(historyClearMutationOptions(documentKey, buffer))
  const restoring =
    useIsMutating({ mutationKey: editorMutationKeys.historyRestore(documentKey) }) > 0
  const [clearOpen, setClearOpen] = useState(false)
  const comparisonPending =
    nextState?.selectedIds.length === 2 &&
    (!nextState.comparison || nextState.comparison.status === 'pending')
  const shown = useHeldUntilReady(snapshot, !comparisonPending)
  const state = shown?.state ?? null
  const now = useClock()

  const graph = state?.graph ?? null
  const focused = graph?.nodes.find((node) => node.id === state?.focusedId) ?? null
  const restoreTarget =
    state && viewer && state.focusedId !== null ? viewer.node(state.focusedId) : null
  const focusedDiff = shown?.focusedComparison ?? null
  const selectedComparison = state?.comparison?.status === 'ready' ? state.comparison.result : null
  const focusedComparison = state?.lostIds.length ? null : focusedDiff
  const displayedDiff = state?.selectedIds.length === 2 ? selectedComparison : focusedComparison
  const attachment = historyDiffAttachment(
    shown?.displayedRead ?? null,
    displayedDiff === 'too-large' ? null : displayedDiff,
    state?.selectedIds.length === 2 ? 'selected' : 'focused',
  )
  const hasDiffEditor =
    displayedDiff !== null && displayedDiff !== 'too-large' && displayedDiff.hunks.length > 0
  const { ref: focusRef } = useFocusTarget<HTMLDivElement>(
    {
      area: 'editor',
      id: { kind: 'editor', key: path, surface: 'history', tabId },
      onIntent: (intent, element) => {
        if (intent !== 'focus') return false
        const graph = element.querySelector<SVGSVGElement>('[role="listbox"]')
        if (!graph) return false
        graph.focus()
        return true
      },
    },
    !hasDiffEditor,
  )

  if (!viewer || !state || !graph) return null

  const canRestore = restoreTarget !== null && !restoreTarget.isCurrent && !restoring
  const twoSelected = state.selectedIds.length === 2

  function focusNode(id: HistoryNodeId) {
    viewer?.focus(id)
  }

  function handleKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    if (!viewer || !state) return
    const handled = historyKeyAction(event, viewer, {
      restore: () => {
        if (canRestore && restoreTarget) restore.mutate(restoreTarget.id)
      },
      leave: () => onLeave?.(),
    })
    if (handled) event.preventDefault()
  }

  return (
    <ToolPane
      className='h-full'
      header={null}
      bodyClassName='flex flex-col'
      scroll={false}
      data-history-pane={documentKey}
      ref={focusRef}
      subheader={
        <>
          <div className='overflow-x-auto px-(--bar-padding-x) py-1'>
            <HistoryGraphStrip
              focusedId={state.focusedId}
              graph={graph}
              now={now}
              selectedIds={state.selectedIds}
              onFocus={focusNode}
              onKeyDown={handleKeyDown}
              onToggleSelect={(id) => {
                viewer.toggleSelection(id)
              }}
            />
          </div>
          <PaneBar className='justify-between gap-(--density-control-gap)'>
            {focused ? <HistoryStateRow node={focused} now={now} /> : null}
            {!focused ? (
              <span className='text-muted-foreground text-xs'>No version selected</span>
            ) : null}
            <div className='flex shrink-0 items-center gap-(--density-control-gap)'>
              {comparisonPending ? <Spinner size='xs' label='Comparing versions' /> : null}
              <Button
                disabled={!canRestore}
                size='sm'
                type='button'
                variant='outline'
                onClick={() => canRestore && restoreTarget && restore.mutate(restoreTarget.id)}
              >
                {restoring ? <Spinner /> : <ArrowCounterClockwiseIcon data-icon='inline-start' />}
                Use this version
              </Button>
              <Button
                disabled={graph.nodes.length < 2}
                size='sm'
                type='button'
                variant='ghost'
                onClick={() => setClearOpen(true)}
              >
                Clear history
              </Button>
            </div>
          </PaneBar>
        </>
      }
    >
      <div className='min-h-0 flex-1'>
        <HistoryComparisonBody
          attachment={attachment}
          comparison={twoSelected ? state.comparison : undefined}
          diff={focusedDiff}
          focused={focused}
          lostIds={state.lostIds}
          mode={mode}
          tabId={tabId}
        />
      </div>
      <HistoryClearDialog
        documentKey={documentKey}
        open={clearOpen}
        stateCount={graph.nodes.length - 1}
        onConfirm={() => clear.mutate(undefined, { onSettled: () => setClearOpen(false) })}
        onOpenChange={setClearOpen}
      />
    </ToolPane>
  )
}

function HistoryStateRow({ node, now }: { node: EditorHistoryGraphNode; now: number }) {
  const source = historyStateSource(node)
  const excerpt = historyStateExcerpt(node)
  return (
    <div
      className='flex min-w-0 flex-1 items-center gap-(--density-control-gap) text-xs'
      title={excerpt ? `${historyStateLabel(node, now)}: ${excerpt}` : historyStateLabel(node, now)}
    >
      <span className='shrink-0 font-medium'>{historyStateSummary(node)}</span>
      {source ? <span className='text-muted-foreground shrink-0'>{source}</span> : null}
      <span className='text-muted-foreground shrink-0 tabular-nums'>
        {relativeTimeLabel(node.committedAt, now)}
      </span>
      {excerpt ? <span className='text-muted-foreground truncate font-mono'>{excerpt}</span> : null}
    </div>
  )
}

function HistoryComparisonBody({
  attachment,
  comparison,
  diff,
  focused,
  lostIds,
  mode,
  tabId,
}: {
  attachment: DiffAttachment | null
  comparison: HistoryComparison<HistoryComparisonResult> | null | undefined
  diff: HistoryComparisonResult | null
  focused: EditorHistoryGraphNode | null
  lostIds: readonly HistoryNodeId[]
  mode: 'split' | 'stacked'
  tabId: TabId
}) {
  if (comparison === null || comparison?.status === 'pending') {
    return (
      <LoadingState className='flex h-full flex-col gap-3 p-4' label='Comparing versions'>
        <div className='skeleton-sweep h-4 w-3/4 rounded-md' />
        <div className='skeleton-sweep h-4 w-1/2 rounded-md' />
        <div className='skeleton-sweep h-4 w-2/3 rounded-md' />
      </LoadingState>
    )
  }
  if (comparison?.status === 'failed') {
    return <EmptyState className='h-full' title='Could not compare these versions.' tone='error' />
  }
  if (comparison?.status === 'ready') {
    return (
      <DiffBody
        attachment={attachment}
        file={comparison.result}
        mode={mode}
        sameText='These versions have the same text.'
        tabId={tabId}
      />
    )
  }
  if (lostIds.length > 0) {
    return (
      <EmptyState
        className='h-full'
        hint='History keeps a limited number of versions. Pick another one.'
        title='That version was deleted.'
      />
    )
  }
  if (!focused || focused.isCurrent) {
    return (
      <EmptyState
        className='h-full'
        hint='Pick an earlier version to see what changed. Shift+click or Shift+arrow selects two versions to compare.'
        title='This is the current version.'
      />
    )
  }
  return (
    <DiffBody
      attachment={attachment}
      file={diff}
      mode={mode}
      sameText='Same text as the current version.'
      tabId={tabId}
    />
  )
}

function DiffBody({
  attachment,
  file,
  mode,
  sameText,
  tabId,
}: {
  attachment: DiffAttachment | null
  file: HistoryComparisonResult | null
  mode: 'split' | 'stacked'
  sameText: string
  tabId: TabId
}) {
  if (file === 'too-large') {
    return <EmptyState className='h-full' title='Too large to compare here.' />
  }
  if (file && file.hunks.length === 0) return <EmptyState className='h-full' title={sameText} />
  return <DiffEditor attachment={attachment} mode={mode} tabId={tabId} />
}

function useClock(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

// Arrows walk sequence order, Shift extends to a second selection, Up and Down follow the tree.
function historyKeyAction(
  event: KeyboardEvent<SVGSVGElement>,
  viewer: HistoryViewer<HistoryComparisonResult>,
  actions: { restore: () => void; leave: () => void },
): boolean {
  const before = viewer.getState().focusedId
  const extend = (moved: boolean) => {
    if (!moved || !event.shiftKey || before === null) return moved
    const after = viewer.getState().focusedId
    viewer.clearSelection()
    viewer.toggleSelection(before)
    if (after !== null) viewer.toggleSelection(after)
    return true
  }
  switch (event.key) {
    case 'ArrowLeft':
      return extend(viewer.focusPrevious())
    case 'ArrowRight':
      return extend(viewer.focusNext())
    case 'ArrowUp':
      return viewer.focusParent()
    case 'ArrowDown':
      return viewer.focusChild()
    case 'Home':
      return viewer.focusCurrent()
    case ' ':
      return before === null ? false : viewer.toggleSelection(before)
    case 'Enter':
      actions.restore()
      return true
    case 'Escape':
      if (viewer.getState().selectedIds.length > 0) {
        viewer.clearSelection()
        return true
      }
      actions.leave()
      return true
    default:
      return false
  }
}
