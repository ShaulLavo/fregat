import { ListRow } from '@workspace/ui/patterns/list-row'
import type { useListbox } from '@workspace/ui/patterns/use-listbox'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { TerminalIcon } from '@phosphor-icons/react'
import { useEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react'

import { InlineRenameInput } from '@workspace/ui/patterns/inline-rename-input'
import { terminalTabMenu } from '@/features/workbench/utils/terminal-tab-menu'
import { terminalTabLabel, type TerminalTabRecord } from '@/lib/workbench-layout/terminal-tabs'
import { MenuSurface } from '@/keymap/menus/components/surface'
import { TabTrailingSlot } from '@/features/workbench/components/editor/tab-trailing-slot'
import { cn } from '@workspace/ui/lib/utils'

const MIDDLE_MOUSE_BUTTON = 1

export function TerminalListRow({
  active,
  editing,
  onStartEditing,
  onStopEditing,
  rowProps,
  tab,
  onActivate,
  onClose,
  onRename,
}: {
  readonly rowProps: ReturnType<ReturnType<typeof useListbox>['rowProps']>
  readonly editing: boolean
  readonly onStartEditing: () => void
  readonly onStopEditing: () => void
  readonly active: boolean
  readonly tab: TerminalTabRecord
  readonly onActivate: (tabId: string) => void
  readonly onClose: (tabId: string) => void
  readonly onRename: (tabId: string, name: string) => void
}) {
  const label = terminalTabLabel(tab)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const restoreFocusRef = useRef(false)
  const { attributes, isDragging, listeners, setNodeRef, transform, transition } = useSortable({
    attributes: { role: 'tab', roleDescription: 'sortable terminal' },
    disabled: editing,
    id: tab.id,
  })
  const menu = terminalTabMenu({
    kill: () => onClose(tab.id),
    rename: onStartEditing,
  })

  // The field took focus from the row; hand it back when the field goes.
  function stopEditing() {
    restoreFocusRef.current = true
    onStopEditing()
  }
  useEffect(() => {
    if (editing || !restoreFocusRef.current) return

    restoreFocusRef.current = false
    buttonRef.current?.closest<HTMLElement>('[role=tablist]')?.focus()
  }, [editing])

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    listeners?.onKeyDown?.(event)
  }

  function handleAuxClick(event: MouseEvent<HTMLButtonElement>) {
    if (event.button !== MIDDLE_MOUSE_BUTTON) return

    event.preventDefault()
    onClose(tab.id)
  }

  function commitRename(name: string) {
    stopEditing()
    onRename(tab.id, name)
  }

  const rowClassName = cn(
    'flex h-(--density-row-height) w-full min-w-0 items-center gap-(--density-control-gap) px-(--density-row-padding-x) text-xs',
    active ? 'bg-row-selected text-foreground' : 'text-muted-foreground',
  )

  // A field cannot sit inside a <button>, so the editing row is a plain box.
  if (editing)
    return (
      <div className={rowClassName} data-terminal-tab-id={tab.id} ref={setNodeRef}>
        <TerminalIcon className='size-(--icon-size-sm) shrink-0' />
        <InlineRenameInput
          aria-label='Terminal name'
          className='min-w-0 flex-1'
          initialValue={tab.name ?? label}
          onCancel={stopEditing}
          onCommit={commitRename}
        />
      </div>
    )

  const trigger = (
    <ListRow
      as='button'
      {...attributes}
      {...listeners}
      {...rowProps}
      selected={active}
      className={cn(
        rowClassName,
        'group/proof-tab cursor-grab touch-none text-left outline-none select-none active:cursor-grabbing',
        isDragging && 'relative z-10',
      )}
      data-terminal-tab-id={tab.id}
      data-dragging={isDragging || undefined}
      draggable={false}
      ref={(node) => {
        buttonRef.current = node
        setNodeRef(node)
      }}
      role='tab'
      style={{ transform: CSS.Transform.toString(transform), transition }}
      title={label}
      type='button'
      onAuxClick={handleAuxClick}
      onClick={(event) => {
        rowProps.onClick(event)
        onActivate(tab.id)
      }}
      onDoubleClick={onStartEditing}
      onKeyDown={handleKeyDown}
    >
      <TerminalIcon className='size-(--icon-size-sm) shrink-0' />
      <span className='min-w-0 flex-1 truncate'>{label}</span>
      <TabTrailingSlot
        active={active}
        dirty={false}
        orientation='horizontal'
        title={label}
        onClose={() => onClose(tab.id)}
      />
    </ListRow>
  )

  return <MenuSurface className='w-44' menu={menu} surface='terminal.tab' trigger={trigger} />
}
