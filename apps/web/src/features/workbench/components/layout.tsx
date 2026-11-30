import type { ReactNode } from 'react'
import { cn } from '@workspace/ui/lib/utils'
import { usePanelSurface } from '@/hooks/use-panel-surface'
import { RailTabs } from '@/components/panes/rail-tabs'
import { PaneHostProvider } from '@/providers/pane-host-provider'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@workspace/ui/components/resizable'

import { ClosedSidebarHints } from '@/features/workbench/components/closed-sidebar-hints'
import {
  setWorkbenchMainLayout,
  setWorkbenchOuterLayout,
  type WorkbenchLayout,
} from '@/lib/workbench-layout/layout'
import {
  BOTTOM_MAX_SIZE,
  BOTTOM_MIN_SIZE,
  SIDEBAR_MAX_SIZE,
  SIDEBAR_MIN_SIZE,
  type WorkbenchPanels,
} from '@/lib/workbench-layout/panels'

export function WorkbenchLayout({
  bottom,
  editor,
  sidebar,
  layout,
  panels,
  onLayoutChange,
}: {
  readonly bottom: ReactNode
  readonly editor: ReactNode
  readonly sidebar: ReactNode
  readonly layout: WorkbenchLayout
  readonly panels: Pick<WorkbenchPanels, 'bottomPanelOpen' | 'sidebarOpen' | 'sidebarRailOpen'>
  readonly onLayoutChange: (layout: WorkbenchLayout) => void
}) {
  const surface = usePanelSurface()

  function handleOuterLayoutChanged(next: Record<string, number>) {
    onLayoutChange(setWorkbenchOuterLayout(layout, next))
  }

  function handleMainLayoutChanged(next: Record<string, number>) {
    onLayoutChange(setWorkbenchMainLayout(layout, next))
  }

  return (
    <div
      aria-label='Workbench'
      className='text-foreground relative isolate flex h-full min-h-0 min-w-0 overflow-hidden'
      data-workbench=''
      role='application'
    >
      {panels.sidebarRailOpen ? (
        <div className='contents' data-screen-sidebar=''>
          <PaneHostProvider kind='workbench-sidebar'>
            <RailTabs
              className={cn('relative z-10', surface.panel)}
              label='Sidebar tabs'
              side='left'
            />
          </PaneHostProvider>
        </div>
      ) : (
        <ClosedSidebarHints />
      )}
      <ResizablePanelGroup
        className='relative z-10 min-h-0 min-w-0 flex-1'
        defaultLayout={layout.outerLayout}
        id='workbench-outer'
        onLayoutChanged={handleOuterLayoutChanged}
      >
        {panels.sidebarOpen ? (
          <>
            <ResizablePanel
              className='h-full min-h-0 overflow-hidden'
              id='sidebar'
              maxSize={SIDEBAR_MAX_SIZE}
              minSize={SIDEBAR_MIN_SIZE}
            >
              <PaneHostProvider kind='workbench-sidebar'>{sidebar}</PaneHostProvider>
            </ResizablePanel>
            <ResizableHandle id='sidebar-handle' withHandle />
          </>
        ) : null}
        <ResizablePanel className='min-h-0 min-w-0' id='main' minSize={360}>
          <ResizablePanelGroup
            className='min-h-0 min-w-0'
            defaultLayout={layout.mainLayout}
            id='workbench-main'
            orientation='vertical'
            onLayoutChanged={handleMainLayoutChanged}
          >
            <ResizablePanel
              className={cn('min-h-0 min-w-0 overflow-hidden', surface.panel)}
              id='editor'
              minSize={160}
            >
              {editor}
            </ResizablePanel>
            {panels.bottomPanelOpen ? (
              <>
                <ResizableHandle id='bottom-handle' withHandle />
                <ResizablePanel
                  className={cn('min-h-0 min-w-0 overflow-hidden', surface.panel)}
                  id='bottom'
                  maxSize={BOTTOM_MAX_SIZE}
                  minSize={BOTTOM_MIN_SIZE}
                >
                  <PaneHostProvider kind='workbench-bottom'>{bottom}</PaneHostProvider>
                </ResizablePanel>
              </>
            ) : null}
          </ResizablePanelGroup>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}
