import { useChatTransport } from '@/lib/chat-session/hooks/use-chat-transport'
import { timelineInitialView } from '@/features/chat/state/timeline-reload'
import { readTimelineReload } from '@/lib/chat-session/state/timeline-reload-storage'
import { useReducer, useState } from 'react'
import type { DisclosureSettle } from '@/features/chat/state/timeline-scroll'
import { VirtualList } from '@workspace/ui/patterns/virtual-list'
import type { ChatSession } from '@workspace/client-core/chat/types'

import {
  chatTimelineItemEstimate,
  chatTimelineItems,
} from '@/features/chat/utils/timeline/timeline-items'
import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import {
  initialTimelineScrollState,
  timelineScrollReducer,
  TIMELINE_COMPOSER_INSET_PX,
  TIMELINE_UNPINNED_THRESHOLD_PX,
  TIMELINE_TOP_INSET_PX,
} from '@/features/chat/utils/timeline/timeline-scroll-anchoring'
import { TimelineRow } from '@/features/chat/components/timeline/timeline-row'
import { useRestoringCheckpoint } from '@/features/chat/hooks/timeline/use-restoring-checkpoint'
import { checkpointRestoreRoles } from '@/features/chat/utils/timeline/checkpoint-restore'
import { TimelineViewport } from '@/features/chat/components/timeline/timeline-viewport'

export function MessagesTimeline({
  checkpointRevertPending = false,
  optimisticMessages,
  session,
}: {
  checkpointRevertPending?: boolean
  optimisticMessages: readonly OptimisticChatMessage[]
  session: ChatSession
}) {
  // Stable identity is required: the items array feeds the virtualizer's option
  // closures and every scroll effect's dependency list.
  const items = chatTimelineItems({
    activities: session.activities,
    latestTurn: session.latestTurn,
    turns: session.turns,
    messages: session.messages,
    optimisticMessages,
    proposedPlans: session.proposedPlans,
    timelineBuckets: session.timelineBuckets,
    turnDiffSummaries: session.turnDiffSummaries,
  })

  const { environmentId } = useChatTransport()
  const restoreRoles = checkpointRestoreRoles(items, useRestoringCheckpoint(session.id))
  const [initialView] = useState(() =>
    timelineInitialView(readTimelineReload(environmentId), session, items),
  )
  const [scrollState, dispatch] = useReducer(
    timelineScrollReducer,
    initialView?.scrollState ?? initialTimelineScrollState,
  )
  const [disclosureSettle, setDisclosureSettle] = useState<DisclosureSettle | null>(null)
  const [previousSessionId, setPreviousSessionId] = useState(session.id)
  if (previousSessionId !== session.id) {
    setPreviousSessionId(session.id)
    setDisclosureSettle(null)
  }
  // End anchoring holds a reader in history when a page lands above them. Following is the
  // viewport's own: in flow layout the rows grow before the virtualizer measures them, and its end
  // pin would count that growth twice. A settling disclosure holds its own row still.
  const readerAnchored = scrollState.followMode === 'free-scrolling' && disclosureSettle === null

  return (
    <VirtualList
      initialOffset={initialView?.offset}
      initialRect={initialView?.rect}
      initialMeasurementsCache={initialView?.measurements}
      items={items}
      getKey={(item) => item.id}
      estimateSize={(item) => chatTimelineItemEstimate(item)}
      layout='flow'
      measureItems
      paddingStart={TIMELINE_TOP_INSET_PX}
      paddingEnd={TIMELINE_COMPOSER_INSET_PX + scrollState.anchoredEndSpace}
      anchorTo={readerAnchored ? 'end' : 'start'}
      scrollEndThreshold={TIMELINE_UNPINNED_THRESHOLD_PX}
      contentClassName='[overflow-anchor:none]'
      renderRow={(item) => (
        <TimelineRow
          // Only outer rows match the composer’s section inset and 1px border, less row padding.
          className='px-[calc(var(--density-section-padding)-3px)]'
          checkpointRevertPending={checkpointRevertPending}
          item={item}
          restoreRole={restoreRoles?.get(item.id)}
        />
      )}
      renderLayout={(layout) => (
        <TimelineViewport
          {...layout}
          items={items}
          session={session}
          scrollState={scrollState}
          dispatch={dispatch}
          disclosureSettle={disclosureSettle}
          onDisclosureSettle={setDisclosureSettle}
        />
      )}
    />
  )
}
