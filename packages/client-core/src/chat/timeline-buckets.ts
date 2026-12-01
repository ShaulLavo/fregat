import type {
  EventId,
  MessageId,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationProposedPlan,
  OrchestrationSessionActivity,
  OrchestrationTimelineRow,
  OrchestrationTimelineRowDeletion,
  ProposedPlanId,
  SessionId,
  TurnId,
} from '@workspace/contracts'
import { sameItems } from '@workspace/utils/collections'
import { chatAgentActivity } from './agent-activity'
import type { ChatTurnDiffSummary } from './types'

export type TurnBucketKey = `turn:${TurnId}`
export type UnboundSegmentKey = `unbound:${string}`
export type TimelineSegmentKey = TurnBucketKey | UnboundSegmentKey

export type ChatTurnTimelineBucket = {
  readonly kind: 'turn'
  readonly key: TurnBucketKey
  readonly turnId: TurnId
  readonly revision: number
  readonly messages: readonly OrchestrationMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly turn: OrchestrationLatestTurn | null
  readonly turnDiffSummary: ChatTurnDiffSummary | null
  readonly firstRowTime: string | null
  readonly lastRowTime: string | null
  readonly firstActivityTime: string | null
  readonly lastActivityTime: string | null
  readonly activitiesRevision: number
  readonly firstKindRank: number
  readonly firstRowId: string
  readonly rowCount: number
}

export type ChatUnboundTimelineSegment = {
  readonly kind: 'unbound'
  readonly key: UnboundSegmentKey
  readonly revision: number
  readonly messages: readonly OrchestrationMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly firstRowTime: string
  readonly lastRowTime: string
  readonly firstActivityTime: string | null
  readonly lastActivityTime: string | null
  readonly activitiesRevision: number
  readonly firstKindRank: number
  readonly firstRowId: string
  readonly rowCount: number
}

export type ChatTimelineSegment = ChatTurnTimelineBucket | ChatUnboundTimelineSegment

export type AgentOwnerAnchor = {
  readonly turnId: TurnId
  readonly activityId: EventId
  readonly createdAt: string
}

export type ChatSessionTimelineBuckets = {
  readonly sessionId: SessionId
  readonly historyGeneration: number
  readonly revision: number
  readonly turnBuckets: Readonly<Record<TurnId, ChatTurnTimelineBucket>>
  readonly unboundSegments: Readonly<Record<string, ChatUnboundTimelineSegment>>
  readonly segmentKeys: readonly TimelineSegmentKey[]
  readonly segmentsDisjoint: boolean
  readonly rowBucketByKey: Readonly<Record<string, TimelineSegmentKey>>
  readonly agentOwnerTurnByThreadId: Readonly<Record<string, TurnId>>
  readonly agentOwnerAnchorByThreadId: Readonly<Record<string, AgentOwnerAnchor>>
  readonly agentAnchorThreadByActivityId: Readonly<Record<EventId, string>>
  readonly checkpointTurnByAssistantMessageId: Readonly<Record<MessageId, TurnId>>
  readonly foreignCheckpointByMessageId: Readonly<Record<MessageId, TurnId>>
}

export type TimelineBucketMutation =
  | { readonly kind: 'upsert-message'; readonly message: OrchestrationMessage }
  | { readonly kind: 'upsert-activity'; readonly activity: OrchestrationSessionActivity }
  | { readonly kind: 'upsert-proposed-plan'; readonly proposedPlan: OrchestrationProposedPlan }
  | { readonly kind: 'upsert-checkpoint'; readonly summary: ChatTurnDiffSummary }
  | { readonly kind: 'upsert-turn'; readonly turn: OrchestrationLatestTurn }
  | {
      readonly kind: 'delete'
      readonly rowKind: OrchestrationTimelineRow['kind']
      readonly rowId: string
    }

const KIND_RANK_MESSAGE = 0
const KIND_RANK_PLAN = 1
const KIND_RANK_ACTIVITY = 2
const KIND_RANK_NONE = 99

type UnboundEntry =
  | {
      readonly kind: 'message'
      readonly id: MessageId
      readonly createdAt: string
      readonly kindRank: number
      readonly row: OrchestrationMessage
    }
  | {
      readonly kind: 'proposed-plan'
      readonly id: ProposedPlanId
      readonly createdAt: string
      readonly kindRank: number
      readonly row: OrchestrationProposedPlan
    }
  | {
      readonly kind: 'activity'
      readonly id: EventId
      readonly createdAt: string
      readonly kindRank: number
      readonly row: OrchestrationSessionActivity
    }

type MutableTurnBucket = {
  turnId: TurnId
  revision: number
  messages: OrchestrationMessage[]
  activities: OrchestrationSessionActivity[]
  proposedPlans: OrchestrationProposedPlan[]
  turn: OrchestrationLatestTurn | null
  turnDiffSummary: ChatTurnDiffSummary | null
  dirty: boolean
}

type MutableSessionState = {
  readonly sessionId: SessionId
  readonly previous: ChatSessionTimelineBuckets
  readonly turnBuckets: Map<TurnId, MutableTurnBucket>
  readonly unboundMessages: Map<MessageId, OrchestrationMessage>
  readonly unboundActivities: Map<EventId, OrchestrationSessionActivity>
  readonly unboundPlans: Map<ProposedPlanId, OrchestrationProposedPlan>
  readonly rowBucketByKey: Record<string, TimelineSegmentKey>
  readonly agentOwnerTurnByThreadId: Record<string, TurnId>
  readonly agentOwnerAnchorByThreadId: Record<string, AgentOwnerAnchor>
  readonly agentAnchorThreadByActivityId: Record<EventId, string>
  readonly changedAgentOwners: Map<string, Set<TurnId | null>>
  readonly rescanAgentThreads: Set<string>
  readonly checkpointTurnByAssistantMessageId: Record<MessageId, TurnId>
  readonly dirtyTurnIds: Set<TurnId>
  unboundDirty: boolean
  checkpointsChanged: boolean
}

export function turnBucketKey(turnId: TurnId): TurnBucketKey {
  return `turn:${turnId}`
}

export function timelineBucketRowKey(
  kind: OrchestrationTimelineRow['kind'],
  rowId: string,
): string {
  return `${kind}:${rowId}`
}

export function segmentForKey(
  buckets: ChatSessionTimelineBuckets,
  key: TimelineSegmentKey,
): ChatTimelineSegment | undefined {
  if (key.startsWith('turn:')) {
    return buckets.turnBuckets[key.slice(5) as TurnId]
  }
  return buckets.unboundSegments[key]
}

export function createEmptySessionTimelineBuckets(
  sessionId: SessionId,
  historyGeneration = 0,
): ChatSessionTimelineBuckets {
  return {
    sessionId,
    historyGeneration,
    revision: 0,
    turnBuckets: {},
    unboundSegments: {},
    segmentKeys: [],
    segmentsDisjoint: true,
    rowBucketByKey: {},
    agentOwnerTurnByThreadId: createNullRecord(),
    agentOwnerAnchorByThreadId: createNullRecord(),
    agentAnchorThreadByActivityId: createNullRecord(),
    checkpointTurnByAssistantMessageId: {},
    foreignCheckpointByMessageId: {},
  }
}

export function buildChatSessionTimelineBuckets({
  sessionId,
  historyGeneration = 0,
  messages,
  activities,
  proposedPlans,
  turns = {},
  turnDiffSummaries = [],
}: {
  readonly sessionId: SessionId
  readonly historyGeneration?: number
  readonly messages: readonly OrchestrationMessage[]
  readonly activities: readonly OrchestrationSessionActivity[]
  readonly proposedPlans: readonly OrchestrationProposedPlan[]
  readonly turns?: Readonly<Record<string, OrchestrationLatestTurn>>
  readonly turnDiffSummaries?: readonly ChatTurnDiffSummary[]
}): ChatSessionTimelineBuckets {
  const empty = createEmptySessionTimelineBuckets(sessionId, historyGeneration)
  const mutations: TimelineBucketMutation[] = []
  for (const turn of Object.values(turns)) {
    mutations.push({ kind: 'upsert-turn', turn })
  }
  for (const summary of turnDiffSummaries) {
    mutations.push({ kind: 'upsert-checkpoint', summary })
  }
  for (const message of messages) {
    mutations.push({ kind: 'upsert-message', message })
  }
  for (const proposedPlan of proposedPlans) {
    mutations.push({ kind: 'upsert-proposed-plan', proposedPlan })
  }
  for (const activity of activities) {
    mutations.push({ kind: 'upsert-activity', activity })
  }
  return applyTimelineBucketMutations(empty, mutations, historyGeneration)
}

export function applyTimelineBucketMutations(
  previous: ChatSessionTimelineBuckets,
  mutations: readonly TimelineBucketMutation[],
  historyGeneration = previous.historyGeneration,
): ChatSessionTimelineBuckets {
  if (mutations.length === 0 && historyGeneration === previous.historyGeneration) return previous

  const fast = tryApplyInPlaceMessageMutations(previous, mutations, historyGeneration)
  if (fast) return fast

  const draft = beginMutableState(previous)
  for (const mutation of mutations) {
    applyMutationToDraft(draft, mutation)
  }
  if (draft.rescanAgentThreads.size > 0) {
    rescanAgentOwnerAnchors(draft)
  }
  if (draft.changedAgentOwners.size > 0) {
    reconcileAgentActivities(draft)
  }
  return finalizeMutableState(draft, historyGeneration)
}

export function timelineBucketDeletionsFromRows(
  deletions: readonly OrchestrationTimelineRowDeletion[],
): TimelineBucketMutation[] {
  return deletions.map((deletion) => ({
    kind: 'delete',
    rowKind: deletion.kind,
    rowId: deletion.rowId,
  }))
}

/**
 * Streaming token appends update one existing message in place without changing its
 * turn assignment or timestamp. Bypassing full draft cloning keeps append work O(bucket).
 */
function tryApplyInPlaceMessageMutations(
  previous: ChatSessionTimelineBuckets,
  mutations: readonly TimelineBucketMutation[],
  historyGeneration: number,
): ChatSessionTimelineBuckets | null {
  if (mutations.length === 0) return null

  let nextTurnBuckets = previous.turnBuckets
  let nextUnboundSegments = previous.unboundSegments
  let nextRevision = previous.revision

  for (const mutation of mutations) {
    if (mutation.kind !== 'upsert-message') return null
    const message = mutation.message
    const rowKey = timelineBucketRowKey('message', message.id)
    const bucketKey = previous.rowBucketByKey[rowKey]
    if (!bucketKey) return null

    if (bucketKey.startsWith('turn:')) {
      const turnId = bucketKey.slice(5) as TurnId
      if (message.turnId !== turnId) return null
      const current = nextTurnBuckets[turnId]
      if (!current) return null
      const updated = replaceMessageInPlace(current.messages, message)
      if (!updated) return null
      nextRevision += 1
      const nextBucket: ChatTurnTimelineBucket = {
        ...current,
        revision: current.revision + 1,
        messages: updated,
      }
      nextTurnBuckets =
        nextTurnBuckets === previous.turnBuckets
          ? { ...previous.turnBuckets, [turnId]: nextBucket }
          : { ...nextTurnBuckets, [turnId]: nextBucket }
      continue
    }

    if (message.turnId !== null) return null
    const current = nextUnboundSegments[bucketKey]
    if (!current) return null
    const updated = replaceMessageInPlace(current.messages, message)
    if (!updated) return null
    nextRevision += 1
    const nextSegment: ChatUnboundTimelineSegment = {
      ...current,
      revision: current.revision + 1,
      messages: updated,
    }
    nextUnboundSegments =
      nextUnboundSegments === previous.unboundSegments
        ? { ...previous.unboundSegments, [bucketKey]: nextSegment }
        : { ...nextUnboundSegments, [bucketKey]: nextSegment }
  }

  return {
    ...previous,
    historyGeneration,
    revision: nextRevision,
    turnBuckets: nextTurnBuckets,
    unboundSegments: nextUnboundSegments,
  }
}

function replaceMessageInPlace(
  messages: readonly OrchestrationMessage[],
  next: OrchestrationMessage,
): OrchestrationMessage[] | null {
  const index = messages.findIndex((item) => item.id === next.id)
  if (index < 0) return null
  const existing = messages[index]
  if (!existing || existing.createdAt !== next.createdAt || existing.role !== next.role) return null
  const copy = messages.slice()
  copy[index] = next
  return copy
}

function beginMutableState(previous: ChatSessionTimelineBuckets): MutableSessionState {
  const unboundMessages = new Map<MessageId, OrchestrationMessage>()
  const unboundActivities = new Map<EventId, OrchestrationSessionActivity>()
  const unboundPlans = new Map<ProposedPlanId, OrchestrationProposedPlan>()

  for (const segment of Object.values(previous.unboundSegments)) {
    for (const message of segment.messages) unboundMessages.set(message.id, message)
    for (const activity of segment.activities) unboundActivities.set(activity.id, activity)
    for (const plan of segment.proposedPlans) unboundPlans.set(plan.id, plan)
  }

  return {
    sessionId: previous.sessionId,
    previous,
    turnBuckets: new Map(),
    unboundMessages,
    unboundActivities,
    unboundPlans,
    rowBucketByKey: { ...previous.rowBucketByKey },
    agentOwnerTurnByThreadId: createNullRecord(previous.agentOwnerTurnByThreadId),
    agentOwnerAnchorByThreadId: createNullRecord(previous.agentOwnerAnchorByThreadId),
    agentAnchorThreadByActivityId: createNullRecord(previous.agentAnchorThreadByActivityId),
    changedAgentOwners: new Map(),
    rescanAgentThreads: new Set(),
    checkpointTurnByAssistantMessageId: { ...previous.checkpointTurnByAssistantMessageId },
    dirtyTurnIds: new Set(),
    unboundDirty: false,
    checkpointsChanged: false,
  }
}

function ensureMutableTurnBucket(draft: MutableSessionState, turnId: TurnId): MutableTurnBucket {
  const existing = draft.turnBuckets.get(turnId)
  if (existing) return existing
  const prev = draft.previous.turnBuckets[turnId]
  const created: MutableTurnBucket = prev
    ? {
        turnId,
        revision: prev.revision,
        messages: prev.messages.slice(),
        activities: prev.activities.slice(),
        proposedPlans: prev.proposedPlans.slice(),
        turn: prev.turn,
        turnDiffSummary: prev.turnDiffSummary,
        dirty: false,
      }
    : {
        turnId,
        revision: draft.previous.revision,
        messages: [],
        activities: [],
        proposedPlans: [],
        turn: null,
        turnDiffSummary: null,
        dirty: false,
      }
  draft.turnBuckets.set(turnId, created)
  return created
}

function markTurnDirty(draft: MutableSessionState, turnId: TurnId): MutableTurnBucket {
  const bucket = ensureMutableTurnBucket(draft, turnId)
  bucket.dirty = true
  draft.dirtyTurnIds.add(turnId)
  return bucket
}

function applyMutationToDraft(draft: MutableSessionState, mutation: TimelineBucketMutation) {
  switch (mutation.kind) {
    case 'upsert-message':
      upsertMessage(draft, mutation.message)
      return
    case 'upsert-activity':
      upsertActivity(draft, mutation.activity)
      return
    case 'upsert-proposed-plan':
      upsertProposedPlan(draft, mutation.proposedPlan)
      return
    case 'upsert-checkpoint':
      upsertCheckpoint(draft, mutation.summary)
      return
    case 'upsert-turn':
      upsertTurn(draft, mutation.turn)
      return
    case 'delete':
      deleteRow(draft, mutation.rowKind, mutation.rowId)
  }
}

function upsertMessage(draft: MutableSessionState, message: OrchestrationMessage) {
  const rowKey = timelineBucketRowKey('message', message.id)
  const oldBucketKey = draft.rowBucketByKey[rowKey]
  const targetTurnId = message.turnId

  if (oldBucketKey && !bucketMatchesTurn(oldBucketKey, targetTurnId)) {
    removeMessageFromOldBucket(draft, oldBucketKey, message.id)
  }

  if (targetTurnId !== null) {
    if (draft.unboundMessages.delete(message.id)) draft.unboundDirty = true
    const bucket = markTurnDirty(draft, targetTurnId)
    upsertOrderedRow(bucket.messages, message)
    draft.rowBucketByKey[rowKey] = turnBucketKey(targetTurnId)
    if (draft.checkpointTurnByAssistantMessageId[message.id] !== undefined) {
      draft.checkpointsChanged = true
    }
    return
  }

  delete draft.rowBucketByKey[rowKey]
  draft.unboundMessages.set(message.id, message)
  draft.unboundDirty = true
  if (draft.checkpointTurnByAssistantMessageId[message.id] !== undefined) {
    draft.checkpointsChanged = true
  }
}

function recordChangedAgentOwner(
  draft: MutableSessionState,
  threadId: string,
  previousTurnId: TurnId | null,
) {
  let sources = draft.changedAgentOwners.get(threadId)
  if (!sources) {
    sources = new Set()
    draft.changedAgentOwners.set(threadId, sources)
  }
  sources.add(previousTurnId)
}

function setAgentOwnerAnchor(
  draft: MutableSessionState,
  threadId: string,
  anchor: AgentOwnerAnchor,
) {
  const previous = draft.agentOwnerAnchorByThreadId[threadId]
  if (previous && draft.agentAnchorThreadByActivityId[previous.activityId] === threadId) {
    delete draft.agentAnchorThreadByActivityId[previous.activityId]
  }
  draft.agentOwnerAnchorByThreadId[threadId] = anchor
  draft.agentOwnerTurnByThreadId[threadId] = anchor.turnId
  draft.agentAnchorThreadByActivityId[anchor.activityId] = threadId
}

function clearAgentOwnerAnchor(draft: MutableSessionState, threadId: string) {
  const previous = draft.agentOwnerAnchorByThreadId[threadId]
  if (previous && draft.agentAnchorThreadByActivityId[previous.activityId] === threadId) {
    delete draft.agentAnchorThreadByActivityId[previous.activityId]
  }
  delete draft.agentOwnerAnchorByThreadId[threadId]
  delete draft.agentOwnerTurnByThreadId[threadId]
}

function updateTaggedAgentOwner(
  draft: MutableSessionState,
  threadId: string,
  activity: OrchestrationSessionActivity,
) {
  const turnId = activity.turnId
  const existing = draft.agentOwnerAnchorByThreadId[threadId]
  if (turnId === null) {
    if (existing?.activityId === activity.id) {
      draft.rescanAgentThreads.add(threadId)
    }
    return
  }

  const candidate: AgentOwnerAnchor = {
    turnId,
    activityId: activity.id,
    createdAt: activity.createdAt,
  }
  if (!existing) {
    recordChangedAgentOwner(draft, threadId, null)
    setAgentOwnerAnchor(draft, threadId, candidate)
    return
  }
  if (existing.activityId === activity.id) {
    const movedLater =
      compareCreatedThenId(
        { createdAt: candidate.createdAt, id: candidate.activityId },
        { createdAt: existing.createdAt, id: existing.activityId },
      ) > 0
    if (movedLater) {
      draft.rescanAgentThreads.add(threadId)
      return
    }
    if (existing.turnId !== turnId) {
      recordChangedAgentOwner(draft, threadId, existing.turnId)
    }
    setAgentOwnerAnchor(draft, threadId, candidate)
    return
  }
  const earlier =
    compareCreatedThenId(
      { createdAt: candidate.createdAt, id: candidate.activityId },
      { createdAt: existing.createdAt, id: existing.activityId },
    ) < 0
  if (!earlier) return
  if (existing.turnId !== turnId) {
    recordChangedAgentOwner(draft, threadId, existing.turnId)
  }
  setAgentOwnerAnchor(draft, threadId, candidate)
}

function upsertActivity(draft: MutableSessionState, activity: OrchestrationSessionActivity) {
  const rowKey = timelineBucketRowKey('activity', activity.id)
  const oldBucketKey = draft.rowBucketByKey[rowKey]
  const agentPayload = chatAgentActivity(activity.payload)

  markAgentAnchorRescanIfReplaced(draft, activity.id, agentPayload?.agent.threadId ?? null)
  if (agentPayload) {
    updateTaggedAgentOwner(draft, agentPayload.agent.threadId, activity)
  }

  const targetTurnId = effectiveActivityTurnId(activity, draft.agentOwnerTurnByThreadId)
  if (oldBucketKey && !bucketMatchesTurn(oldBucketKey, targetTurnId)) {
    removeActivityFromOldBucket(draft, oldBucketKey, activity.id)
  }

  if (targetTurnId !== null) {
    if (draft.unboundActivities.delete(activity.id)) draft.unboundDirty = true
    const bucket = markTurnDirty(draft, targetTurnId)
    upsertOrderedRow(bucket.activities, activity)
    draft.rowBucketByKey[rowKey] = turnBucketKey(targetTurnId)
    return
  }

  delete draft.rowBucketByKey[rowKey]
  draft.unboundActivities.set(activity.id, activity)
  draft.unboundDirty = true
}

function upsertProposedPlan(draft: MutableSessionState, proposedPlan: OrchestrationProposedPlan) {
  const rowKey = timelineBucketRowKey('proposed-plan', proposedPlan.id)
  const oldBucketKey = draft.rowBucketByKey[rowKey]
  const targetTurnId = proposedPlan.turnId

  if (oldBucketKey && !bucketMatchesTurn(oldBucketKey, targetTurnId)) {
    removePlanFromOldBucket(draft, oldBucketKey, proposedPlan.id)
  }

  if (targetTurnId !== null) {
    if (draft.unboundPlans.delete(proposedPlan.id)) draft.unboundDirty = true
    const bucket = markTurnDirty(draft, targetTurnId)
    upsertOrderedRow(bucket.proposedPlans, proposedPlan)
    draft.rowBucketByKey[rowKey] = turnBucketKey(targetTurnId)
    return
  }

  delete draft.rowBucketByKey[rowKey]
  draft.unboundPlans.set(proposedPlan.id, proposedPlan)
  draft.unboundDirty = true
}

function upsertCheckpoint(draft: MutableSessionState, summary: ChatTurnDiffSummary) {
  const bucket = markTurnDirty(draft, summary.turnId)
  const prevTarget = bucket.turnDiffSummary?.assistantMessageId ?? null
  if (
    prevTarget &&
    prevTarget !== summary.assistantMessageId &&
    draft.checkpointTurnByAssistantMessageId[prevTarget] === summary.turnId
  ) {
    delete draft.checkpointTurnByAssistantMessageId[prevTarget]
    draft.checkpointsChanged = true
  }
  bucket.turnDiffSummary = summary
  if (summary.assistantMessageId) {
    draft.checkpointTurnByAssistantMessageId[summary.assistantMessageId] = summary.turnId
    draft.checkpointsChanged = true
  }
}

function upsertTurn(draft: MutableSessionState, turn: OrchestrationLatestTurn) {
  const bucket = markTurnDirty(draft, turn.turnId)
  bucket.turn = turn
}

function deleteRow(
  draft: MutableSessionState,
  rowKind: OrchestrationTimelineRow['kind'],
  rowId: string,
) {
  if (rowKind === 'turn') {
    const turnId = rowId as TurnId
    if (!draft.previous.turnBuckets[turnId] && !draft.turnBuckets.has(turnId)) return
    const bucket = markTurnDirty(draft, turnId)
    bucket.turn = null
    return
  }

  if (rowKind === 'checkpoint') {
    const turnId = rowId as TurnId
    if (!draft.previous.turnBuckets[turnId] && !draft.turnBuckets.has(turnId)) return
    const bucket = markTurnDirty(draft, turnId)
    const prevTarget = bucket.turnDiffSummary?.assistantMessageId ?? null
    if (prevTarget && draft.checkpointTurnByAssistantMessageId[prevTarget] === turnId) {
      delete draft.checkpointTurnByAssistantMessageId[prevTarget]
      draft.checkpointsChanged = true
    }
    bucket.turnDiffSummary = null
    return
  }

  const rowKey = timelineBucketRowKey(rowKind, rowId)
  const oldBucketKey = draft.rowBucketByKey[rowKey]
  delete draft.rowBucketByKey[rowKey]

  if (rowKind === 'message') {
    const messageId = rowId as MessageId
    if (draft.unboundMessages.delete(messageId)) draft.unboundDirty = true
    if (oldBucketKey) removeMessageFromOldBucket(draft, oldBucketKey, messageId)
    if (draft.checkpointTurnByAssistantMessageId[messageId] !== undefined) {
      draft.checkpointsChanged = true
    }
    return
  }
  if (rowKind === 'activity') {
    const activityId = rowId as EventId
    markAgentAnchorRescanIfReplaced(draft, activityId, null)
    if (draft.unboundActivities.delete(activityId)) draft.unboundDirty = true
    if (oldBucketKey) removeActivityFromOldBucket(draft, oldBucketKey, activityId)
    return
  }
  const planId = rowId as ProposedPlanId
  if (draft.unboundPlans.delete(planId)) draft.unboundDirty = true
  if (oldBucketKey) removePlanFromOldBucket(draft, oldBucketKey, planId)
}

function markAgentAnchorRescanIfReplaced(
  draft: MutableSessionState,
  activityId: EventId,
  nextThreadId: string | null,
) {
  const priorThreadId = draft.agentAnchorThreadByActivityId[activityId]
  if (priorThreadId !== undefined && priorThreadId !== nextThreadId) {
    draft.rescanAgentThreads.add(priorThreadId)
  }
}

function removeMessageFromOldBucket(
  draft: MutableSessionState,
  oldBucketKey: TimelineSegmentKey,
  id: MessageId,
) {
  if (oldBucketKey.startsWith('turn:')) {
    const bucket = markTurnDirty(draft, oldBucketKey.slice(5) as TurnId)
    removeById(bucket.messages, id)
    return
  }
  if (draft.unboundMessages.delete(id)) {
    draft.unboundDirty = true
  }
}

function removeActivityFromOldBucket(
  draft: MutableSessionState,
  oldBucketKey: TimelineSegmentKey,
  id: EventId,
) {
  if (oldBucketKey.startsWith('turn:')) {
    const bucket = markTurnDirty(draft, oldBucketKey.slice(5) as TurnId)
    removeById(bucket.activities, id)
    return
  }
  if (draft.unboundActivities.delete(id)) {
    draft.unboundDirty = true
  }
}

function removePlanFromOldBucket(
  draft: MutableSessionState,
  oldBucketKey: TimelineSegmentKey,
  id: ProposedPlanId,
) {
  if (oldBucketKey.startsWith('turn:')) {
    const bucket = markTurnDirty(draft, oldBucketKey.slice(5) as TurnId)
    removeById(bucket.proposedPlans, id)
    return
  }
  if (draft.unboundPlans.delete(id)) {
    draft.unboundDirty = true
  }
}

function rescanAgentOwnerAnchors(draft: MutableSessionState) {
  const bestByThreadId = new Map<string, AgentOwnerAnchor>()
  const visitedTurnIds = new Set<TurnId>()

  for (const [turnId, bucket] of draft.turnBuckets) {
    visitedTurnIds.add(turnId)
    scanActivitiesForAgentOwners(bucket.activities, draft.rescanAgentThreads, bestByThreadId)
  }
  for (const [turnId, bucket] of Object.entries(draft.previous.turnBuckets) as [
    TurnId,
    ChatTurnTimelineBucket,
  ][]) {
    if (visitedTurnIds.has(turnId)) continue
    scanActivitiesForAgentOwners(bucket.activities, draft.rescanAgentThreads, bestByThreadId)
  }

  for (const threadId of draft.rescanAgentThreads) {
    const previousTurnId = draft.agentOwnerTurnByThreadId[threadId] ?? null
    const best = bestByThreadId.get(threadId)
    if (!best) {
      if (previousTurnId !== null) recordChangedAgentOwner(draft, threadId, previousTurnId)
      clearAgentOwnerAnchor(draft, threadId)
      continue
    }
    if (previousTurnId !== best.turnId) recordChangedAgentOwner(draft, threadId, previousTurnId)
    setAgentOwnerAnchor(draft, threadId, best)
  }
}

function scanActivitiesForAgentOwners(
  activities: readonly OrchestrationSessionActivity[],
  targetThreads: ReadonlySet<string>,
  bestByThreadId: Map<string, AgentOwnerAnchor>,
) {
  for (const activity of activities) {
    if (activity.turnId === null) continue
    const payload = chatAgentActivity(activity.payload)
    if (!payload || !targetThreads.has(payload.agent.threadId)) continue
    const threadId = payload.agent.threadId
    const existing = bestByThreadId.get(threadId)
    const candidate: AgentOwnerAnchor = {
      turnId: activity.turnId,
      activityId: activity.id,
      createdAt: activity.createdAt,
    }
    const earlier =
      !existing ||
      compareCreatedThenId(
        { createdAt: candidate.createdAt, id: candidate.activityId },
        { createdAt: existing.createdAt, id: existing.activityId },
      ) < 0
    if (earlier) bestByThreadId.set(threadId, candidate)
  }
}

function reconcileAgentActivities(draft: MutableSessionState) {
  for (const [threadId, oldOwners] of draft.changedAgentOwners) {
    const newOwner = draft.agentOwnerTurnByThreadId[threadId] ?? null
    reconcileAgentThreadSources(draft, threadId, oldOwners, newOwner)
  }
}

function reconcileAgentThreadSources(
  draft: MutableSessionState,
  threadId: string,
  oldOwners: ReadonlySet<TurnId | null>,
  newOwner: TurnId | null,
) {
  for (const oldOwner of oldOwners) {
    if (oldOwner === newOwner) continue
    if (oldOwner === null) {
      moveUnboundAgentActivitiesToTurn(draft, threadId, newOwner!)
      continue
    }
    moveTurnOwnedAgentActivities(draft, threadId, oldOwner, newOwner)
  }
}

function moveUnboundAgentActivitiesToTurn(
  draft: MutableSessionState,
  threadId: string,
  targetTurnId: TurnId,
) {
  for (const [id, activity] of draft.unboundActivities) {
    const payload = chatAgentActivity(activity.payload)
    if (!payload || payload.agent.threadId !== threadId) continue
    draft.unboundActivities.delete(id)
    draft.unboundDirty = true
    const bucket = markTurnDirty(draft, targetTurnId)
    upsertOrderedRow(bucket.activities, activity)
    draft.rowBucketByKey[timelineBucketRowKey('activity', id)] = turnBucketKey(targetTurnId)
  }
}

function moveTurnOwnedAgentActivities(
  draft: MutableSessionState,
  threadId: string,
  oldOwnerTurnId: TurnId,
  newOwnerTurnId: TurnId | null,
) {
  const source = draft.turnBuckets.get(oldOwnerTurnId) ?? draft.previous.turnBuckets[oldOwnerTurnId]
  if (!source) return
  const movable = source.activities.filter(
    (activity) =>
      activity.turnId === null && chatAgentActivity(activity.payload)?.agent.threadId === threadId,
  )
  if (movable.length === 0) return

  const oldBucket = markTurnDirty(draft, oldOwnerTurnId)
  for (const activity of movable) {
    removeById(oldBucket.activities, activity.id)
    const rowKey = timelineBucketRowKey('activity', activity.id)
    if (newOwnerTurnId !== null) {
      const nextBucket = markTurnDirty(draft, newOwnerTurnId)
      upsertOrderedRow(nextBucket.activities, activity)
      draft.rowBucketByKey[rowKey] = turnBucketKey(newOwnerTurnId)
      continue
    }
    delete draft.rowBucketByKey[rowKey]
    draft.unboundActivities.set(activity.id, activity)
    draft.unboundDirty = true
  }
}

function finalizeMutableState(
  draft: MutableSessionState,
  historyGeneration: number,
): ChatSessionTimelineBuckets {
  const nextRevision = draft.previous.revision + 1
  const nextTurnBuckets: Record<TurnId, ChatTurnTimelineBucket> = { ...draft.previous.turnBuckets }
  let turnBoundsChanged = false

  for (const turnId of draft.dirtyTurnIds) {
    const mutable = draft.turnBuckets.get(turnId)
    if (!mutable) continue
    const prev = draft.previous.turnBuckets[turnId]
    const empty =
      mutable.messages.length === 0 &&
      mutable.activities.length === 0 &&
      mutable.proposedPlans.length === 0 &&
      mutable.turn === null &&
      mutable.turnDiffSummary === null
    if (empty) {
      delete nextTurnBuckets[turnId]
      if (prev && prev.rowCount > 0) turnBoundsChanged = true
      continue
    }
    const finalized = finalizeTurnBucket(mutable, prev)
    nextTurnBuckets[turnId] = finalized
    if (turnBoundsDiffer(prev, finalized)) {
      turnBoundsChanged = true
    }
  }

  let nextUnboundSegments = draft.previous.unboundSegments
  if (draft.unboundDirty || turnBoundsChanged) {
    nextUnboundSegments = partitionUnboundSegments(draft, nextTurnBuckets, nextRevision)
  }

  const needsSegmentOrder =
    draft.unboundDirty ||
    turnBoundsChanged ||
    nextUnboundSegments !== draft.previous.unboundSegments

  const { segmentKeys, segmentsDisjoint } = needsSegmentOrder
    ? orderTimelineSegments(nextTurnBuckets, nextUnboundSegments)
    : {
        segmentKeys: draft.previous.segmentKeys,
        segmentsDisjoint: draft.previous.segmentsDisjoint,
      }

  const foreignCheckpointByMessageId =
    draft.checkpointsChanged || draft.unboundDirty || turnBoundsChanged
      ? deriveForeignCheckpoints(draft.checkpointTurnByAssistantMessageId, draft.rowBucketByKey)
      : draft.previous.foreignCheckpointByMessageId

  return {
    sessionId: draft.sessionId,
    historyGeneration,
    revision: nextRevision,
    turnBuckets: nextTurnBuckets,
    unboundSegments: nextUnboundSegments,
    segmentKeys,
    segmentsDisjoint,
    rowBucketByKey: draft.rowBucketByKey,
    agentOwnerTurnByThreadId: draft.agentOwnerTurnByThreadId,
    agentOwnerAnchorByThreadId: draft.agentOwnerAnchorByThreadId,
    agentAnchorThreadByActivityId: draft.agentAnchorThreadByActivityId,
    checkpointTurnByAssistantMessageId: draft.checkpointTurnByAssistantMessageId,
    foreignCheckpointByMessageId,
  }
}

function finalizeTurnBucket(
  mutable: MutableTurnBucket,
  previous: ChatTurnTimelineBucket | undefined,
): ChatTurnTimelineBucket {
  const bounds = computeBucketBounds(mutable.messages, mutable.activities, mutable.proposedPlans)
  const activitiesChanged = !previous || !sameItems(previous.activities, mutable.activities)
  const activitiesRevision = activitiesChanged
    ? allocateActivitiesRevision()
    : previous.activitiesRevision
  return {
    kind: 'turn',
    key: turnBucketKey(mutable.turnId),
    turnId: mutable.turnId,
    revision: (previous?.revision ?? mutable.revision) + 1,
    messages: mutable.messages,
    activities: mutable.activities,
    proposedPlans: mutable.proposedPlans,
    turn: mutable.turn,
    turnDiffSummary: mutable.turnDiffSummary,
    firstRowTime: bounds.firstRowTime,
    lastRowTime: bounds.lastRowTime,
    firstActivityTime: mutable.activities[0]?.createdAt ?? null,
    lastActivityTime: mutable.activities.at(-1)?.createdAt ?? null,
    activitiesRevision,
    firstKindRank: bounds.firstKindRank,
    firstRowId: bounds.firstRowId,
    rowCount: mutable.messages.length + mutable.activities.length + mutable.proposedPlans.length,
  }
}

function turnBoundsDiffer(
  previous: ChatTurnTimelineBucket | undefined,
  next: ChatTurnTimelineBucket,
): boolean {
  if (!previous) return next.rowCount > 0
  if (previous.rowCount > 0 !== next.rowCount > 0) return true
  if (previous.firstRowTime !== next.firstRowTime) return true
  if (previous.lastRowTime !== next.lastRowTime) return true
  if (previous.firstKindRank !== next.firstKindRank) return true
  return previous.firstRowId !== next.firstRowId
}

function partitionUnboundSegments(
  draft: MutableSessionState,
  turnBuckets: Readonly<Record<TurnId, ChatTurnTimelineBucket>>,
  fallbackRevision: number,
): Record<string, ChatUnboundTimelineSegment> {
  const entries = collectOrderedUnboundEntries(draft)
  if (entries.length === 0) return {}

  const turnStarts = collectSortedTurnStarts(turnBuckets)
  const groups = groupUnboundEntries(entries, turnStarts)
  const segments: Record<string, ChatUnboundTimelineSegment> = {}

  for (const group of groups) {
    const built = buildUnboundSegment(group, draft.previous.unboundSegments, fallbackRevision)
    segments[built.key] = built
    for (const entry of group) {
      draft.rowBucketByKey[timelineBucketRowKey(entry.kind, entry.id)] = built.key
    }
  }

  return segments
}

function collectOrderedUnboundEntries(draft: MutableSessionState): UnboundEntry[] {
  const entries: UnboundEntry[] = []
  for (const message of draft.unboundMessages.values()) {
    entries.push({
      kind: 'message',
      id: message.id,
      createdAt: message.createdAt,
      kindRank: KIND_RANK_MESSAGE,
      row: message,
    })
  }
  for (const plan of draft.unboundPlans.values()) {
    entries.push({
      kind: 'proposed-plan',
      id: plan.id,
      createdAt: plan.createdAt,
      kindRank: KIND_RANK_PLAN,
      row: plan,
    })
  }
  for (const activity of draft.unboundActivities.values()) {
    entries.push({
      kind: 'activity',
      id: activity.id,
      createdAt: activity.createdAt,
      kindRank: KIND_RANK_ACTIVITY,
      row: activity,
    })
  }
  entries.sort(compareUnboundEntries)
  return entries
}

function collectSortedTurnStarts(
  turnBuckets: Readonly<Record<TurnId, ChatTurnTimelineBucket>>,
): string[] {
  const starts: string[] = []
  for (const bucket of Object.values(turnBuckets)) {
    if (bucket.rowCount > 0 && bucket.firstRowTime !== null) {
      starts.push(bucket.firstRowTime)
    }
  }
  starts.sort((left, right) => left.localeCompare(right))
  return starts
}

function advanceTurnStarts(
  turnStarts: readonly string[],
  startIndex: number,
  prevTime: string | null,
  entryTime: string,
): { readonly nextIndex: number; readonly crossedTurn: boolean } {
  let turnIndex = startIndex
  let crossedTurn = false
  while (turnIndex < turnStarts.length && turnStarts[turnIndex]!.localeCompare(entryTime) <= 0) {
    if (prevTime !== null && turnStarts[turnIndex]!.localeCompare(prevTime) > 0) {
      crossedTurn = true
    }
    turnIndex += 1
  }
  return { nextIndex: turnIndex, crossedTurn }
}

function groupUnboundEntries(
  entries: readonly UnboundEntry[],
  turnStarts: readonly string[],
): UnboundEntry[][] {
  const groups: UnboundEntry[][] = []
  let current: UnboundEntry[] = []
  let turnIndex = 0
  let prevTime: string | null = null

  for (const entry of entries) {
    const advanced = advanceTurnStarts(turnStarts, turnIndex, prevTime, entry.createdAt)
    turnIndex = advanced.nextIndex
    const startsOnUser = entry.kind === 'message' && entry.row.role === 'user'
    if (current.length > 0 && (advanced.crossedTurn || startsOnUser)) {
      groups.push(current)
      current = []
    }
    current.push(entry)
    prevTime = entry.createdAt
  }
  if (current.length > 0) groups.push(current)
  return groups
}

function buildUnboundSegment(
  group: readonly UnboundEntry[],
  previousSegments: Readonly<Record<string, ChatUnboundTimelineSegment>>,
  fallbackRevision: number,
): ChatUnboundTimelineSegment {
  const anchor = group[0]!
  const key: UnboundSegmentKey = `unbound:${anchor.kind}:${anchor.id}`
  const messages: OrchestrationMessage[] = []
  const activities: OrchestrationSessionActivity[] = []
  const proposedPlans: OrchestrationProposedPlan[] = []

  for (const entry of group) {
    if (entry.kind === 'message') messages.push(entry.row)
    else if (entry.kind === 'activity') activities.push(entry.row)
    else proposedPlans.push(entry.row)
  }

  const previous = previousSegments[key]
  if (
    previous &&
    sameItems(previous.messages, messages) &&
    sameItems(previous.activities, activities) &&
    sameItems(previous.proposedPlans, proposedPlans)
  ) {
    return previous
  }

  const last = group.at(-1)!
  const activitiesChanged = !previous || !sameItems(previous.activities, activities)
  const activitiesRevision = activitiesChanged
    ? allocateActivitiesRevision()
    : previous.activitiesRevision
  return {
    kind: 'unbound',
    key,
    revision: (previous?.revision ?? fallbackRevision) + 1,
    messages,
    activities,
    proposedPlans,
    firstRowTime: anchor.createdAt,
    lastRowTime: last.createdAt,
    firstActivityTime: activities[0]?.createdAt ?? null,
    lastActivityTime: activities.at(-1)?.createdAt ?? null,
    activitiesRevision,
    firstKindRank: anchor.kindRank,
    firstRowId: anchor.id,
    rowCount: group.length,
  }
}

function orderTimelineSegments(
  turnBuckets: Readonly<Record<TurnId, ChatTurnTimelineBucket>>,
  unboundSegments: Readonly<Record<string, ChatUnboundTimelineSegment>>,
): { readonly segmentKeys: TimelineSegmentKey[]; readonly segmentsDisjoint: boolean } {
  const segments: ChatTimelineSegment[] = []
  for (const bucket of Object.values(turnBuckets)) {
    if (bucket.rowCount > 0 && bucket.firstRowTime !== null) segments.push(bucket)
  }
  for (const segment of Object.values(unboundSegments)) {
    if (segment.rowCount > 0) segments.push(segment)
  }
  segments.sort(compareSegments)

  let segmentsDisjoint = true
  let maxLastRowTime: string | null = null
  const segmentKeys: TimelineSegmentKey[] = []

  for (const segment of segments) {
    segmentKeys.push(segment.key)
    const firstTime = segment.firstRowTime!
    const lastTime = segment.lastRowTime!
    if (maxLastRowTime !== null && firstTime.localeCompare(maxLastRowTime) <= 0) {
      segmentsDisjoint = false
    }
    if (maxLastRowTime === null || lastTime.localeCompare(maxLastRowTime) > 0) {
      maxLastRowTime = lastTime
    }
  }

  return { segmentKeys, segmentsDisjoint }
}

function deriveForeignCheckpoints(
  checkpointTurnByAssistantMessageId: Readonly<Record<MessageId, TurnId>>,
  rowBucketByKey: Readonly<Record<string, TimelineSegmentKey>>,
): Record<MessageId, TurnId> {
  const foreign: Record<MessageId, TurnId> = {}
  for (const [messageId, turnId] of Object.entries(checkpointTurnByAssistantMessageId) as [
    MessageId,
    TurnId,
  ][]) {
    const bucketKey = rowBucketByKey[timelineBucketRowKey('message', messageId)]
    if (!bucketKey || bucketKey === turnBucketKey(turnId)) continue
    foreign[messageId] = turnId
  }
  return foreign
}

type BucketBounds = {
  firstRowTime: string | null
  lastRowTime: string | null
  firstKindRank: number
  firstRowId: string
}

function considerFirstBound(
  bounds: BucketBounds,
  row: { readonly createdAt: string; readonly id: string } | undefined,
  rank: number,
) {
  if (!row) return
  if (bounds.firstRowTime === null) {
    bounds.firstRowTime = row.createdAt
    bounds.firstKindRank = rank
    bounds.firstRowId = row.id
    return
  }
  const timeCmp = row.createdAt.localeCompare(bounds.firstRowTime)
  const earlierTie =
    timeCmp === 0 &&
    (rank < bounds.firstKindRank ||
      (rank === bounds.firstKindRank && row.id.localeCompare(bounds.firstRowId) < 0))
  if (timeCmp < 0 || earlierTie) {
    bounds.firstRowTime = row.createdAt
    bounds.firstKindRank = rank
    bounds.firstRowId = row.id
  }
}

function considerLastBound(bounds: BucketBounds, row: { readonly createdAt: string } | undefined) {
  if (!row) return
  if (bounds.lastRowTime === null || row.createdAt.localeCompare(bounds.lastRowTime) > 0) {
    bounds.lastRowTime = row.createdAt
  }
}

function computeBucketBounds(
  messages: readonly OrchestrationMessage[],
  activities: readonly OrchestrationSessionActivity[],
  proposedPlans: readonly OrchestrationProposedPlan[],
): BucketBounds {
  const bounds: BucketBounds = {
    firstRowTime: null,
    lastRowTime: null,
    firstKindRank: KIND_RANK_NONE,
    firstRowId: '',
  }
  considerFirstBound(bounds, messages[0], KIND_RANK_MESSAGE)
  considerFirstBound(bounds, proposedPlans[0], KIND_RANK_PLAN)
  considerFirstBound(bounds, activities[0], KIND_RANK_ACTIVITY)
  considerLastBound(bounds, messages.at(-1))
  considerLastBound(bounds, proposedPlans.at(-1))
  considerLastBound(bounds, activities.at(-1))
  return bounds
}

function effectiveActivityTurnId(
  activity: OrchestrationSessionActivity,
  agentOwnerTurnByThreadId: Readonly<Record<string, TurnId>>,
): TurnId | null {
  if (activity.turnId !== null) return activity.turnId
  const payload = chatAgentActivity(activity.payload)
  if (!payload) return null
  return agentOwnerTurnByThreadId[payload.agent.threadId] ?? null
}

function bucketMatchesTurn(bucketKey: TimelineSegmentKey, turnId: TurnId | null): boolean {
  if (turnId === null) return bucketKey.startsWith('unbound:')
  return bucketKey === turnBucketKey(turnId)
}

function upsertOrderedRow<TRow extends { readonly id: string; readonly createdAt: string }>(
  list: TRow[],
  row: TRow,
) {
  const existingIndex = list.findIndex((item) => item.id === row.id)
  if (existingIndex >= 0) {
    const existing = list[existingIndex]!
    if (existing.createdAt === row.createdAt) {
      list[existingIndex] = row
      return
    }
    list.splice(existingIndex, 1)
  }

  const last = list.at(-1)
  if (!last || compareCreatedThenId(last, row) <= 0) {
    list.push(row)
    return
  }

  let insertAt = list.length
  for (let index = 0; index < list.length; index += 1) {
    if (compareCreatedThenId(list[index]!, row) > 0) {
      insertAt = index
      break
    }
  }
  list.splice(insertAt, 0, row)
}

function removeById<TRow extends { readonly id: string }>(list: TRow[], id: string) {
  const index = list.findIndex((item) => item.id === id)
  if (index >= 0) list.splice(index, 1)
}

export function compareCreatedThenId(
  left: { readonly createdAt: string; readonly id: string },
  right: { readonly createdAt: string; readonly id: string },
) {
  if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt)
  return left.id.localeCompare(right.id)
}

function compareUnboundEntries(left: UnboundEntry, right: UnboundEntry) {
  if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt)
  if (left.kindRank !== right.kindRank) return left.kindRank - right.kindRank
  return left.id.localeCompare(right.id)
}

function compareSegments(left: ChatTimelineSegment, right: ChatTimelineSegment) {
  const leftTime = left.firstRowTime ?? ''
  const rightTime = right.firstRowTime ?? ''
  if (leftTime !== rightTime) return leftTime.localeCompare(rightTime)
  if (left.firstKindRank !== right.firstKindRank) return left.firstKindRank - right.firstKindRank
  return left.firstRowId.localeCompare(right.firstRowId)
}

let nextActivitiesRevision = 0

function allocateActivitiesRevision(): number {
  nextActivitiesRevision += 1
  return nextActivitiesRevision
}

function createNullRecord<K extends string, V>(source?: Readonly<Record<K, V>>): Record<K, V> {
  const record = Object.create(null) as Record<K, V>
  if (source) Object.assign(record, source)
  return record
}
