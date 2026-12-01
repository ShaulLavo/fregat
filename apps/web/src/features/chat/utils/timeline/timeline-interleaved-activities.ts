import type { EventId, OrchestrationSessionActivity } from '@workspace/contracts'
import {
  compareCreatedThenId,
  segmentForKey,
  type ChatSessionTimelineBuckets,
  type ChatTimelineSegment,
} from '@workspace/client-core/chat/timeline-buckets'
import { chatAgentActivity } from '@workspace/client-core/chat/agent-activity'
import { chatWorkLogEntries, type ChatWorkLogEntry } from '@workspace/client-core/chat/work-log'

import { chatAgentGroups, chatAgentId, type ChatAgentGroup } from '@/features/chat/utils/agents'

export type SegmentActivityOverride = {
  readonly workLog: readonly ChatWorkLogEntry[]
  readonly agentGroups: readonly ChatAgentGroup[] | null
}

type ActivityRange = {
  readonly segment: ChatTimelineSegment
  readonly firstTime: string
  readonly lastTime: string
}

type CachedComponentOverrides = {
  readonly segments: readonly ChatTimelineSegment[]
  readonly overrides: ReadonlyMap<string, SegmentActivityOverride>
}

const cachedComponentBySegment = new WeakMap<ChatTimelineSegment, CachedComponentOverrides>()

export function resolveInterleavedSegmentActivities(
  buckets: ChatSessionTimelineBuckets,
): ReadonlyMap<string, SegmentActivityOverride> | null {
  const { ranges, unboundCount } = collectActivityRanges(buckets)
  if (ranges.length <= 1) return null

  ranges.sort((left, right) => left.firstTime.localeCompare(right.firstTime))
  const components = groupActivityComponents(ranges, unboundCount)
  const overrides = new Map<string, SegmentActivityOverride>()

  for (const component of components) {
    if (component.length <= 1) continue
    applyComponentActivityOverrides(component, overrides)
  }

  return overrides.size > 0 ? overrides : null
}

function applyComponentActivityOverrides(
  component: readonly ActivityRange[],
  target: Map<string, SegmentActivityOverride>,
) {
  const segments = component.map((range) => range.segment)
  const cached = findCachedComponentOverrides(segments)
  if (cached) {
    for (const [key, value] of cached.overrides) target.set(key, value)
    return
  }

  const componentOverrides = new Map<string, SegmentActivityOverride>()
  deriveComponentActivityOverrides(component, componentOverrides)
  cacheComponentForSegments(segments, { segments, overrides: componentOverrides })
  for (const [key, value] of componentOverrides) target.set(key, value)
}

function findCachedComponentOverrides(
  segments: readonly ChatTimelineSegment[],
): CachedComponentOverrides | null {
  const checked = new Set<CachedComponentOverrides>()
  for (const segment of segments) {
    const cached = cachedComponentBySegment.get(segment)
    if (!cached || checked.has(cached)) continue
    checked.add(cached)
    if (!componentSegmentsMatch(segments, cached.segments)) continue
    cacheComponentForSegments(segments, cached)
    return cached
  }
  return null
}

function cacheComponentForSegments(
  segments: readonly ChatTimelineSegment[],
  entry: CachedComponentOverrides,
) {
  for (const segment of segments) {
    if (cachedComponentBySegment.get(segment) !== entry) {
      cachedComponentBySegment.set(segment, entry)
    }
  }
}

function componentSegmentsMatch(
  left: readonly ChatTimelineSegment[],
  right: readonly ChatTimelineSegment[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a === b) continue
    if (a.key !== b.key || a.activitiesRevision !== b.activitiesRevision) return false
  }
  return true
}

function collectActivityRanges(buckets: ChatSessionTimelineBuckets): {
  readonly ranges: ActivityRange[]
  readonly unboundCount: number
} {
  const ranges: ActivityRange[] = []
  let unboundCount = 0

  for (const key of buckets.segmentKeys) {
    const segment = segmentForKey(buckets, key)
    if (!segment || segment.firstActivityTime === null || segment.lastActivityTime === null) {
      continue
    }
    ranges.push({
      segment,
      firstTime: segment.firstActivityTime,
      lastTime: segment.lastActivityTime,
    })
    if (segment.kind === 'unbound') unboundCount += 1
  }

  return { ranges, unboundCount }
}

function groupActivityComponents(
  ranges: readonly ActivityRange[],
  unboundCount: number,
): ActivityRange[][] {
  const components: ActivityRange[][] = []
  let current: ActivityRange[] = []
  let maxLastTime = ''

  for (const range of ranges) {
    const overlaps = maxLastTime !== '' && range.firstTime.localeCompare(maxLastTime) <= 0
    if (!overlaps && current.length > 0) {
      components.push(current)
      current = []
      maxLastTime = ''
    }
    if (maxLastTime === '' || range.lastTime.localeCompare(maxLastTime) > 0) {
      maxLastTime = range.lastTime
    }
    current.push(range)
  }
  if (current.length > 0) components.push(current)

  if (unboundCount < 2) return components
  return mergeMultiUnboundComponents(components)
}

function mergeMultiUnboundComponents(components: readonly ActivityRange[][]): ActivityRange[][] {
  const span = findUnboundActivitySpan(components)
  if (!span) return components.slice()

  const merged: ActivityRange[] = []
  const result: ActivityRange[][] = []
  for (const component of components) {
    if (componentOverlapsSpan(component, span.minTime, span.maxTime)) {
      for (const range of component) merged.push(range)
      continue
    }
    result.push(component)
  }
  if (merged.length > 0) result.push(merged)
  return result
}

function findUnboundActivitySpan(
  components: readonly ActivityRange[][],
): { readonly minTime: string; readonly maxTime: string } | null {
  let minTime = ''
  let maxTime = ''
  for (const component of components) {
    const bounds = updateSpanFromComponent(component, minTime, maxTime)
    minTime = bounds.minTime
    maxTime = bounds.maxTime
  }
  return minTime === '' ? null : { minTime, maxTime }
}

function updateSpanFromComponent(
  component: readonly ActivityRange[],
  initialMin: string,
  initialMax: string,
): { readonly minTime: string; readonly maxTime: string } {
  let minTime = initialMin
  let maxTime = initialMax
  for (const range of component) {
    if (range.segment.kind !== 'unbound') continue
    if (minTime === '' || range.firstTime.localeCompare(minTime) < 0) minTime = range.firstTime
    if (maxTime === '' || range.lastTime.localeCompare(maxTime) > 0) maxTime = range.lastTime
  }
  return { minTime, maxTime }
}

function componentOverlapsSpan(
  component: readonly ActivityRange[],
  minTime: string,
  maxTime: string,
): boolean {
  for (const range of component) {
    if (range.firstTime.localeCompare(maxTime) <= 0 && range.lastTime.localeCompare(minTime) >= 0) {
      return true
    }
  }
  return false
}

function deriveComponentActivityOverrides(
  component: readonly ActivityRange[],
  overrides: Map<string, SegmentActivityOverride>,
) {
  const allActivities: OrchestrationSessionActivity[] = []
  const unboundActivities: OrchestrationSessionActivity[] = []
  const segmentKeyByActivityId = new Map<EventId, string>()
  const workLogBySegmentKey = new Map<string, ChatWorkLogEntry[]>()
  let unboundSegmentCount = 0

  for (const { segment } of component) {
    workLogBySegmentKey.set(segment.key, [])
    if (segment.kind === 'unbound') unboundSegmentCount += 1
    collectSegmentActivitiesForComponent(
      segment,
      allActivities,
      unboundActivities,
      segmentKeyByActivityId,
    )
  }

  allActivities.sort(compareCreatedThenId)
  const planAnchorByKey = indexFirstPlanSegmentKey(allActivities, segmentKeyByActivityId)
  const derivedWorkLog = chatWorkLogEntries({ activities: allActivities })

  for (const entry of derivedWorkLog) {
    const ownerKey = entry.id.startsWith('turn-plan:')
      ? (planAnchorByKey.get(entry.turnId ?? 'no-turn') ?? null)
      : (segmentKeyByActivityId.get(entry.id as EventId) ?? null)
    if (ownerKey === null) continue
    workLogBySegmentKey.get(ownerKey)?.push(entry)
  }

  const agentGroupsBySegmentKey =
    unboundSegmentCount >= 2
      ? deriveUnboundComponentAgentGroups(component, unboundActivities, segmentKeyByActivityId)
      : null

  for (const { segment } of component) {
    overrides.set(segment.key, {
      workLog: workLogBySegmentKey.get(segment.key) ?? [],
      agentGroups: agentGroupsBySegmentKey?.get(segment.key) ?? null,
    })
  }
}

function collectSegmentActivitiesForComponent(
  segment: ChatTimelineSegment,
  allActivities: OrchestrationSessionActivity[],
  unboundActivities: OrchestrationSessionActivity[],
  segmentKeyByActivityId: Map<EventId, string>,
) {
  const isUnbound = segment.kind === 'unbound'
  for (const activity of segment.activities) {
    allActivities.push(activity)
    if (isUnbound) unboundActivities.push(activity)
    segmentKeyByActivityId.set(activity.id, segment.key)
  }
}

function indexFirstPlanSegmentKey(
  activities: readonly OrchestrationSessionActivity[],
  segmentKeyByActivityId: ReadonlyMap<EventId, string>,
): Map<string, string> {
  const map = new Map<string, string>()
  for (const activity of activities) {
    if (activity.kind !== 'turn.plan.updated') continue
    const planKey = activity.turnId ?? 'no-turn'
    if (map.has(planKey)) continue
    const segmentKey = segmentKeyByActivityId.get(activity.id)
    if (segmentKey !== undefined) map.set(planKey, segmentKey)
  }
  return map
}

function deriveUnboundComponentAgentGroups(
  component: readonly ActivityRange[],
  unboundActivities: OrchestrationSessionActivity[],
  segmentKeyByActivityId: ReadonlyMap<EventId, string>,
): Map<string, ChatAgentGroup[]> {
  unboundActivities.sort(compareCreatedThenId)
  const bySegmentKey = new Map<string, ChatAgentGroup[]>()
  for (const { segment } of component) {
    if (segment.kind === 'unbound') bySegmentKey.set(segment.key, [])
  }

  const segmentKeyByAgent = buildUnboundAgentAnchorSegment(
    unboundActivities,
    segmentKeyByActivityId,
  )
  for (const group of chatAgentGroups(unboundActivities)) {
    const firstEntry = group.agents[0]
    const firstAgent = firstEntry ? chatAgentId(firstEntry.agent) : undefined
    const ownerKey = firstAgent ? (segmentKeyByAgent.get(firstAgent) ?? null) : null
    if (ownerKey === null) continue
    bySegmentKey.get(ownerKey)?.push(group)
  }
  return bySegmentKey
}

function buildUnboundAgentAnchorSegment(
  unboundActivities: readonly OrchestrationSessionActivity[],
  segmentKeyByActivityId: ReadonlyMap<EventId, string>,
): Map<string, string> {
  const byAgent = new Map<string, string>()
  for (const activity of unboundActivities) {
    const payload = chatAgentActivity(activity.payload)
    if (!payload) continue
    const agentId = chatAgentId(payload.agent)
    if (byAgent.has(agentId)) continue
    const segmentKey = segmentKeyByActivityId.get(activity.id)
    if (segmentKey !== undefined) byAgent.set(agentId, segmentKey)
  }
  return byAgent
}
