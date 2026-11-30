import { usePanelSurface } from '@/hooks/use-panel-surface'
import { RailTabs } from '@/components/panes/rail-tabs'
import { PaneHostProvider } from '@/providers/pane-host-provider'
import type { ReactNode } from 'react'
import {
  PersistedResizablePanelGroup,
  ResizableHandle,
  ResizablePanel,
} from '@workspace/ui/components/resizable'
import { cn } from '@workspace/ui/lib/utils'
import { RenderErrorBoundary } from '@workspace/ui/patterns/render-error-boundary'

import {
  SESSION_RAIL_DEFAULT_SIZE,
  SESSION_RAIL_MAX_SIZE,
  SESSION_RAIL_MIN_SIZE,
  TOOL_PANE_DEFAULT_SIZE,
  TOOL_PANE_MAX_SIZE,
  TOOL_PANE_MIN_SIZE,
  chatModeToolTabLabel,
} from '@/features/chat-mode/utils/panels'
import type { ChatModePanels } from '@/lib/workbench-layout/chat-panels'

export function ChatModeLayout({
  panels,
  rail,
  stage,
  tools,
}: {
  readonly panels: ChatModePanels
  readonly rail: ReactNode
  readonly stage: ReactNode
  readonly tools: ReactNode
}) {
  const surface = usePanelSurface()

  return (
    <div
      aria-label='Chat workspace'
      className='text-foreground relative isolate flex h-full min-h-0 min-w-0 overflow-hidden'
      data-chat-mode=''
      role='application'
    >
      <div className='relative z-10 flex min-h-0 min-w-0 flex-1'>
        <PersistedResizablePanelGroup
          className='min-h-0 min-w-0 flex-1'
          id='chat-mode'
          storageKey='chat-mode'
        >
          {panels.sessionRailOpen ? (
            <>
              <ResizablePanel
                className={cn('h-full min-h-0 overflow-hidden', surface.panel)}
                defaultSize={SESSION_RAIL_DEFAULT_SIZE}
                id='sessions'
                maxSize={SESSION_RAIL_MAX_SIZE}
                minSize={SESSION_RAIL_MIN_SIZE}
              >
                <RenderErrorBoundary label='Sessions'>{rail}</RenderErrorBoundary>
              </ResizablePanel>
              <ResizableHandle id='sessions-handle' withHandle />
            </>
          ) : null}
          <ResizablePanel
            className={cn('min-h-0 min-w-0 overflow-hidden', surface.panel)}
            id='stage'
            minSize={360}
          >
            {stage}
          </ResizablePanel>
          {panels.toolPaneOpen ? (
            <>
              <ResizableHandle id='tools-handle' withHandle />
              <ResizablePanel
                className={cn('min-h-0 min-w-0 overflow-hidden', surface.panel)}
                defaultSize={TOOL_PANE_DEFAULT_SIZE}
                id='tools'
                maxSize={TOOL_PANE_MAX_SIZE}
                minSize={TOOL_PANE_MIN_SIZE}
              >
                <RenderErrorBoundary
                  label={chatModeToolTabLabel(panels.activeToolTab)}
                  resetKeys={[panels.activeToolTab]}
                >
                  <PaneHostProvider kind='chat-tools'>{tools}</PaneHostProvider>
                </RenderErrorBoundary>
              </ResizablePanel>
            </>
          ) : null}
        </PersistedResizablePanelGroup>
        <PaneHostProvider kind='chat-tools'>
          <RailTabs className={surface.panel} label='Tool tabs' side='right' />
        </PaneHostProvider>
      </div>
    </div>
  )
}
