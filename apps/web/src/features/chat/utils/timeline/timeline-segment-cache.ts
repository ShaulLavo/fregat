import type {
  MessageId,
  ModelSelection,
  OrchestrationLatestTurn,
  OrchestrationProposedPlan,
  OrchestrationSessionActivity,
  TurnId,
} from '@workspace/contracts'
import type {
  ChatSessionTimelineBuckets,
  ChatTimelineSegment,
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

export type SegmentSummary = {
  readonly resetsDurationBoundary: boolean
  readonly durationExitBoundary: string | null
  readonly trailingUserTimestamp: string | null
  readonly clearsUserBoundary: boolean
  readonly lastUserModelSelection: ModelSelection | null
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
  readonly assistantIdsBeforeUser: readonly MessageId[]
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

type AssembledCacheEntry = {
  readonly latestTurn: OrchestrationLatestTurn | null
  readonly turns: Readonly<Record<string, OrchestrationLatestTurn>> | undefined
  readonly optimisticMessages: readonly OptimisticChatMessage[]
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
const presentationBySegment = new WeakMap<ChatTimelineSegment, CachedSegmentPresentation>()
const assembledByBuckets = new WeakMap<ChatSessionTimelineBuckets, AssembledCacheEntry>()
const assembledByAnchor = new WeakMap<object, readonly ChatTimelineItem[]>()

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

export function reuseAssembledArray(
  anchor: object | null,
  items: readonly ChatTimelineItem[],
): readonly ChatTimelineItem[] {
  if (!anchor) return items
  const previous = assembledByAnchor.get(anchor)
  if (previous && sameItems(previous, items)) return previous
  assembledByAnchor.set(anchor, items)
  return items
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
  firstUnboundUserModelSelection: ModelSelection | null
  hasUserMessage: boolean
  hasUntaggedUserMessage: boolean
  lastUserMessage: SegmentSummary['lastUserMessage']
  firstTaggedUserTimestamp: string | null
  hasAssistantMessage: boolean
  firstCheckpointedAssistantTurnCountBeforeUser: number | null
  readonly assistantIdsBeforeUser: MessageId[]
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
  if ('optimistic' in message || !message.modelSelection) return
  state.lastUserModelSelection = message.modelSelection
  if (message.turnId === null && state.firstUnboundUserModelSelection === null) {
    state.firstUnboundUserModelSelection = message.modelSelection
  }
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
  state.assistantIdsBeforeUser.push(message.id)
  if (message.turnId === null) state.hasUnkeyedAssistantBeforeUser = true
  if (state.firstCheckpointedAssistantTurnCountBeforeUser !== null) return
  const turnCount = checkpointTurnCountForMessage(message.id)
  if (turnCount !== null) state.firstCheckpointedAssistantTurnCountBeforeUser = turnCount
}

export function summarizeTimelineRows({
  messages,
  activities,
  planCount,
  turnId,
  checkpointTurnCountForMessage,
}: {
  readonly messages: readonly ChatTimelineMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly planCount: number
  readonly turnId: TurnId | null
  readonly checkpointTurnCountForMessage: (id: MessageId) => number | null
}): SegmentSummary {
  const workLog = cachedWorkLogEntries(activities)
  const agents = cachedAgentGroups(activities)

  const state: MutableSegmentSummaryState = {
    resetsDurationBoundary: false,
    durationExitBoundary: null,
    lastUserModelSelection: null,
    firstUnboundUserModelSelection: null,
    hasUserMessage: false,
    hasUntaggedUserMessage: false,
    lastUserMessage: null,
    firstTaggedUserTimestamp: null,
    hasAssistantMessage: false,
    firstCheckpointedAssistantTurnCountBeforeUser: null,
    assistantIdsBeforeUser: [],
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
  const boundary = computeUserBoundarySummary(messages, planCount, workLog)
  const hasTurnWork = workLog.length > 0 || agents.length > 0

  return {
    resetsDurationBoundary: state.resetsDurationBoundary,
    durationExitBoundary: state.durationExitBoundary,
    trailingUserTimestamp: boundary.trailingUserTimestamp,
    clearsUserBoundary: boundary.clearsUserBoundary,
    lastUserModelSelection: state.lastUserModelSelection,
    firstUnboundUserModelSelection: state.firstUnboundUserModelSelection,
    hasUnboundRerouteActivity,
    hasUserMessage: state.hasUserMessage,
    hasUntaggedUserMessage: state.hasUntaggedUserMessage,
    lastUserMessage: state.lastUserMessage,
    firstTaggedUserTimestamp: state.firstTaggedUserTimestamp,
    hasAssistantMessage: state.hasAssistantMessage,
    firstCheckpointedAssistantTurnCountBeforeUser:
      state.firstCheckpointedAssistantTurnCountBeforeUser,
    assistantIdsBeforeUser: state.assistantIdsBeforeUser,
    hasUnkeyedAssistantBeforeUser: state.hasUnkeyedAssistantBeforeUser,
    hasTurnWork,
    hasStreamingAssistant: state.hasStreamingAssistant,
  }
}

function computeSegmentSummary(segment: ChatTimelineSegment): SegmentSummary {
  const localTargetAssistantId = localCheckpointAssistantMessageId(segment)
  const localCheckpointTurnCount =
    segment.kind === 'turn' ? (segment.turnDiffSummary?.checkpointTurnCount ?? null) : null
  return summarizeTimelineRows({
    messages: segment.messages,
    activities: segment.activities,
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

function computeUserBoundarySummary(
  messages: readonly ChatTimelineMessage[],
  planCount: number,
  workLog: readonly ChatWorkLogEntry[],
): { readonly trailingUserTimestamp: string | null; readonly clearsUserBoundary: boolean } {
  type BoundaryEvent = {
    readonly timestamp: string
    readonly order: number
    readonly isUser: boolean
  }
  const events: BoundaryEvent[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role === 'user') {
      events.push({ timestamp: message.createdAt, order: index, isUser: true })
    } else if (message.role === 'assistant' && message.turnId !== null) {
      events.push({ timestamp: message.createdAt, order: index, isUser: false })
    }
  }
  const activityOffset = messages.length + planCount
  for (let index = 0; index < workLog.length; index += 1) {
    const entry = workLog[index]!
    if (entry.plan || entry.turnId === null) continue
    events.push({ timestamp: entry.createdAt, order: activityOffset + index, isUser: false })
  }
  if (events.length === 0) return { trailingUserTimestamp: null, clearsUserBoundary: false }

  events.sort(
    (left, right) => left.timestamp.localeCompare(right.timestamp) || left.order - right.order,
  )
  let pendingUser: string | null = null
  let cleared = false
  for (const event of events) {
    if (event.isUser) {
      pendingUser = event.timestamp
      cleared = false
      continue
    }
    pendingUser = null
    cleared = true
  }
  return { trailingUserTimestamp: pendingUser, clearsUserBoundary: cleared }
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
  return sameItems(left.optimisticMessages, right.optimisticMessages)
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
