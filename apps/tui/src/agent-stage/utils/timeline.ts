import { isVisibleChatActivity } from '@workspace/client-core/chat/activity-visibility'
import {
  segmentForKey,
  type ChatSessionTimelineBuckets,
  type ChatTimelineSegment,
} from '@workspace/client-core/chat/timeline-buckets'
import type {
  OrchestrationMessage,
  OrchestrationProposedPlan,
  OrchestrationSessionActivity,
} from '@workspace/contracts'
import type { ChatSession } from '@workspace/client-core/chat/types'

export type TimelineRow =
  | {
      readonly kind: 'message'
      readonly id: string
      readonly time: string
      readonly message: OrchestrationMessage
    }
  | {
      readonly kind: 'activity'
      readonly id: string
      readonly time: string
      readonly activity: OrchestrationSessionActivity
    }
  | {
      readonly kind: 'plan'
      readonly id: string
      readonly time: string
      readonly plan: OrchestrationProposedPlan
    }

const segmentRowsCache = new WeakMap<ChatTimelineSegment, readonly TimelineRow[]>()
const bucketsRowsCache = new WeakMap<ChatSessionTimelineBuckets, readonly TimelineRow[]>()

export function timelineRows(session: ChatSession): readonly TimelineRow[] {
  const buckets = session.timelineBuckets
  if (buckets) return timelineRowsFromBuckets(buckets)
  return buildSortedTimelineRows(session.messages, session.activities, session.proposedPlans)
}

function timelineRowsFromBuckets(buckets: ChatSessionTimelineBuckets): readonly TimelineRow[] {
  const cached = bucketsRowsCache.get(buckets)
  if (cached) return cached

  const rows: TimelineRow[] = []
  for (const key of buckets.segmentKeys) {
    const segment = segmentForKey(buckets, key)
    if (!segment) continue
    for (const row of cachedSegmentTimelineRows(segment)) rows.push(row)
  }
  if (!buckets.segmentsDisjoint) {
    rows.sort(compareTuiTimelineRows)
  }
  bucketsRowsCache.set(buckets, rows)
  return rows
}

function tuiRowKindRank(row: TimelineRow): number {
  if (row.kind === 'message') return 0
  if (row.kind === 'activity') return 1
  return 2
}

function compareTuiTimelineRows(left: TimelineRow, right: TimelineRow): number {
  const timeOrder = left.time.localeCompare(right.time)
  if (timeOrder !== 0) return timeOrder
  const kindOrder = tuiRowKindRank(left) - tuiRowKindRank(right)
  if (kindOrder !== 0) return kindOrder
  return left.id.localeCompare(right.id)
}

function cachedSegmentTimelineRows(segment: ChatTimelineSegment): readonly TimelineRow[] {
  const cached = segmentRowsCache.get(segment)
  if (cached) return cached
  const rows = buildSortedTimelineRows(segment.messages, segment.activities, segment.proposedPlans)
  segmentRowsCache.set(segment, rows)
  return rows
}

function buildSortedTimelineRows(
  sessionMessages: readonly OrchestrationMessage[],
  sessionActivities: readonly OrchestrationSessionActivity[],
  sessionPlans: readonly OrchestrationProposedPlan[],
): TimelineRow[] {
  const messages: TimelineRow[] = sessionMessages.map((message) => ({
    kind: 'message',
    id: message.id,
    time: message.createdAt,
    message,
  }))
  const activities: TimelineRow[] = sessionActivities
    .filter(isVisibleChatActivity)
    .map((activity) => ({ kind: 'activity', id: activity.id, time: activity.createdAt, activity }))
  const plans: TimelineRow[] = sessionPlans.map((plan) => ({
    kind: 'plan',
    id: plan.id,
    time: plan.createdAt,
    plan,
  }))
  const rows = messages.concat(activities, plans)
  rows.sort((a, b) => a.time.localeCompare(b.time))
  return rows
}

export function activityText(activity: OrchestrationSessionActivity) {
  return activity.summary || activity.kind.replaceAll('.', ' ')
}

export type GroupedTimelineRow =
  | Exclude<TimelineRow, { kind: 'activity' }>
  | {
      readonly kind: 'activity-group'
      readonly id: string
      readonly activities: readonly OrchestrationSessionActivity[]
    }

export function groupTimelineRows(rows: readonly TimelineRow[]): readonly GroupedTimelineRow[] {
  const result: GroupedTimelineRow[] = []
  let pending: OrchestrationSessionActivity[] = []
  for (const row of rows) {
    if (row.kind === 'activity') {
      pending.push(row.activity)
      continue
    }
    if (pending.length) {
      result.push({ kind: 'activity-group', id: `group:${pending[0]!.id}`, activities: pending })
      pending = []
    }
    result.push(row)
  }
  if (pending.length)
    result.push({ kind: 'activity-group', id: `group:${pending[0]!.id}`, activities: pending })
  return result
}
