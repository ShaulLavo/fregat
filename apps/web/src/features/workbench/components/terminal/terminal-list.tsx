import { useKeymapNode } from '@/keymap/hooks/use-keymap-node'
import { useState } from 'react'
import { closestCenter, DndContext, type DragEndEvent } from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { forwardActiveRowKey } from '@/lib/ui/list-keyboard'
import { useListbox } from '@workspace/ui/patterns/use-listbox'

import { TerminalListRow } from '@/features/workbench/components/terminal/terminal-list-row'
import { useTabStripSensors } from '@/features/workbench/hooks/use-tab-strip-sensors'
import { useTerminalTabActions } from '@/features/workbench/hooks/use-terminal-tab-actions'
import { tabReorderIntent } from '@/features/workbench/utils/tab-dnd'
import type { TerminalTabRecord } from '@/lib/workbench-layout/terminal-tabs'
import { log } from '@/lib/client-logging/client-logging'

const TERMINAL_LIST_DND_MODIFIERS = [restrictToVerticalAxis]

export function TerminalList({
  activeTabId,
  rootPath,
  tabs,
}: {
  readonly activeTabId: string | null
  readonly rootPath: string
  readonly tabs: readonly TerminalTabRecord[]
}) {
  const { closeTab, renameTab, reorderTab, selectTab, activateTab } =
    useTerminalTabActions(rootPath)
  const sensors = useTabStripSensors()

  const [renamingTabId, setRenamingTabId] = useState<string | null>(null)
  const editingTabId = tabs.some((tab) => tab.id === renamingTabId) ? renamingTabId : null
  const [dragging, setDragging] = useState(false)
  const list = useListbox({
    role: 'tablist',
    items: tabs.map((tab) => ({ id: tab.id })),
    activeId: activeTabId,
    onActiveChange: selectTab,
    onCommit: activateTab,
    onActiveKeyDown(event) {
      if ([' ', 'ContextMenu'].includes(event.key) || (event.shiftKey && event.key === 'F10'))
        forwardActiveRowKey(event)
    },
  })

  useKeymapNode({
    area: 'terminal',
    context: 'TerminalList',
    element: () => list.containerProps.ref.current,
    commands: {
      'terminal.rename': () => {
        if (editingTabId || dragging || !list.activeId) return false
        setRenamingTabId(list.activeId)
        return true
      },
      'terminal.close': () => {
        if (editingTabId || dragging || !list.activeId) return false
        closeTab(list.activeId)
        return true
      },
    },
  })

  function finishDrag(event: DragEndEvent, cancelled: boolean) {
    setDragging(false)
    const intent = cancelled ? null : tabReorderIntent(tabs, event.active.id, event.over?.id)
    log.info({
      area: 'terminal',
      action: 'tabs.reorder',
      tabId: event.active.id,
      overId: event.over?.id ?? null,
      input: event.activatorEvent.type,
      cancelled,
      changed: intent !== null,
      targetIndex: intent?.targetIndex,
    })
    if (event.activatorEvent instanceof KeyboardEvent) list.containerProps.ref.current?.focus()
    if (!intent) return

    reorderTab(intent.tabId, intent.targetIndex)
  }

  return (
    <DndContext
      collisionDetection={closestCenter}
      modifiers={TERMINAL_LIST_DND_MODIFIERS}
      sensors={sensors}
      accessibility={{ restoreFocus: false }}
      onDragStart={() => setDragging(true)}
      onDragEnd={(event) => finishDrag(event, false)}
      onDragCancel={(event) => finishDrag(event, true)}
    >
      <SortableContext items={tabs.map((tab) => tab.id)} strategy={verticalListSortingStrategy}>
        <div
          {...list.containerProps}
          aria-label='Open terminals'
          aria-orientation='vertical'
          className='focus-ring-inset flex h-full flex-col overflow-y-auto py-(--density-section-gap)'
        >
          {tabs.map((tab) => (
            <TerminalListRow
              active={tab.id === activeTabId}
              editing={tab.id === editingTabId}
              onStartEditing={() => setRenamingTabId(tab.id)}
              onStopEditing={() => setRenamingTabId(null)}
              rowProps={list.rowProps(tab.id)}
              key={tab.id}
              tab={tab}
              onActivate={activateTab}
              onClose={closeTab}
              onRename={renameTab}
            />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  )
}
