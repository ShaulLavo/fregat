import type {
  MessageId,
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
  type ChatSessionTimelineBuckets,
} from '@workspace/client-core/chat/timeline-buckets'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import type { ChatWorkLogEntry } from '@workspace/client-core/chat/work-log'

import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import type { ChatAgentGroup } from '@/features/chat/utils/agents'
import { modelSwitches, type ModelSwitchKind } from '@/features/chat/utils/providers/model-switch'
import { isPinnedWorkLogEntry } from '@/features/chat/utils/timeline/activity-visibility'
import type { ChatLiveActivity } from '@/features/chat/utils/timeline/live-activity'
import {
  assistantCompletionBoundary,
  compareMessagesByCreatedAt,
  durationEndForMessage,
  isAssistantMessageStreaming,
  type ChatMessageTimelineMetadata,
  type ChatTimelineMessage,
} from '@/features/chat/utils/timeline/message-metadata'
import {
  activityTimelineItem,
  appendTurnFoldEntry,
  applyTailOverlays,
  arrangeTimelineItems,
  compareTimelineEntries,
  entryTurnId,
  foldableTurnEntries,
  foldedEntryIds,
  isUserMessageEntry,
  messageTimelineItem,
  modelSwitchTimelineItem,
  newTurnFoldGroup,
  proposedPlanTimelineItem,
  resolveTurnRecord,
  turnFoldGroups,
  turnFoldLabel,
  turnStatusItem,
  type ChronologicalTimelineItem,
  type TurnFold,
  type TurnFoldGroup,
} from '@/features/chat/utils/timeline/timeline-arrange'
import {
  buildClusterBoundaryContext,
  buildForeignDiffsByCluster,
  buildTimelineClusters,
  clusterRowCount,
  clusterSummary,
  collectClusterActivities,
  collectClusterAgentGroups,
  collectClusterLocalTurnDiffs,
  collectClusterOptimisticMessages,
  collectClusterPlans,
  collectClusterRawSourceActivities,
  collectClusterServerMessages,
  collectClusterWorkLogEntries,
  computeClusterPrefixes,
  computeClusterSuffixes,
  filterVisibleOptimistic,
  hasTurnIntersection,
  lastAssistantMessageIdInTurnBucket,
  resolveTailState,
  type TimelineCluster,
} from '@/features/chat/utils/timeline/timeline-clusters'
import { resolveInterleavedSegmentActivities } from '@/features/chat/utils/timeline/timeline-interleaved-activities'
import {
  getCachedAssembledTimeline,
  getCachedFallbackTimeline,
  getCachedSegmentPresentation,
  getCachedSplitTurnOutputs,
  reuseActivityGroupItem,
  setCachedAssembledTimeline,
  setCachedFallbackTimeline,
  setCachedSegmentPresentation,
  setCachedSplitTurnOutputs,
  type DerivedSegmentOutput,
  type SegmentBoundaryContext,
} from '@/features/chat/utils/timeline/timeline-segment-cache'
import { turnStoppedShort } from '@/features/chat/utils/timeline/turn-end-label'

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

  if (!timelineBuckets) {
    const cachedFallback = getCachedFallbackTimeline({
      messages,
      activities,
      proposedPlans,
      optimisticMessages,
      turnDiffSummaries,
      latestTurn,
      turns: input.turns,
    })
    if (cachedFallback) {
      return {
        items: cachedFallback,
        metrics: { totalSegments: 0, dirtySegments: 0, cleanSegments: 0, rowsVisited: 0 },
      }
    }
  }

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

  const activityOverrides = resolveInterleavedSegmentActivities(buckets)
  const { clusters, splitTurnIds } = buildTimelineClusters(
    buckets,
    visibleOptimistic,
    activityOverrides,
  )
  const summaries = clusters.map((cluster) => clusterSummary(cluster, buckets, activityOverrides))
  const { prefixes, firstUnboundUserModelSelection } = computeClusterPrefixes(summaries)
  const suffixes = computeClusterSuffixes(clusters, summaries, buckets)
  const tail = resolveTailState(buckets, clusters, summaries, latestTurn)
  const foreignByCluster = buildForeignDiffsByCluster(clusters, buckets)

  const contexts: SegmentBoundaryContext[] = clusters.map((cluster, index) =>
    buildClusterBoundaryContext({
      cluster,
      clusterIndex: index,
      prefix: prefixes[index]!,
      suffix: suffixes[index]!,
      firstUnboundUserModelSelection,
      tail,
      latestTurn,
      turns,
      foreignTurnDiffs: foreignByCluster.get(index) ?? null,
      activityOverrides,
    }),
  )

  const metricsState = { dirtySegments: 0, cleanSegments: 0, rowsVisited: 0 }
  const outputs = projectAllClusters({
    clusters,
    contexts,
    splitTurnIds,
    buckets,
    activeResponseTurnIds: tail.activeResponseTurnIds,
    turns,
    metrics: metricsState,
  })

  const assembled = spliceClusterOutputs(outputs)
  applyTailOverlays({
    items: assembled,
    outputs,
    clusters,
    buckets,
    latestTurn,
    tail,
  })

  if (timelineBuckets) {
    setCachedAssembledTimeline(buckets, latestTurn, input.turns, visibleOptimistic, assembled)
  } else {
    setCachedFallbackTimeline({
      messages,
      activities,
      proposedPlans,
      optimisticMessages,
      turnDiffSummaries,
      latestTurn,
      turns: input.turns,
      items: assembled,
    })
  }

  return {
    items: assembled,
    metrics: {
      totalSegments: clusters.length,
      dirtySegments: metricsState.dirtySegments,
      cleanSegments: metricsState.cleanSegments,
      rowsVisited: metricsState.rowsVisited,
    },
  }
}

function projectAllClusters({
  clusters,
  contexts,
  splitTurnIds,
  buckets,
  activeResponseTurnIds,
  turns,
  metrics,
}: {
  readonly clusters: readonly TimelineCluster[]
  readonly contexts: readonly SegmentBoundaryContext[]
  readonly splitTurnIds: ReadonlySet<TurnId>
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly metrics: { dirtySegments: number; cleanSegments: number; rowsVisited: number }
}): DerivedSegmentOutput[] {
  const outputs: (DerivedSegmentOutput | undefined)[] = Array.from({ length: clusters.length })
  const splitClusterIndices: number[] = []

  for (let index = 0; index < clusters.length; index += 1) {
    const cluster = clusters[index]!
    if (splitTurnIds.size > 0 && hasTurnIntersection(cluster.turnIds, splitTurnIds)) {
      splitClusterIndices.push(index)
      continue
    }
    outputs[index] = projectTimelineCluster(
      cluster,
      contexts[index]!,
      buckets,
      activeResponseTurnIds,
      turns,
      metrics,
    )
  }

  if (splitClusterIndices.length > 0) {
    projectSplitTurnClusters({
      clusters,
      contexts,
      splitTurnIds,
      splitClusterIndices,
      buckets,
      activeResponseTurnIds,
      turns,
      metrics,
      outputs,
    })
  }

  return outputs as DerivedSegmentOutput[]
}

function projectSplitTurnClusters({
  clusters,
  contexts,
  splitTurnIds,
  splitClusterIndices,
  buckets,
  activeResponseTurnIds,
  turns,
  metrics,
  outputs,
}: {
  readonly clusters: readonly TimelineCluster[]
  readonly contexts: readonly SegmentBoundaryContext[]
  readonly splitTurnIds: ReadonlySet<TurnId>
  readonly splitClusterIndices: readonly number[]
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly metrics: { dirtySegments: number; cleanSegments: number; rowsVisited: number }
  readonly outputs: (DerivedSegmentOutput | undefined)[]
}) {
  const remaining: number[] = []
  const pureIndicesByTurn = groupPureSplitTurnClusters(clusters, splitClusterIndices)

  for (const [turnId, indices] of pureIndicesByTurn) {
    const turnBucket = buckets.turnBuckets[turnId]
    if (!turnBucket) continue
    const sliceKeys = indices.map((index) => clusters[index]!.singleSlice!.sliceKey)
    const sliceContexts = indices.map((index) => contexts[index]!)
    const cached = getCachedSplitTurnOutputs(turnBucket, sliceKeys, sliceContexts)
    if (cached) {
      metrics.cleanSegments += indices.length
      for (let i = 0; i < indices.length; i += 1) outputs[indices[i]!] = cached[i]
      continue
    }
    const derived = deriveSplitClusterBatch({
      clusters,
      contexts,
      indices,
      splitTurnIds,
      buckets,
      activeResponseTurnIds,
      turns,
      metrics,
    })
    setCachedSplitTurnOutputs(turnBucket, sliceKeys, sliceContexts, derived)
    for (let i = 0; i < indices.length; i += 1) outputs[indices[i]!] = derived[i]
  }

  for (const index of splitClusterIndices) {
    if (outputs[index] === undefined) remaining.push(index)
  }
  if (remaining.length === 0) return

  const derived = deriveSplitClusterBatch({
    clusters,
    contexts,
    indices: remaining,
    splitTurnIds,
    buckets,
    activeResponseTurnIds,
    turns,
    metrics,
  })
  for (let i = 0; i < remaining.length; i += 1) outputs[remaining[i]!] = derived[i]
}

function groupPureSplitTurnClusters(
  clusters: readonly TimelineCluster[],
  splitClusterIndices: readonly number[],
): Map<TurnId, number[]> {
  const byTurn = new Map<TurnId, number[]>()
  const impure = new Set<TurnId>()

  for (const index of splitClusterIndices) {
    const cluster = clusters[index]!
    if (cluster.singleSlice) {
      const turnId = cluster.singleSlice.source.turnId
      const list = byTurn.get(turnId) ?? []
      list.push(index)
      byTurn.set(turnId, list)
      continue
    }
    for (const turnId of cluster.turnIds) impure.add(turnId)
  }
  for (const turnId of impure) byTurn.delete(turnId)
  return byTurn
}

function deriveSplitClusterBatch({
  clusters,
  contexts,
  indices,
  splitTurnIds,
  buckets,
  activeResponseTurnIds,
  turns,
  metrics,
}: {
  readonly clusters: readonly TimelineCluster[]
  readonly contexts: readonly SegmentBoundaryContext[]
  readonly indices: readonly number[]
  readonly splitTurnIds: ReadonlySet<TurnId>
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly metrics: { dirtySegments: number; cleanSegments: number; rowsVisited: number }
}): DerivedSegmentOutput[] {
  const chronologicalByPos: ChronologicalTimelineItem[][] = []
  const allEntries: { readonly pos: number; readonly entry: ChronologicalTimelineItem }[] = []

  for (let pos = 0; pos < indices.length; pos += 1) {
    const clusterIndex = indices[pos]!
    const cluster = clusters[clusterIndex]!
    const context = contexts[clusterIndex]!
    metrics.dirtySegments += 1
    metrics.rowsVisited += clusterRowCount(cluster)
    const entries = buildSortedClusterChronological({
      cluster,
      context,
      buckets,
      activeResponseTurnIds,
      turns,
      splitTurnIds,
    })
    chronologicalByPos.push(entries)
    for (const entry of entries) allEntries.push({ pos, entry })
  }

  const combinedFolds = deriveSplitBatchFolds({
    allEntries,
    indices,
    contexts,
    buckets,
    activeResponseTurnIds,
    turns,
  })
  const hiddenIds = foldedEntryIds(combinedFolds)
  const foldedTurnIds = new Set(Array.from(combinedFolds.values(), (fold) => fold.turnId))
  const arrangedByPos = chronologicalByPos.map((entries) =>
    arrangeTimelineItems(entries, combinedFolds, hiddenIds, foldedTurnIds),
  )

  return finalizeSplitBatchStatuses({
    arrangedByPos,
    indices,
    contexts,
    buckets,
    activeResponseTurnIds,
    turns,
    foldedTurnIds,
  })
}

function deriveSplitBatchFolds({
  allEntries,
  indices,
  contexts,
  buckets,
  activeResponseTurnIds,
  turns,
}: {
  readonly allEntries: readonly {
    readonly pos: number
    readonly entry: ChronologicalTimelineItem
  }[]
  readonly indices: readonly number[]
  readonly contexts: readonly SegmentBoundaryContext[]
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
}): Map<string, TurnFold> {
  const groups = new Map<TurnId, TurnFoldGroup>()
  let lastPos = -1
  let pendingUserBoundary: string | null = null

  for (const { pos, entry } of allEntries) {
    if (pos !== lastPos) {
      pendingUserBoundary = contexts[indices[pos]!]!.incomingUserBoundary
      lastPos = pos
    }
    if (isUserMessageEntry(entry)) {
      pendingUserBoundary = entry.timestamp
      continue
    }
    const turnId = entryTurnId(entry)
    if (!turnId) continue
    const group = groups.get(turnId)
    if (!group) {
      const seenBefore = contexts[indices[pos]!]!.alreadySeenTurnIds?.has(turnId) ?? false
      groups.set(turnId, newTurnFoldGroup(entry, seenBefore ? null : pendingUserBoundary))
      if (!seenBefore) pendingUserBoundary = null
      continue
    }
    appendTurnFoldEntry(group, entry)
  }

  return buildFoldsFromGroups({
    groups,
    latestTurn: resolveBatchLatestTurn(indices, contexts),
    isUnsettledLatestTurn: indices.some((index) => contexts[index]!.isUnsettledLatestTurn),
    buckets,
    activeResponseTurnIds,
    turns,
  })
}

function resolveBatchLatestTurn(
  indices: readonly number[],
  contexts: readonly SegmentBoundaryContext[],
): OrchestrationLatestTurn | null {
  for (const index of indices) {
    const turn = contexts[index]!.latestTurn
    if (turn) return turn
  }
  return null
}

function finalizeSplitBatchStatuses({
  arrangedByPos,
  indices,
  contexts,
  buckets,
  activeResponseTurnIds,
  turns,
  foldedTurnIds,
}: {
  readonly arrangedByPos: readonly ChatTimelineItem[][]
  readonly indices: readonly number[]
  readonly contexts: readonly SegmentBoundaryContext[]
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly foldedTurnIds: ReadonlySet<TurnId>
}): DerivedSegmentOutput[] {
  const reported = new Set<TurnId>(foldedTurnIds)
  const lastSlotByTurn = new Map<TurnId, { readonly pos: number; readonly slot: number }>()
  const lastUserSlotByPos: number[] = []

  for (let pos = 0; pos < arrangedByPos.length; pos += 1) {
    const items = arrangedByPos[pos]!
    let lastUserIndex = -1
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!
      if (item.type !== 'message') continue
      const { role, turnId } = item.message
      if (item.showCompletionDivider && turnId) reported.add(turnId)
      if (role !== 'user') continue
      lastUserIndex = index
      if (turnId) lastSlotByTurn.set(turnId, { pos, slot: index })
    }
    lastUserSlotByPos.push(lastUserIndex)
  }

  const statusesByPos = new Map<number, Map<number, ChatTimelineItem>>()
  for (const [turnId, { pos, slot }] of lastSlotByTurn) {
    if (reported.has(turnId) || activeResponseTurnIds.has(turnId)) continue
    const context = contexts[indices[pos]!]!
    if (context.suppressTurnStatusAfterLastUser && slot === lastUserSlotByPos[pos]) continue
    const turn = resolveTurnRecord(turnId, context.latestTurn, buckets, turns)
    if (!turn?.completedAt || turn.state === 'running') continue
    const map = statusesByPos.get(pos) ?? new Map<number, ChatTimelineItem>()
    map.set(slot, turnStatusItem(turn, turn.completedAt))
    statusesByPos.set(pos, map)
  }

  return arrangedByPos.map((items, pos) =>
    collectDerivedOutputFlags(insertStatusesAfterSlots(items, statusesByPos.get(pos))),
  )
}

function insertStatusesAfterSlots(
  items: readonly ChatTimelineItem[],
  statusesAfter: ReadonlyMap<number, ChatTimelineItem> | undefined,
): ChatTimelineItem[] {
  if (!statusesAfter || statusesAfter.size === 0) return items.slice()
  const result: ChatTimelineItem[] = []
  for (let index = 0; index < items.length; index += 1) {
    result.push(items[index]!)
    const status = statusesAfter.get(index)
    if (status) result.push(status)
  }
  return result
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

function buildSortedClusterChronological({
  cluster,
  context,
  buckets,
  activeResponseTurnIds,
  turns,
  splitTurnIds,
}: {
  readonly cluster: TimelineCluster
  readonly context: SegmentBoundaryContext
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly splitTurnIds?: ReadonlySet<TurnId>
}): ChronologicalTimelineItem[] {
  const serverMessages = collectClusterServerMessages(cluster)
  const optimisticMessages = collectClusterOptimisticMessages(cluster)
  const timelineMessages =
    optimisticMessages.length > 0 ? serverMessages.concat(optimisticMessages) : serverMessages
  const activities = collectClusterActivities(cluster)
  const rawSourceActivities = collectClusterRawSourceActivities(cluster)
  const proposedPlans = collectClusterPlans(cluster)
  const workLogEntries = collectClusterWorkLogEntries(cluster, context.workLogOverride)
  const agentGroups = collectClusterAgentGroups(cluster, context.agentGroupsOverride)

  const messageMetadata = deriveClusterMessageMetadata({
    messages: timelineMessages,
    context,
    buckets,
    activeResponseTurnIds,
    turns,
    splitTurnIds,
  })
  const turnDiffSummaryByAssistantMessageId = collectClusterLocalTurnDiffs(
    cluster,
    timelineMessages,
    context.foreignTurnDiffs,
    buckets,
  )
  const revertTurnCountByUserMessageId = deriveClusterRevertTurnCounts(
    timelineMessages,
    turnDiffSummaryByAssistantMessageId,
    context.followingCheckpointTurnCount,
  )
  const turnSelectionByTurnId =
    splitTurnIds && splitTurnIds.size > 0
      ? collectSplitTurnUserSelections(cluster, splitTurnIds, buckets)
      : undefined

  const items = buildClusterChronologicalItems({
    serverMessages,
    optimisticMessages,
    proposedPlans,
    workLogEntries,
    agentGroups,
    activities,
    rawSourceActivities,
    messageMetadata,
    turnDiffSummaryByAssistantMessageId,
    revertTurnCountByUserMessageId,
    context,
    turnSelectionByTurnId,
  })
  items.sort(compareTimelineEntries)
  return items
}

function collectSplitTurnUserSelections(
  cluster: TimelineCluster,
  splitTurnIds: ReadonlySet<TurnId>,
  buckets: ChatSessionTimelineBuckets,
): Map<string, ModelSelection | null> | undefined {
  let map: Map<string, ModelSelection | null> | undefined
  for (const turnId of cluster.turnIds) {
    if (!splitTurnIds.has(turnId)) continue
    const bucket = buckets.turnBuckets[turnId]
    if (!bucket) continue
    const selection =
      bucket.messages.find((message) => message.role === 'user' && message.turnId === turnId)
        ?.modelSelection ?? null
    map ??= new Map()
    map.set(turnId, selection)
  }
  return map
}

function deriveClusterPresentation(
  cluster: TimelineCluster,
  context: SegmentBoundaryContext,
  buckets: ChatSessionTimelineBuckets,
  activeResponseTurnIds: ReadonlySet<TurnId>,
  turns: Readonly<Record<string, OrchestrationLatestTurn>>,
): DerivedSegmentOutput {
  const chronological = buildSortedClusterChronological({
    cluster,
    context,
    buckets,
    activeResponseTurnIds,
    turns,
  })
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
  splitTurnIds,
}: {
  readonly messages: readonly ChatTimelineMessage[]
  readonly context: SegmentBoundaryContext
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly splitTurnIds?: ReadonlySet<TurnId>
}): Map<string, ChatMessageTimelineMetadata> {
  const ordered = messages.toSorted(compareMessagesByCreatedAt)
  const durationStartById = computeClusterDurationStarts(ordered, context.incomingDurationBoundary)
  const terminalAssistantIds = deriveClusterTerminalAssistantIds(
    ordered,
    context.hasFollowingUnkeyedAssistant,
    splitTurnIds,
    buckets,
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
  splitTurnIds: ReadonlySet<TurnId> | undefined,
  buckets: ChatSessionTimelineBuckets,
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
      recordTurnTerminalAssistant(lastByKey, message.turnId, message.id, splitTurnIds, buckets)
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

function recordTurnTerminalAssistant(
  lastByKey: Map<string, string>,
  turnId: TurnId,
  messageId: MessageId,
  splitTurnIds: ReadonlySet<TurnId> | undefined,
  buckets: ChatSessionTimelineBuckets,
) {
  if (!splitTurnIds?.has(turnId)) {
    lastByKey.set(`turn:${turnId}`, messageId)
    return
  }
  const turnBucket = buckets.turnBuckets[turnId]
  const globalLastId = turnBucket ? lastAssistantMessageIdInTurnBucket(turnBucket) : null
  if (globalLastId === messageId) lastByKey.set(`turn:${turnId}`, messageId)
}

function buildClusterChronologicalItems({
  serverMessages,
  optimisticMessages,
  proposedPlans,
  workLogEntries,
  agentGroups,
  activities,
  rawSourceActivities,
  messageMetadata,
  turnDiffSummaryByAssistantMessageId,
  revertTurnCountByUserMessageId,
  context,
  turnSelectionByTurnId,
}: {
  readonly serverMessages: readonly OrchestrationMessage[]
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly workLogEntries: readonly ChatWorkLogEntry[]
  readonly agentGroups: readonly ChatAgentGroup[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly rawSourceActivities: readonly OrchestrationSessionActivity[]
  readonly messageMetadata: ReadonlyMap<string, ChatMessageTimelineMetadata>
  readonly turnDiffSummaryByAssistantMessageId: ReadonlyMap<string, ChatTurnDiffSummary>
  readonly revertTurnCountByUserMessageId: ReadonlyMap<string, number>
  readonly context: SegmentBoundaryContext
  readonly turnSelectionByTurnId?: ReadonlyMap<string, ModelSelection | null>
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
  for (const activity of rawSourceActivities) activityById.set(activity.id, activity)

  for (const entry of workLogEntries) {
    if (entry.plan) continue
    items.push(activityTimelineItem(entry, sourceOrder, activityById.get(entry.id) ?? null))
    sourceOrder += 1
  }
  for (const modelSwitch of modelSwitches(serverMessages, activities, {
    previousSelection: context.incomingModelSelection,
    fallbackUnboundSelection: context.firstUnboundUserModelSelection,
    turnSelectionByTurnId,
  })) {
    items.push(modelSwitchTimelineItem(modelSwitch, modelSwitch.anchor))
  }
  for (const group of agentGroups) {
    const firstAgentActivity =
      rawSourceActivities.find((activity) => activity.createdAt === group.createdAt) ?? null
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
  return buildFoldsFromGroups({
    groups: turnFoldGroups(entries, context.incomingUserBoundary, context.alreadySeenTurnIds),
    latestTurn: context.latestTurn,
    isUnsettledLatestTurn: context.isUnsettledLatestTurn,
    buckets,
    activeResponseTurnIds,
    turns,
  })
}

function buildFoldsFromGroups({
  groups,
  latestTurn,
  isUnsettledLatestTurn,
  buckets,
  activeResponseTurnIds,
  turns,
}: {
  readonly groups: ReadonlyMap<TurnId, TurnFoldGroup>
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly isUnsettledLatestTurn: boolean
  readonly buckets: ChatSessionTimelineBuckets
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
}): Map<string, TurnFold> {
  const folds = new Map<string, TurnFold>()
  for (const [turnId, group] of groups) {
    if (isUnsettledLatestTurn && latestTurn?.turnId === turnId) continue
    if (activeResponseTurnIds.has(turnId)) continue
    if (group.hasStreamingMessage) continue

    const foldable = foldableTurnEntries(group)
    const anchorEntry = foldable[0]
    if (!anchorEntry) continue

    const turnRecord = resolveTurnRecord(turnId, latestTurn, buckets, turns)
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

  return insertStatusesAfterSlots(items, statusesAfter)
}

function spliceClusterOutputs(outputs: readonly DerivedSegmentOutput[]): ChatTimelineItem[] {
  const assembled: ChatTimelineItem[] = []
  for (const output of outputs) {
    appendClusterItems(assembled, output.items)
  }
  return assembled
}

function appendClusterItems(
  assembled: ChatTimelineItem[],
  segmentItems: readonly ChatTimelineItem[],
) {
  if (segmentItems.length === 0) return
  const previous = assembled.at(-1)
  const first = segmentItems[0]!
  if (previous?.type === 'activity-group' && first.type === 'activity-group') {
    assembled[assembled.length - 1] = reuseActivityGroupItem(null, {
      activities: previous.activities.concat(first.activities),
      id: previous.id,
      timestamp: previous.timestamp,
      type: 'activity-group',
    })
    for (let index = 1; index < segmentItems.length; index += 1) {
      assembled.push(segmentItems[index]!)
    }
    return
  }
  for (const item of segmentItems) assembled.push(item)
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
