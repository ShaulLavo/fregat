import { RecoverableDrafts } from '@/components/session-slots'
import { SessionMenu } from '@/features/chat-mode/components/session-menu'
import { ProjectMenu } from '@/features/chat-mode/components/project-menu'
import { useListContextMenu } from '@/keymap/menus/hooks/use-list-context-menu'
import { SessionDragPreview } from '@/features/chat-mode/components/rail/session-drag-preview'
import { SessionShelf } from '@/features/chat-mode/components/rail/session-shelf'
import { railCollisions } from '@/features/chat-mode/utils/rail-collisions'
import { useRailNow } from '@/features/chat-mode/hooks/use-rail-now'
import { SessionSearchStatus } from '@/features/chat-mode/components/rail/session-search-status'
import { useSettingValue } from '@/hooks/use-setting-value'
import { Tooltip, TooltipContent, TooltipTrigger } from '@workspace/ui/components/tooltip'
import { forwardActiveRowKey } from '@/lib/ui/list-keyboard'
import { useListbox } from '@workspace/ui/patterns/use-listbox'
import { SessionListContext } from '@/features/chat-mode/providers/list-context'
import { ITEM_POSITIONS } from '@workspace/client-core/commands/item-position'
import { activateSessionRow } from '@/features/chat-mode/state/session-commands'
import { useNavigation } from '@/hooks/use-navigation'
import { useChatLifecycleDialogStore } from '@/features/chat-mode/state/lifecycle-dialog-store'
import { scopedSessionKey } from '@workspace/contracts'
import { useRailEnvironments } from '@/lib/chat-session/hooks/use-rail-environments'
import { DndContext, DragOverlay, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import {
  ArchiveIcon,
  FolderPlusIcon,
  GitForkIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  XIcon,
} from '@phosphor-icons/react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createStore } from 'zustand/vanilla'

import { SessionRailEmpty } from '@/features/chat-mode/components/rail/session-rail-empty'

import { SessionBulkBar } from '@/features/chat-mode/components/rail/session-bulk-bar'
import { SessionGroup } from '@/features/chat-mode/components/rail/session-group'
import { SessionGroupHeader } from '@/features/chat-mode/components/rail/session-group-header'
import { SessionScopeMenu } from '@/features/chat-mode/components/rail/session-scope-menu'
import { SessionMachineMenu } from '@/features/chat-mode/components/rail/session-machine-menu'
import { MachineConnectionRows } from '@/features/chat-mode/components/machine-connection-rows'
import { useRailDragSensors } from '@/features/chat-mode/hooks/use-rail-drag-sensors'
import { useSessionSearch } from '@/features/chat-mode/hooks/use-session-search'
import { useChatRailOrder } from '@/features/chat-mode/providers/rail-order-context'
import type { ChatModeSession } from '@/features/chat-mode/providers/session-context'
import { useRailOrderOverrides } from '@/features/chat-mode/hooks/use-rail-order-overrides'
import {
  clearSessionMultiSelect,
  startScopedSessionDraft,
} from '@/features/chat-mode/state/session-commands'
import {
  isSessionBulkSelection,
  useSessionMultiSelectStore,
} from '@/features/chat-mode/state/session-multi-select-store'
import { useSessionRailStore } from '@/features/chat-mode/state/session-rail-store'
import { useRouteRailView } from '@/lib/navigation/route-selection'
import { useSessionReadStore } from '@/lib/session-history/state/read-store'
import { useSessionSearchStore } from '@/features/chat-mode/state/session-search-store'
import { sessionRailModel } from '@workspace/client-core/chat/rail/model'
import { Button } from '@workspace/ui/components/button'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@workspace/ui/components/input-group'
import { cn } from '@workspace/ui/lib/utils'

const EMPTY_SEARCH_MATCHES = {}
const RAIL_DND_MODIFIERS = [restrictToVerticalAxis]

export type SessionRailSession = Pick<
  ChatModeSession,
  'activeSession' | 'addProject' | 'project' | 'ready' | 'transport'
>

export function SessionRail({
  session,
  standalone = false,
  onReady,
}: {
  readonly session: SessionRailSession
  /**
   * The list is a screen of its own (the phone's first screen): no session is open beside it to
   * mark, and a press on a row is a scroll or a menu, never a drag.
   */
  readonly standalone?: boolean
  readonly onReady?: () => void
}) {
  const { activeSession, addProject, project, ready, transport } = session
  useEffect(() => {
    if (!ready || !onReady) return
    // The loaded rail gets its first paint before a caller prepares its next screen.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(onReady)
    })
    return () => cancelAnimationFrame(frame)
  }, [ready, onReady])
  const { reorderProject, reorderSession } = useChatRailOrder()
  const sensors = useRailDragSensors(!standalone)
  const orderOverrides = useRailOrderOverrides()
  const groupingMode = useSettingValue('chat.projectGrouping')
  const groupingOverrides = useSettingValue('chat.projectGroupingOverrides')
  const environments = useRailEnvironments()
  const now = useRailNow(environments)
  const seenBySessionKey = useSessionReadStore((state) => state.seenBySessionKey)
  const collapsedProjectIds = useSessionRailStore((state) => state.collapsedProjectIds)
  const query = useSessionRailStore((state) => state.query)
  const scope = useSessionRailStore((state) => state.scope)
  const machineFilter = useSessionRailStore((state) => state.machineFilter)
  const view = useRouteRailView()
  const setQuery = useSessionRailStore((state) => state.setQuery)
  const setScope = useSessionRailStore((state) => state.setScope)
  const navigation = useNavigation()
  const markedSessionIds = useSessionMultiSelectStore((state) => state.refs)
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null)
  useSessionSearch()
  const searchMatches = useSessionSearchStore((state) =>
    state.matchedQuery === query.trim() ? state.matchBySessionKey : EMPTY_SEARCH_MATCHES,
  )
  const searching = useSessionSearchStore((state) => state.searching)
  const incompleteSearch = useSessionSearchStore(
    (state) => state.matchedQuery === query.trim() && state.unavailable.length > 0,
  )
  const activeSessionKey =
    !standalone && activeSession.sessionId
      ? scopedSessionKey({
          environmentId: transport.environmentId,
          sessionId: activeSession.sessionId,
        })
      : null
  const activeProjectId = project?.id ?? null
  // Keep model items stable across cursor updates; rebuilding them wakes every row.
  const model = useMemo(
    () =>
      sessionRailModel({
        grouping: { mode: groupingMode, overrides: groupingOverrides },
        activeProjectRef: activeProjectId
          ? { environmentId: transport.environmentId, projectId: activeProjectId }
          : null,
        activeSessionKey,
        collapsedProjectIds,
        orderOverrides,
        environments,
        now,
        query,
        scope,
        machineFilter,
        searchMatches,
        seenBySessionKey,
        view,
      }),
    [
      groupingMode,
      groupingOverrides,
      activeProjectId,
      transport.environmentId,
      activeSessionKey,
      collapsedProjectIds,
      orderOverrides,
      environments,
      now,
      query,
      scope,
      machineFilter,
      searchMatches,
      seenBySessionKey,
      view,
    ],
  )
  const [cursor, setCursor] = useState<{ owner: string | null; id: string } | null>(null)
  const [selection] = useState(() => createStore<string | null>(() => null))
  const visibleSessions = model.groups.flatMap((group) => group.sessions)
  const listRef = useRef<HTMLDivElement>(null)
  const contextMenu = useListContextMenu<string>({
    containerRef: listRef,
    touchPolicy: standalone ? 'context-menu' : 'suppress',
    isTargetPresent: (target) =>
      model.groups.some((group) => group.key === target) ||
      visibleSessions.some((session) => session.key === target),
  })
  const menuSession = visibleSessions.find((session) => session.key === contextMenu.target)
  const menuGroup = model.groups.find((group) => group.key === contextMenu.target)
  function selectSession(id: string) {
    setCursor({ owner: activeSessionKey, id })
    const session = visibleSessions.find((item) => item.key === id)
    if (session) void activateSessionRow(navigation, session, 'open')
  }
  function commitRow(id: string) {
    const group = model.groups.find((item) => item.key === id)
    if (!group) return selectSession(id)
    useSessionRailStore
      .getState()
      .toggleProjectCollapsed(group.project.members.map((member) => member.physicalKey))
  }
  const list = useListbox({
    role: 'listbox',
    containerRef: listRef,
    items: model.groups.flatMap((group) =>
      [{ id: group.key, label: group.project.title }].concat(
        group.sessions.map((session) => ({ id: session.key, label: session.title })),
      ),
    ),
    activeId: cursor?.owner === activeSessionKey ? cursor.id : activeSessionKey,
    onActiveChange: selectSession,
    onCommit: commitRow,
    onActiveKeyDown(event, id) {
      const group = model.groups.find((item) => item.key === id)
      if (group && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault()
        if ((event.key === 'ArrowLeft') !== group.collapsed) commitRow(id)
        return
      }
      if (contextMenu.openOnMenuKey(event, id)) return
      if (event.key === ' ') forwardActiveRowKey(event)
    },
  })

  const focusList = list.focus
  // A standalone list is tapped, not arrowed through: its cursor shows once a key moves it.
  const [keyed, setKeyed] = useState(!standalone)
  const cursorId = keyed ? list.activeId : null
  useLayoutEffect(() => selection.setState(cursorId, true), [cursorId, selection])
  const positions = new Map(
    visibleSessions
      .slice(0, ITEM_POSITIONS.length)
      .map((session, index) => [session.key, ITEM_POSITIONS[index]!]),
  )
  const listContext = {
    rowBindings: list.rowBindings,
    focusList,
    positions,
    selection,
    openMenu: contextMenu.openAtEvent,
  }

  function toggleView() {
    void navigation.setRail(view === 'archived' ? 'active' : 'archived')
  }

  function handleProjectDragStart(event: DragStartEvent) {
    setDraggingProjectId(String(event.active.id))
  }

  function handleProjectDragCancel(event: DragEndEvent) {
    setDraggingProjectId(null)
    if (event.activatorEvent instanceof globalThis.KeyboardEvent) focusList()
  }

  function handleProjectDragEnd(event: DragEndEvent) {
    handleProjectDragCancel(event)
    const activeId = String(event.active.id)
    const overId = event.over ? String(event.over.id) : null
    if (model.groups.some((group) => group.key === activeId)) reorderProject(activeId, overId)
    else reorderSession(activeId, overId)
  }

  const draggingGroup = model.groups.find((group) => group.key === draggingProjectId) ?? null
  const draggingSession =
    model.sessions.find((session) => session.key === draggingProjectId) ?? null

  // Escape is the universal "never mind" for a marked set, and the rail is the only
  // place it means that — the app keymap has no business knowing about this list.
  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape') return
    if (markedSessionIds.length === 0) return

    event.preventDefault()
    clearSessionMultiSelect()
  }

  return (
    <aside
      className='group/rail flex h-full min-h-0 min-w-0 flex-col overflow-hidden'
      data-screen-sidebar=''
      // Rows read this: a list that is its own screen scrolls under a finger, and never drags.
      data-standalone={standalone || undefined}
      onKeyDown={handleKeyDown}
    >
      <div className='flex shrink-0 items-center gap-1 px-2 pt-(--density-section-gap)'>
        <Button
          className='min-w-0 flex-1 justify-start'
          disabled={!ready && !scope}
          size='sm'
          type='button'
          variant='ghost'
          onClick={() => void startScopedSessionDraft(navigation)}
        >
          <PlusIcon className='size-(--icon-size) shrink-0' weight='bold' />
          <span className='truncate'>New session</span>
        </Button>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                aria-label='Manage worktrees'
                size='icon-sm'
                variant='ghost'
                disabled={!model.projects.length}
                focusableWhenDisabled
                onClick={() => {
                  const target =
                    model.projects.find((item) => item.id === project?.id) ?? model.projects[0]
                  if (target) useChatLifecycleDialogStore.getState().openWorktreeManager(target.ref)
                }}
              >
                <GitForkIcon className='size-(--icon-size)' />
              </Button>
            }
          />{' '}
          <TooltipContent>{'Manage worktrees'}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                aria-label='Add project'
                className='text-muted-foreground hover:text-foreground shrink-0'
                size='icon-sm'
                type='button'
                variant='ghost'
                onClick={addProject}
              >
                <FolderPlusIcon className='size-(--icon-size)' />
              </Button>
            }
          />{' '}
          <TooltipContent>{'Add project'}</TooltipContent>
        </Tooltip>
      </div>
      <div className='flex shrink-0 items-center gap-1 px-2 pt-(--density-gap-tight)'>
        <SessionScopeMenu
          projects={model.projects}
          scope={scope}
          scopeTitle={model.scopeTitle}
          onSelectScope={setScope}
        />
        <SessionMachineMenu />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                aria-label='Archived sessions'
                aria-pressed={view === 'archived'}
                className={cn(
                  'text-muted-foreground hover:text-foreground ml-auto shrink-0',
                  view === 'archived' && 'bg-accent text-accent-foreground',
                )}
                size='icon-sm'
                type='button'
                variant='ghost'
                onClick={toggleView}
              >
                <ArchiveIcon className='size-(--icon-size-sm)' />
              </Button>
            }
          />{' '}
          <TooltipContent>{`Archived sessions (${model.archivedCount})`}</TooltipContent>
        </Tooltip>
        <span className='text-muted-foreground text-2xs shrink-0 font-mono tabular-nums'>
          {model.scopedCount}
        </span>
      </div>
      <div className='shrink-0 px-2 py-(--density-section-gap)'>
        <InputGroup className='h-(--density-control-height-sm)'>
          <InputGroupAddon align='inline-start'>
            <MagnifyingGlassIcon aria-hidden='true' className='size-(--icon-size-sm)' />
          </InputGroupAddon>
          <InputGroupInput
            aria-label='Search sessions'
            autoCapitalize='off'
            autoComplete='off'
            autoCorrect='off'
            // The native search affordances duplicate our own clear button.
            className='h-full text-xs [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden'
            placeholder='Search sessions'
            spellCheck={false}
            type='search'
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <InputGroupAddon align='inline-end'>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <InputGroupButton
                      aria-label='Clear search'
                      className='text-muted-foreground hover:text-foreground'
                      size='icon-xs'
                      onClick={() => setQuery('')}
                    />
                  }
                >
                  <XIcon className='size-(--icon-size-sm)' />
                </TooltipTrigger>
                <TooltipContent>Clear search</TooltipContent>
              </Tooltip>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      </div>
      <MachineConnectionRows />
      <RecoverableDrafts
        projects={model.projects}
        scope={scope}
        machineFilter={machineFilter}
        query={query}
        archived={view === 'archived'}
      />
      <SessionListContext value={listContext}>
        <div
          {...list.containerProps}
          {...contextMenu.containerProps}
          onKeyDown={(event) => {
            if (!keyed && isArrowKey(event.key)) {
              // The first arrow shows the cursor where it is; the next one moves it.
              event.preventDefault()
              setKeyed(true)
              return
            }
            setKeyed(true)
            if (!draggingProjectId) list.containerProps.onKeyDown(event)
          }}
          aria-label='Sessions'
          className='focus-ring-inset min-h-0 flex-1 overflow-y-auto'
        >
          <div className='flex flex-col gap-(--density-control-gap) px-1 pb-(--density-section-padding)'>
            <DndContext
              accessibility={{ restoreFocus: false }}
              collisionDetection={railCollisions}
              modifiers={RAIL_DND_MODIFIERS}
              sensors={sensors}
              onDragCancel={handleProjectDragCancel}
              onDragEnd={handleProjectDragEnd}
              onDragStart={handleProjectDragStart}
            >
              <SortableContext
                items={model.groups.map((group) => group.key)}
                strategy={verticalListSortingStrategy}
              >
                {/* Nothing is dragged into an empty shelf where the list is its own screen. */}
                {(standalone
                  ? model.sections.filter((section) => section.groups.length > 0)
                  : model.sections
                ).map((section) => (
                  <SessionShelf key={section.state} shelf={section.state} title={section.title}>
                    {section.groups.map((group) => (
                      <SessionGroup group={group} key={group.key} />
                    ))}
                  </SessionShelf>
                ))}
              </SortableContext>
              {/* Only the header travels. Lifting the whole band — header plus every
                session row — made a project drag a page-sized slab. */}
              <DragOverlay dropAnimation={null}>
                {draggingGroup ? (
                  <div className='bg-popover pointer-events-none rounded-lg shadow-md'>
                    <SessionGroupHeader group={draggingGroup} />
                  </div>
                ) : null}
                {draggingSession ? <SessionDragPreview session={draggingSession} /> : null}
              </DragOverlay>
            </DndContext>
            {model.sessions.length === 0 ? (
              <SessionRailEmpty
                query={query}
                ready={ready}
                searching={searching}
                incompleteSearch={incompleteSearch}
                view={view}
              />
            ) : null}
          </div>
        </div>
        {contextMenu.anchor && menuSession ? (
          <SessionMenu
            anchor={contextMenu.anchor}
            onOpenChange={contextMenu.onOpenChange}
            returnFocusTo={contextMenu.returnFocusTo}
            session={menuSession}
          />
        ) : null}
        {contextMenu.anchor && menuGroup ? (
          <ProjectMenu
            anchor={contextMenu.anchor}
            onOpenChange={contextMenu.onOpenChange}
            returnFocusTo={contextMenu.returnFocusTo}
            group={menuGroup}
          />
        ) : null}
      </SessionListContext>
      <SessionSearchStatus />
      {isSessionBulkSelection(markedSessionIds) ? <SessionBulkBar /> : null}
    </aside>
  )
}

function isArrowKey(key: string) {
  return key === 'ArrowDown' || key === 'ArrowUp'
}
