import type {
  MessageId,
  ModelSelection,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationProposedPlan,
  OrchestrationSessionActivity,
  TurnId,
} from '@workspace/contracts'
import {
  compareCreatedThenId,
  segmentForKey,
  timelineBucketRowKey,
  type ChatSessionTimelineBuckets,
  type ChatTimelineSegment,
  type ChatTurnTimelineBucket,
} from '@workspace/client-core/chat/timeline-buckets'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import type { ChatWorkLogEntry } from '@workspace/client-core/chat/work-log'

import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import type { ChatAgentGroup } from '@/features/chat/utils/agents'
import {
  compareMessagesByCreatedAt,
  formatCompletionSummary,
  type ChatTimelineMessage,
} from '@/features/chat/utils/timeline/message-metadata'
import type { SegmentActivityOverride } from '@/features/chat/utils/timeline/timeline-interleaved-activities'
import {
  cachedAgentGroups,
  cachedWorkLogEntries,
  getSegmentSummary,
  getSegmentSummaryWithOverride,
  summarizeTimelineRows,
  type SegmentBoundaryContext,
  type SegmentSummary,
} from '@/features/chat/utils/timeline/timeline-segment-cache'

type TurnSegmentSlice = {
  readonly source: ChatTurnTimelineBucket
  readonly sliceKey: string
  readonly messages: readonly OrchestrationMessage[]
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly workLogEntries: readonly ChatWorkLogEntry[]
  readonly agentGroups: readonly ChatAgentGroup[]
  readonly rerouteActivities: readonly OrchestrationSessionActivity[]
  readonly firstRowTime: string
  readonly lastRowTime: string
  readonly rowCount: number
}

export type TimelineCluster = {
  readonly segments: readonly ChatTimelineSegment[]
  readonly slices: readonly TurnSegmentSlice[]
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly firstRowTime: string
  readonly lastRowTime: string
  readonly singleSegment: ChatTimelineSegment | null
  readonly singleSlice: TurnSegmentSlice | null
  readonly turnIds: ReadonlySet<TurnId>
}

export type ClusterPrefixState = {
  readonly incomingDurationBoundary: string | null
  readonly incomingUserBoundary: string | null
  readonly incomingModelSelection: ModelSelection | null
  readonly alreadySeenTurnIds: ReadonlySet<TurnId> | null
}

export type ClusterSuffixState = {
  readonly followingCheckpointTurnCount: number | null
  readonly hasFollowingUnkeyedAssistant: boolean
}

export type TailResolution = {
  readonly activeResponseTurnIds: ReadonlySet<TurnId>
  readonly unsettledTurnId: TurnId | null
  readonly completionSummary: string | null
  readonly completionDividerMessageId: MessageId | null
  readonly lastUserClusterIndex: number
  readonly originalLatestTurnUserTimestamp: string | null
}

type GroupEndpoint = {
  readonly time: string
  readonly pieceIndex: number
}

type ClusterPiece = {
  readonly segment: ChatTimelineSegment | null
  readonly slice: TurnSegmentSlice | null
  readonly optimistic: OptimisticChatMessage[]
  firstRowTime: string
  lastRowTime: string
  readonly sortOrder: number
}

type SliceableTurnItem =
  | {
      readonly kind: 'message'
      readonly time: string
      readonly order: number
      readonly value: OrchestrationMessage
    }
  | {
      readonly kind: 'optimistic'
      readonly time: string
      readonly order: number
      readonly value: OptimisticChatMessage
    }
  | {
      readonly kind: 'plan'
      readonly time: string
      readonly order: number
      readonly value: OrchestrationProposedPlan
    }
  | {
      readonly kind: 'work'
      readonly time: string
      readonly order: number
      readonly value: ChatWorkLogEntry
    }
  | {
      readonly kind: 'agent'
      readonly time: string
      readonly order: number
      readonly value: ChatAgentGroup
    }
  | {
      readonly kind: 'reroute'
      readonly time: string
      readonly order: number
      readonly value: OrchestrationSessionActivity
    }

const EMPTY_OPTIMISTIC: readonly OptimisticChatMessage[] = []
const EMPTY_SLICES: readonly TurnSegmentSlice[] = []
const EMPTY_TURN_IDS: ReadonlySet<TurnId> = new Set()

export function filterVisibleOptimistic(
  optimisticMessages: readonly OptimisticChatMessage[],
  buckets: ChatSessionTimelineBuckets,
): readonly OptimisticChatMessage[] {
  if (optimisticMessages.length === 0) return EMPTY_OPTIMISTIC
  const visible = optimisticMessages.filter(
    (message) => buckets.rowBucketByKey[timelineBucketRowKey('message', message.id)] === undefined,
  )
  return visible.length > 0 ? visible : EMPTY_OPTIMISTIC
}

export function buildTimelineClusters(
  buckets: ChatSessionTimelineBuckets,
  optimisticMessages: readonly OptimisticChatMessage[],
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null = null,
): {
  readonly clusters: TimelineCluster[]
  readonly splitTurnIds: ReadonlySet<TurnId>
} {
  if (buckets.segmentsDisjoint && optimisticMessages.length === 0) {
    const clusters: TimelineCluster[] = []
    for (const key of buckets.segmentKeys) {
      const segment = segmentForKey(buckets, key)
      if (!segment || segment.firstRowTime === null || segment.lastRowTime === null) continue
      clusters.push({
        segments: [segment],
        slices: EMPTY_SLICES,
        optimisticMessages: EMPTY_OPTIMISTIC,
        firstRowTime: segment.firstRowTime,
        lastRowTime: segment.lastRowTime,
        singleSegment: segment,
        singleSlice: null,
        turnIds: segment.kind === 'turn' ? new Set([segment.turnId]) : EMPTY_TURN_IDS,
      })
    }
    return { clusters, splitTurnIds: EMPTY_TURN_IDS }
  }

  return buildMergedTimelineClusters(buckets, optimisticMessages, activityOverrides)
}

function buildMergedTimelineClusters(
  buckets: ChatSessionTimelineBuckets,
  optimisticMessages: readonly OptimisticChatMessage[],
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null,
): {
  readonly clusters: TimelineCluster[]
  readonly splitTurnIds: ReadonlySet<TurnId>
} {
  const pieces = collectInitialPieces(buckets, optimisticMessages)
  pieces.sort(compareClusterPieces)

  const rawGroups = groupOverlappingPieces(pieces)
  const splitTurnIds = new Set<TurnId>()
  const clusters: TimelineCluster[] = []

  for (const group of rawGroups) {
    if (group.length === 1) {
      const only = group[0]!
      clusters.push(
        finalizeCluster(
          only.segment ? [only.segment] : [],
          only.slice ? [only.slice] : EMPTY_SLICES,
          only.optimistic,
          only.firstRowTime,
          only.lastRowTime,
        ),
      )
      continue
    }

    const expanded = expandStraddlingTurnPieces(group, splitTurnIds, activityOverrides)
    expanded.sort(compareClusterPieces)
    for (const cluster of mergeOverlappingPieces(expanded)) {
      clusters.push(cluster)
    }
  }

  return { clusters, splitTurnIds: splitTurnIds.size > 0 ? splitTurnIds : EMPTY_TURN_IDS }
}

function collectInitialPieces(
  buckets: ChatSessionTimelineBuckets,
  optimisticMessages: readonly OptimisticChatMessage[],
): ClusterPiece[] {
  const pieces: ClusterPiece[] = []
  const pieceByTurnId = new Map<TurnId, ClusterPiece>()

  for (let index = 0; index < buckets.segmentKeys.length; index += 1) {
    const segment = segmentForKey(buckets, buckets.segmentKeys[index]!)
    if (!segment || segment.firstRowTime === null || segment.lastRowTime === null) continue
    const piece: ClusterPiece = {
      segment,
      slice: null,
      optimistic: [],
      firstRowTime: segment.firstRowTime,
      lastRowTime: segment.lastRowTime,
      sortOrder: index,
    }
    pieces.push(piece)
    if (segment.kind === 'turn') pieceByTurnId.set(segment.turnId, piece)
  }

  for (let index = 0; index < optimisticMessages.length; index += 1) {
    const message = optimisticMessages[index]!
    const target = message.turnId ? pieceByTurnId.get(message.turnId) : undefined
    if (target) {
      attachOptimisticToPiece(target, message)
      continue
    }
    pieces.push({
      segment: null,
      slice: null,
      optimistic: [message],
      firstRowTime: message.createdAt,
      lastRowTime: message.createdAt,
      sortOrder: buckets.segmentKeys.length + index,
    })
  }

  return pieces
}

function compareClusterPieces(left: ClusterPiece, right: ClusterPiece) {
  return left.firstRowTime.localeCompare(right.firstRowTime) || left.sortOrder - right.sortOrder
}

function attachOptimisticToPiece(piece: ClusterPiece, message: OptimisticChatMessage) {
  piece.optimistic.push(message)
  if (message.createdAt.localeCompare(piece.firstRowTime) < 0) {
    piece.firstRowTime = message.createdAt
  }
  if (message.createdAt.localeCompare(piece.lastRowTime) > 0) {
    piece.lastRowTime = message.createdAt
  }
}

function groupOverlappingPieces(pieces: readonly ClusterPiece[]): ClusterPiece[][] {
  const groups: ClusterPiece[][] = []
  let current: ClusterPiece[] = []
  let activeMaxTime = ''

  for (const piece of pieces) {
    const overlaps = activeMaxTime !== '' && piece.firstRowTime.localeCompare(activeMaxTime) <= 0
    if (!overlaps && current.length > 0) {
      groups.push(current)
      current = []
      activeMaxTime = ''
    }
    if (activeMaxTime === '' || piece.lastRowTime.localeCompare(activeMaxTime) > 0) {
      activeMaxTime = piece.lastRowTime
    }
    current.push(piece)
  }
  if (current.length > 0) groups.push(current)
  return groups
}

function expandStraddlingTurnPieces(
  group: readonly ClusterPiece[],
  splitTurnIds: Set<TurnId>,
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null,
): ClusterPiece[] {
  const endpoints = collectSortedGroupEndpoints(group)
  const expanded: ClusterPiece[] = []

  for (let index = 0; index < group.length; index += 1) {
    const piece = group[index]!
    if (piece.segment?.kind !== 'turn') {
      expanded.push(piece)
      continue
    }
    if (!mayPieceStraddleOrShrink(piece, piece.segment, endpoints, index)) {
      expanded.push(piece)
      continue
    }

    const slices = splitTurnPieceIfStraddling(
      piece,
      piece.segment,
      endpoints,
      index,
      activityOverrides,
    )
    if (!slices) {
      expanded.push(piece)
      continue
    }

    if (slices.length === 1 && piece.optimistic.length === 0) {
      const only = slices[0]!
      expanded.push({
        segment: piece.segment,
        slice: null,
        optimistic: piece.optimistic,
        firstRowTime: only.firstRowTime,
        lastRowTime: only.lastRowTime,
        sortOrder: piece.sortOrder,
      })
      continue
    }

    splitTurnIds.add(piece.segment.turnId)
    for (let sliceIndex = 0; sliceIndex < slices.length; sliceIndex += 1) {
      const slice = slices[sliceIndex]!
      expanded.push({
        segment: null,
        slice,
        optimistic: [],
        firstRowTime: slice.firstRowTime,
        lastRowTime: slice.lastRowTime,
        sortOrder: piece.sortOrder + sliceIndex * 0.0001,
      })
    }
  }

  return expanded
}

function collectSortedGroupEndpoints(group: readonly ClusterPiece[]): GroupEndpoint[] {
  const endpoints: GroupEndpoint[] = []
  for (let pieceIndex = 0; pieceIndex < group.length; pieceIndex += 1) {
    const piece = group[pieceIndex]!
    endpoints.push({ time: piece.firstRowTime, pieceIndex })
    if (piece.lastRowTime !== piece.firstRowTime) {
      endpoints.push({ time: piece.lastRowTime, pieceIndex })
    }
  }
  endpoints.sort((left, right) => left.time.localeCompare(right.time))
  return endpoints
}

function mayPieceStraddleOrShrink(
  piece: ClusterPiece,
  bucket: ChatTurnTimelineBucket,
  endpoints: readonly GroupEndpoint[],
  pieceIndex: number,
): boolean {
  if (
    hasOtherEndpointStrictlyBetween(endpoints, pieceIndex, piece.firstRowTime, piece.lastRowTime)
  ) {
    return true
  }
  // A hidden leading activity can shrink firstRowTime when an activity sits at firstRowTime.
  if (
    bucket.firstActivityTime === piece.firstRowTime &&
    hasOtherEndpointAt(endpoints, pieceIndex, piece.firstRowTime)
  ) {
    return true
  }
  // A folded late tool completion or hidden trailing activity can shrink lastRowTime.
  if (bucket.lastActivityTime !== piece.lastRowTime) return false
  return hasOtherEndpointAt(endpoints, pieceIndex, piece.lastRowTime)
}

function lowerBoundEndpoint(endpoints: readonly GroupEndpoint[], target: string): number {
  let low = 0
  let high = endpoints.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (endpoints[mid]!.time.localeCompare(target) < 0) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

function upperBoundEndpoint(endpoints: readonly GroupEndpoint[], target: string): number {
  let low = 0
  let high = endpoints.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (endpoints[mid]!.time.localeCompare(target) <= 0) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

function hasOtherEndpointStrictlyBetween(
  endpoints: readonly GroupEndpoint[],
  pieceIndex: number,
  prevTime: string,
  nextTime: string,
): boolean {
  if (prevTime.localeCompare(nextTime) >= 0) return false
  let cursor = upperBoundEndpoint(endpoints, prevTime)
  while (cursor < endpoints.length && endpoints[cursor]!.time.localeCompare(nextTime) < 0) {
    if (endpoints[cursor]!.pieceIndex !== pieceIndex) return true
    cursor += 1
  }
  return false
}

function hasOtherEndpointAt(
  endpoints: readonly GroupEndpoint[],
  pieceIndex: number,
  targetTime: string,
): boolean {
  let cursor = lowerBoundEndpoint(endpoints, targetTime)
  while (cursor < endpoints.length && endpoints[cursor]!.time === targetTime) {
    if (endpoints[cursor]!.pieceIndex !== pieceIndex) return true
    cursor += 1
  }
  return false
}

function splitTurnPieceIfStraddling(
  piece: ClusterPiece,
  bucket: ChatTurnTimelineBucket,
  endpoints: readonly GroupEndpoint[],
  pieceIndex: number,
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null,
): TurnSegmentSlice[] | null {
  const items = collectSliceableTurnItems(bucket, piece.optimistic, activityOverrides)
  if (items.length === 0) return null

  const firstItemTime = items[0]!.time
  const lastItemTime = items.at(-1)!.time
  const boundsShrank = firstItemTime !== piece.firstRowTime || lastItemTime !== piece.lastRowTime

  const runs = partitionItemsAcrossEndpoints(items, endpoints, pieceIndex)
  if (runs.length <= 1 && !boundsShrank) return null

  return runs.map((run, sliceIndex) => buildTurnSegmentSlice(bucket, sliceIndex, run))
}

function collectSliceableTurnItems(
  bucket: ChatTurnTimelineBucket,
  optimistic: readonly OptimisticChatMessage[],
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null,
): SliceableTurnItem[] {
  const override = activityOverrides?.get(bucket.key)
  const workLog = override ? override.workLog : cachedWorkLogEntries(bucket.activities)
  const agentGroups = override?.agentGroups ?? cachedAgentGroups(bucket.activities)
  const items: SliceableTurnItem[] = []
  let order = 0
  for (const message of bucket.messages) {
    items.push({ kind: 'message', time: message.createdAt, order: order++, value: message })
  }
  for (const message of optimistic) {
    items.push({ kind: 'optimistic', time: message.createdAt, order: order++, value: message })
  }
  for (const plan of bucket.proposedPlans) {
    items.push({ kind: 'plan', time: plan.createdAt, order: order++, value: plan })
  }
  for (const entry of workLog) {
    if (entry.plan) continue
    items.push({ kind: 'work', time: entry.createdAt, order: order++, value: entry })
  }
  for (const group of agentGroups) {
    items.push({ kind: 'agent', time: group.createdAt, order: order++, value: group })
  }
  for (const activity of bucket.activities) {
    if (activity.kind !== 'model.rerouted') continue
    items.push({ kind: 'reroute', time: activity.createdAt, order: order++, value: activity })
  }
  items.sort((left, right) => left.time.localeCompare(right.time) || left.order - right.order)
  return items
}

function partitionItemsAcrossEndpoints(
  items: readonly SliceableTurnItem[],
  endpoints: readonly GroupEndpoint[],
  pieceIndex: number,
): SliceableTurnItem[][] {
  const runs: SliceableTurnItem[][] = []
  let current: SliceableTurnItem[] = []
  let prevTime = ''

  for (const item of items) {
    if (
      current.length > 0 &&
      hasOtherEndpointStrictlyBetween(endpoints, pieceIndex, prevTime, item.time)
    ) {
      runs.push(current)
      current = []
    }
    current.push(item)
    prevTime = item.time
  }
  if (current.length > 0) runs.push(current)
  return runs
}

function buildTurnSegmentSlice(
  source: ChatTurnTimelineBucket,
  sliceIndex: number,
  run: readonly SliceableTurnItem[],
): TurnSegmentSlice {
  const messages: OrchestrationMessage[] = []
  const optimisticMessages: OptimisticChatMessage[] = []
  const proposedPlans: OrchestrationProposedPlan[] = []
  const workLogEntries: ChatWorkLogEntry[] = []
  const agentGroups: ChatAgentGroup[] = []
  const rerouteActivities: OrchestrationSessionActivity[] = []

  for (const item of run) {
    if (item.kind === 'message') messages.push(item.value)
    else if (item.kind === 'optimistic') optimisticMessages.push(item.value)
    else if (item.kind === 'plan') proposedPlans.push(item.value)
    else if (item.kind === 'work') workLogEntries.push(item.value)
    else if (item.kind === 'agent') agentGroups.push(item.value)
    else rerouteActivities.push(item.value)
  }

  const firstRowTime = run[0]!.time
  const lastRowTime = run.at(-1)!.time
  return {
    source,
    sliceKey: `${source.key}:slice:${sliceIndex}:${firstRowTime}:${lastRowTime}:${run.length}`,
    messages,
    optimisticMessages,
    proposedPlans,
    workLogEntries,
    agentGroups,
    rerouteActivities,
    firstRowTime,
    lastRowTime,
    rowCount: run.length,
  }
}

function mergeOverlappingPieces(pieces: readonly ClusterPiece[]): TimelineCluster[] {
  const clusters: TimelineCluster[] = []
  let activeSegments: ChatTimelineSegment[] = []
  let activeSlices: TurnSegmentSlice[] = []
  let activeOptimistic: OptimisticChatMessage[] = []
  let activeFirstTime = ''
  let activeMaxTime = ''

  const flush = () => {
    if (activeSegments.length === 0 && activeSlices.length === 0 && activeOptimistic.length === 0) {
      return
    }
    clusters.push(
      finalizeCluster(
        activeSegments,
        activeSlices,
        activeOptimistic,
        activeFirstTime,
        activeMaxTime,
      ),
    )
    activeSegments = []
    activeSlices = []
    activeOptimistic = []
    activeFirstTime = ''
    activeMaxTime = ''
  }

  for (const piece of pieces) {
    const overlaps = activeMaxTime !== '' && piece.firstRowTime.localeCompare(activeMaxTime) <= 0
    if (
      !overlaps &&
      (activeSegments.length > 0 || activeSlices.length > 0 || activeOptimistic.length > 0)
    ) {
      flush()
    }
    if (activeFirstTime === '') activeFirstTime = piece.firstRowTime
    if (activeMaxTime === '' || piece.lastRowTime.localeCompare(activeMaxTime) > 0) {
      activeMaxTime = piece.lastRowTime
    }
    if (piece.segment) activeSegments.push(piece.segment)
    if (piece.slice) activeSlices.push(piece.slice)
    for (const opt of piece.optimistic) activeOptimistic.push(opt)
  }

  flush()
  return clusters
}

function finalizeCluster(
  segments: readonly ChatTimelineSegment[],
  slices: readonly TurnSegmentSlice[],
  optimisticMessages: readonly OptimisticChatMessage[],
  firstRowTime: string,
  lastRowTime: string,
): TimelineCluster {
  const singleSegment =
    segments.length === 1 && slices.length === 0 && optimisticMessages.length === 0
      ? segments[0]!
      : null
  const singleSlice =
    segments.length === 0 && slices.length === 1 && optimisticMessages.length === 0
      ? slices[0]!
      : null
  const turnIds = new Set<TurnId>()
  for (const segment of segments) {
    if (segment.kind === 'turn') turnIds.add(segment.turnId)
  }
  for (const slice of slices) {
    turnIds.add(slice.source.turnId)
    for (const message of slice.optimisticMessages) {
      if (message.turnId) turnIds.add(message.turnId)
    }
  }
  for (const message of optimisticMessages) {
    if (message.turnId) turnIds.add(message.turnId)
  }
  return {
    segments,
    slices: slices.length > 0 ? slices : EMPTY_SLICES,
    optimisticMessages: optimisticMessages.length > 0 ? optimisticMessages : EMPTY_OPTIMISTIC,
    firstRowTime,
    lastRowTime,
    singleSegment,
    singleSlice,
    turnIds: turnIds.size > 0 ? turnIds : EMPTY_TURN_IDS,
  }
}

export function clusterSummary(
  cluster: TimelineCluster,
  buckets: ChatSessionTimelineBuckets,
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null = null,
): SegmentSummary {
  if (cluster.singleSegment) {
    const override = activityOverrides?.get(cluster.singleSegment.key)
    return getSegmentSummaryWithOverride(
      cluster.singleSegment,
      override?.workLog ?? null,
      override?.agentGroups ?? null,
    )
  }
  const messages = collectClusterMessages(cluster)
  const activities = collectClusterActivities(cluster)
  const proposedPlans = collectClusterPlans(cluster)
  const resolved = resolveClusterActivityOverride(cluster, activityOverrides)
  const workLogOverride =
    resolved.workLog ?? (cluster.slices.length > 0 ? collectClusterWorkLogEntries(cluster) : null)
  const agentGroupsOverride =
    resolved.agentGroups ?? (cluster.slices.length > 0 ? collectClusterAgentGroups(cluster) : null)
  const localDiffs = collectClusterLocalTurnDiffs(cluster, messages, null, buckets)

  return summarizeTimelineRows({
    messages,
    activities,
    workLogOverride,
    agentGroupsOverride,
    planCount: proposedPlans.length,
    turnId: clusterSingleTurnId(cluster),
    checkpointTurnCountForMessage: (id) => localDiffs.get(id)?.checkpointTurnCount ?? null,
  })
}

function clusterSingleTurnId(cluster: TimelineCluster): TurnId | null {
  if (cluster.singleSlice) return cluster.singleSlice.source.turnId
  if (cluster.singleSegment?.kind === 'turn') return cluster.singleSegment.turnId
  return null
}

export function computeClusterPrefixes(summaries: readonly SegmentSummary[]): {
  readonly prefixes: ClusterPrefixState[]
  readonly firstUnboundUserModelSelection: ModelSelection | null
} {
  const prefixes: ClusterPrefixState[] = []
  const seenTurnIds = new Set<TurnId>()
  let durationBoundary: string | null = null
  let userBoundary: string | null = null
  let modelSelection: ModelSelection | null = null
  let seenUnboundServerUser = false
  let firstUnboundUserModelSelection: ModelSelection | null = null

  for (const summary of summaries) {
    const alreadySeen = collectAlreadySeenTurns(summary, seenTurnIds)
    prefixes.push({
      incomingDurationBoundary: durationBoundary,
      incomingUserBoundary: userBoundary,
      incomingModelSelection: modelSelection,
      alreadySeenTurnIds: alreadySeen,
    })

    if (summary.resetsDurationBoundary) {
      durationBoundary = summary.durationExitBoundary
    }
    userBoundary = advanceUserBoundary(summary, userBoundary, seenTurnIds)
    if (summary.lastUserModelSelection !== null) {
      modelSelection = summary.lastUserModelSelection
    }
    if (!seenUnboundServerUser && summary.hasUnboundServerUserMessage) {
      seenUnboundServerUser = true
      firstUnboundUserModelSelection = summary.firstUnboundUserModelSelection
    }
  }

  return { prefixes, firstUnboundUserModelSelection }
}

function collectAlreadySeenTurns(
  summary: SegmentSummary,
  seenTurnIds: ReadonlySet<TurnId>,
): ReadonlySet<TurnId> | null {
  let alreadySeen: Set<TurnId> | null = null
  for (const transition of summary.userBoundaryTransitions) {
    if (transition.kind !== 'turn' || !seenTurnIds.has(transition.turnId)) continue
    alreadySeen ??= new Set<TurnId>()
    alreadySeen.add(transition.turnId)
  }
  return alreadySeen
}

function advanceUserBoundary(
  summary: SegmentSummary,
  initialBoundary: string | null,
  seenTurnIds: Set<TurnId>,
): string | null {
  let userBoundary = initialBoundary
  for (const transition of summary.userBoundaryTransitions) {
    if (transition.kind === 'user') {
      userBoundary = transition.timestamp
      continue
    }
    if (seenTurnIds.has(transition.turnId)) continue
    seenTurnIds.add(transition.turnId)
    userBoundary = null
  }
  return userBoundary
}

export function computeClusterSuffixes(
  clusters: readonly TimelineCluster[],
  summaries: readonly SegmentSummary[],
  buckets: ChatSessionTimelineBuckets,
): ClusterSuffixState[] {
  const suffixes: ClusterSuffixState[] = []
  const hasForeignCheckpoints = Object.keys(buckets.foreignCheckpointByMessageId).length > 0
  let followingCheckpointTurnCount: number | null = null
  let hasFollowingUnkeyedAssistant = false

  for (let index = clusters.length - 1; index >= 0; index -= 1) {
    suffixes.push({
      followingCheckpointTurnCount,
      hasFollowingUnkeyedAssistant,
    })
    const summary = summaries[index]!
    const leadingCheckpoint = resolveLeadingCheckpointTurnCount(
      summary,
      buckets,
      hasForeignCheckpoints,
    )
    if (leadingCheckpoint !== null) {
      followingCheckpointTurnCount = leadingCheckpoint
    } else if (summary.hasUserMessage) {
      followingCheckpointTurnCount = null
    }

    if (summary.hasUnkeyedAssistantBeforeUser) {
      hasFollowingUnkeyedAssistant = true
    } else if (summary.hasUserMessage) {
      hasFollowingUnkeyedAssistant = false
    }
  }

  suffixes.reverse()
  return suffixes
}

function resolveLeadingCheckpointTurnCount(
  summary: SegmentSummary,
  buckets: ChatSessionTimelineBuckets,
  hasForeignCheckpoints: boolean,
): number | null {
  if (!hasForeignCheckpoints) return summary.firstCheckpointedAssistantTurnCountBeforeUser
  for (const assistant of summary.assistantsBeforeUser) {
    const foreignTurnId = buckets.foreignCheckpointByMessageId[assistant.id]
    const foreignDiff = foreignTurnId ? buckets.turnBuckets[foreignTurnId]?.turnDiffSummary : null
    const turnCount = foreignDiff?.checkpointTurnCount ?? assistant.localCheckpointTurnCount
    if (turnCount !== null) return turnCount
  }
  return null
}

export function resolveTailState(
  buckets: ChatSessionTimelineBuckets,
  clusters: readonly TimelineCluster[],
  summaries: readonly SegmentSummary[],
  latestTurn: OrchestrationLatestTurn | null,
): TailResolution {
  const unsettledTurnId = deriveUnsettledTurnId(latestTurn)
  const lastUserClusterIndex = findLastUserClusterIndex(summaries)
  const activeResponseTurnIds = resolveActiveResponseTurnIds(
    clusters,
    summaries,
    latestTurn,
    lastUserClusterIndex,
  )
  const { completionSummary, completionDividerMessageId } = resolveCompletionSummary(
    buckets,
    clusters,
    summaries,
    latestTurn,
  )
  const originalLatestTurnUserTimestamp = findOriginalLatestTurnUserTimestamp(
    buckets,
    clusters,
    latestTurn,
  )

  return {
    activeResponseTurnIds,
    unsettledTurnId,
    completionSummary,
    completionDividerMessageId,
    lastUserClusterIndex,
    originalLatestTurnUserTimestamp,
  }
}

function deriveUnsettledTurnId(latestTurn: OrchestrationLatestTurn | null) {
  if (!latestTurn) return null
  if (latestTurn.completedAt !== null && latestTurn.state !== 'running') return null
  return latestTurn.turnId
}

function findLastUserClusterIndex(summaries: readonly SegmentSummary[]): number {
  for (let index = summaries.length - 1; index >= 0; index -= 1) {
    if (summaries[index]!.hasUserMessage) return index
  }
  return -1
}

function resolveActiveResponseTurnIds(
  clusters: readonly TimelineCluster[],
  summaries: readonly SegmentSummary[],
  latestTurn: OrchestrationLatestTurn | null,
  lastUserClusterIndex: number,
): ReadonlySet<TurnId> {
  if (latestTurn?.state !== 'running' || latestTurn.completedAt !== null) return EMPTY_TURN_IDS
  const turnIds = new Set<TurnId>([latestTurn.turnId])
  if (lastUserClusterIndex < 0) return turnIds

  const lastUser = summaries[lastUserClusterIndex]!.lastUserMessage
  if (!lastUser) return turnIds

  for (let index = lastUserClusterIndex; index < clusters.length; index += 1) {
    collectActiveTurnIdsInCluster(
      clusters[index]!,
      lastUser.id,
      lastUser.createdAt,
      index === lastUserClusterIndex,
      turnIds,
    )
  }
  return turnIds
}

function collectActiveTurnIdsInCluster(
  cluster: TimelineCluster,
  lastUserId: MessageId,
  lastUserCreatedAt: string,
  containsLastUser: boolean,
  turnIds: Set<TurnId>,
) {
  const messages = collectClusterMessages(cluster)
  let pastUser = !containsLastUser
  for (const message of messages) {
    if (containsLastUser && message.id === lastUserId) {
      pastUser = true
      continue
    }
    if (!pastUser) continue
    if (message.role === 'assistant' && message.turnId) turnIds.add(message.turnId)
  }

  for (const segment of cluster.segments) {
    collectWorkLogTurnIdsAfter(cachedWorkLogEntries(segment.activities), lastUserCreatedAt, turnIds)
  }
  for (const slice of cluster.slices) {
    collectWorkLogTurnIdsAfter(slice.workLogEntries, lastUserCreatedAt, turnIds)
  }
}

function collectWorkLogTurnIdsAfter(
  entries: readonly ChatWorkLogEntry[],
  afterTimestamp: string,
  turnIds: Set<TurnId>,
) {
  for (const entry of entries) {
    if (!entry.turnId || entry.createdAt <= afterTimestamp) continue
    turnIds.add(entry.turnId)
  }
}

function resolveCompletionSummary(
  buckets: ChatSessionTimelineBuckets,
  clusters: readonly TimelineCluster[],
  summaries: readonly SegmentSummary[],
  latestTurn: OrchestrationLatestTurn | null,
): {
  readonly completionSummary: string | null
  readonly completionDividerMessageId: MessageId | null
} {
  if (!latestTurn?.startedAt || !latestTurn.completedAt) {
    return { completionSummary: null, completionDividerMessageId: null }
  }
  const latestBucket = buckets.turnBuckets[latestTurn.turnId]
  const hasWork = latestBucket ? getSegmentSummary(latestBucket).hasTurnWork : false
  if (!hasWork) return { completionSummary: null, completionDividerMessageId: null }

  const completionSummary = formatCompletionSummary(latestTurn)
  if (!completionSummary) return { completionSummary: null, completionDividerMessageId: null }

  const dividerMessageId = findCompletionDividerMessageId(buckets, clusters, summaries, latestTurn)
  return { completionSummary, completionDividerMessageId: dividerMessageId }
}

function findCompletionDividerMessageId(
  buckets: ChatSessionTimelineBuckets,
  clusters: readonly TimelineCluster[],
  summaries: readonly SegmentSummary[],
  latestTurn: OrchestrationLatestTurn,
): MessageId | null {
  if (latestTurn.assistantMessageId) {
    const key =
      buckets.rowBucketByKey[timelineBucketRowKey('message', latestTurn.assistantMessageId)]
    const segment = key ? segmentForKey(buckets, key) : undefined
    const exact = segment?.messages.find(
      (message) => message.role === 'assistant' && message.id === latestTurn.assistantMessageId,
    )
    if (exact) return exact.id
  }

  const turnStartedAt = Date.parse(latestTurn.startedAt ?? '')
  const turnCompletedAt = Date.parse(latestTurn.completedAt ?? '')
  if (Number.isNaN(turnStartedAt) || Number.isNaN(turnCompletedAt)) return null

  let inRangeMatch: MessageId | null = null
  let fallbackMatch: MessageId | null = null
  for (let index = clusters.length - 1; index >= 0; index -= 1) {
    if (!summaries[index]!.hasAssistantMessage) continue
    const cluster = clusters[index]!
    const clusterEnd = Date.parse(cluster.lastRowTime)
    if (!Number.isNaN(clusterEnd) && clusterEnd < turnStartedAt) break

    const match = scanClusterCompletionDivider(cluster, turnStartedAt, turnCompletedAt)
    if (fallbackMatch === null && match.fallbackMatch !== null) {
      fallbackMatch = match.fallbackMatch
    }
    if (inRangeMatch === null && match.inRangeMatch !== null) {
      inRangeMatch = match.inRangeMatch
      break
    }
  }
  return inRangeMatch ?? fallbackMatch
}

function scanClusterCompletionDivider(
  cluster: TimelineCluster,
  turnStartedAt: number,
  turnCompletedAt: number,
): { readonly inRangeMatch: MessageId | null; readonly fallbackMatch: MessageId | null } {
  let inRangeMatch: MessageId | null = null
  let fallbackMatch: MessageId | null = null
  for (const message of collectClusterMessages(cluster)) {
    if (message.role !== 'assistant') continue
    const messageAt = Date.parse(message.createdAt)
    if (Number.isNaN(messageAt) || messageAt < turnStartedAt) continue
    fallbackMatch = message.id
    if (messageAt <= turnCompletedAt) inRangeMatch = message.id
  }
  return { inRangeMatch, fallbackMatch }
}

function findOriginalLatestTurnUserTimestamp(
  buckets: ChatSessionTimelineBuckets,
  clusters: readonly TimelineCluster[],
  latestTurn: OrchestrationLatestTurn | null,
): string | null {
  if (!latestTurn || latestTurn.state !== 'running' || latestTurn.completedAt !== null) return null
  const turnBucket = buckets.turnBuckets[latestTurn.turnId]
  if (turnBucket) {
    const tagged = getSegmentSummary(turnBucket).firstTaggedUserTimestamp
    if (tagged) return tagged
  }
  for (const cluster of clusters) {
    if (!cluster.turnIds.has(latestTurn.turnId)) continue
    const optimisticTs = firstOptimisticUserTimestamp(
      collectClusterOptimisticMessages(cluster),
      latestTurn.turnId,
    )
    if (optimisticTs) return optimisticTs
  }
  return null
}

function firstOptimisticUserTimestamp(
  messages: readonly OptimisticChatMessage[],
  turnId: TurnId,
): string | null {
  for (const message of messages) {
    if (message.role === 'user' && message.turnId === turnId) return message.createdAt
  }
  return null
}

export function buildForeignDiffsByCluster(
  clusters: readonly TimelineCluster[],
  buckets: ChatSessionTimelineBuckets,
): Map<number, Map<MessageId, ChatTurnDiffSummary>> {
  const result = new Map<number, Map<MessageId, ChatTurnDiffSummary>>()
  const entries = Object.entries(buckets.foreignCheckpointByMessageId) as [MessageId, TurnId][]
  if (entries.length === 0) return result

  const clustersByBucketKey = indexClustersByBucketKey(clusters)
  for (const [messageId, turnId] of entries) {
    const diff = buckets.turnBuckets[turnId]?.turnDiffSummary
    const targetBucketKey = buckets.rowBucketByKey[timelineBucketRowKey('message', messageId)]
    if (!diff || !targetBucketKey) continue
    const clusterIndex = resolveTargetClusterForMessage(
      clustersByBucketKey.get(targetBucketKey),
      clusters,
      messageId,
    )
    if (clusterIndex === undefined) continue
    const map = result.get(clusterIndex) ?? new Map<MessageId, ChatTurnDiffSummary>()
    map.set(messageId, diff)
    result.set(clusterIndex, map)
  }
  return result
}

function indexClustersByBucketKey(clusters: readonly TimelineCluster[]): Map<string, number[]> {
  const map = new Map<string, number[]>()
  for (let index = 0; index < clusters.length; index += 1) {
    const cluster = clusters[index]!
    for (const segment of cluster.segments) addBucketIndex(map, segment.key, index)
    for (const slice of cluster.slices) addBucketIndex(map, slice.source.key, index)
  }
  return map
}

function addBucketIndex(map: Map<string, number[]>, key: string, index: number) {
  const list = map.get(key)
  if (list) {
    list.push(index)
    return
  }
  map.set(key, [index])
}

function resolveTargetClusterForMessage(
  candidates: readonly number[] | undefined,
  clusters: readonly TimelineCluster[],
  messageId: MessageId,
): number | undefined {
  if (!candidates || candidates.length === 0) return undefined
  if (candidates.length === 1) return candidates[0]
  for (const clusterIndex of candidates) {
    if (clusterContainsMessageId(clusters[clusterIndex]!, messageId)) return clusterIndex
  }
  return candidates[0]
}

export function buildClusterBoundaryContext({
  cluster,
  clusterIndex,
  prefix,
  suffix,
  firstUnboundUserModelSelection,
  tail,
  latestTurn,
  turns,
  foreignTurnDiffs,
  activityOverrides,
}: {
  readonly cluster: TimelineCluster
  readonly clusterIndex: number
  readonly prefix: ClusterPrefixState
  readonly suffix: ClusterSuffixState
  readonly firstUnboundUserModelSelection: ModelSelection | null
  readonly tail: TailResolution
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly foreignTurnDiffs: ReadonlyMap<MessageId, ChatTurnDiffSummary> | null
  readonly activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null
}): SegmentBoundaryContext {
  const ownsLatestTurn = latestTurn !== null && cluster.turnIds.has(latestTurn.turnId)
  const ownsDividerMessage =
    tail.completionDividerMessageId !== null &&
    clusterContainsMessageId(cluster, tail.completionDividerMessageId)
  const isActiveResponse = hasTurnIntersection(cluster.turnIds, tail.activeResponseTurnIds)
  const isUnsettledLatestTurn =
    tail.unsettledTurnId !== null && cluster.turnIds.has(tail.unsettledTurnId)
  const suppressTurnStatusAfterLastUser =
    latestTurn?.state === 'running' &&
    latestTurn.completedAt === null &&
    clusterIndex === tail.lastUserClusterIndex

  const ownerTurnBucket =
    cluster.singleSegment?.kind === 'turn'
      ? cluster.singleSegment
      : (cluster.singleSlice?.source ?? null)
  const externalTurn = ownerTurnBucket ? (turns[ownerTurnBucket.turnId] ?? null) : null
  const turnsOverride =
    ownerTurnBucket && externalTurn !== ownerTurnBucket.turn ? externalTurn : null
  const needsUnboundRerouteSelection = cluster.singleSegment
    ? getSegmentSummary(cluster.singleSegment).hasUnboundRerouteActivity
    : true
  const resolvedOverrides = resolveClusterActivityOverride(cluster, activityOverrides)

  return {
    incomingDurationBoundary: prefix.incomingDurationBoundary,
    incomingUserBoundary: prefix.incomingUserBoundary,
    incomingModelSelection: prefix.incomingModelSelection,
    firstUnboundUserModelSelection: needsUnboundRerouteSelection
      ? firstUnboundUserModelSelection
      : null,
    followingCheckpointTurnCount: suffix.followingCheckpointTurnCount,
    hasFollowingUnkeyedAssistant: suffix.hasFollowingUnkeyedAssistant,
    isActiveResponse,
    isUnsettledLatestTurn,
    latestTurn: ownsLatestTurn || ownsDividerMessage ? latestTurn : null,
    completionSummary: ownsLatestTurn || ownsDividerMessage ? tail.completionSummary : null,
    completionDividerMessageId: ownsDividerMessage ? tail.completionDividerMessageId : null,
    suppressTurnStatusAfterLastUser,
    turnsOverride,
    foreignTurnDiffs,
    optimisticMessages: collectClusterOptimisticMessages(cluster),
    workLogOverride: resolvedOverrides.workLog,
    agentGroupsOverride: resolvedOverrides.agentGroups,
    alreadySeenTurnIds: prefix.alreadySeenTurnIds,
  }
}

function resolveClusterActivityOverride(
  cluster: TimelineCluster,
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride> | null,
): {
  readonly workLog: readonly ChatWorkLogEntry[] | null
  readonly agentGroups: readonly ChatAgentGroup[] | null
} {
  if (!activityOverrides || cluster.segments.length === 0) {
    return { workLog: null, agentGroups: null }
  }
  if (cluster.singleSegment) {
    const found = activityOverrides.get(cluster.singleSegment.key)
    return { workLog: found?.workLog ?? null, agentGroups: found?.agentGroups ?? null }
  }
  const hasWorkOverride = cluster.segments.some((segment) => activityOverrides.has(segment.key))
  const hasAgentOverride = cluster.segments.some(
    (segment) => activityOverrides.get(segment.key)?.agentGroups != null,
  )
  return {
    workLog: hasWorkOverride ? collectMergedWorkLog(cluster, activityOverrides) : null,
    agentGroups: hasAgentOverride ? collectMergedAgentGroups(cluster, activityOverrides) : null,
  }
}

function collectMergedWorkLog(
  cluster: TimelineCluster,
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride>,
): ChatWorkLogEntry[] {
  const all: ChatWorkLogEntry[] = []
  for (const segment of cluster.segments) {
    const entries =
      activityOverrides.get(segment.key)?.workLog ?? cachedWorkLogEntries(segment.activities)
    for (const entry of entries) all.push(entry)
  }
  for (const slice of cluster.slices) {
    for (const entry of slice.workLogEntries) all.push(entry)
  }
  all.sort(compareCreatedThenId)
  return all
}

function collectMergedAgentGroups(
  cluster: TimelineCluster,
  activityOverrides: ReadonlyMap<string, SegmentActivityOverride>,
): ChatAgentGroup[] {
  const all: ChatAgentGroup[] = []
  for (const segment of cluster.segments) {
    const groups =
      activityOverrides.get(segment.key)?.agentGroups ?? cachedAgentGroups(segment.activities)
    for (const group of groups) all.push(group)
  }
  for (const slice of cluster.slices) {
    for (const group of slice.agentGroups) all.push(group)
  }
  all.sort(compareCreatedThenId)
  return all
}

function clusterContainsMessageId(cluster: TimelineCluster, messageId: MessageId): boolean {
  for (const segment of cluster.segments) {
    if (segment.messages.some((message) => message.id === messageId)) return true
  }
  for (const slice of cluster.slices) {
    if (slice.messages.some((message) => message.id === messageId)) return true
    if (slice.optimisticMessages.some((message) => message.id === messageId)) return true
  }
  return cluster.optimisticMessages.some((message) => message.id === messageId)
}

export function hasTurnIntersection(
  turnIds: ReadonlySet<TurnId>,
  active: ReadonlySet<TurnId>,
): boolean {
  if (turnIds.size === 0 || active.size === 0) return false
  for (const turnId of turnIds) {
    if (active.has(turnId)) return true
  }
  return false
}

export function clusterRowCount(cluster: TimelineCluster): number {
  let count = cluster.optimisticMessages.length
  for (const segment of cluster.segments) count += segment.rowCount
  for (const slice of cluster.slices) count += slice.rowCount
  return count
}

export function collectClusterServerMessages(
  cluster: TimelineCluster,
): readonly OrchestrationMessage[] {
  if (cluster.singleSegment) return cluster.singleSegment.messages
  if (cluster.singleSlice) return cluster.singleSlice.messages
  const all: OrchestrationMessage[] = []
  for (const segment of cluster.segments) {
    for (const message of segment.messages) all.push(message)
  }
  for (const slice of cluster.slices) {
    for (const message of slice.messages) all.push(message)
  }
  all.sort(compareCreatedThenId)
  return all
}

export function collectClusterOptimisticMessages(
  cluster: TimelineCluster,
): readonly OptimisticChatMessage[] {
  if (cluster.slices.length === 0) return cluster.optimisticMessages
  if (cluster.singleSlice && cluster.optimisticMessages.length === 0) {
    return cluster.singleSlice.optimisticMessages
  }
  const all = cluster.optimisticMessages.slice()
  for (const slice of cluster.slices) {
    for (const message of slice.optimisticMessages) all.push(message)
  }
  return all.length > 0 ? all : EMPTY_OPTIMISTIC
}

function collectClusterMessages(cluster: TimelineCluster): readonly ChatTimelineMessage[] {
  const server = collectClusterServerMessages(cluster)
  const optimistic = collectClusterOptimisticMessages(cluster)
  if (optimistic.length === 0) return server
  const messages = server.concat(optimistic)
  messages.sort(compareMessagesByCreatedAt)
  return messages
}

export function collectClusterActivities(
  cluster: TimelineCluster,
): readonly OrchestrationSessionActivity[] {
  if (cluster.singleSegment) return cluster.singleSegment.activities
  if (cluster.singleSlice) return cluster.singleSlice.rerouteActivities
  const all: OrchestrationSessionActivity[] = []
  for (const segment of cluster.segments) {
    for (const activity of segment.activities) all.push(activity)
  }
  for (const slice of cluster.slices) {
    for (const activity of slice.rerouteActivities) all.push(activity)
  }
  all.sort(compareCreatedThenId)
  return all
}

export function collectClusterRawSourceActivities(
  cluster: TimelineCluster,
): readonly OrchestrationSessionActivity[] {
  if (cluster.singleSegment) return cluster.singleSegment.activities
  if (cluster.singleSlice) return cluster.singleSlice.source.activities
  const all: OrchestrationSessionActivity[] = []
  for (const segment of cluster.segments) {
    for (const activity of segment.activities) all.push(activity)
  }
  for (const slice of cluster.slices) {
    for (const activity of slice.source.activities) all.push(activity)
  }
  return all
}

export function collectClusterWorkLogEntries(
  cluster: TimelineCluster,
  workLogOverride: readonly ChatWorkLogEntry[] | null = null,
): readonly ChatWorkLogEntry[] {
  if (workLogOverride !== null) return workLogOverride
  if (cluster.singleSegment) return cachedWorkLogEntries(cluster.singleSegment.activities)
  if (cluster.singleSlice) return cluster.singleSlice.workLogEntries

  const all: ChatWorkLogEntry[] = []
  for (const segment of cluster.segments) {
    for (const entry of cachedWorkLogEntries(segment.activities)) all.push(entry)
  }
  for (const slice of cluster.slices) {
    for (const entry of slice.workLogEntries) all.push(entry)
  }
  all.sort(compareCreatedThenId)
  return all
}

export function collectClusterAgentGroups(
  cluster: TimelineCluster,
  agentGroupsOverride: readonly ChatAgentGroup[] | null = null,
): readonly ChatAgentGroup[] {
  if (agentGroupsOverride !== null) return agentGroupsOverride
  if (cluster.singleSegment) return cachedAgentGroups(cluster.singleSegment.activities)
  if (cluster.singleSlice) return cluster.singleSlice.agentGroups

  const all: ChatAgentGroup[] = []
  for (const segment of cluster.segments) {
    for (const group of cachedAgentGroups(segment.activities)) all.push(group)
  }
  for (const slice of cluster.slices) {
    for (const group of slice.agentGroups) all.push(group)
  }
  all.sort(compareCreatedThenId)
  return all
}

export function collectClusterPlans(
  cluster: TimelineCluster,
): readonly OrchestrationProposedPlan[] {
  if (cluster.singleSegment) return cluster.singleSegment.proposedPlans
  if (cluster.singleSlice) return cluster.singleSlice.proposedPlans
  const all: OrchestrationProposedPlan[] = []
  for (const segment of cluster.segments) {
    for (const plan of segment.proposedPlans) all.push(plan)
  }
  for (const slice of cluster.slices) {
    for (const plan of slice.proposedPlans) all.push(plan)
  }
  all.sort(compareCreatedThenId)
  return all
}

export function collectClusterLocalTurnDiffs(
  cluster: TimelineCluster,
  messages: readonly ChatTimelineMessage[],
  foreignTurnDiffs: ReadonlyMap<MessageId, ChatTurnDiffSummary> | null = null,
  buckets: ChatSessionTimelineBuckets | null = null,
): Map<string, ChatTurnDiffSummary> {
  const result = new Map<string, ChatTurnDiffSummary>()
  if (foreignTurnDiffs) {
    for (const [messageId, diff] of foreignTurnDiffs) result.set(messageId, diff)
  }
  let lastAssistantByTurn: Map<TurnId, MessageId> | null = null
  for (const segment of cluster.segments) {
    if (segment.kind !== 'turn' || !segment.turnDiffSummary) continue
    const summary = segment.turnDiffSummary
    let targetId = summary.assistantMessageId
    if (!targetId) {
      lastAssistantByTurn ??= buildLastAssistantByTurn(messages)
      targetId = lastAssistantByTurn.get(summary.turnId) ?? null
    }
    if (targetId) result.set(targetId, summary)
  }
  for (const slice of cluster.slices) {
    const summary = slice.source.turnDiffSummary
    if (!summary) continue
    const targetId =
      summary.assistantMessageId ??
      lastAssistantMessageIdInTurnBucket(buckets?.turnBuckets[summary.turnId] ?? slice.source)
    if (targetId && slice.messages.some((message) => message.id === targetId)) {
      result.set(targetId, summary)
    }
  }
  return result
}

export function lastAssistantMessageIdInTurnBucket(
  bucket: ChatTurnTimelineBucket,
): MessageId | null {
  for (let index = bucket.messages.length - 1; index >= 0; index -= 1) {
    const message = bucket.messages[index]
    if (message?.role === 'assistant' && message.turnId === bucket.turnId) return message.id
  }
  return null
}

function buildLastAssistantByTurn(
  messages: readonly ChatTimelineMessage[],
): Map<TurnId, MessageId> {
  const map = new Map<TurnId, MessageId>()
  for (const message of messages.toSorted(compareMessagesByCreatedAt)) {
    if (message.role !== 'assistant' || !message.turnId) continue
    map.set(message.turnId, message.id)
  }
  return map
}
