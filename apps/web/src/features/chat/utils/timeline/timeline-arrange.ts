import type {
  ModelSelection,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationProposedPlan,
  TurnId,
} from '@workspace/contracts'
import type { ChatSessionTimelineBuckets } from '@workspace/client-core/chat/timeline-buckets'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import { isWorkLogToolEntry } from '@workspace/client-core/chat/tool-label'
import type { ChatWorkLogEntry } from '@workspace/client-core/chat/work-log'

import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import type { ChatAgentGroup } from '@/features/chat/utils/agents'
import { formatChatElapsed } from '@/features/chat/utils/markdown/formatters'
import type { ModelSwitch, ModelSwitchKind } from '@/features/chat/utils/providers/model-switch'
import { deriveChatLiveActivity } from '@/features/chat/utils/timeline/live-activity'
import { fallbackChatMessageTimelineMetadata } from '@/features/chat/utils/timeline/message-metadata'
import {
  collectClusterWorkLogEntries,
  hasTurnIntersection,
  type TailResolution,
  type TimelineCluster,
} from '@/features/chat/utils/timeline/timeline-clusters'
import type { ChatTimelineItem } from '@/features/chat/utils/timeline/timeline-items'
import {
  getSegmentSummary,
  reuseActivityGroupItem,
  reuseAgentGroupItem,
  reuseLiveActivityItem,
  reuseMessageItem,
  reuseModelSwitchItem,
  reuseProposedPlanItem,
  reuseTurnFoldItem,
  reuseTurnRetryItem,
  reuseTurnStatusItem,
  reuseWorkingItem,
  type DerivedSegmentOutput,
} from '@/features/chat/utils/timeline/timeline-segment-cache'
import { stoppedTurnLabel, turnStoppedShort } from '@/features/chat/utils/timeline/turn-end-label'
import { isWorkLogFailure } from '@/features/chat/utils/timeline/work-row'

export type ChronologicalTimelineItem =
  | {
      anchor: object | null
      group: ChatAgentGroup
      id: string
      sourceOrder: number
      timestamp: string
      type: 'agent-group'
    }
  | {
      anchor: object | null
      activity: ChatWorkLogEntry
      id: string
      sourceOrder: number
      timestamp: string
      type: 'activity'
    }
  | {
      assistantStreaming: boolean
      assistantTurnInProgress: boolean
      completionSummary: string | null
      durationEnd: string
      durationStart: string
      id: string
      incomplete: boolean
      message: OrchestrationMessage | OptimisticChatMessage
      revertTurnCount: number | null
      showAssistantCopyButton: boolean
      showCompletionDivider: boolean
      sourceOrder: number
      timestamp: string
      turnDiffSummary: ChatTurnDiffSummary | null
      type: 'message'
    }
  | {
      id: string
      plan: OrchestrationProposedPlan
      sourceOrder: number
      timestamp: string
      type: 'proposed-plan'
    }
  | {
      anchor: object | null
      id: string
      kind: ModelSwitchKind
      selection: ModelSelection
      sourceOrder: number
      timestamp: string
      type: 'model-switch'
    }

export type TurnFold = {
  anchor: object | null
  entries: readonly ChronologicalTimelineItem[]
  label: string
  turnId: TurnId
}

export type TurnFoldGroup = {
  entries: ChronologicalTimelineItem[]
  hasStreamingMessage: boolean
  startBoundary: string | null
  terminalMessageId: string | null
}

const NO_FOLDS: ReadonlyMap<string, TurnFold> = new Map()

export function messageTimelineItem(
  message: OrchestrationMessage | OptimisticChatMessage,
  sourceOrder: number,
  metadata = fallbackChatMessageTimelineMetadata(message),
  turnDiffSummary: ChatTurnDiffSummary | null = null,
  revertTurnCount: number | null = null,
): ChronologicalTimelineItem {
  return {
    assistantStreaming: metadata.assistantStreaming,
    assistantTurnInProgress: metadata.assistantTurnInProgress,
    completionSummary: metadata.completionSummary,
    durationEnd: metadata.durationEnd,
    durationStart: metadata.durationStart,
    id: `message:${message.id}`,
    incomplete: metadata.incomplete,
    message,
    revertTurnCount,
    showAssistantCopyButton: metadata.showAssistantCopyButton,
    showCompletionDivider: metadata.showCompletionDivider,
    sourceOrder,
    timestamp: message.createdAt,
    turnDiffSummary,
    type: 'message',
  }
}

export function activityTimelineItem(
  activity: ChatWorkLogEntry,
  sourceOrder: number,
  anchor: object | null,
): ChronologicalTimelineItem {
  return {
    anchor,
    activity,
    id: `activity:${activity.id}`,
    sourceOrder,
    timestamp: activity.createdAt,
    type: 'activity',
  }
}

function workingTimelineItem(
  latestTurn: OrchestrationLatestTurn,
  startedAt: string,
): ChatTimelineItem {
  return reuseWorkingItem({
    id: `working:${latestTurn.turnId}`,
    latestTurn,
    startedAt,
    timestamp: latestTurn.startedAt ?? latestTurn.requestedAt,
    type: 'working',
  })
}

export function modelSwitchTimelineItem(
  modelSwitch: ModelSwitch,
  anchor: object | null,
): ChronologicalTimelineItem {
  return {
    anchor,
    id: `model-switch:${modelSwitch.anchorId}`,
    kind: modelSwitch.kind,
    selection: modelSwitch.selection,
    sourceOrder: -1,
    timestamp: modelSwitch.timestamp,
    type: 'model-switch',
  }
}

export function proposedPlanTimelineItem(
  plan: OrchestrationProposedPlan,
  sourceOrder: number,
): ChronologicalTimelineItem {
  return {
    id: `proposed-plan:${plan.id}`,
    plan,
    sourceOrder,
    timestamp: plan.createdAt,
    type: 'proposed-plan',
  }
}

export function compareTimelineEntries(
  left: ChronologicalTimelineItem,
  right: ChronologicalTimelineItem,
) {
  return left.timestamp.localeCompare(right.timestamp) || left.sourceOrder - right.sourceOrder
}

export function arrangeTimelineItems(
  entries: readonly ChronologicalTimelineItem[],
  folds: ReadonlyMap<string, TurnFold>,
  extraHiddenEntryIds?: ReadonlySet<string>,
  extraFoldedTurnIds?: ReadonlySet<TurnId>,
): ChatTimelineItem[] {
  const hiddenEntryIds = extraHiddenEntryIds ?? foldedEntryIds(folds)
  const foldedTurnIds =
    extraFoldedTurnIds ?? new Set(Array.from(folds.values(), (fold) => fold.turnId))
  const arranged: ChatTimelineItem[] = []
  let pendingActivities: ChatWorkLogEntry[] = []
  let pendingActivityAnchor: object | null = null

  const flushActivities = () => {
    appendActivityGroup(arranged, pendingActivities, pendingActivityAnchor)
    pendingActivities = []
    pendingActivityAnchor = null
  }

  for (const entry of entries) {
    const fold = folds.get(entry.id)
    if (fold) {
      flushActivities()
      arranged.push(turnFoldTimelineItem(fold))
    }
    if (hiddenEntryIds.has(entry.id)) continue
    if (entry.type === 'activity') {
      if (pendingActivities.length === 0) pendingActivityAnchor = entry.anchor
      pendingActivities.push(entry.activity)
      continue
    }

    flushActivities()
    arranged.push(timelineItemFromEntry(entry, foldedTurnIds))
  }

  flushActivities()
  return arranged
}

export function foldedEntryIds(folds: ReadonlyMap<string, TurnFold>) {
  const ids = new Set<string>()
  for (const fold of folds.values()) {
    for (const entry of fold.entries) ids.add(entry.id)
  }
  return ids
}

export function foldableTurnEntries(group: TurnFoldGroup) {
  const terminalIndex = group.entries.findIndex((entry) => entry.id === group.terminalMessageId)
  const foldable = group.entries.filter((entry, index) => {
    if (
      entry.type === 'activity' &&
      isWorkLogFailure(entry.activity) &&
      (!isWorkLogToolEntry(entry.activity) || index > terminalIndex)
    ) {
      return false
    }
    if (index === terminalIndex) return false
    if (isCompactionEntry(entry)) return true
    if (terminalIndex < 0 || index < terminalIndex) return true
    return entry.type === 'activity' && group.entries.length === terminalIndex + 2
  })
  return foldable.some((entry) => !isCompactionEntry(entry)) ? foldable : []
}

function isCompactionEntry(entry: ChronologicalTimelineItem) {
  return entry.type === 'activity' && entry.activity.sourceKind === 'context-compaction'
}

export function turnFoldGroups(
  entries: readonly ChronologicalTimelineItem[],
  incomingUserBoundary: string | null,
  alreadySeenTurnIds?: ReadonlySet<TurnId> | null,
) {
  const groups = new Map<TurnId, TurnFoldGroup>()
  let pendingUserBoundary = incomingUserBoundary

  for (const entry of entries) {
    if (isUserMessageEntry(entry)) {
      pendingUserBoundary = entry.timestamp
      continue
    }

    const turnId = entryTurnId(entry)
    if (!turnId) continue

    const group = groups.get(turnId)
    if (!group) {
      const seenBefore = alreadySeenTurnIds?.has(turnId) ?? false
      groups.set(turnId, newTurnFoldGroup(entry, seenBefore ? null : pendingUserBoundary))
      if (!seenBefore) pendingUserBoundary = null
      continue
    }

    appendTurnFoldEntry(group, entry)
  }

  return groups
}

export function newTurnFoldGroup(
  entry: ChronologicalTimelineItem,
  startBoundary: string | null,
): TurnFoldGroup {
  const group: TurnFoldGroup = {
    entries: [],
    hasStreamingMessage: false,
    startBoundary,
    terminalMessageId: null,
  }
  appendTurnFoldEntry(group, entry)
  return group
}

export function appendTurnFoldEntry(group: TurnFoldGroup, entry: ChronologicalTimelineItem) {
  group.entries.push(entry)
  if (entry.type !== 'message') return
  if (entry.showAssistantCopyButton) group.terminalMessageId = entry.id
  if (entry.assistantStreaming || entry.assistantTurnInProgress) group.hasStreamingMessage = true
}

export function isUserMessageEntry(entry: ChronologicalTimelineItem) {
  return entry.type === 'message' && entry.message.role === 'user'
}

export function entryTurnId(entry: ChronologicalTimelineItem): TurnId | null {
  if (entry.type === 'activity') return entry.activity.turnId
  if (entry.type !== 'message') return null
  if (entry.message.role !== 'assistant') return null
  return entry.message.turnId
}

export function turnFoldLabel(
  group: TurnFoldGroup,
  latestTurn: OrchestrationLatestTurn | null,
  turnId: TurnId,
) {
  const elapsed = turnFoldElapsed(group, latestTurn, turnId)
  const stopped = latestTurn?.turnId === turnId ? stoppedTurnLabel(latestTurn, elapsed) : null
  if (stopped) return stopped
  return elapsed ? `Worked for ${elapsed}` : 'Worked'
}

function appendActivityGroup(
  items: ChatTimelineItem[],
  activities: readonly ChatWorkLogEntry[],
  anchor: object | null,
) {
  const firstActivity = activities[0]
  if (!firstActivity) return

  items.push(
    reuseActivityGroupItem(anchor, {
      activities,
      id: `activity-group:${firstActivity.id}`,
      timestamp: firstActivity.createdAt,
      type: 'activity-group',
    }),
  )
}

function turnFoldTimelineItem(fold: TurnFold): ChatTimelineItem {
  const anchor = fold.entries[0]
  return reuseTurnFoldItem(fold.anchor, {
    hiddenCount: fold.entries.length,
    id: `turn-fold:${fold.turnId}`,
    items: arrangeTimelineItems(fold.entries, NO_FOLDS),
    label: fold.label,
    timestamp: anchor?.timestamp ?? '',
    turnId: fold.turnId,
    type: 'turn-fold',
  })
}

function timelineItemFromEntry(
  item: Exclude<ChronologicalTimelineItem, { type: 'activity' }>,
  foldedTurnIds: ReadonlySet<TurnId>,
): ChatTimelineItem {
  if (item.type === 'agent-group') {
    return reuseAgentGroupItem(item.anchor, {
      group: item.group,
      id: item.id,
      timestamp: item.timestamp,
      type: item.type,
    })
  }
  if (item.type === 'model-switch') {
    return reuseModelSwitchItem(item.anchor, {
      id: item.id,
      kind: item.kind,
      selection: item.selection,
      timestamp: item.timestamp,
      type: item.type,
    })
  }
  if (item.type === 'message') {
    const turnId = entryTurnId(item)
    return reuseMessageItem({
      assistantStreaming: item.assistantStreaming,
      assistantTurnInProgress: item.assistantTurnInProgress,
      completionSummary: item.completionSummary,
      durationEnd: item.durationEnd,
      durationStart: item.durationStart,
      id: item.id,
      incomplete: item.incomplete,
      message: item.message,
      revertTurnCount: item.revertTurnCount,
      showAssistantCopyButton: item.showAssistantCopyButton,
      showCompletionDivider:
        item.showCompletionDivider && !(turnId !== null && foldedTurnIds.has(turnId)),
      timestamp: item.timestamp,
      turnDiffSummary: item.turnDiffSummary,
      type: item.type,
    })
  }

  return reuseProposedPlanItem({
    id: item.id,
    plan: item.plan,
    timestamp: item.timestamp,
    type: item.type,
  })
}

function turnFoldElapsed(
  group: TurnFoldGroup,
  latestTurn: OrchestrationLatestTurn | null,
  turnId: TurnId,
) {
  if (latestTurn?.turnId === turnId && latestTurn.startedAt && latestTurn.completedAt) {
    return formatChatElapsed(latestTurn.startedAt, latestTurn.completedAt)
  }
  const first = group.entries[0]
  if (!first) return null
  return formatChatElapsed(group.startBoundary ?? first.timestamp, turnFoldEnd(group))
}

function turnFoldEnd(group: TurnFoldGroup) {
  let end = ''
  for (const entry of group.entries) {
    const entryEnd = entry.type === 'message' ? entry.message.updatedAt : entry.timestamp
    if (entryEnd.localeCompare(end) <= 0) continue
    end = entryEnd
  }
  return end
}

export function resolveTurnRecord(
  turnId: TurnId | null,
  latestTurn: OrchestrationLatestTurn | null,
  buckets: ChatSessionTimelineBuckets,
  turns: Readonly<Record<string, OrchestrationLatestTurn>>,
): OrchestrationLatestTurn | null {
  if (!turnId) return null
  if (latestTurn?.turnId === turnId) return latestTurn
  return turns[turnId] ?? buckets.turnBuckets[turnId]?.turn ?? null
}

export function turnStatusItem(
  turn: OrchestrationLatestTurn,
  completedAt: string,
): ChatTimelineItem {
  const elapsed = formatChatElapsed(turn.startedAt ?? turn.requestedAt, completedAt)
  const label =
    stoppedTurnLabel(turn, elapsed) ?? (elapsed ? `Worked for ${elapsed}` : 'Response completed')

  return reuseTurnStatusItem(turn, {
    id: `turn-status:${turn.turnId}`,
    timestamp: completedAt,
    type: 'turn-status',
    label,
  })
}

export function applyTailOverlays({
  items,
  outputs,
  clusters,
  buckets,
  latestTurn,
  tail,
}: {
  readonly items: ChatTimelineItem[]
  readonly outputs: readonly DerivedSegmentOutput[]
  readonly clusters: readonly TimelineCluster[]
  readonly buckets: ChatSessionTimelineBuckets
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly tail: TailResolution
}) {
  if (latestTurn?.state === 'running' && latestTurn.completedAt === null) {
    appendActiveResponse(items, clusters, buckets, latestTurn, tail)
  }
  insertUntaggedLatestTurnStatus(items, outputs, latestTurn, tail.activeResponseTurnIds)
  appendTurnRetry(items, latestTurn)
}

function appendActiveResponse(
  items: ChatTimelineItem[],
  clusters: readonly TimelineCluster[],
  buckets: ChatSessionTimelineBuckets,
  latestTurn: OrchestrationLatestTurn,
  tail: TailResolution,
) {
  const userIndex = items.findLastIndex(
    (item) => item.type === 'message' && item.message.role === 'user',
  )
  const userItem = items[userIndex]
  const responseId = userItem?.type === 'message' ? userItem.message.id : latestTurn.turnId
  const startedAt =
    tail.originalLatestTurnUserTimestamp ??
    (userItem?.type === 'message'
      ? userItem.timestamp
      : (latestTurn.startedAt ?? latestTurn.requestedAt))
  const trailing = items.at(-1)
  const trailingActivities = trailingLiveActivities(trailing, tail.activeResponseTurnIds)
  const assistantStreaming = isLatestTurnAssistantStreaming(buckets, latestTurn)
  const activeEntries = collectActiveResponseWorkLogEntries(clusters, tail.activeResponseTurnIds)
  const activity = deriveChatLiveActivity({
    entries: activeEntries,
    trailingEntries: trailingActivities,
    latestTurn,
    assistantStreaming,
    activeResponseTurnIds: tail.activeResponseTurnIds,
  })
  if (!activity) return

  if (trailing?.type === 'activity-group' && trailingActivities.length > 0) {
    items.pop()
    appendActivityGroup(
      items,
      trailing.activities.slice(0, trailing.activities.length - trailingActivities.length),
      null,
    )
  }
  const liveAnchor = userItem?.type === 'message' ? userItem.message : latestTurn
  items.splice(userIndex + 1, 0, workingTimelineItem(latestTurn, startedAt))
  items.push(
    reuseLiveActivityItem(liveAnchor, {
      activity,
      id: `live-activity:${responseId}`,
      timestamp: latestTurn.startedAt ?? latestTurn.requestedAt,
      type: 'live-activity',
    }),
  )
}

function isLatestTurnAssistantStreaming(
  buckets: ChatSessionTimelineBuckets,
  latestTurn: OrchestrationLatestTurn,
): boolean {
  const turnBucket = buckets.turnBuckets[latestTurn.turnId]
  if (!turnBucket) return false
  return getSegmentSummary(turnBucket).hasStreamingAssistant
}

function collectActiveResponseWorkLogEntries(
  clusters: readonly TimelineCluster[],
  activeResponseTurnIds: ReadonlySet<TurnId>,
): ChatWorkLogEntry[] {
  const entries: ChatWorkLogEntry[] = []
  for (const cluster of clusters) {
    if (!hasTurnIntersection(cluster.turnIds, activeResponseTurnIds)) continue
    appendActiveWorkLogEntries(
      collectClusterWorkLogEntries(cluster),
      activeResponseTurnIds,
      entries,
    )
  }
  return entries
}

function appendActiveWorkLogEntries(
  source: readonly ChatWorkLogEntry[],
  activeResponseTurnIds: ReadonlySet<TurnId>,
  target: ChatWorkLogEntry[],
) {
  for (const entry of source) {
    if (entry.turnId !== null && activeResponseTurnIds.has(entry.turnId)) {
      target.push(entry)
    }
  }
}

function insertUntaggedLatestTurnStatus(
  items: ChatTimelineItem[],
  outputs: readonly DerivedSegmentOutput[],
  latestTurn: OrchestrationLatestTurn | null,
  activeResponseTurnIds: ReadonlySet<TurnId>,
) {
  if (!latestTurn?.completedAt || latestTurn.state === 'running') return
  if (activeResponseTurnIds.has(latestTurn.turnId)) return

  for (const output of outputs) {
    if (output.hasFoldForTurn.has(latestTurn.turnId)) return
    if (output.hasCompletionDividerForTurn.has(latestTurn.turnId)) return
    if (output.hasTaggedUserForTurn.has(latestTurn.turnId)) return
  }

  let lastUntaggedPrompt = -1
  let workingSlot: number | null = null
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    if (item.type === 'working') {
      workingSlot = index - 1
      continue
    }
    if (item.type === 'message' && item.message.role === 'user' && item.message.turnId === null) {
      lastUntaggedPrompt = index
    }
  }
  if (lastUntaggedPrompt === workingSlot) return
  items.splice(lastUntaggedPrompt + 1, 0, turnStatusItem(latestTurn, latestTurn.completedAt))
}

function appendTurnRetry(items: ChatTimelineItem[], latestTurn: OrchestrationLatestTurn | null) {
  if (!latestTurn?.completedAt || !turnStoppedShort(latestTurn)) return

  items.push(
    reuseTurnRetryItem(latestTurn, {
      id: `turn-retry:${latestTurn.turnId}`,
      timestamp: latestTurn.completedAt,
      turnId: latestTurn.turnId,
      type: 'turn-retry',
    }),
  )
}

function trailingLiveActivities(
  item: ChatTimelineItem | undefined,
  activeResponseTurnIds: ReadonlySet<TurnId>,
) {
  if (item?.type !== 'activity-group') return []

  const boundaryIndex = item.activities.findLastIndex(
    (entry) =>
      entry.turnId === null ||
      !activeResponseTurnIds.has(entry.turnId) ||
      (isWorkLogFailure(entry) && !isWorkLogToolEntry(entry)),
  )
  return item.activities.slice(boundaryIndex + 1)
}
