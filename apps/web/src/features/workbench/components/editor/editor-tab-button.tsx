import {
  dismissSoftKeyboardOnTouchActivation,
  ensurePointerModalityTracking,
  resolveActivationFocus,
} from '@shaulavo/workbench/core'
import { useEditorDocumentState } from '@/features/editor/state/document/document-state'
import { documentKey } from '@/lib/documents/utils/identity'
import { skipToken, useQuery } from '@tanstack/react-query'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import { fileSnapshotQueryOptions } from '@/lib/files/file-snapshot-query-cache'
import { toClientError } from '@/lib/errors/client-error-taxonomy'
import { assignRef } from '@workspace/ui/lib/assign-ref'
import { playClickFeedback } from '@workspace/ui/patterns/feedback-layer'
import { FileTypeIcon } from '@/components/files/file-type-icon'
import type { DraggableAttributes, DraggableSyntheticListeners } from '@dnd-kit/core'
import { useEffect, type CSSProperties, type MouseEvent, type Ref } from 'react'

import { useEditorTabIntentPrefetch } from '@/features/workspace/hooks/use-tab-intent-prefetch'
import type { EditorTabCloseTarget } from '@/features/workspace/utils/tab-close-targets'
import type { EditorTabModel } from '@/lib/workbench-layout/tab-types'
import { useEditorTabActions } from '@/features/editor/hooks/use-editor-tab-actions'
import { EditorTabMenu } from '@/features/workbench/components/editor/editor-tab-menu'
import { TabTrailingSlot } from '@/features/workbench/components/editor/tab-trailing-slot'
import { barTabClassName } from '@workspace/ui/patterns/bar-tabs'
import { tabFileResource } from '@/lib/documents/utils/capabilities'
import { tabContentKey } from '@/lib/documents/utils/tabs'
import { Shimmer } from '@workspace/ui/components/shimmer'
import { cn } from '@workspace/ui/lib/utils'
import { LockSimpleIcon } from '@phosphor-icons/react'
import { useUnavailableEnvironment } from '@/lib/environments/hooks/use-unavailable-environment'
import { useEditorWorkspaceState } from '@/lib/workbench-layout/workspace-store'
import { editorTabPosition } from '@/features/workbench/utils/tab-position'
import { ShortcutHintBadge } from '@/components/shortcut-hint-badge'
import { useKeyShortcuts } from '@/keymap/hooks/use-key-shortcuts'
import { selectItemCommandId } from '@/keymap/types'

export function EditorTabButton({
  closeTargets,
  dirty,
  dragAttributes,
  dragListeners,
  dragging = false,
  dragNodeRef,
  dragStyle,
  loading,
  tab,
}: {
  readonly closeTargets: readonly EditorTabCloseTarget[]
  readonly dirty: boolean
  readonly dragAttributes?: DraggableAttributes
  readonly dragListeners?: DraggableSyntheticListeners
  readonly dragging?: boolean
  readonly dragNodeRef?: Ref<HTMLButtonElement>
  readonly dragStyle?: CSSProperties
  readonly loading: boolean
  readonly tab: EditorTabModel
}) {
  const resource = tabFileResource(tab.content)
  const snapshot = useQuery<FileSnapshot>(
    resource
      ? { ...fileSnapshotQueryOptions(resource.path), enabled: false }
      : { queryKey: ['workbench', 'non-file-tab'], queryFn: skipToken },
  )
  const orphaned = useEditorDocumentState((state) => {
    if (tab.content.kind !== 'document') return false
    const sync = state.liveDocumentsByKey[documentKey(tab.content.document)]?.sync
    return sync?.kind === 'file' && sync.orphaned
  })
  const missing =
    orphaned || (snapshot.error !== null && toClientError(snapshot.error).category === 'not_found')
  const displayTab = missing
    ? { ...tab, name: `${tab.name} (missing)`, title: `${tab.title} (missing on disk)` }
    : tab
  const unavailable = useUnavailableEnvironment()
  const position = useEditorWorkspaceState((state) =>
    editorTabPosition(state.workbenchPanels, state.uiMode, tab.id),
  )
  const itemCommand = position ? selectItemCommandId(position) : null
  const keyShortcuts = useKeyShortcuts(itemCommand)
  const intentPrefetchRef = useEditorTabIntentPrefetch(tab)
  const { requestCloseTab, selectTab } = useEditorTabActions()
  // Stable ref composition keeps Foresight and DnD from re-registering on every render.
  const buttonRef = (node: HTMLButtonElement | null) => {
    intentPrefetchRef(node)
    assignRef(dragNodeRef, node)
  }

  useEffect(() => {
    ensurePointerModalityTracking()
  }, [])

  function handleSelectTab(event: MouseEvent<HTMLButtonElement>) {
    const decision = resolveActivationFocus(event.nativeEvent, 'auto')
    if (!decision.shouldFocusEditor) {
      dismissSoftKeyboardOnTouchActivation(decision, event.currentTarget)
    }
    selectTab(tab.id, decision)
  }

  function closeTab() {
    requestCloseTab(tab.id)
  }

  // Raw <button>: spreads dnd-kit drag listeners and needs role='tab'; Button offers neither.
  const trigger = (
    <button
      data-feedback='tick'
      data-row-press
      {...dragAttributes}
      {...dragListeners}
      aria-busy={loading || undefined}
      aria-keyshortcuts={keyShortcuts}
      aria-selected={tab.active}
      className={barTabClassName(
        tab.active,
        cn(
          'group/proof-tab focus-ring-inset relative max-w-48 min-w-0 cursor-pointer touch-none text-left outline-none',
          dragging && 'relative z-10 text-muted-foreground text-2xs',
        ),
      )}
      data-editor-tab-id={tab.id}
      data-editor-tab-key={tabContentKey(tab.content)}
      data-editor-tab-loading={loading || undefined}
      // copyPath resolves to the source file, which a diff tab shares with the file tab.
      data-editor-tab-path={tabFileResource(tab.content)?.path}
      draggable={false}
      ref={buttonRef}
      role='tab'
      style={dragStyle}
      title={
        unavailable
          ? `${displayTab.title} (read only; ${unavailable.label ?? unavailable.name} is unreachable)`
          : displayTab.title
      }
      type='button'
      onClickCapture={(event) => playClickFeedback(event.nativeEvent, event.currentTarget)}
      onClick={handleSelectTab}
    >
      <FileTypeIcon className='size-(--icon-size-sm) shrink-0 object-contain' icon={tab.icon} />
      <ShortcutHintBadge className='top-0.5 left-0.5' command={itemCommand} />
      {editorTabTitle(displayTab, loading)}
      {unavailable ? (
        <LockSimpleIcon
          aria-label='Read only'
          className='text-warning size-(--icon-size-sm) shrink-0'
        />
      ) : null}
      <TabTrailingSlot
        active={tab.active}
        dirty={dirty}
        orientation='horizontal'
        title={displayTab.title}
        onClose={closeTab}
      />
    </button>
  )

  return <EditorTabMenu closeTargets={closeTargets} tab={tab} trigger={trigger} />
}

function editorTabTitle(tab: EditorTabModel, loading: boolean) {
  return (
    <span className='flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden whitespace-nowrap'>
      {loading ? (
        <Shimmer className='min-w-0 flex-1 truncate'>{tab.name}</Shimmer>
      ) : (
        <span className='min-w-0 flex-1 truncate'>{tab.name}</span>
      )}
      {tab.diffSuffix ? (
        <span
          aria-hidden='true'
          className={cn(
            // Yields space before the filename does: a tab is 144px wide and
            // `(b25d374 *M)` alone nearly fills it, so a `shrink-0` suffix
            // truncated the name away entirely.
            'min-w-0 shrink truncate text-xs leading-none font-semibold tabular-nums',
            tab.diffStatus?.className ?? 'text-muted-foreground',
          )}
          title={tab.diffStatus?.title}
        >
          {tab.diffSuffix}
        </span>
      ) : null}
    </span>
  )
}
