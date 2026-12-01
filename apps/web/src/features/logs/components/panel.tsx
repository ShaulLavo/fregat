import { TickerText } from '@/components/feedback/ticker-text'
import { useNavigation } from '@/hooks/use-navigation'
import { ArrowClockwiseIcon } from '@phosphor-icons/react'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@workspace/ui/components/button'
import { useState } from 'react'

import { FocusablePanel } from '@/components/panes/focusable-panel'
import { logsFilterIdentity } from '@/features/logs/utils/filter-params'
import { logDashboardFilters } from '@workspace/client-core/logs/filters'
import { logHistoryKey } from '@workspace/client-core/logs/history'
import { useLogHistory } from '@/features/logs/hooks/use-history'
import { LogsEventList } from '@/features/logs/components/event-list'
import { useLogsViewReload } from '@/features/logs/hooks/use-view-reload'
import { savedLogsWindow, savedLogsView } from '@/features/logs/state/view-reload'
import { LogsListLoading } from '@/features/logs/components/list-loading'
import { useLogLive } from '@/features/logs/hooks/use-live'
import { ToolPane } from '@workspace/ui/patterns/tool-pane'
import { EmptyState } from '@workspace/ui/components/empty-state'
import { Tooltip, TooltipContent, TooltipTrigger } from '@workspace/ui/components/tooltip'
import { LogsTimeline } from '@/features/logs/components/timeline'
import { LogsToolbar } from '@/features/logs/components/toolbar'
import { useLogsFilters } from '@/features/logs/hooks/use-logs-filters'
import { ToolPaneHeader } from '@/components/panes/tool-pane-header'

type LogsPanelProps = {
  active: boolean
}

export function LogsPanel({ active }: LogsPanelProps) {
  const navigation = useNavigation()
  const queryClient = useQueryClient()

  const filtersState = useLogsFilters()
  const displayKey = logsFilterIdentity(filtersState)
  const [inspection, setInspection] = useState<{ filters: string; id: string | null } | null>(
    () => {
      const saved = savedLogsView(queryClient, displayKey)
      return saved ? { filters: displayKey, id: saved.inspectedId } : null
    },
  )
  const [now, setNow] = useState(() => savedLogsWindow(queryClient)?.windowTime ?? Date.now())
  const filters = logDashboardFilters(filtersState, now)
  const filterKey = displayKey
  const inspectedEventId = inspection?.filters === filterKey ? inspection.id : null
  const history = useLogHistory(filters, active)
  const live = useLogLive(
    filters,
    active && !history.isPlaceholderData ? history.data?.token : undefined,
  )

  const displayEvents = history.data
  const displaySummary = displayEvents?.summary
  const displayOptions = displayEvents?.facets
  const reload = useLogsViewReload(displayKey, now, inspectedEventId)
  const headerDetail = logsHeaderDetail(displaySummary?.total, live.disconnected)

  function handleRefresh() {
    if (filters.since !== undefined) {
      setNow(Math.max(Date.now(), now + 1))
      return
    }
    void queryClient.invalidateQueries({ queryKey: logHistoryKey(filters), exact: true })
  }

  return (
    <FocusablePanel
      area='logs'
      target={{ kind: 'logs' }}
      className='text-foreground flex h-full min-h-0 flex-col'
    >
      <ToolPane
        bodyClassName='flex flex-col'
        scroll={false}
        state={{
          pending: history.isPending,
          error: history.isError,
          empty: displayEvents?.events.length === 0,
        }}
        loading={<LogsListLoading />}
        errorState={<EmptyState title='Could not read local logs.' tone='error' />}
        emptyState={
          <EmptyState className='flex-1 px-6' title='No logs match the current filters.' />
        }
        header={
          <>
            <ToolPaneHeader
              actions={
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        aria-label='Refresh logs'
                        className='text-muted-foreground'
                        disabled={history.isFetching}
                        focusableWhenDisabled
                        size='icon-sm'
                        type='button'
                        variant='ghost'
                        onClick={handleRefresh}
                      >
                        <ArrowClockwiseIcon className='size-(--icon-size)' />
                      </Button>
                    }
                  />
                  <TooltipContent side='bottom'>Refresh logs</TooltipContent>
                </Tooltip>
              }
              detail={headerDetail ? <TickerText text={headerDetail} /> : null}
              tab='logs'
            />
            <LogsToolbar
              areas={displayOptions?.areas ?? []}
              filters={filtersState}
              sources={displayOptions?.sources ?? []}
              onFiltersChange={(filters) => void navigation.setLogsFilters(filters)}
            />
          </>
        }
      >
        <LogsTimeline summary={displaySummary} />
        <LogsEventList
          events={displayEvents?.events ?? []}
          initialOffset={reload.initialOffset}
          onScroll={reload.onScroll}
          detailsById={displayEvents?.detailsById ?? {}}
          inspectedEventId={inspectedEventId}
          onInspectEvent={(id) => setInspection({ filters: filterKey, id })}
        />
      </ToolPane>
    </FocusablePanel>
  )
}

function logsHeaderDetail(total: number | undefined, disconnected: boolean) {
  if (total === undefined) return null
  if (disconnected) return `${total} events · Live offline`
  return `${total} events`
}
