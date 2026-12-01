import type {
  MessageId,
  ModelSelection,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationProposedPlan,
  OrchestrationSessionActivity,
  TurnId,
} from '@workspace/contracts'
import type {
  ChatSessionTimelineBuckets,
  ChatTimelineSegment,
  ChatTurnTimelineBucket,
} from '@workspace/client-core/chat/timeline-buckets'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import {
  chatWorkLogEntries,
  chatWorkLogEntryEquals,
  type ChatWorkLogEntry,
} from '@workspace/client-core/chat/work-log'
import { sameItems } from '@workspace/utils/collections'
import type { OptimisticChatMessage } from '@/features/chat/state/chat-message-intents'
import {
  chatAgentGroups,
  chatAgentGroupsEqual,
  type ChatAgentGroup,
} from '@/features/chat/utils/agents'
import { sameModelSelection } from '@/features/chat/utils/providers/model-switch'
import {
  assistantCompletionBoundary,
  type ChatTimelineMessage,
} from '@/features/chat/utils/timeline/message-metadata'
import type { ChatTimelineItem } from '@/features/chat/utils/timeline/timeline-items'

type LeadingAssistantCheckpoint = {
  readonly id: MessageId
  readonly localCheckpointTurnCount: number | null
}

type UserBoundaryTransition =
  | { readonly kind: 'user'; readonly timestamp: string }
  | { readonly kind: 'turn'; readonly turnId: TurnId }

export type SegmentSummary = {
  readonly resetsDurationBoundary: boolean
  readonly durationExitBoundary: string | null
  readonly userBoundaryTransitions: readonly UserBoundaryTransition[]
  readonly lastUserModelSelection: ModelSelection | null
  readonly hasUnboundServerUserMessage: boolean
  readonly firstUnboundUserModelSelection: ModelSelection | null
  readonly hasUnboundRerouteActivity: boolean
  readonly hasUserMessage: boolean
  readonly hasUntaggedUserMessage: boolean
  readonly lastUserMessage: {
    readonly id: MessageId
    readonly createdAt: string
    readonly turnId: TurnId | null
  } | null
  readonly firstTaggedUserTimestamp: string | null
  readonly hasAssistantMessage: boolean
  readonly firstCheckpointedAssistantTurnCountBeforeUser: number | null
  readonly assistantsBeforeUser: readonly LeadingAssistantCheckpoint[]
  readonly hasUnkeyedAssistantBeforeUser: boolean
  readonly hasTurnWork: boolean
  readonly hasStreamingAssistant: boolean
}

export type SegmentBoundaryContext = {
  readonly incomingDurationBoundary: string | null
  readonly incomingUserBoundary: string | null
  readonly incomingModelSelection: ModelSelection | null
  readonly firstUnboundUserModelSelection: ModelSelection | null
  readonly followingCheckpointTurnCount: number | null
  readonly hasFollowingUnkeyedAssistant: boolean
  readonly isActiveResponse: boolean
  readonly isUnsettledLatestTurn: boolean
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly completionSummary: string | null
  readonly completionDividerMessageId: MessageId | null
  readonly suppressTurnStatusAfterLastUser: boolean
  readonly turnsOverride: OrchestrationLatestTurn | null
  readonly foreignTurnDiffs: ReadonlyMap<MessageId, ChatTurnDiffSummary> | null
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly workLogOverride: readonly ChatWorkLogEntry[] | null
  readonly agentGroupsOverride: readonly ChatAgentGroup[] | null
  readonly alreadySeenTurnIds: ReadonlySet<TurnId> | null
}

export type DerivedSegmentOutput = {
  readonly items: readonly ChatTimelineItem[]
  readonly hasFoldForTurn: ReadonlySet<TurnId>
  readonly hasCompletionDividerForTurn: ReadonlySet<TurnId>
  readonly hasTaggedUserForTurn: ReadonlySet<TurnId>
}

type CachedSegmentPresentation = {
  readonly context: SegmentBoundaryContext
  readonly output: DerivedSegmentOutput
}

type CachedSplitTurnPresentation = {
  readonly sliceKeys: readonly string[]
  readonly contexts: readonly SegmentBoundaryContext[]
  readonly outputs: readonly DerivedSegmentOutput[]
}

type AssembledCacheEntry = {
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>> | undefined
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly items: readonly ChatTimelineItem[]
}

type FallbackTimelineCacheEntry = {
  readonly messages: readonly OrchestrationMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly turnDiffSummaries: readonly ChatTurnDiffSummary[]
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>> | undefined
  readonly items: readonly ChatTimelineItem[]
}

const EMPTY_WORK_LOG: readonly ChatWorkLogEntry[] = []
const EMPTY_AGENT_GROUPS: readonly ChatAgentGroup[] = []

const workLogByActivities = new WeakMap<
  readonly OrchestrationSessionActivity[],
  readonly ChatWorkLogEntry[]
>()
const agentGroupsByActivities = new WeakMap<
  readonly OrchestrationSessionActivity[],
  readonly ChatAgentGroup[]
>()
const summaryBySegment = new WeakMap<ChatTimelineSegment, SegmentSummary>()
const summaryBySegmentOverride = new WeakMap<
  ChatTimelineSegment,
  {
    readonly workLog: readonly ChatWorkLogEntry[] | null
    readonly agentGroups: readonly ChatAgentGroup[] | null
    readonly summary: SegmentSummary
  }
>()
const presentationBySegment = new WeakMap<ChatTimelineSegment, CachedSegmentPresentation>()
const splitTurnPresentationByBucket = new WeakMap<
  ChatTurnTimelineBucket,
  CachedSplitTurnPresentation
>()
const assembledByBuckets = new WeakMap<ChatSessionTimelineBuckets, AssembledCacheEntry>()
let lastFallbackTimeline: FallbackTimelineCacheEntry | null = null

const cachedMessageItem = new WeakMap<
  ChatTimelineMessage,
  Extract<ChatTimelineItem, { type: 'message' }>
>()
const cachedPlanItem = new WeakMap<
  OrchestrationProposedPlan,
  Extract<ChatTimelineItem, { type: 'proposed-plan' }>
>()
const cachedActivityGroupItem = new WeakMap<
  object,
  Extract<ChatTimelineItem, { type: 'activity-group' }>
>()
const cachedAgentGroupItem = new WeakMap<
  object,
  Extract<ChatTimelineItem, { type: 'agent-group' }>
>()
const cachedWorkingItem = new WeakMap<
  OrchestrationLatestTurn,
  Extract<ChatTimelineItem, { type: 'working' }>
>()
const cachedLiveActivityItem = new WeakMap<
  object,
  Extract<ChatTimelineItem, { type: 'live-activity' }>
>()
const cachedTurnStatusItem = new WeakMap<
  OrchestrationLatestTurn,
  Extract<ChatTimelineItem, { type: 'turn-status' }>
>()
const cachedTurnRetryItem = new WeakMap<
  OrchestrationLatestTurn,
  Extract<ChatTimelineItem, { type: 'turn-retry' }>
>()
const cachedModelSwitchItem = new WeakMap<
  object,
  Extract<ChatTimelineItem, { type: 'model-switch' }>
>()
const cachedTurnFoldItem = new WeakMap<object, Extract<ChatTimelineItem, { type: 'turn-fold' }>>()

export function cachedWorkLogEntries(
  activities: readonly OrchestrationSessionActivity[],
): readonly ChatWorkLogEntry[] {
  if (activities.length === 0) return EMPTY_WORK_LOG
  const cached = workLogByActivities.get(activities)
  if (cached) return cached
  const derived = chatWorkLogEntries({ activities })
  workLogByActivities.set(activities, derived)
  return derived
}

export function cachedAgentGroups(
  activities: readonly OrchestrationSessionActivity[],
): readonly ChatAgentGroup[] {
  if (activities.length === 0) return EMPTY_AGENT_GROUPS
  const cached = agentGroupsByActivities.get(activities)
  if (cached) return cached
  const derived = chatAgentGroups(activities)
  agentGroupsByActivities.set(activities, derived)
  return derived
}

export function getSegmentSummary(segment: ChatTimelineSegment): SegmentSummary {
  const cached = summaryBySegment.get(segment)
  if (cached) return cached
  const summary = computeSegmentSummary(segment)
  summaryBySegment.set(segment, summary)
  return summary
}

export function getSegmentSummaryWithOverride(
  segment: ChatTimelineSegment,
  workLogOverride: readonly ChatWorkLogEntry[] | null,
  agentGroupsOverride: readonly ChatAgentGroup[] | null,
): SegmentSummary {
  if (workLogOverride === null && agentGroupsOverride === null) {
    return getSegmentSummary(segment)
  }
  const cached = summaryBySegmentOverride.get(segment)
  if (cached && cached.workLog === workLogOverride && cached.agentGroups === agentGroupsOverride) {
    return cached.summary
  }
  const summary = computeSegmentSummary(segment, workLogOverride, agentGroupsOverride)
  summaryBySegmentOverride.set(segment, {
    workLog: workLogOverride,
    agentGroups: agentGroupsOverride,
    summary,
  })
  return summary
}

export function getCachedSegmentPresentation(
  segment: ChatTimelineSegment,
  context: SegmentBoundaryContext,
): DerivedSegmentOutput | null {
  const cached = presentationBySegment.get(segment)
  if (!cached) return null
  if (!boundaryContextEquals(cached.context, context)) return null
  return cached.output
}

export function setCachedSegmentPresentation(
  segment: ChatTimelineSegment,
  context: SegmentBoundaryContext,
  output: DerivedSegmentOutput,
) {
  presentationBySegment.set(segment, { context, output })
}

export function getCachedSplitTurnOutputs(
  bucket: ChatTurnTimelineBucket,
  sliceKeys: readonly string[],
  contexts: readonly SegmentBoundaryContext[],
): readonly DerivedSegmentOutput[] | null {
  const cached = splitTurnPresentationByBucket.get(bucket)
  if (!cached) return null
  if (!sameItems(cached.sliceKeys, sliceKeys)) return null
  if (cached.contexts.length !== contexts.length) return null
  for (let index = 0; index < contexts.length; index += 1) {
    if (!boundaryContextEquals(cached.contexts[index]!, contexts[index]!)) return null
  }
  return cached.outputs
}

export function setCachedSplitTurnOutputs(
  bucket: ChatTurnTimelineBucket,
  sliceKeys: readonly string[],
  contexts: readonly SegmentBoundaryContext[],
  outputs: readonly DerivedSegmentOutput[],
) {
  splitTurnPresentationByBucket.set(bucket, { sliceKeys, contexts, outputs })
}

export function getCachedAssembledTimeline(
  buckets: ChatSessionTimelineBuckets,
  latestTurn: OrchestrationLatestTurn | null,
  turns: Readonly<Record<string, OrchestrationLatestTurn>> | undefined,
  optimisticMessages: readonly OptimisticChatMessage[],
): readonly ChatTimelineItem[] | null {
  const cached = assembledByBuckets.get(buckets)
  if (!cached) return null
  if (cached.latestTurn !== latestTurn || cached.turns !== turns) return null
  if (!sameItems(cached.optimisticMessages, optimisticMessages)) return null
  return cached.items
}

export function setCachedAssembledTimeline(
  buckets: ChatSessionTimelineBuckets,
  latestTurn: OrchestrationLatestTurn | null,
  turns: Readonly<Record<string, OrchestrationLatestTurn>> | undefined,
  optimisticMessages: readonly OptimisticChatMessage[],
  items: readonly ChatTimelineItem[],
) {
  assembledByBuckets.set(buckets, {
    latestTurn,
    turns,
    optimisticMessages,
    items,
  })
}

export function getCachedFallbackTimeline(input: {
  readonly messages: readonly OrchestrationMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly optimisticMessages: readonly OptimisticChatMessage[]
  readonly turnDiffSummaries: readonly ChatTurnDiffSummary[]
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>> | undefined
}): readonly ChatTimelineItem[] | null {
  const cached = lastFallbackTimeline
  if (!cached) return null
  if (cached.latestTurn !== input.latestTurn || cached.turns !== input.turns) return null
  if (!sameItems(cached.messages, input.messages)) return null
  if (!sameItems(cached.activities, input.activities)) return null
  if (!sameItems(cached.proposedPlans, input.proposedPlans)) return null
  if (!sameItems(cached.optimisticMessages, input.optimisticMessages)) return null
  if (!sameItems(cached.turnDiffSummaries, input.turnDiffSummaries)) return null
  return cached.items
}

export function setCachedFallbackTimeline(entry: FallbackTimelineCacheEntry) {
  lastFallbackTimeline = entry
}

export function reuseMessageItem(
  candidate: Extract<ChatTimelineItem, { type: 'message' }>,
): Extract<ChatTimelineItem, { type: 'message' }> {
  const previous = cachedMessageItem.get(candidate.message)
  if (previous && messageItemsEqual(previous, candidate)) return previous
  cachedMessageItem.set(candidate.message, candidate)
  return candidate
}

export function reuseProposedPlanItem(
  candidate: Extract<ChatTimelineItem, { type: 'proposed-plan' }>,
): Extract<ChatTimelineItem, { type: 'proposed-plan' }> {
  const previous = cachedPlanItem.get(candidate.plan)
  if (previous && previous.id === candidate.id && previous.timestamp === candidate.timestamp) {
    return previous
  }
  cachedPlanItem.set(candidate.plan, candidate)
  return candidate
}

export function reuseActivityGroupItem(
  anchor: object | null,
  candidate: Extract<ChatTimelineItem, { type: 'activity-group' }>,
): Extract<ChatTimelineItem, { type: 'activity-group' }> {
  const key = anchor ?? candidate.activities[0]
  if (!key) return candidate
  const previous = cachedActivityGroupItem.get(key)
  if (
    previous &&
    previous.id === candidate.id &&
    previous.timestamp === candidate.timestamp &&
    activityListsEqual(previous.activities, candidate.activities)
  ) {
    return previous
  }
  cachedActivityGroupItem.set(key, candidate)
  return candidate
}

export function reuseAgentGroupItem(
  anchor: object | null,
  candidate: Extract<ChatTimelineItem, { type: 'agent-group' }>,
): Extract<ChatTimelineItem, { type: 'agent-group' }> {
  const key = anchor ?? candidate.group
  const previous = cachedAgentGroupItem.get(key)
  if (
    previous &&
    previous.id === candidate.id &&
    previous.timestamp === candidate.timestamp &&
    chatAgentGroupsEqual(previous.group, candidate.group)
  ) {
    return previous
  }
  cachedAgentGroupItem.set(key, candidate)
  return candidate
}

export function reuseWorkingItem(
  candidate: Extract<ChatTimelineItem, { type: 'working' }>,
): Extract<ChatTimelineItem, { type: 'working' }> {
  const previous = cachedWorkingItem.get(candidate.latestTurn)
  if (
    previous &&
    previous.id === candidate.id &&
    previous.startedAt === candidate.startedAt &&
    previous.timestamp === candidate.timestamp
  ) {
    return previous
  }
  cachedWorkingItem.set(candidate.latestTurn, candidate)
  return candidate
}

export function reuseLiveActivityItem(
  anchor: object,
  candidate: Extract<ChatTimelineItem, { type: 'live-activity' }>,
): Extract<ChatTimelineItem, { type: 'live-activity' }> {
  const previous = cachedLiveActivityItem.get(anchor)
  if (
    previous &&
    previous.id === candidate.id &&
    previous.timestamp === candidate.timestamp &&
    previous.activity.label === candidate.activity.label &&
    previous.activity.active === candidate.activity.active &&
    previous.activity.entry?.id === candidate.activity.entry?.id &&
    activityListsEqual(previous.activity.activities, candidate.activity.activities)
  ) {
    return previous
  }
  cachedLiveActivityItem.set(anchor, candidate)
  return candidate
}

export function reuseTurnStatusItem(
  turn: OrchestrationLatestTurn,
  candidate: Extract<ChatTimelineItem, { type: 'turn-status' }>,
): Extract<ChatTimelineItem, { type: 'turn-status' }> {
  const previous = cachedTurnStatusItem.get(turn)
  if (
    previous &&
    previous.id === candidate.id &&
    previous.label === candidate.label &&
    previous.timestamp === candidate.timestamp
  ) {
    return previous
  }
  cachedTurnStatusItem.set(turn, candidate)
  return candidate
}

export function reuseTurnRetryItem(
  turn: OrchestrationLatestTurn,
  candidate: Extract<ChatTimelineItem, { type: 'turn-retry' }>,
): Extract<ChatTimelineItem, { type: 'turn-retry' }> {
  const previous = cachedTurnRetryItem.get(turn)
  if (previous && previous.id === candidate.id && previous.timestamp === candidate.timestamp) {
    return previous
  }
  cachedTurnRetryItem.set(turn, candidate)
  return candidate
}

export function reuseModelSwitchItem(
  anchor: object | null,
  candidate: Extract<ChatTimelineItem, { type: 'model-switch' }>,
): Extract<ChatTimelineItem, { type: 'model-switch' }> {
  if (!anchor) return candidate
  const previous = cachedModelSwitchItem.get(anchor)
  if (
    previous &&
    previous.id === candidate.id &&
    previous.timestamp === candidate.timestamp &&
    previous.kind === candidate.kind &&
    sameModelSelection(previous.selection, candidate.selection)
  ) {
    return previous
  }
  cachedModelSwitchItem.set(anchor, candidate)
  return candidate
}

export function reuseTurnFoldItem(
  anchor: object | null,
  candidate: Extract<ChatTimelineItem, { type: 'turn-fold' }>,
): Extract<ChatTimelineItem, { type: 'turn-fold' }> {
  if (!anchor) return candidate
  const previous = cachedTurnFoldItem.get(anchor)
  if (
    previous &&
    previous.id === candidate.id &&
    previous.timestamp === candidate.timestamp &&
    previous.label === candidate.label &&
    previous.hiddenCount === candidate.hiddenCount &&
    previous.turnId === candidate.turnId &&
    sameItems(previous.items, candidate.items)
  ) {
    return previous
  }
  cachedTurnFoldItem.set(anchor, candidate)
  return candidate
}

type MutableSegmentSummaryState = {
  resetsDurationBoundary: boolean
  durationExitBoundary: string | null
  lastUserModelSelection: ModelSelection | null
  hasUnboundServerUserMessage: boolean
  firstUnboundUserModelSelection: ModelSelection | null
  hasUserMessage: boolean
  hasUntaggedUserMessage: boolean
  lastUserMessage: SegmentSummary['lastUserMessage']
  firstTaggedUserTimestamp: string | null
  hasAssistantMessage: boolean
  firstCheckpointedAssistantTurnCountBeforeUser: number | null
  readonly assistantsBeforeUser: LeadingAssistantCheckpoint[]
  hasUnkeyedAssistantBeforeUser: boolean
  hasStreamingAssistant: boolean
}

function recordUserMessageSummary(
  state: MutableSegmentSummaryState,
  turnId: TurnId | null,
  message: ChatTimelineMessage,
) {
  state.resetsDurationBoundary = true
  state.durationExitBoundary = message.createdAt
  state.hasUserMessage = true
  state.lastUserMessage = { id: message.id, createdAt: message.createdAt, turnId: message.turnId }
  if (message.turnId === null) state.hasUntaggedUserMessage = true
  if (turnId !== null && message.turnId === turnId && state.firstTaggedUserTimestamp === null) {
    state.firstTaggedUserTimestamp = message.createdAt
  }
  if ('optimistic' in message) return
  if (message.turnId === null && !state.hasUnboundServerUserMessage) {
    state.hasUnboundServerUserMessage = true
    state.firstUnboundUserModelSelection = message.modelSelection ?? null
  }
  if (!message.modelSelection) return
  state.lastUserModelSelection = message.modelSelection
}

function recordAssistantMessageSummary(
  state: MutableSegmentSummaryState,
  message: ChatTimelineMessage,
  checkpointTurnCountForMessage: (id: MessageId) => number | null,
) {
  state.hasAssistantMessage = true
  if (message.streaming) {
    state.hasStreamingAssistant = true
  } else {
    state.resetsDurationBoundary = true
    state.durationExitBoundary = assistantCompletionBoundary(message)
  }
  if (state.hasUserMessage) return
  const turnCount = checkpointTurnCountForMessage(message.id)
  state.assistantsBeforeUser.push({ id: message.id, localCheckpointTurnCount: turnCount })
  if (message.turnId === null) state.hasUnkeyedAssistantBeforeUser = true
  if (state.firstCheckpointedAssistantTurnCountBeforeUser === null && turnCount !== null) {
    state.firstCheckpointedAssistantTurnCountBeforeUser = turnCount
  }
}

export function summarizeTimelineRows({
  messages,
  activities,
  workLogOverride = null,
  agentGroupsOverride = null,
  planCount,
  turnId,
  checkpointTurnCountForMessage,
}: {
  readonly messages: readonly ChatTimelineMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly workLogOverride?: readonly ChatWorkLogEntry[] | null
  readonly agentGroupsOverride?: readonly ChatAgentGroup[] | null
  readonly planCount: number
  readonly turnId: TurnId | null
  readonly checkpointTurnCountForMessage: (id: MessageId) => number | null
}): SegmentSummary {
  const workLog = workLogOverride ?? cachedWorkLogEntries(activities)
  const agents = agentGroupsOverride ?? cachedAgentGroups(activities)

  const state: MutableSegmentSummaryState = {
    resetsDurationBoundary: false,
    durationExitBoundary: null,
    lastUserModelSelection: null,
    hasUnboundServerUserMessage: false,
    firstUnboundUserModelSelection: null,
    hasUserMessage: false,
    hasUntaggedUserMessage: false,
    lastUserMessage: null,
    firstTaggedUserTimestamp: null,
    hasAssistantMessage: false,
    firstCheckpointedAssistantTurnCountBeforeUser: null,
    assistantsBeforeUser: [],
    hasUnkeyedAssistantBeforeUser: false,
    hasStreamingAssistant: false,
  }

  for (const message of messages) {
    if (message.role === 'user') {
      recordUserMessageSummary(state, turnId, message)
      continue
    }
    if (message.role !== 'assistant') continue
    recordAssistantMessageSummary(state, message, checkpointTurnCountForMessage)
  }

  const hasUnboundRerouteActivity = activities.some(
    (activity) => activity.kind === 'model.rerouted' && activity.turnId === null,
  )
  const userBoundaryTransitions = computeUserBoundaryTransitions(messages, planCount, workLog)
  const hasTurnWork = workLog.length > 0 || agents.length > 0

  return {
    resetsDurationBoundary: state.resetsDurationBoundary,
    durationExitBoundary: state.durationExitBoundary,
    userBoundaryTransitions,
    lastUserModelSelection: state.lastUserModelSelection,
    hasUnboundServerUserMessage: state.hasUnboundServerUserMessage,
    firstUnboundUserModelSelection: state.firstUnboundUserModelSelection,
    hasUnboundRerouteActivity,
    hasUserMessage: state.hasUserMessage,
    hasUntaggedUserMessage: state.hasUntaggedUserMessage,
    lastUserMessage: state.lastUserMessage,
    firstTaggedUserTimestamp: state.firstTaggedUserTimestamp,
    hasAssistantMessage: state.hasAssistantMessage,
    firstCheckpointedAssistantTurnCountBeforeUser:
      state.firstCheckpointedAssistantTurnCountBeforeUser,
    assistantsBeforeUser: state.assistantsBeforeUser,
    hasUnkeyedAssistantBeforeUser: state.hasUnkeyedAssistantBeforeUser,
    hasTurnWork,
    hasStreamingAssistant: state.hasStreamingAssistant,
  }
}

function computeSegmentSummary(
  segment: ChatTimelineSegment,
  workLogOverride: readonly ChatWorkLogEntry[] | null = null,
  agentGroupsOverride: readonly ChatAgentGroup[] | null = null,
): SegmentSummary {
  const localTargetAssistantId = localCheckpointAssistantMessageId(segment)
  const localCheckpointTurnCount =
    segment.kind === 'turn' ? (segment.turnDiffSummary?.checkpointTurnCount ?? null) : null
  return summarizeTimelineRows({
    messages: segment.messages,
    activities: segment.activities,
    workLogOverride,
    agentGroupsOverride,
    planCount: segment.proposedPlans.length,
    turnId: segment.kind === 'turn' ? segment.turnId : null,
    checkpointTurnCountForMessage: (id) =>
      localTargetAssistantId === id ? localCheckpointTurnCount : null,
  })
}

function localCheckpointAssistantMessageId(segment: ChatTimelineSegment): MessageId | null {
  if (segment.kind !== 'turn' || !segment.turnDiffSummary) return null
  if (segment.turnDiffSummary.assistantMessageId) return segment.turnDiffSummary.assistantMessageId
  for (let index = segment.messages.length - 1; index >= 0; index -= 1) {
    const message = segment.messages[index]
    if (message?.role === 'assistant' && message.turnId === segment.turnId) return message.id
  }
  return null
}

function computeUserBoundaryTransitions(
  messages: readonly ChatTimelineMessage[],
  planCount: number,
  workLog: readonly ChatWorkLogEntry[],
): UserBoundaryTransition[] {
  type BoundaryEvent =
    | { readonly kind: 'user'; readonly timestamp: string; readonly order: number }
    | {
        readonly kind: 'turn'
        readonly turnId: TurnId
        readonly timestamp: string
        readonly order: number
      }

  const events: BoundaryEvent[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role === 'user') {
      events.push({ kind: 'user', timestamp: message.createdAt, order: index })
    } else if (message.role === 'assistant' && message.turnId !== null) {
      events.push({
        kind: 'turn',
        turnId: message.turnId,
        timestamp: message.createdAt,
        order: index,
      })
    }
  }
  const activityOffset = messages.length + planCount
  for (let index = 0; index < workLog.length; index += 1) {
    const entry = workLog[index]!
    if (entry.plan || entry.turnId === null) continue
    events.push({
      kind: 'turn',
      turnId: entry.turnId,
      timestamp: entry.createdAt,
      order: activityOffset + index,
    })
  }
  if (events.length === 0) return []

  events.sort(
    (left, right) => left.timestamp.localeCompare(right.timestamp) || left.order - right.order,
  )
  const transitions: UserBoundaryTransition[] = []
  const seenTurnIds = new Set<TurnId>()
  for (const event of events) {
    if (event.kind === 'user') {
      const previous = transitions.at(-1)
      if (previous?.kind === 'user') {
        transitions[transitions.length - 1] = { kind: 'user', timestamp: event.timestamp }
      } else {
        transitions.push({ kind: 'user', timestamp: event.timestamp })
      }
      continue
    }
    if (seenTurnIds.has(event.turnId)) continue
    seenTurnIds.add(event.turnId)
    transitions.push({ kind: 'turn', turnId: event.turnId })
  }
  return transitions
}

function boundaryContextEquals(
  left: SegmentBoundaryContext,
  right: SegmentBoundaryContext,
): boolean {
  if (left.incomingDurationBoundary !== right.incomingDurationBoundary) return false
  if (left.incomingUserBoundary !== right.incomingUserBoundary) return false
  if (!nullableModelSelectionEquals(left.incomingModelSelection, right.incomingModelSelection)) {
    return false
  }
  if (
    !nullableModelSelectionEquals(
      left.firstUnboundUserModelSelection,
      right.firstUnboundUserModelSelection,
    )
  ) {
    return false
  }
  if (left.followingCheckpointTurnCount !== right.followingCheckpointTurnCount) return false
  if (left.hasFollowingUnkeyedAssistant !== right.hasFollowingUnkeyedAssistant) return false
  if (left.isActiveResponse !== right.isActiveResponse) return false
  if (left.isUnsettledLatestTurn !== right.isUnsettledLatestTurn) return false
  if (left.latestTurn !== right.latestTurn) return false
  if (left.completionSummary !== right.completionSummary) return false
  if (left.completionDividerMessageId !== right.completionDividerMessageId) return false
  if (left.suppressTurnStatusAfterLastUser !== right.suppressTurnStatusAfterLastUser) return false
  if (left.turnsOverride !== right.turnsOverride) return false
  if (!sameMapValues(left.foreignTurnDiffs, right.foreignTurnDiffs)) return false
  if (!sameItems(left.optimisticMessages, right.optimisticMessages)) return false
  if (!nullableActivityListsEqual(left.workLogOverride, right.workLogOverride)) {
    return false
  }
  if (!nullableAgentGroupsEqual(left.agentGroupsOverride, right.agentGroupsOverride)) {
    return false
  }
  return sameSetValues(left.alreadySeenTurnIds, right.alreadySeenTurnIds)
}

function nullableActivityListsEqual(
  left: readonly ChatWorkLogEntry[] | null,
  right: readonly ChatWorkLogEntry[] | null,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return activityListsEqual(left, right)
}

function nullableAgentGroupsEqual(
  left: readonly ChatAgentGroup[] | null,
  right: readonly ChatAgentGroup[] | null,
): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  return left.every((group, index) => {
    const other = right[index]
    return other !== undefined && group.id === other.id && chatAgentGroupsEqual(group, other)
  })
}

function sameSetValues<T>(left: ReadonlySet<T> | null, right: ReadonlySet<T> | null): boolean {
  if (left === right) return true
  if (!left || !right || left.size !== right.size) return false
  for (const value of left) {
    if (!right.has(value)) return false
  }
  return true
}

function nullableModelSelectionEquals(
  left: ModelSelection | null,
  right: ModelSelection | null,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return sameModelSelection(left, right)
}

function sameMapValues<K, V>(
  left: ReadonlyMap<K, V> | null,
  right: ReadonlyMap<K, V> | null,
): boolean {
  if (left === right) return true
  if (!left || !right || left.size !== right.size) return false
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false
  }
  return true
}

function messageItemsEqual(
  left: Extract<ChatTimelineItem, { type: 'message' }>,
  right: Extract<ChatTimelineItem, { type: 'message' }>,
): boolean {
  return (
    left.id === right.id &&
    left.timestamp === right.timestamp &&
    left.message === right.message &&
    left.turnDiffSummary === right.turnDiffSummary &&
    left.assistantStreaming === right.assistantStreaming &&
    left.assistantTurnInProgress === right.assistantTurnInProgress &&
    left.completionSummary === right.completionSummary &&
    left.durationEnd === right.durationEnd &&
    left.durationStart === right.durationStart &&
    left.incomplete === right.incomplete &&
    left.revertTurnCount === right.revertTurnCount &&
    left.showAssistantCopyButton === right.showAssistantCopyButton &&
    left.showCompletionDivider === right.showCompletionDivider
  )
}

function activityListsEqual(
  left: readonly ChatWorkLogEntry[],
  right: readonly ChatWorkLogEntry[],
): boolean {
  if (left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    return other !== undefined && chatWorkLogEntryEquals(entry, other)
  })
}
