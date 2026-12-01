import type {
  ModelSelection,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationProposedPlan,
  OrchestrationSessionActivity,
  SessionId,
  TurnId,
} from '@workspace/contracts'
import {
  buildChatSessionTimelineBuckets,
  segmentForKey,
  type ChatSessionTimelineBuckets,
} from '@workspace/client-core/chat/timeline-buckets'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import { isWorkLogToolEntry } from '@workspace/client-core/chat/tool-label'
import type { ChatWorkLogEntry } from '@workspace/client-core/chat/work-log'

import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import type { ChatAgentGroup } from '@/features/chat/utils/agents'
import { formatChatElapsed } from '@/features/chat/utils/markdown/formatters'
import {
  modelSwitches,
  type ModelSwitch,
  type ModelSwitchKind,
} from '@/features/chat/utils/providers/model-switch'
import { isPinnedWorkLogEntry } from '@/features/chat/utils/timeline/activity-visibility'
import {
  deriveChatLiveActivity,
  type ChatLiveActivity,
} from '@/features/chat/utils/timeline/live-activity'
import {
  assistantCompletionBoundary,
  compareMessagesByCreatedAt,
  durationEndForMessage,
  fallbackChatMessageTimelineMetadata,
  isAssistantMessageStreaming,
  type ChatMessageTimelineMetadata,
  type ChatTimelineMessage,
} from '@/features/chat/utils/timeline/message-metadata'
import {
  buildClusterBoundaryContext,
  buildForeignDiffsByCluster,
  buildTimelineClusters,
  clusterRowCount,
  clusterSummary,
  collectClusterActivities,
  collectClusterLocalTurnDiffs,
  collectClusterPlans,
  collectClusterServerMessages,
  computeClusterPrefixes,
  computeClusterSuffixes,
  filterVisibleOptimistic,
  hasTurnIntersection,
  resolveTailState,
  type TailResolution,
  type TimelineCluster,
} from '@/features/chat/utils/timeline/timeline-clusters'
import {
  cachedAgentGroups,
  cachedWorkLogEntries,
  getCachedAssembledTimeline,
  getCachedSegmentPresentation,
  getSegmentSummary,
  reuseActivityGroupItem,
  reuseAgentGroupItem,
  reuseAssembledArray,
  reuseLiveActivityItem,
  reuseMessageItem,
  reuseModelSwitchItem,
  reuseProposedPlanItem,
  reuseTurnFoldItem,
  reuseTurnRetryItem,
  reuseTurnStatusItem,
  reuseWorkingItem,
  setCachedAssembledTimeline,
  setCachedSegmentPresentation,
  type DerivedSegmentOutput,
  type SegmentBoundaryContext,
} from '@/features/chat/utils/timeline/timeline-segment-cache'
import { stoppedTurnLabel, turnStoppedShort } from '@/features/chat/utils/timeline/turn-end-label'
import { isWorkLogFailure } from '@/features/chat/utils/timeline/work-row'

export type ChatTimelineItem =
  | {
      group: ChatAgentGroup
      id: string
      timestamp: string
      type: 'agent-group'
    }
  | {
      activity: ChatLiveActivity
      id: string
      timestamp: string
      type: 'live-activity'
    }
  | {
      label: string
      id: string
      timestamp: string
      type: 'turn-status'
    }
  | {
      activities: readonly ChatWorkLogEntry[]
      id: string
      timestamp: string
      type: 'activity-group'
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
      timestamp: string
      turnDiffSummary: ChatTurnDiffSummary | null
      type: 'message'
    }
  | {
      hiddenCount: number
      id: string
      items: readonly ChatTimelineItem[]
      label: string
      timestamp: string
      turnId: TurnId
      type: 'turn-fold'
    }
  | {
      id: string
      latestTurn: OrchestrationLatestTurn
      startedAt: string
      timestamp: string
      type: 'working'
    }
  | {
      id: string
      timestamp: string
      turnId: TurnId
      type: 'turn-retry'
    }
  | {
      id: string
      plan: OrchestrationProposedPlan
      timestamp: string
      type: 'proposed-plan'
    }
  | {
      id: string
      kind: ModelSwitchKind
      selection: ModelSelection
      timestamp: string
      type: 'model-switch'
    }

export type ChatTimelineInput = {
  activities: readonly OrchestrationSessionActivity[]
  latestTurn: OrchestrationLatestTurn | null
  turns?: Readonly<Record<string, OrchestrationLatestTurn>>
  messages: readonly OrchestrationMessage[]
  optimisticMessages: readonly OptimisticChatMessage[]
  proposedPlans: readonly OrchestrationProposedPlan[]
  turnDiffSummaries?: readonly ChatTurnDiffSummary[]
  timelineBuckets?: ChatSessionTimelineBuckets | null
}

export type ChatTimelineMetrics = {
  readonly totalSegments: number
  readonly dirtySegments: number
  readonly cleanSegments: number
  readonly rowsVisited: number
}

type ChronologicalTimelineItem =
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

type TurnFold = {
  anchor: object | null
  entries: readonly ChronologicalTimelineItem[]
  label: string
  turnId: TurnId
}

type TurnFoldGroup = {
  entries: ChronologicalTimelineItem[]
  hasStreamingMessage: boolean
  startBoundary: string | null
  terminalMessageId: string | null
}

const NO_FOLDS: ReadonlyMap<string, TurnFold> = new Map()

export function chatTimelineItems(input: ChatTimelineInput): readonly ChatTimelineItem[] {
  return chatTimelineItemsWithMetrics(input).items
}

export function chatTimelineItemsWithMetrics(input: ChatTimelineInput): {
  readonly items: readonly ChatTimelineItem[]
  readonly metrics: ChatTimelineMetrics
} {
  const {
    activities,
    latestTurn,
    turns = {},
    messages,
    optimisticMessages,
    proposedPlans,
    turnDiffSummaries = [],
    timelineBuckets,
  } = input

  const buckets =
    timelineBuckets ??
    buildChatSessionTimelineBuckets({
      sessionId: resolveFallbackSessionId(messages, activities, proposedPlans, optimisticMessages),
      messages,
      activities,
      proposedPlans,
      turns,
      turnDiffSummaries,
    })

  const visibleOptimistic = filterVisibleOptimistic(optimisticMessages, buckets)
  if (timelineBuckets) {
    const cached = getCachedAssembledTimeline(buckets, latestTurn, input.turns, visibleOptimistic)
    if (cached) {
      return {
        items: cached,
        metrics: {
          totalSegments: buckets.segmentKeys.length,
          dirtySegments: 0,
          cleanSegments: buckets.segmentKeys.length,
          rowsVisited: 0,
        },
      }
    }
  }

  const clusters = buildTimelineClusters(buckets, visibleOptimistic)
  const summaries = clusters.map((cluster) => clusterSummary(cluster))
  const { prefixes, firstUnboundUserModelSelection } = computeClusterPrefixes(summaries)
  const suffixes = computeClusterSuffixes(clusters, summaries, buckets)
  const tail = resolveTailState(buckets, clusters, summaries, latestTurn)
  const foreignByCluster = buildForeignDiffsByCluster(clusters, buckets)

  const metricsState = { dirtySegments: 0, cleanSegments: 0, rowsVisited: 0 }
  const outputs: DerivedSegmentOutput[] = []

  for (let index = 0; index < clusters.length; index += 1) {
    const cluster = clusters[index]!
    const context = buildClusterBoundaryContext({
      cluster,
      clusterIndex: index,
      prefix: prefixes[index]!,
      suffix: suffixes[index]!,
      firstUnboundUserModelSelection,
      tail,
      latestTurn,
      turns,
      foreignTurnDiffs: foreignByCluster.get(index) ?? null,
    })
    outputs.push(
      projectTimelineCluster(
        cluster,
        context,
        buckets,
        tail.activeResponseTurnIds,
        turns,
        metricsState,
      ),
    )
  }

  const assembled = spliceClusterOutputs(outputs)
  applyTailOverlays({
    items: assembled,
    outputs,
    clusters,
    buckets,
    latestTurn,
    tail,
  })

  const anchor = timelineArrayAnchor(buckets, latestTurn, visibleOptimistic)
  const finalItems = reuseAssembledArray(anchor, assembled)
  if (timelineBuckets) {
    setCachedAssembledTimeline(buckets, latestTurn, input.turns, visibleOptimistic, finalItems)
  }

  return {
    items: finalItems,
    metrics: {
      totalSegments: clusters.length,
      dirtySegments: metricsState.dirtySegments,
      cleanSegments: metricsState.cleanSegments,
      rowsVisited: metricsState.rowsVisited,
    },
  }
}

function projectTimelineCluster(
  cluster: TimelineCluster,
  context: SegmentBoundaryContext,
  buckets: ChatSessionTimelineBuckets,
  activeResponseTurnIds: ReadonlySet<TurnId>,
  turns: Readonly<Record<string, OrchestrationLatestTurn>>,
  metrics: { dirtySegments: number; cleanSegments: number; rowsVisited: number },
): DerivedSegmentOutput {
  if (cluster.singleSegment) {
    const hit = getCachedSegmentPresentation(cluster.singleSegment, context)
    if (hit) {
      metrics.cleanSegments += 1
      return hit
    }
    metrics.dirtySegments += 1
    metrics.rowsVisited += cluster.singleSegment.rowCount
    const derived = deriveClusterPresentation(
      cluster,
      context,
      buckets,
      activeResponseTurnIds,
      turns,
    )
    setCachedSegmentPresentation(cluster.singleSegment, context, derived)
    return derived
  }

  metrics.dirtySegments += cluster.segments.length || 1
  metrics.rowsVisited += clusterRowCount(cluster)
  return deriveClusterPresentation(cluster, context, buckets, activeResponseTurnIds, turns)
}

function resolveFallbackSessionId(
  messages: readonly OrchestrationMessage[],
  activities: readonly OrchestrationSessionActivity[],
  proposedPlans: readonly OrchestrationProposedPlan[],
  optimisticMessages: readonly OptimisticChatMessage[],
): SessionId {
  return (
    messages[0]?.sessionId ??
    activities[0]?.sessionId ??
    proposedPlans[0]?.sessionId ??
    optimisticMessages[0]?.sessionId ??
    ('' as SessionId)
  )
}

function deriveClusterPresentation(
  cluster: TimelineCluster,
  context: SegmentBoundaryContext,
  buckets: ChatSessionTimelineBuckets,
  activeResponseTurnIds: ReadonlySet<TurnId>,
  turns: Readonly<Record<string, OrchestrationLatestTurn>>,
): DerivedSegmentOutput {
  const serverMessages = collectClusterServerMessages(cluster)
  const timelineMessages =
    cluster.optimisticMessages.length > 0
      ? serverMessages.concat(cluster.optimisticMessages)
      : serverMessages
  const activities = collectClusterActivities(cluster)
  const proposedPlans = collectClusterPlans(cluster)
  const workLogEntries = cachedWorkLogEntries(activities)
  const agentGroups = cachedAgentGroups(activities)

  const messageMetadata = deriveClusterMessageMetadata({
    messages: timelineMessages,
    context,
    buckets,
    activeResponseTurnIds,
    turns,
  })
  const turnDiffSummaryByAssistantMessageId = collectClusterLocalTurnDiffs(
    cluster,
    timelineMessages,
    context.foreignTurnDiffs,
  )
  const revertTurnCountByUserMessageId = deriveClusterRevertTurnCounts(
    timelineMessages,
    turnDiffSummaryByAssistantMessageId,
    context.followingCheckpointTurnCount,
  )

  const items = buildClusterChronologicalItems({
    serverMessages,
    optimisticMessages: cluster.optimisticMessages,
    proposedPlans,
    workLogEntries,
    agentGroups,
    activities,
    messageMetadata,
    turnDiffSummaryByAssistantMessageId,
    revertTurnCountByUserMessageId,
    context,
  })

  const chronological = items.sort(compareTimelineEntries)
  const folds = deriveClusterTurnFolds({
    entries: chronological,
    context,
    buckets,
    activeResponseTurnIds,
    turns,
  })
  const arranged = arrangeTimelineItems(chronological, folds)
  const withStatuses = applyClusterTurnStatuses({
    items: arranged,
    context,
    buckets,
    activeResponseTurnIds,
    turns,
  })

  return collectDerivedOutputFlags(withStatuses)
}

function collectDerivedOutputFlags(items: readonly ChatTimelineItem[]): DerivedSegmentOutput {
  const hasFoldForTurn = new Set<TurnId>()
  const hasCompletionDividerForTurn = new Set<TurnId>()
  const hasTaggedUserForTurn = new Set<TurnId>()

  for (const item of items) {
    if (item.type === 'turn-fold') {
      hasFoldForTurn.add(item.turnId)
      continue
    }
    if (item.type !== 'message') continue
    if (item.showCompletionDivider && item.message.turnId) {
      hasCompletionDividerForTurn.add(item.message.turnId)
    }
    if (item.message.role === 'user' && item.message.turnId) {
      hasTaggedUserForTurn.add(item.message.turnId)
    }
  }

  return {
    items,
    hasFoldForTurn,
    hasCompletionDividerForTurn,
    hasTaggedUserForTurn,
  }
}

function deriveClusterRevertTurnCounts(
  messages: readonly ChatTimelineMessage[],
  summaryByAssistantMessageId: ReadonlyMap<string, ChatTurnDiffSummary>,
  followingCheckpointTurnCount: number | null,
): Map<string, number> {
  const ordered = messages.toSorted(compareMessagesByCreatedAt)
  const counts = new Map<string, number>()

  for (let index = 0; index < ordered.length; index += 1) {
    const message = ordered[index]
    if (!message || message.role !== 'user') continue

    const turnCount = revertTurnCountAfterUser(
      ordered,
      index,
      summaryByAssistantMessageId,
      followingCheckpointTurnCount,
    )
    if (turnCount !== null) counts.set(message.id, turnCount)
  }
  return counts
}

function revertTurnCountAfterUser(
  messages: readonly ChatTimelineMessage[],
  userIndex: number,
  summaryByAssistantMessageId: ReadonlyMap<string, ChatTurnDiffSummary>,
  followingCheckpointTurnCount: number | null,
): number | null {
  for (let index = userIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue
    if (message.role === 'user') return null
    if (message.role !== 'assistant') continue
    const summary = summaryByAssistantMessageId.get(message.id)
    if (summary) return Math.max(0, summary.checkpointTurnCount - 1)
  }
  if (followingCheckpointTurnCount === null) return null
  return Math.max(0, followingCheckpointTurnCount - 1)
}

function deriveClusterMessageMetadata({
  messages,
  context,
  buckets,
  activeResponseTurnIds,
  turns,
}: {
  readonly messages: readonly ChatTimelineMessage[]
  readonly context: SegmentBoundaryContext
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
}): Map<string, ChatMessageTimelineMetadata> {
  const ordered = messages.toSorted(compareMessagesByCreatedAt)
  const durationStartById = computeClusterDurationStarts(ordered, context.incomingDurationBoundary)
  const terminalAssistantIds = deriveClusterTerminalAssistantIds(
    ordered,
    context.hasFollowingUnkeyedAssistant,
  )
  const result = new Map<string, ChatMessageTimelineMetadata>()

  for (const message of messages) {
    const turn = resolveTurnRecord(message.turnId, context.latestTurn, buckets, turns)
    const assistantTurnInProgress =
      message.role === 'assistant' &&
      message.turnId !== null &&
      activeResponseTurnIds.has(message.turnId)
    const carriesCompletionSummary =
      message.role === 'assistant' &&
      context.latestTurn !== null &&
      (message.turnId === context.latestTurn.turnId ||
        context.completionDividerMessageId === message.id)

    result.set(message.id, {
      assistantStreaming: isAssistantMessageStreaming(message, context.latestTurn),
      assistantTurnInProgress,
      completionSummary: carriesCompletionSummary ? context.completionSummary : null,
      durationEnd: durationEndForMessage(
        message,
        context.latestTurn,
        context.completionDividerMessageId,
      ),
      durationStart: durationStartById.get(message.id) ?? message.createdAt,
      incomplete: turnStoppedShort(turn) && terminalAssistantIds.has(message.id),
      showAssistantCopyButton: message.role === 'assistant' && terminalAssistantIds.has(message.id),
      showCompletionDivider:
        message.role === 'assistant' && context.completionDividerMessageId === message.id,
    })
  }

  return result
}

function computeClusterDurationStarts(
  ordered: readonly ChatTimelineMessage[],
  incomingDurationBoundary: string | null,
): Map<string, string> {
  const result = new Map<string, string>()
  let lastBoundary = incomingDurationBoundary
  for (const message of ordered) {
    if (message.role === 'user') lastBoundary = message.createdAt
    result.set(message.id, lastBoundary ?? message.createdAt)
    if (message.role === 'assistant' && !message.streaming) {
      lastBoundary = assistantCompletionBoundary(message)
    }
  }
  return result
}

function deriveClusterTerminalAssistantIds(
  ordered: readonly ChatTimelineMessage[],
  hasFollowingUnkeyedAssistant: boolean,
): Set<string> {
  const lastByKey = new Map<string, string>()
  let unkeyedIndex = 0
  let trailingUnkeyedKey: string | null = null

  for (const message of ordered) {
    if (message.role === 'user') {
      unkeyedIndex += 1
      trailingUnkeyedKey = null
      continue
    }
    if (message.role !== 'assistant') continue
    if (message.turnId) {
      lastByKey.set(`turn:${message.turnId}`, message.id)
      continue
    }
    const key = `unkeyed:${unkeyedIndex}`
    lastByKey.set(key, message.id)
    trailingUnkeyedKey = key
  }

  if (hasFollowingUnkeyedAssistant && trailingUnkeyedKey !== null) {
    lastByKey.delete(trailingUnkeyedKey)
  }
  return new Set(lastByKey.values())
}

function buildClusterChronologicalItems({
  serverMessages,
  optimisticMessages,
  proposedPlans,
  workLogEntries,
  agentGroups,
  activities,
  messageMetadata,
  turnDiffSummaryByAssistantMessageId,
  revertTurnCountByUserMessageId,
  context,
}: {
  readonly serverMessages: readonly OrchestrationMessage[]
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly workLogEntries: readonly ChatWorkLogEntry[]
  readonly agentGroups: readonly ChatAgentGroup[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly messageMetadata: ReadonlyMap<string, ChatMessageTimelineMetadata>
  readonly turnDiffSummaryByAssistantMessageId: ReadonlyMap<string, ChatTurnDiffSummary>
  readonly revertTurnCountByUserMessageId: ReadonlyMap<string, number>
  readonly context: SegmentBoundaryContext
}): ChronologicalTimelineItem[] {
  const items: ChronologicalTimelineItem[] = []
  let sourceOrder = 0

  for (const message of serverMessages) {
    items.push(
      messageTimelineItem(
        message,
        sourceOrder,
        messageMetadata.get(message.id),
        turnDiffSummaryByAssistantMessageId.get(message.id) ?? null,
        revertTurnCountByUserMessageId.get(message.id) ?? null,
      ),
    )
    sourceOrder += 1
  }
  for (const message of optimisticMessages) {
    items.push(
      messageTimelineItem(
        message,
        sourceOrder,
        messageMetadata.get(message.id),
        turnDiffSummaryByAssistantMessageId.get(message.id) ?? null,
        revertTurnCountByUserMessageId.get(message.id) ?? null,
      ),
    )
    sourceOrder += 1
  }
  for (const plan of proposedPlans) {
    items.push(proposedPlanTimelineItem(plan, sourceOrder))
    sourceOrder += 1
  }
  const activityById = new Map<string, OrchestrationSessionActivity>()
  for (const activity of activities) activityById.set(activity.id, activity)

  for (const entry of workLogEntries) {
    if (entry.plan) continue
    items.push(activityTimelineItem(entry, sourceOrder, activityById.get(entry.id) ?? null))
    sourceOrder += 1
  }
  for (const modelSwitch of modelSwitches(serverMessages, activities, {
    previousSelection: context.incomingModelSelection,
    fallbackUnboundSelection: context.firstUnboundUserModelSelection,
  })) {
    items.push(modelSwitchTimelineItem(modelSwitch, modelSwitch.anchor))
  }
  for (const group of agentGroups) {
    const firstAgentActivity =
      activities.find((activity) => activity.createdAt === group.createdAt) ?? null
    items.push({
      anchor: firstAgentActivity,
      group,
      id: group.id,
      sourceOrder,
      timestamp: group.createdAt,
      type: 'agent-group',
    })
    sourceOrder += 1
  }

  return items
}

function deriveClusterTurnFolds({
  entries,
  context,
  buckets,
  activeResponseTurnIds,
  turns,
}: {
  readonly entries: readonly ChronologicalTimelineItem[]
  readonly context: SegmentBoundaryContext
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
}): Map<string, TurnFold> {
  const folds = new Map<string, TurnFold>()
  for (const [turnId, group] of turnFoldGroups(entries, context.incomingUserBoundary)) {
    if (context.isUnsettledLatestTurn && context.latestTurn?.turnId === turnId) continue
    if (activeResponseTurnIds.has(turnId)) continue
    if (group.hasStreamingMessage) continue

    const foldable = foldableTurnEntries(group)
    const anchorEntry = foldable[0]
    if (!anchorEntry) continue

    const turnRecord = resolveTurnRecord(turnId, context.latestTurn, buckets, turns)
    folds.set(anchorEntry.id, {
      anchor: foldAnchorObject(anchorEntry),
      entries: foldable,
      label: turnFoldLabel(group, turnRecord, turnId),
      turnId,
    })
  }
  return folds
}

function foldAnchorObject(entry: ChronologicalTimelineItem): object | null {
  if (entry.type === 'message') return entry.message
  if (entry.type === 'proposed-plan') return entry.plan
  return entry.anchor
}

function applyClusterTurnStatuses({
  items,
  context,
  buckets,
  activeResponseTurnIds,
  turns,
}: {
  readonly items: ChatTimelineItem[]
  readonly context: SegmentBoundaryContext
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
}): ChatTimelineItem[] {
  const slots = new Map<TurnId, number>()
  const reported = new Set<TurnId>()
  let lastUserIndex = -1

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    if (item.type === 'turn-fold') reported.add(item.turnId)
    if (item.type !== 'message') continue
    const { role, turnId } = item.message
    if (item.showCompletionDivider && turnId) reported.add(turnId)
    if (role !== 'user') continue
    lastUserIndex = index
    if (turnId) slots.set(turnId, index)
  }

  const statusesAfter = new Map<number, ChatTimelineItem>()
  for (const [turnId, slot] of slots) {
    if (reported.has(turnId)) continue
    if (context.suppressTurnStatusAfterLastUser && slot === lastUserIndex) continue
    if (activeResponseTurnIds.has(turnId)) continue
    const turn = resolveTurnRecord(turnId, context.latestTurn, buckets, turns)
    if (!turn?.completedAt || turn.state === 'running') continue
    statusesAfter.set(slot, turnStatusItem(turn, turn.completedAt))
  }

  if (statusesAfter.size === 0) return items
  const result: ChatTimelineItem[] = []
  for (let index = 0; index < items.length; index += 1) {
    result.push(items[index]!)
    const status = statusesAfter.get(index)
    if (status) result.push(status)
  }
  return result
}

function spliceClusterOutputs(outputs: readonly DerivedSegmentOutput[]): ChatTimelineItem[] {
  const assembled: ChatTimelineItem[] = []
  for (const output of outputs) {
    const segmentItems = output.items
    if (segmentItems.length === 0) continue

    const previous = assembled.at(-1)
    const first = segmentItems[0]!
    if (previous?.type === 'activity-group' && first.type === 'activity-group') {
      const merged = previous.activities.concat(first.activities)
      assembled[assembled.length - 1] = reuseActivityGroupItem(null, {
        activities: merged,
        id: previous.id,
        timestamp: previous.timestamp,
        type: 'activity-group',
      })
      for (let index = 1; index < segmentItems.length; index += 1) {
        assembled.push(segmentItems[index]!)
      }
      continue
    }

    for (const item of segmentItems) assembled.push(item)
  }
  return assembled
}

function applyTailOverlays({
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
      cachedWorkLogEntries(collectClusterActivities(cluster)),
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

function timelineArrayAnchor(
  buckets: ChatSessionTimelineBuckets,
  latestTurn: OrchestrationLatestTurn | null,
  optimisticMessages: readonly OptimisticChatMessage[],
): object | null {
  const firstKey = buckets.segmentKeys[0]
  if (firstKey) {
    const seg = segmentForKey(buckets, firstKey)
    const anchor = seg?.messages[0] ?? seg?.activities[0] ?? seg?.proposedPlans[0] ?? null
    if (anchor) return anchor
  }
  return latestTurn ?? optimisticMessages[0] ?? null
}

function resolveTurnRecord(
  turnId: TurnId | null,
  latestTurn: OrchestrationLatestTurn | null,
  buckets: ChatSessionTimelineBuckets,
  turns: Readonly<Record<string, OrchestrationLatestTurn>>,
): OrchestrationLatestTurn | null {
  if (!turnId) return null
  if (latestTurn?.turnId === turnId) return latestTurn
  return turns[turnId] ?? buckets.turnBuckets[turnId]?.turn ?? null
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

function turnStatusItem(turn: OrchestrationLatestTurn, completedAt: string): ChatTimelineItem {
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

function foldableTurnEntries(group: TurnFoldGroup) {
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

export function timelineRowSpacing(item: ChatTimelineItem) {
  if (item.type === 'turn-fold' || item.type === 'working' || item.type === 'turn-status')
    return 'pb-1.5'
  if (item.type === 'model-switch') return 'pb-1'
  if (
    item.type === 'activity-group' ||
    item.type === 'live-activity' ||
    item.type === 'agent-group'
  )
    return 'pb-2'
  if (item.type === 'message' && item.message.role === 'assistant' && !item.showAssistantCopyButton)
    return 'pb-2'

  return 'pb-4'
}

export function chatTimelineItemEstimate(item: ChatTimelineItem | undefined) {
  if (!item) return 64
  if (item.type === 'agent-group') return 36
  if (item.type === 'activity-group') {
    const visibleEntries = item.activities.filter(isPinnedWorkLogEntry).length
    return 36 + visibleEntries * 28
  }
  if (item.type === 'proposed-plan') return 160
  if (item.type === 'turn-fold' || item.type === 'working' || item.type === 'turn-status') return 44
  if (item.type === 'live-activity') return 36
  if (item.type === 'turn-retry') return 36
  if (item.type === 'model-switch') return 24

  const dividerHeight = item.showCompletionDivider ? 38 : 0
  const changedFilesHeight =
    item.turnDiffSummary && item.turnDiffSummary.files.length > 0
      ? Math.min(220, 46 + item.turnDiffSummary.files.length * 24)
      : 0
  const messageHeight = Math.min(
    220,
    Math.max(56, 42 + Math.ceil(item.message.text.length / 48) * 18),
  )

  return dividerHeight + messageHeight + changedFilesHeight
}

function messageTimelineItem(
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

function activityTimelineItem(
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

function modelSwitchTimelineItem(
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

function proposedPlanTimelineItem(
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

function compareTimelineEntries(left: ChronologicalTimelineItem, right: ChronologicalTimelineItem) {
  return left.timestamp.localeCompare(right.timestamp) || left.sourceOrder - right.sourceOrder
}

function arrangeTimelineItems(
  entries: readonly ChronologicalTimelineItem[],
  folds: ReadonlyMap<string, TurnFold>,
): ChatTimelineItem[] {
  const hiddenEntryIds = foldedEntryIds(folds)
  const foldedTurnIds = new Set(Array.from(folds.values(), (fold) => fold.turnId))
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

function foldedEntryIds(folds: ReadonlyMap<string, TurnFold>) {
  const ids = new Set<string>()
  for (const fold of folds.values()) {
    for (const entry of fold.entries) ids.add(entry.id)
  }
  return ids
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

function turnFoldGroups(
  entries: readonly ChronologicalTimelineItem[],
  incomingUserBoundary: string | null,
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
      groups.set(turnId, newTurnFoldGroup(entry, pendingUserBoundary))
      pendingUserBoundary = null
      continue
    }

    appendTurnFoldEntry(group, entry)
  }

  return groups
}

function newTurnFoldGroup(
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

function appendTurnFoldEntry(group: TurnFoldGroup, entry: ChronologicalTimelineItem) {
  group.entries.push(entry)
  if (entry.type !== 'message') return
  if (entry.showAssistantCopyButton) group.terminalMessageId = entry.id
  if (entry.assistantStreaming || entry.assistantTurnInProgress) group.hasStreamingMessage = true
}

function isUserMessageEntry(entry: ChronologicalTimelineItem) {
  return entry.type === 'message' && entry.message.role === 'user'
}

function entryTurnId(entry: ChronologicalTimelineItem): TurnId | null {
  if (entry.type === 'activity') return entry.activity.turnId
  if (entry.type !== 'message') return null
  if (entry.message.role !== 'assistant') return null
  return entry.message.turnId
}

function turnFoldLabel(
  group: TurnFoldGroup,
  latestTurn: OrchestrationLatestTurn | null,
  turnId: TurnId,
) {
  const elapsed = turnFoldElapsed(group, latestTurn, turnId)
  const stopped = latestTurn?.turnId === turnId ? stoppedTurnLabel(latestTurn, elapsed) : null
  if (stopped) return stopped
  return elapsed ? `Worked for ${elapsed}` : 'Worked'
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

/**
 * Where a row sits in the timeline: the index of its top-level item, and the folds that hold it,
 * outermost first. Null when no item is or holds that row.
 */
export function timelineRowPath(
  items: readonly ChatTimelineItem[],
  rowId: string,
): { readonly index: number; readonly folds: readonly string[] } | null {
  for (const [index, item] of items.entries()) {
    const folds = foldsHolding(item, rowId)
    if (folds) return { index, folds }
  }
  return null
}

function foldsHolding(item: ChatTimelineItem, rowId: string): string[] | null {
  if (item.id === rowId) return []
  if (item.type !== 'turn-fold') return null
  for (const nested of item.items) {
    const folds = foldsHolding(nested, rowId)
    if (folds) return [item.id].concat(folds)
  }
  return null
}
