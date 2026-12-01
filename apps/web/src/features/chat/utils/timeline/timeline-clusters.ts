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
} from '@workspace/client-core/chat/timeline-buckets'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import type { ChatWorkLogEntry } from '@workspace/client-core/chat/work-log'

import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import {
  compareMessagesByCreatedAt,
  formatCompletionSummary,
  type ChatTimelineMessage,
} from '@/features/chat/utils/timeline/message-metadata'
import {
  cachedWorkLogEntries,
  getSegmentSummary,
  summarizeTimelineRows,
  type SegmentBoundaryContext,
  type SegmentSummary,
} from '@/features/chat/utils/timeline/timeline-segment-cache'

export type TimelineCluster = {
  readonly segments: readonly ChatTimelineSegment[]
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly firstRowTime: string
  readonly lastRowTime: string
  readonly singleSegment: ChatTimelineSegment | null
  readonly turnIds: ReadonlySet<TurnId>
}

export type ClusterPrefixState = {
  readonly incomingDurationBoundary: string | null
  readonly incomingUserBoundary: string | null
  readonly incomingModelSelection: ModelSelection | null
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

type ClusterPiece = {
  readonly segment: ChatTimelineSegment | null
  readonly optimistic: OptimisticChatMessage[]
  firstRowTime: string
  lastRowTime: string
  readonly sortOrder: number
}

const EMPTY_OPTIMISTIC: readonly OptimisticChatMessage[] = []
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
): TimelineCluster[] {
  if (buckets.segmentsDisjoint && optimisticMessages.length === 0) {
    const result: TimelineCluster[] = []
    for (const key of buckets.segmentKeys) {
      const segment = segmentForKey(buckets, key)
      if (!segment || segment.firstRowTime === null || segment.lastRowTime === null) continue
      result.push({
        segments: [segment],
        optimisticMessages: EMPTY_OPTIMISTIC,
        firstRowTime: segment.firstRowTime,
        lastRowTime: segment.lastRowTime,
        singleSegment: segment,
        turnIds: segment.kind === 'turn' ? new Set([segment.turnId]) : EMPTY_TURN_IDS,
      })
    }
    return result
  }

  return buildMergedTimelineClusters(buckets, optimisticMessages)
}

function buildMergedTimelineClusters(
  buckets: ChatSessionTimelineBuckets,
  optimisticMessages: readonly OptimisticChatMessage[],
): TimelineCluster[] {
  const pieces: ClusterPiece[] = []
  const pieceByTurnId = new Map<TurnId, ClusterPiece>()

  for (let index = 0; index < buckets.segmentKeys.length; index += 1) {
    const segment = segmentForKey(buckets, buckets.segmentKeys[index]!)
    if (!segment || segment.firstRowTime === null || segment.lastRowTime === null) continue
    const piece: ClusterPiece = {
      segment,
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
      optimistic: [message],
      firstRowTime: message.createdAt,
      lastRowTime: message.createdAt,
      sortOrder: buckets.segmentKeys.length + index,
    })
  }

  pieces.sort(
    (left, right) =>
      left.firstRowTime.localeCompare(right.firstRowTime) || left.sortOrder - right.sortOrder,
  )

  return mergeOverlappingPieces(pieces)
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

function mergeOverlappingPieces(pieces: readonly ClusterPiece[]): TimelineCluster[] {
  const clusters: TimelineCluster[] = []
  let activeSegments: ChatTimelineSegment[] = []
  let activeOptimistic: OptimisticChatMessage[] = []
  let activeFirstTime = ''
  let activeMaxTime = ''

  const flush = () => {
    if (activeSegments.length === 0 && activeOptimistic.length === 0) return
    clusters.push(finalizeCluster(activeSegments, activeOptimistic, activeFirstTime, activeMaxTime))
    activeSegments = []
    activeOptimistic = []
    activeFirstTime = ''
    activeMaxTime = ''
  }

  for (const piece of pieces) {
    const overlaps = activeMaxTime !== '' && piece.firstRowTime.localeCompare(activeMaxTime) <= 0
    if (!overlaps && (activeSegments.length > 0 || activeOptimistic.length > 0)) {
      flush()
    }
    if (activeFirstTime === '') activeFirstTime = piece.firstRowTime
    if (activeMaxTime === '' || piece.lastRowTime.localeCompare(activeMaxTime) > 0) {
      activeMaxTime = piece.lastRowTime
    }
    if (piece.segment) activeSegments.push(piece.segment)
    for (const opt of piece.optimistic) activeOptimistic.push(opt)
  }

  flush()
  return clusters
}

function finalizeCluster(
  segments: readonly ChatTimelineSegment[],
  optimisticMessages: readonly OptimisticChatMessage[],
  firstRowTime: string,
  lastRowTime: string,
): TimelineCluster {
  const singleSegment =
    segments.length === 1 && optimisticMessages.length === 0 ? segments[0]! : null
  const turnIds = new Set<TurnId>()
  for (const segment of segments) {
    if (segment.kind === 'turn') turnIds.add(segment.turnId)
  }
  for (const message of optimisticMessages) {
    if (message.turnId) turnIds.add(message.turnId)
  }
  return {
    segments,
    optimisticMessages: optimisticMessages.length > 0 ? optimisticMessages : EMPTY_OPTIMISTIC,
    firstRowTime,
    lastRowTime,
    singleSegment,
    turnIds: turnIds.size > 0 ? turnIds : EMPTY_TURN_IDS,
  }
}

export function clusterSummary(cluster: TimelineCluster): SegmentSummary {
  if (cluster.singleSegment) return getSegmentSummary(cluster.singleSegment)
  const messages = collectClusterMessages(cluster)
  const activities = collectClusterActivities(cluster)
  const proposedPlans = collectClusterPlans(cluster)
  const localDiffs = collectClusterLocalTurnDiffs(cluster, messages)

  return summarizeTimelineRows({
    messages,
    activities,
    planCount: proposedPlans.length,
    turnId: null,
    checkpointTurnCountForMessage: (id) => localDiffs.get(id)?.checkpointTurnCount ?? null,
  })
}

export function computeClusterPrefixes(summaries: readonly SegmentSummary[]): {
  readonly prefixes: ClusterPrefixState[]
  readonly firstUnboundUserModelSelection: ModelSelection | null
} {
  const prefixes: ClusterPrefixState[] = []
  let durationBoundary: string | null = null
  let userBoundary: string | null = null
  let modelSelection: ModelSelection | null = null
  let firstUnboundUserModelSelection: ModelSelection | null = null

  for (const summary of summaries) {
    prefixes.push({
      incomingDurationBoundary: durationBoundary,
      incomingUserBoundary: userBoundary,
      incomingModelSelection: modelSelection,
    })

    if (summary.resetsDurationBoundary) {
      durationBoundary = summary.durationExitBoundary
    }
    if (summary.trailingUserTimestamp !== null) {
      userBoundary = summary.trailingUserTimestamp
    } else if (summary.clearsUserBoundary) {
      userBoundary = null
    }
    if (summary.lastUserModelSelection !== null) {
      modelSelection = summary.lastUserModelSelection
    }
    if (
      firstUnboundUserModelSelection === null &&
      summary.firstUnboundUserModelSelection !== null
    ) {
      firstUnboundUserModelSelection = summary.firstUnboundUserModelSelection
    }
  }

  return { prefixes, firstUnboundUserModelSelection }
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
  for (const assistantId of summary.assistantIdsBeforeUser) {
    const foreignTurnId = buckets.foreignCheckpointByMessageId[assistantId]
    const diff = foreignTurnId ? buckets.turnBuckets[foreignTurnId]?.turnDiffSummary : null
    if (diff) return diff.checkpointTurnCount
    if (summary.firstCheckpointedAssistantTurnCountBeforeUser !== null) {
      return summary.firstCheckpointedAssistantTurnCountBeforeUser
    }
  }
  return summary.firstCheckpointedAssistantTurnCountBeforeUser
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
    const optimisticTs = firstOptimisticUserTimestamp(cluster.optimisticMessages, latestTurn.turnId)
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

  const clusterByBucketKey = new Map<string, number>()
  for (let index = 0; index < clusters.length; index += 1) {
    for (const segment of clusters[index]!.segments) {
      clusterByBucketKey.set(segment.key, index)
    }
  }

  for (const [messageId, turnId] of entries) {
    const diff = buckets.turnBuckets[turnId]?.turnDiffSummary
    const targetBucketKey = buckets.rowBucketByKey[timelineBucketRowKey('message', messageId)]
    if (!diff || !targetBucketKey) continue
    const clusterIndex = clusterByBucketKey.get(targetBucketKey)
    if (clusterIndex === undefined) continue
    const map = result.get(clusterIndex) ?? new Map<MessageId, ChatTurnDiffSummary>()
    map.set(messageId, diff)
    result.set(clusterIndex, map)
  }
  return result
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

  const singleTurnBucket = cluster.singleSegment?.kind === 'turn' ? cluster.singleSegment : null
  const externalTurn = singleTurnBucket ? (turns[singleTurnBucket.turnId] ?? null) : null
  const turnsOverride =
    singleTurnBucket && externalTurn !== singleTurnBucket.turn ? externalTurn : null
  const needsUnboundRerouteSelection = cluster.singleSegment
    ? getSegmentSummary(cluster.singleSegment).hasUnboundRerouteActivity
    : true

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
    optimisticMessages: cluster.optimisticMessages,
  }
}

function clusterContainsMessageId(cluster: TimelineCluster, messageId: MessageId): boolean {
  for (const segment of cluster.segments) {
    if (segment.messages.some((message) => message.id === messageId)) return true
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
  return count
}

export function collectClusterServerMessages(
  cluster: TimelineCluster,
): readonly OrchestrationMessage[] {
  if (cluster.singleSegment) return cluster.singleSegment.messages
  const all: OrchestrationMessage[] = []
  for (const segment of cluster.segments) {
    for (const message of segment.messages) all.push(message)
  }
  all.sort(compareCreatedThenId)
  return all
}

function collectClusterMessages(cluster: TimelineCluster): readonly ChatTimelineMessage[] {
  const server = collectClusterServerMessages(cluster)
  if (cluster.optimisticMessages.length === 0) return server
  return server.concat(cluster.optimisticMessages).sort(compareMessagesByCreatedAt)
}

export function collectClusterActivities(
  cluster: TimelineCluster,
): readonly OrchestrationSessionActivity[] {
  if (cluster.singleSegment) return cluster.singleSegment.activities
  const all: OrchestrationSessionActivity[] = []
  for (const segment of cluster.segments) {
    for (const activity of segment.activities) all.push(activity)
  }
  all.sort(compareCreatedThenId)
  return all
}

export function collectClusterPlans(
  cluster: TimelineCluster,
): readonly OrchestrationProposedPlan[] {
  if (cluster.singleSegment) return cluster.singleSegment.proposedPlans
  const all: OrchestrationProposedPlan[] = []
  for (const segment of cluster.segments) {
    for (const plan of segment.proposedPlans) all.push(plan)
  }
  all.sort(compareCreatedThenId)
  return all
}

export function collectClusterLocalTurnDiffs(
  cluster: TimelineCluster,
  messages: readonly ChatTimelineMessage[],
  foreignTurnDiffs: ReadonlyMap<MessageId, ChatTurnDiffSummary> | null = null,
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
  return result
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
