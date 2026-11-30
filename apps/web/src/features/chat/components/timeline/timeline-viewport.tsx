import { LoadingState } from '@workspace/ui/components/loading-state'
import { useChatTransport } from '@/lib/chat-session/hooks/use-chat-transport'
import { captureTimelineReload } from '@/features/chat/state/timeline-reload'
import {
  flushTimelineReload,
  readTimelineReload,
} from '@/lib/chat-session/state/timeline-reload-storage'
import { addLifecycleFlush } from '@/lib/lifecycle/flush'
import { cn } from '@workspace/ui/lib/utils'
import { TailJumpButton } from '@workspace/ui/patterns/tail-jump-button'
import { TickerNumber } from '@/components/feedback/ticker-number'
import { useTimelineArrivals } from '@/features/chat/hooks/timeline/use-timeline-arrivals'
import { useLiveEntrances } from '@/features/chat/hooks/timeline/use-live-entrances'
import { useEffect, useLayoutEffect, useRef, type Dispatch } from 'react'
import type { VirtualListLayout } from '@workspace/ui/patterns/virtual-list'
import type { ChatSession } from '@workspace/client-core/chat/types'
import type { ChatTimelineItem } from '@/features/chat/utils/timeline/timeline-items'
import {
  isTimelineAtContentEnd,
  resolveTimelineAnchorItemId,
  TIMELINE_ANCHOR_OFFSET_PX,
  type TimelineScrollEvent,
  type TimelineScrollState,
  type TimelineViewportMetrics,
} from '@/features/chat/utils/timeline/timeline-scroll-anchoring'
import {
  shouldShowTimelineMinimap,
  timelineMinimapActiveMarkId,
  timelineMinimapMarks,
  timelineMinimapScrollTop,
  timelineMinimapViewportBand,
  type TimelineMinimapMark,
} from '@/features/chat/utils/timeline/timeline-minimap'
import { useSessionEarlierPage } from '@/features/chat/hooks/timeline/use-session-earlier-page'
import {
  attachTimelineNavigationListeners,
  readTimelineViewport,
} from '@/features/chat/state/timeline-navigation'
import {
  applyTimelineScroll,
  holdTimelineMeasurements,
  scrollTimelineToEnd,
  type DisclosureSettle,
} from '@/features/chat/state/timeline-scroll'
import { ChatWelcomeView } from '@/features/chat/components/draft/chat-welcome-view'
import { TimelineLoadEarlier } from '@/features/chat/components/timeline/timeline-load-earlier'
import { TimelineMinimap } from '@/features/chat/components/timeline/timeline-minimap'
import { AgentsPanel } from '@/features/chat/components/activity/agents-panel'
import { useTimelineReveal } from '@/features/chat/hooks/timeline/use-timeline-reveal'

export function TimelineViewport({
  content,
  virtualizer,
  scrollRef,
  items,
  session,
  scrollState,
  dispatch,
  disclosureSettle,
  onDisclosureSettle,
}: VirtualListLayout & {
  items: readonly ChatTimelineItem[]
  session: ChatSession
  scrollState: TimelineScrollState
  dispatch: Dispatch<TimelineScrollEvent>
  /** A toggled disclosure keeps its row still until the row's new size has been measured. */
  disclosureSettle: DisclosureSettle | null
  onDisclosureSettle: (settle: DisclosureSettle | null) => void
}) {
  'use no memo' // Minimap and follow state read the virtualizer's mutable geometry.
  const { environmentId } = useChatTransport()
  const scrollElement = virtualizer.scrollElement
  useLiveEntrances(scrollElement, items)
  const unmeasuredDisclosure = disclosureSettle?.measured
    ? null
    : (disclosureSettle?.disclosure ?? null)
  const freeScrolling = scrollState.followMode === 'free-scrolling'
  const arrivals = useTimelineArrivals(items, freeScrolling)
  const virtualItems = virtualizer.getVirtualItems()
  const contentHeight = virtualizer.getTotalSize()
  const viewportHeight = virtualizer.scrollRect?.height ?? 0
  const disclosureSettling = disclosureSettle !== null
  const earlierPage = useSessionEarlierPage(session.id)
  // Earlier history is offered only after the reader reaches the oldest loaded row.
  const canLoadEarlier =
    earlierPage.hasEarlier &&
    (scrollState.followMode === 'free-scrolling' ||
      (viewportHeight > 0 && contentHeight <= viewportHeight)) &&
    virtualItems[0]?.index === 0

  const following = scrollState.followMode === 'following-end'
  useLayoutEffect(
    () => holdTimelineMeasurements(virtualizer, disclosureSettling || following),
    [disclosureSettling, following, virtualizer],
  )
  useTimelineReveal({ dispatch, items, sessionId: session.id, virtualizer })

  useLayoutEffect(() => {
    dispatch({
      latestUserItemId: resolveTimelineAnchorItemId(items),
      sessionId: session.id,
      type: 'items-changed',
      preserveReadingPosition:
        readTimelineReload(environmentId)?.sessionId === session.id &&
        !items.some(
          (item) =>
            item.type === 'message' && 'optimistic' in item.message && item.message.role === 'user',
        ),
    })
  }, [dispatch, environmentId, items, session.id])

  useLayoutEffect(() => {
    if (!scrollElement) return
    if (items.length === 0 || scrollState.sessionId !== session.id) return

    applyTimelineScroll({
      dispatch,
      disclosureSettling,
      items,
      scrollElement,
      scrollState,
      virtualizer,
    })
  }, [
    dispatch,
    contentHeight,
    disclosureSettling,
    items,
    scrollElement,
    scrollState,
    session.id,
    viewportHeight,
    virtualizer,
  ])

  // Set from the committed mode, and cleared by a gesture before the render that follows it: a
  // resize landing in between would otherwise pull the reader back and swallow the gesture.
  const holdingEnd = useRef(false)
  useLayoutEffect(() => {
    holdingEnd.current = following && !disclosureSettling
  }, [disclosureSettling, following])

  // Following holds the end from the resize itself, before the frame paints: rows growing, rows
  // arriving, and a composer growing under the transcript all land here.
  useEffect(() => {
    if (!scrollElement) return

    const holdEnd = () => {
      if (holdingEnd.current) scrollTimelineToEnd(scrollElement)
    }
    const observer = new ResizeObserver(holdEnd)
    observer.observe(scrollElement)
    if (scrollElement.firstElementChild) observer.observe(scrollElement.firstElementChild)
    return () => observer.disconnect()
  }, [scrollElement])

  useEffect(() => {
    if (!scrollElement) return

    return attachTimelineNavigationListeners({
      element: scrollElement,
      dispatch: (event) => {
        if (event.type === 'user-navigated') holdingEnd.current = false
        dispatch(event)
      },
      suspendForDisclosure: (disclosure) => {
        holdingEnd.current = false
        onDisclosureSettle({ disclosure, measured: false })
      },
      scrollToStart: () => virtualizer.scrollToOffset(0),
    })
  }, [dispatch, onDisclosureSettle, scrollElement, virtualizer])

  useEffect(() => {
    if (!unmeasuredDisclosure || !scrollElement) return

    // Observers report in creation order, so this first report of the row lands
    // after the virtualizer's own observer has measured the toggle.
    const observer = new ResizeObserver(() => {
      observer.disconnect()
      onDisclosureSettle({ disclosure: unmeasuredDisclosure, measured: true })
    })
    observer.observe(unmeasuredDisclosure.closest('[data-index]') ?? scrollElement)
    return () => observer.disconnect()
  }, [onDisclosureSettle, scrollElement, unmeasuredDisclosure])

  // Read in the commit that carries the measured size: the virtualizer re-renders
  // after its observer returns, so the observer itself still sees the old height.
  useLayoutEffect(() => {
    if (!disclosureSettle?.measured || !scrollElement) return

    // Measure-then-update is what a layout effect is for; nothing paints in between.
    onDisclosureSettle(null)
    dispatch({
      atContentEnd: isTimelineAtContentEnd(readTimelineViewport(scrollElement)),
      type: 'disclosure-settled',
    })
  }, [disclosureSettle, dispatch, onDisclosureSettle, scrollElement])

  useEffect(() => {
    const capture = () =>
      captureTimelineReload(environmentId, session, items, virtualizer, following)
    const flush = () => {
      capture()
      flushTimelineReload(environmentId)
    }
    capture()
    const remove = addLifecycleFlush(flush)
    scrollElement?.addEventListener('scroll', capture, { passive: true })
    return () => {
      flushTimelineReload(environmentId)
      remove()
      scrollElement?.removeEventListener('scroll', capture)
    }
  }, [environmentId, following, items, session, scrollElement, virtualizer])

  if (items.length === 0) {
    return session.detailSynced ? (
      <ChatWelcomeView />
    ) : (
      <LoadingState label='Loading conversation'>
        <div aria-hidden='true' className='skeleton-sweep h-16 w-full rounded-md' />
        <div aria-hidden='true' className='skeleton-sweep h-16 w-3/4 rounded-md' />
      </LoadingState>
    )
  }

  function handleScroll() {
    if (!scrollElement) return

    dispatch({
      atContentEnd: isTimelineAtContentEnd(readTimelineViewport(scrollElement)),
      type: 'scrolled',
    })
  }

  function handleMinimapSelect(mark: TimelineMinimapMark) {
    if (!scrollElement) return

    const scrollTop = timelineMinimapScrollTop({
      mark,
      topInset: TIMELINE_ANCHOR_OFFSET_PX,
      viewport: readTimelineViewport(scrollElement),
    })
    // Release follow before jumping so the next render cannot pull the reader back.
    holdingEnd.current = false
    dispatch({ type: 'user-navigated' })
    virtualizer.scrollToOffset(scrollTop, { behavior: 'auto' })
  }

  // The minimap shares the virtualizer's coordinates and scroll updates.
  const minimapViewport: TimelineViewportMetrics = {
    contentHeight,
    scrollTop: virtualizer.scrollOffset ?? 0,
    viewportHeight,
  }
  const minimapMarks = timelineMinimapMarks({
    contentHeight: minimapViewport.contentHeight,
    items,
    rows: virtualizer.measurementsCache,
  })

  return (
    <div className='relative min-h-0 flex-1'>
      <AgentsPanel activities={session.activities} />
      <div
        aria-label='Messages'
        className='focus-ring-inset scroll-fade scroll-gutter data-pinned:scroll-pinned h-full overflow-x-hidden overflow-y-auto overscroll-y-contain px-(--density-control-padding-x) outline-none'
        data-pinned={following ? '' : undefined}
        ref={scrollRef}
        role='log'
        tabIndex={0}
        onScroll={handleScroll}
      >
        {content}
      </div>
      {shouldShowTimelineMinimap({
        markCount: minimapMarks.length,
        viewport: minimapViewport,
      }) ? (
        <TimelineMinimap
          activeMarkId={timelineMinimapActiveMarkId({
            marks: minimapMarks,
            viewport: minimapViewport,
          })}
          band={timelineMinimapViewportBand(minimapViewport)}
          marks={minimapMarks}
          onSelect={handleMinimapSelect}
        />
      ) : null}
      {canLoadEarlier ? (
        <TimelineLoadEarlier
          error={earlierPage.error}
          pending={earlierPage.pending}
          onLoad={earlierPage.loadEarlier}
        />
      ) : null}
      <TailJumpButton
        arrivals={arrivals}
        className={cn(
          'absolute right-(--density-section-padding) bottom-(--density-section-padding) transition-opacity',
          !freeScrolling && 'pointer-events-none opacity-0',
        )}
        count={(value) => <TickerNumber value={value} />}
        edge='end'
        noun='message'
        tabIndex={freeScrolling ? 0 : -1}
        onJump={() => dispatch({ type: 'jump-to-end' })}
      />
    </div>
  )
}
