import {
  isOrchestrationShellScopeFrame,
  TIMELINE_ROW_KIND_RANK,
  type CommandId,
  type EventId,
  type MessageId,
  type OrchestrationCheckpointSummary,
  type OrchestrationMessage,
  type OrchestrationMessageTextAppend,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlan,
  type OrchestrationRewindOutcome,
  type OrchestrationSession,
  type OrchestrationSessionActivity,
  type OrchestrationSessionDelta,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationSessionHead,
  type OrchestrationSessionShell,
  type OrchestrationSessionTimelinePage,
  type OrchestrationShellDelta,
  type OrchestrationShellSnapshot,
  type OrchestrationStreamFrame,
  type OrchestrationTimelineCursor,
  type OrchestrationTimelineRow,
  type OrchestrationTimelineRowDeletion,
  type ProjectId,
  type ProposedPlanId,
  type SessionId,
  type TurnId,
  type WorktreeId,
  type OrchestrationWorktreeShell,
} from '@workspace/contracts'
import { CHAT_ACTIVITY_CACHE_LIMIT, CHAT_MESSAGE_CACHE_LIMIT } from './cache-constants'
import {
  applyTimelineBucketMutations,
  buildChatSessionTimelineBuckets,
  compareCreatedThenId,
  createEmptySessionTimelineBuckets,
  timelineBucketRowKey,
  type ChatSessionTimelineBuckets,
  type TimelineBucketMutation,
} from './timeline-buckets'
import type { ChatProjectionSlice, ChatTurnDiffSummary, ProjectionSession } from './types'

export function applyChatProjectionStreamFrame(
  state: ChatProjectionSlice,
  frame: OrchestrationStreamFrame,
): ChatProjectionSlice {
  if (isOrchestrationShellScopeFrame(frame)) {
    if (frame.kind === 'snapshot') {
      return syncChatProjectionShellSnapshot(state, frame.snapshot, { reset: frame.reset })
    }
    if (frame.kind === 'delta') {
      return applyChatProjectionShellDelta(state, frame.delta)
    }
    if (frame.kind === 'progress' || frame.kind === 'synchronized') {
      return advanceChatProjectionShellSequence(state, frame.sequence)
    }
    return state
  }

  const sessionId = frame.scope.sessionId
  if (frame.kind === 'snapshot') {
    return syncChatProjectionSessionDetailSnapshot(state, frame.snapshot, { reset: frame.reset })
  }
  if (frame.kind === 'delta') {
    return applyChatProjectionSessionDelta(state, frame.delta)
  }
  if (frame.kind === 'removed') {
    return applyChatProjectionSessionRemoved(state, sessionId, frame.sequence)
  }
  if (frame.kind === 'progress' || frame.kind === 'synchronized') {
    return advanceChatProjectionSessionSequence(state, sessionId, frame.sequence)
  }
  return state
}

export function sessionDeltaHasMissingMessageAppendTarget(
  state: ChatProjectionSlice,
  delta: OrchestrationSessionDelta,
): boolean {
  const appends = delta.messageAppends
  if (!appends || appends.length === 0) return false
  const upsertedMessageIds = new Set<MessageId>()
  for (const row of delta.upsertedRows) {
    if (row.kind === 'message') upsertedMessageIds.add(row.message.id)
  }
  const existing = state.messageBySessionId[delta.sessionId]
  for (const append of appends) {
    if (!upsertedMessageIds.has(append.messageId) && !existing?.[append.messageId]) {
      return true
    }
  }
  return false
}

export function applyChatProjectionSessionRemoved(
  state: ChatProjectionSlice,
  sessionId: SessionId,
  sequence: number,
): ChatProjectionSlice {
  const previousTombstone = state.removedSessionSequenceById[sessionId] ?? 0
  const nextTombstone = Math.max(previousTombstone, sequence)
  const hadSession = state.sessionById[sessionId] !== undefined
  const hadDetail =
    state.sessionDetailSequenceById[sessionId] !== undefined ||
    state.messageBySessionId[sessionId] !== undefined ||
    state.activityBySessionId[sessionId] !== undefined ||
    state.timelineBucketsBySessionId[sessionId] !== undefined ||
    state.sessionRewindOutcomesById[sessionId] !== undefined
  if (!hadSession && !hadDetail && previousTombstone === nextTombstone) return state

  const pruned = pruneSessionDetailMaps(state, [sessionId])
  const sessionById = hadSession ? omitKey(state.sessionById, sessionId) : state.sessionById
  const sessionIds = hadSession
    ? state.sessionIds.filter((id) => id !== sessionId)
    : state.sessionIds

  return {
    ...pruned,
    sessionById,
    sessionIds,
    removedSessionSequenceById: {
      ...state.removedSessionSequenceById,
      [sessionId]: nextTombstone,
    },
  }
}

export function syncChatProjectionShellSnapshot(
  state: ChatProjectionSlice,
  snapshot: OrchestrationShellSnapshot,
  options: { readonly reset?: boolean } = {},
): ChatProjectionSlice {
  if (
    !options.reset &&
    state.bootstrapComplete &&
    snapshot.snapshotSequence < state.lastAppliedShellSequence
  ) {
    return state
  }

  const projectById: Record<ProjectId, OrchestrationProjectShell> = {}
  const projectIds: ProjectId[] = []
  for (const project of snapshot.projects) {
    projectById[project.id] = project
    projectIds.push(project.id)
  }

  const worktreeById: Record<WorktreeId, OrchestrationWorktreeShell> = {}
  const worktreeIds: WorktreeId[] = []
  for (const worktree of snapshot.worktrees) {
    worktreeById[worktree.id] = worktree
    worktreeIds.push(worktree.id)
  }

  const sessionById: Record<SessionId, ProjectionSession> = {}
  const sessionIds: SessionId[] = []
  const survivingSessions = new Set<SessionId>()
  for (const session of snapshot.sessions) {
    survivingSessions.add(session.id)
    sessionIds.push(session.id)
    const existing = options.reset ? undefined : state.sessionById[session.id]
    sessionById[session.id] = mergeShellSession(existing, session)
  }

  const removedIds = state.sessionIds.filter((id) => !survivingSessions.has(id))
  const pruned = removedIds.length > 0 ? pruneSessionDetailMaps(state, removedIds) : state
  const removedSessionSequenceById = updateRemovedSessionTombstones(
    options.reset ? {} : state.removedSessionSequenceById,
    removedIds,
    snapshot.sessions.map((session) => session.id),
    snapshot.snapshotSequence,
  )

  return {
    ...pruned,
    bootstrapComplete: true,
    lastAppliedShellSequence: options.reset
      ? snapshot.snapshotSequence
      : Math.max(state.lastAppliedShellSequence, snapshot.snapshotSequence),
    lastAppliedShellUpdatedAt: snapshot.updatedAt,
    projectById,
    projectIds,
    worktreeById,
    worktreeIds,
    removedSessionSequenceById,
    sessionById,
    sessionIds,
  }
}

export function applyChatProjectionShellDelta(
  state: ChatProjectionSlice,
  delta: OrchestrationShellDelta,
): ChatProjectionSlice {
  if (delta.sequence <= state.lastAppliedShellSequence) return state

  let projectById = state.projectById
  let projectIds = state.projectIds
  if (delta.upsertedProjects.length > 0 || delta.removedProjectIds.length > 0) {
    const next = applyEntityDelta(
      projectById,
      projectIds,
      delta.upsertedProjects,
      delta.removedProjectIds,
    )
    projectById = next.byId
    projectIds = next.ids
  }

  let worktreeById = state.worktreeById
  let worktreeIds = state.worktreeIds
  if (delta.upsertedWorktrees.length > 0 || delta.removedWorktreeIds.length > 0) {
    const next = applyEntityDelta(
      worktreeById,
      worktreeIds,
      delta.upsertedWorktrees,
      delta.removedWorktreeIds,
    )
    worktreeById = next.byId
    worktreeIds = next.ids
  }

  let sessionById = state.sessionById
  let sessionIds = state.sessionIds
  if (delta.upsertedSessions.length > 0 || delta.removedSessionIds.length > 0) {
    const nextSessions = { ...sessionById }
    const nextIds = new Set(sessionIds)
    for (const id of delta.removedSessionIds) {
      delete nextSessions[id]
      nextIds.delete(id)
    }
    for (const shell of delta.upsertedSessions) {
      nextSessions[shell.id] = mergeShellSession(nextSessions[shell.id], shell)
      nextIds.add(shell.id)
    }
    sessionById = nextSessions
    sessionIds = Array.from(nextIds)
  }

  const base =
    delta.removedSessionIds.length > 0
      ? pruneSessionDetailMaps(state, delta.removedSessionIds)
      : state
  const removedSessionSequenceById = updateRemovedSessionTombstones(
    state.removedSessionSequenceById,
    delta.removedSessionIds,
    delta.upsertedSessions.map((session) => session.id),
    delta.sequence,
  )

  return {
    ...base,
    bootstrapComplete: true,
    lastAppliedShellSequence: delta.sequence,
    projectById,
    projectIds,
    worktreeById,
    worktreeIds,
    removedSessionSequenceById,
    sessionById,
    sessionIds,
  }
}

export function advanceChatProjectionShellSequence(
  state: ChatProjectionSlice,
  sequence: number,
): ChatProjectionSlice {
  if (sequence <= state.lastAppliedShellSequence && state.bootstrapComplete) return state

  return {
    ...state,
    bootstrapComplete: true,
    lastAppliedShellSequence: Math.max(state.lastAppliedShellSequence, sequence),
  }
}

export function syncChatProjectionSessionDetailSnapshot(
  state: ChatProjectionSlice,
  snapshot: OrchestrationSessionDetailSnapshot,
  options: { readonly reset?: boolean } = {},
): ChatProjectionSlice {
  const sessionId = snapshot.head.session.id
  if (snapshot.head.deletedAt !== null) {
    return applyChatProjectionSessionRemoved(state, sessionId, snapshot.snapshotSequence)
  }
  if (!options.reset && isTombstonedAtOrBefore(state, sessionId, snapshot.snapshotSequence)) {
    return state
  }
  const previousSequence = state.sessionDetailSequenceById[sessionId] ?? 0
  if (!options.reset && snapshot.snapshotSequence < previousSequence) {
    return state
  }

  const existing = state.sessionById[sessionId]
  const nextSession = mergeHeadSession(existing, snapshot.head)
  const bucket = buildEmptySessionBucket()
  const rows = snapshot.page.rows.concat(snapshot.page.companions)
  for (const row of rows) {
    upsertRowIntoBucket(bucket, sessionId, row)
  }

  const nextTurns = Object.keys(bucket.turns).length > 0 ? bucket.turns : undefined
  const finalSession: ProjectionSession = {
    ...nextSession,
    turns: nextTurns,
  }

  const sessionById = { ...state.sessionById, [sessionId]: finalSession }
  const sessionIds = state.sessionById[sessionId]
    ? state.sessionIds
    : state.sessionIds.concat([sessionId])

  const rewindOutcomes = buildRewindOutcomeRecord(
    options.reset ? undefined : state.sessionRewindOutcomesById[sessionId],
    snapshot.head.latestRewindOutcome ? [snapshot.head.latestRewindOutcome] : [],
  )
  const sessionRewindOutcomesById = nextRewindOutcomesMap(
    state.sessionRewindOutcomesById,
    sessionId,
    rewindOutcomes,
    options.reset === true,
  )

  const committed = commitSessionBucketMaps(state, sessionId, bucket, true, ALL_BUCKET_KINDS)
  const timelineBuckets = buildSessionTimelineBucketsFromCommitted(
    sessionId,
    snapshot.historyGeneration,
    committed,
    bucket.turns,
  )
  const nextCursor = committed.trimmed
    ? advanceNextCursorAfterTrim(snapshot.page.nextCursor, committed.oldestTrimmedCursor)
    : snapshot.page.nextCursor

  return {
    ...state,
    ...committed.maps,
    timelineBucketsBySessionId: {
      ...state.timelineBucketsBySessionId,
      [sessionId]: timelineBuckets,
    },
    sessionById,
    sessionIds,
    sessionDetailSequenceById: {
      ...state.sessionDetailSequenceById,
      [sessionId]: snapshot.snapshotSequence,
    },
    sessionHistoryGenerationById: {
      ...state.sessionHistoryGenerationById,
      [sessionId]: snapshot.historyGeneration,
    },
    sessionHasEarlierById: {
      ...state.sessionHasEarlierById,
      [sessionId]: snapshot.page.hasEarlier || committed.trimmed,
    },
    sessionLoadedEarlierById: {
      ...state.sessionLoadedEarlierById,
      [sessionId]: false,
    },
    sessionNextCursorById: {
      ...state.sessionNextCursorById,
      [sessionId]: nextCursor,
    },
    sessionRewindOutcomesById,
  }
}

export function applyChatProjectionSessionDelta(
  state: ChatProjectionSlice,
  delta: OrchestrationSessionDelta,
): ChatProjectionSlice {
  const sessionId = delta.sessionId
  if (delta.head && delta.head.deletedAt !== null) {
    return applyChatProjectionSessionRemoved(state, sessionId, delta.sequence)
  }
  if (isTombstonedAtOrBefore(state, sessionId, delta.sequence)) {
    return state
  }
  const previousSequence = state.sessionDetailSequenceById[sessionId] ?? 0
  if (delta.sequence <= previousSequence) return state

  const touched = touchedKindsForDelta(delta)
  const bucket = cloneSessionBucket(state, sessionId, touched)
  for (const deletion of delta.deletedRows) {
    deleteRowFromBucket(bucket, deletion)
  }
  for (const row of delta.upsertedRows) {
    upsertRowIntoBucket(bucket, sessionId, row)
  }
  for (const append of delta.messageAppends ?? []) {
    applyMessageAppendToBucket(bucket, append)
  }

  let sessionById = state.sessionById
  let sessionIds = state.sessionIds
  const existingSession = state.sessionById[sessionId]
  if (delta.head || (touched.turn && existingSession)) {
    const baseSession = delta.head
      ? mergeHeadSession(existingSession, delta.head)
      : { ...existingSession! }
    if (touched.turn) {
      baseSession.turns = Object.keys(bucket.turns).length > 0 ? bucket.turns : undefined
    }
    if (baseSession !== existingSession || touched.turn) {
      sessionById = { ...state.sessionById, [sessionId]: baseSession }
      if (!existingSession) sessionIds = state.sessionIds.concat([sessionId])
    }
  }

  const incomingOutcomes = delta.head?.latestRewindOutcome
    ? delta.rewindOutcomes.concat([delta.head.latestRewindOutcome])
    : delta.rewindOutcomes
  const rewindOutcomes = buildRewindOutcomeRecord(
    state.sessionRewindOutcomesById[sessionId],
    incomingOutcomes,
  )

  const preserveLoadedEarlier = state.sessionLoadedEarlierById[sessionId] === true
  const committed = commitSessionBucketMaps(
    state,
    sessionId,
    bucket,
    !preserveLoadedEarlier,
    touched,
  )
  const existingBuckets =
    state.timelineBucketsBySessionId[sessionId] ??
    buildSessionTimelineBucketsFromSlice(state, sessionId, delta.historyGeneration)
  const nextBuckets = applyTimelineBucketMutations(
    existingBuckets,
    bucket.mutations.concat(committed.trimDeletions),
    delta.historyGeneration,
  )
  const timelineBucketsBySessionId =
    nextBuckets !== state.timelineBucketsBySessionId[sessionId]
      ? { ...state.timelineBucketsBySessionId, [sessionId]: nextBuckets }
      : state.timelineBucketsBySessionId
  const sessionHasEarlierById = committed.trimmed
    ? { ...state.sessionHasEarlierById, [sessionId]: true }
    : state.sessionHasEarlierById
  const sessionNextCursorById = committed.trimmed
    ? {
        ...state.sessionNextCursorById,
        [sessionId]: advanceNextCursorAfterTrim(
          state.sessionNextCursorById[sessionId] ?? null,
          committed.oldestTrimmedCursor,
        ),
      }
    : state.sessionNextCursorById

  return {
    ...state,
    ...committed.maps,
    timelineBucketsBySessionId,
    sessionById,
    sessionIds,
    sessionDetailSequenceById: {
      ...state.sessionDetailSequenceById,
      [sessionId]: delta.sequence,
    },
    sessionHistoryGenerationById: {
      ...state.sessionHistoryGenerationById,
      [sessionId]: delta.historyGeneration,
    },
    sessionHasEarlierById,
    sessionNextCursorById,
    sessionRewindOutcomesById: rewindOutcomes
      ? { ...state.sessionRewindOutcomesById, [sessionId]: rewindOutcomes }
      : state.sessionRewindOutcomesById,
  }
}

export function advanceChatProjectionSessionSequence(
  state: ChatProjectionSlice,
  sessionId: SessionId,
  sequence: number,
): ChatProjectionSlice {
  const previous = state.sessionDetailSequenceById[sessionId] ?? 0
  if (sequence <= previous) return state

  return {
    ...state,
    sessionDetailSequenceById: {
      ...state.sessionDetailSequenceById,
      [sessionId]: sequence,
    },
  }
}

export function prependChatProjectionSessionDetailPage(
  state: ChatProjectionSlice,
  page: OrchestrationSessionTimelinePage,
  requestedBefore: OrchestrationTimelineCursor | null = null,
): ChatProjectionSlice {
  const sessionId = page.sessionId
  const currentGeneration = state.sessionHistoryGenerationById[sessionId]
  if (currentGeneration !== undefined && currentGeneration !== page.historyGeneration) {
    return state
  }

  const incoming = page.rows.concat(page.companions)
  const touched = touchedKindsForRows(incoming)
  const bucket = cloneSessionBucket(state, sessionId, touched)
  for (const row of incoming) {
    upsertRowIntoBucket(bucket, sessionId, row)
  }

  const existingSession = state.sessionById[sessionId]
  const sessionById =
    touched.turn && existingSession
      ? {
          ...state.sessionById,
          [sessionId]: {
            ...existingSession,
            turns: Object.keys(bucket.turns).length > 0 ? bucket.turns : undefined,
          },
        }
      : state.sessionById
  const committed = commitSessionBucketMaps(state, sessionId, bucket, false, touched)
  const existingBuckets =
    state.timelineBucketsBySessionId[sessionId] ??
    buildSessionTimelineBucketsFromSlice(state, sessionId, page.historyGeneration)
  const nextBuckets = applyTimelineBucketMutations(
    existingBuckets,
    bucket.mutations,
    page.historyGeneration,
  )
  const timelineBucketsBySessionId =
    nextBuckets !== state.timelineBucketsBySessionId[sessionId]
      ? { ...state.timelineBucketsBySessionId, [sessionId]: nextBuckets }
      : state.timelineBucketsBySessionId

  // If live-head trimming advanced the cursor past `requestedBefore` while this page was
  // in flight, rows between `requestedBefore` and `currentCursor` were evicted; keep the
  // newer cursor and `hasEarlier: true` so the next page recovers them with no gap.
  const currentCursor = state.sessionNextCursorById[sessionId] ?? null
  const trimmedWhileInFlight =
    currentCursor !== null &&
    requestedBefore !== null &&
    compareTimelineCursor(currentCursor, requestedBefore) > 0
  const nextHasEarlier = trimmedWhileInFlight ? true : page.hasEarlier
  const nextCursor = trimmedWhileInFlight ? currentCursor : page.nextCursor

  return {
    ...state,
    ...committed.maps,
    timelineBucketsBySessionId,
    sessionById,
    sessionHasEarlierById: {
      ...state.sessionHasEarlierById,
      [sessionId]: nextHasEarlier,
    },
    sessionLoadedEarlierById: {
      ...state.sessionLoadedEarlierById,
      [sessionId]: true,
    },
    sessionNextCursorById: {
      ...state.sessionNextCursorById,
      [sessionId]: nextCursor,
    },
  }
}

type TouchedBucketKinds = {
  readonly message: boolean
  readonly activity: boolean
  readonly proposedPlan: boolean
  readonly checkpoint: boolean
  readonly turn: boolean
}

const ALL_BUCKET_KINDS: TouchedBucketKinds = {
  message: true,
  activity: true,
  proposedPlan: true,
  checkpoint: true,
  turn: true,
}

function markTouchedRows(
  touched: {
    message: boolean
    activity: boolean
    proposedPlan: boolean
    checkpoint: boolean
    turn: boolean
  },
  rows: readonly { readonly kind: OrchestrationTimelineRow['kind'] }[],
) {
  for (const row of rows) {
    if (row.kind === 'message') touched.message = true
    else if (row.kind === 'activity') touched.activity = true
    else if (row.kind === 'proposed-plan') touched.proposedPlan = true
    else if (row.kind === 'checkpoint') touched.checkpoint = true
    else if (row.kind === 'turn') touched.turn = true
  }
}

function touchedKindsForRows(
  rows: readonly { readonly kind: OrchestrationTimelineRow['kind'] }[],
): TouchedBucketKinds {
  const touched = {
    message: false,
    activity: false,
    proposedPlan: false,
    checkpoint: false,
    turn: false,
  }
  markTouchedRows(touched, rows)
  return touched
}

function touchedKindsForDelta(delta: OrchestrationSessionDelta): TouchedBucketKinds {
  const touched = {
    message: (delta.messageAppends?.length ?? 0) > 0,
    activity: false,
    proposedPlan: false,
    checkpoint: false,
    turn: false,
  }
  markTouchedRows(touched, delta.upsertedRows)
  markTouchedRows(touched, delta.deletedRows)
  return touched
}

function commitSessionBucketMaps(
  state: ChatProjectionSlice,
  sessionId: SessionId,
  bucket: SessionRowBucket,
  trimToLimit: boolean,
  touched: TouchedBucketKinds,
) {
  let trimmed = false
  let oldestTrimmedCursor: OrchestrationTimelineCursor | null = null
  const trimDeletions: TimelineBucketMutation[] = []
  let messageBySessionId = state.messageBySessionId
  let messageIdsBySessionId = state.messageIdsBySessionId
  if (touched.message) {
    const existingIds = state.messageIdsBySessionId[sessionId]
    const messageIds =
      bucket.messagesOrderDirty || !existingIds
        ? sortedTimelineRecordIds(bucket.messagesById)
        : existingIds
    const messages = trimToLimit
      ? trimRecordToLimit(bucket.messagesById, messageIds, CHAT_MESSAGE_CACHE_LIMIT)
      : {
          byId: bucket.messagesById,
          ids: messageIds,
          trimmed: false,
          removedIds: [] as MessageId[],
        }
    if (messages.trimmed) {
      trimmed = true
      oldestTrimmedCursor = advanceTrimmedCursor(
        oldestTrimmedCursor,
        'message',
        messages.ids[0] ? messages.byId[messages.ids[0]] : undefined,
      )
      appendTrimDeletions(trimDeletions, 'message', messages.removedIds)
    }
    messageBySessionId = { ...state.messageBySessionId, [sessionId]: messages.byId }
    messageIdsBySessionId =
      messages.ids === existingIds
        ? state.messageIdsBySessionId
        : { ...state.messageIdsBySessionId, [sessionId]: messages.ids }
  }

  let activityBySessionId = state.activityBySessionId
  let activityIdsBySessionId = state.activityIdsBySessionId
  if (touched.activity) {
    const existingIds = state.activityIdsBySessionId[sessionId]
    const activityIds =
      bucket.activitiesOrderDirty || !existingIds
        ? sortedTimelineRecordIds(bucket.activitiesById)
        : existingIds
    const activities = trimToLimit
      ? trimRecordToLimit(bucket.activitiesById, activityIds, CHAT_ACTIVITY_CACHE_LIMIT)
      : {
          byId: bucket.activitiesById,
          ids: activityIds,
          trimmed: false,
          removedIds: [] as EventId[],
        }
    if (activities.trimmed) {
      trimmed = true
      oldestTrimmedCursor = advanceTrimmedCursor(
        oldestTrimmedCursor,
        'activity',
        activities.ids[0] ? activities.byId[activities.ids[0]] : undefined,
      )
      appendTrimDeletions(trimDeletions, 'activity', activities.removedIds)
    }
    activityBySessionId = { ...state.activityBySessionId, [sessionId]: activities.byId }
    activityIdsBySessionId =
      activities.ids === existingIds
        ? state.activityIdsBySessionId
        : { ...state.activityIdsBySessionId, [sessionId]: activities.ids }
  }

  const anyRowTouched =
    touched.message ||
    touched.activity ||
    touched.proposedPlan ||
    touched.checkpoint ||
    touched.turn

  return {
    trimmed,
    oldestTrimmedCursor,
    trimDeletions,
    maps: {
      sessionRowChangeSequenceById: anyRowTouched
        ? { ...state.sessionRowChangeSequenceById, [sessionId]: bucket.rowChangeSequence }
        : state.sessionRowChangeSequenceById,
      messageBySessionId,
      messageIdsBySessionId,
      activityBySessionId,
      activityIdsBySessionId,
      proposedPlanBySessionId: touched.proposedPlan
        ? { ...state.proposedPlanBySessionId, [sessionId]: bucket.proposedPlansById }
        : state.proposedPlanBySessionId,
      proposedPlanIdsBySessionId: touched.proposedPlan
        ? {
            ...state.proposedPlanIdsBySessionId,
            [sessionId]: sortedTimelineRecordIds(bucket.proposedPlansById),
          }
        : state.proposedPlanIdsBySessionId,
      turnDiffSummaryBySessionId: touched.checkpoint
        ? { ...state.turnDiffSummaryBySessionId, [sessionId]: bucket.turnDiffsById }
        : state.turnDiffSummaryBySessionId,
      turnDiffIdsBySessionId: touched.checkpoint
        ? {
            ...state.turnDiffIdsBySessionId,
            [sessionId]: sortedTurnDiffIds(bucket.turnDiffsById),
          }
        : state.turnDiffIdsBySessionId,
    },
  }
}

function advanceTrimmedCursor(
  current: OrchestrationTimelineCursor | null,
  kind: 'message' | 'activity',
  oldest: { readonly id: string; readonly createdAt: string } | undefined,
): OrchestrationTimelineCursor | null {
  if (!oldest) return current
  return newerTimelineCursor(current, {
    kind,
    rowId: oldest.id,
    rowTime: oldest.createdAt,
  })
}

function appendTrimDeletions(
  target: TimelineBucketMutation[],
  rowKind: 'message' | 'activity',
  removedIds: readonly string[],
) {
  for (const rowId of removedIds) {
    target.push({ kind: 'delete', rowKind, rowId })
  }
}

function buildSessionTimelineBucketsFromCommitted(
  sessionId: SessionId,
  historyGeneration: number,
  committed: ReturnType<typeof commitSessionBucketMaps>,
  turns: NonNullable<OrchestrationSession['turns']>,
): ChatSessionTimelineBuckets {
  const messageById = committed.maps.messageBySessionId[sessionId] ?? {}
  const messageIds = committed.maps.messageIdsBySessionId[sessionId] ?? []
  const activityById = committed.maps.activityBySessionId[sessionId] ?? {}
  const activityIds = committed.maps.activityIdsBySessionId[sessionId] ?? []
  const planById = committed.maps.proposedPlanBySessionId[sessionId] ?? {}
  const planIds = committed.maps.proposedPlanIdsBySessionId[sessionId] ?? []
  const turnDiffById = committed.maps.turnDiffSummaryBySessionId[sessionId] ?? {}
  const turnDiffIds = committed.maps.turnDiffIdsBySessionId[sessionId] ?? []

  return buildChatSessionTimelineBuckets({
    sessionId,
    historyGeneration,
    messages: collectOrderedRecordValues(messageIds, messageById),
    activities: collectOrderedRecordValues(activityIds, activityById),
    proposedPlans: collectOrderedRecordValues(planIds, planById),
    turns,
    turnDiffSummaries: collectOrderedRecordValues(turnDiffIds, turnDiffById),
  })
}

function buildSessionTimelineBucketsFromSlice(
  state: ChatProjectionSlice,
  sessionId: SessionId,
  historyGeneration: number,
): ChatSessionTimelineBuckets {
  const messageById = state.messageBySessionId[sessionId]
  const activityById = state.activityBySessionId[sessionId]
  const planById = state.proposedPlanBySessionId[sessionId]
  const turnDiffById = state.turnDiffSummaryBySessionId[sessionId]
  const turns = state.sessionById[sessionId]?.turns
  if (!messageById && !activityById && !planById && !turnDiffById && !turns) {
    return createEmptySessionTimelineBuckets(sessionId, historyGeneration)
  }
  return buildChatSessionTimelineBuckets({
    sessionId,
    historyGeneration,
    messages: collectOrderedRecordValues(state.messageIdsBySessionId[sessionId], messageById),
    activities: collectOrderedRecordValues(state.activityIdsBySessionId[sessionId], activityById),
    proposedPlans: collectOrderedRecordValues(
      state.proposedPlanIdsBySessionId[sessionId],
      planById,
    ),
    turns: turns ?? {},
    turnDiffSummaries: collectOrderedRecordValues(
      state.turnDiffIdsBySessionId[sessionId],
      turnDiffById,
    ),
  })
}

function collectOrderedRecordValues<TKey extends string, TValue>(
  ids: readonly TKey[] | undefined,
  byId: Record<TKey, TValue> | undefined,
): TValue[] {
  if (!ids || ids.length === 0 || !byId) return []
  const values: TValue[] = []
  for (const id of ids) {
    const value = byId[id]
    if (value !== undefined) values.push(value)
  }
  return values
}

type SessionRowBucket = {
  messagesById: Record<MessageId, OrchestrationMessage>
  activitiesById: Record<EventId, OrchestrationSessionActivity>
  proposedPlansById: Record<ProposedPlanId, OrchestrationProposedPlan>
  turnDiffsById: Record<TurnId, ChatTurnDiffSummary>
  turns: NonNullable<OrchestrationSession['turns']>
  rowChangeSequence: Record<string, number>
  mutations: TimelineBucketMutation[]
  messagesOrderDirty: boolean
  activitiesOrderDirty: boolean
}

function buildEmptySessionBucket(): SessionRowBucket {
  return {
    messagesById: {},
    activitiesById: {},
    proposedPlansById: {},
    turnDiffsById: {},
    turns: {},
    rowChangeSequence: {},
    mutations: [],
    messagesOrderDirty: true,
    activitiesOrderDirty: true,
  }
}

function cloneSessionBucket(
  state: ChatProjectionSlice,
  sessionId: SessionId,
  touched: TouchedBucketKinds,
): SessionRowBucket {
  const anyRowTouched =
    touched.message ||
    touched.activity ||
    touched.proposedPlan ||
    touched.checkpoint ||
    touched.turn
  return {
    messagesById: touched.message ? { ...state.messageBySessionId[sessionId] } : {},
    activitiesById: touched.activity ? { ...state.activityBySessionId[sessionId] } : {},
    proposedPlansById: touched.proposedPlan ? { ...state.proposedPlanBySessionId[sessionId] } : {},
    turnDiffsById: touched.checkpoint ? { ...state.turnDiffSummaryBySessionId[sessionId] } : {},
    turns: touched.turn ? { ...state.sessionById[sessionId]?.turns } : {},
    rowChangeSequence: anyRowTouched ? { ...state.sessionRowChangeSequenceById[sessionId] } : {},
    mutations: [],
    messagesOrderDirty: false,
    activitiesOrderDirty: false,
  }
}

function upsertRowIntoBucket(
  bucket: SessionRowBucket,
  sessionId: SessionId,
  row: OrchestrationTimelineRow,
) {
  const key = timelineBucketRowKey(row.kind, row.rowId)
  const existingSequence = bucket.rowChangeSequence[key]
  // Never let an older page or out-of-order replay overwrite a newer live row version.
  if (existingSequence !== undefined && row.changeSequence < existingSequence) return
  bucket.rowChangeSequence[key] = row.changeSequence

  switch (row.kind) {
    case 'message': {
      const existing = bucket.messagesById[row.message.id]
      if (!existing || existing.createdAt !== row.message.createdAt) {
        bucket.messagesOrderDirty = true
      }
      bucket.messagesById[row.message.id] = row.message
      bucket.mutations.push({ kind: 'upsert-message', message: row.message })
      return
    }
    case 'activity': {
      const existing = bucket.activitiesById[row.activity.id]
      if (!existing || existing.createdAt !== row.activity.createdAt) {
        bucket.activitiesOrderDirty = true
      }
      bucket.activitiesById[row.activity.id] = row.activity
      bucket.mutations.push({ kind: 'upsert-activity', activity: row.activity })
      return
    }
    case 'proposed-plan':
      bucket.proposedPlansById[row.proposedPlan.id] = row.proposedPlan
      bucket.mutations.push({ kind: 'upsert-proposed-plan', proposedPlan: row.proposedPlan })
      return
    case 'checkpoint': {
      const summary = toChatTurnDiffSummary(sessionId, row.checkpoint)
      bucket.turnDiffsById[row.checkpoint.turnId] = summary
      bucket.mutations.push({ kind: 'upsert-checkpoint', summary })
      return
    }
    case 'turn':
      bucket.turns[row.turn.turnId] = row.turn
      bucket.mutations.push({ kind: 'upsert-turn', turn: row.turn })
  }
}

function applyMessageAppendToBucket(
  bucket: SessionRowBucket,
  append: OrchestrationMessageTextAppend,
) {
  const key = timelineBucketRowKey('message', append.messageId)
  const existingSequence = bucket.rowChangeSequence[key]
  if (existingSequence !== undefined && append.changeSequence < existingSequence) return
  const existing = bucket.messagesById[append.messageId]
  if (!existing) return
  bucket.rowChangeSequence[key] = append.changeSequence
  const nextMessage: OrchestrationMessage = {
    ...existing,
    text: `${existing.text}${append.delta}`,
    streaming: append.streaming,
    updatedAt: append.updatedAt,
  }
  bucket.messagesById[append.messageId] = nextMessage
  bucket.mutations.push({ kind: 'upsert-message', message: nextMessage })
}

function deleteRowFromBucket(bucket: SessionRowBucket, deletion: OrchestrationTimelineRowDeletion) {
  const key = timelineBucketRowKey(deletion.kind, deletion.rowId)
  delete bucket.rowChangeSequence[key]
  bucket.mutations.push({ kind: 'delete', rowKind: deletion.kind, rowId: deletion.rowId })

  switch (deletion.kind) {
    case 'message':
      bucket.messagesOrderDirty = true
      delete bucket.messagesById[deletion.rowId as MessageId]
      return
    case 'activity':
      bucket.activitiesOrderDirty = true
      delete bucket.activitiesById[deletion.rowId as EventId]
      return
    case 'proposed-plan':
      delete bucket.proposedPlansById[deletion.rowId as ProposedPlanId]
      return
    case 'checkpoint':
      delete bucket.turnDiffsById[deletion.rowId as TurnId]
      return
    case 'turn':
      delete bucket.turns[deletion.rowId as TurnId]
  }
}

function toChatTurnDiffSummary(
  sessionId: SessionId,
  checkpoint: OrchestrationCheckpointSummary,
): ChatTurnDiffSummary {
  return {
    assistantMessageId: checkpoint.assistantMessageId,
    checkpointRef: checkpoint.checkpointRef,
    checkpointTurnCount: checkpoint.checkpointTurnCount,
    completedAt: checkpoint.completedAt,
    files: checkpoint.files,
    status: checkpoint.status,
    sessionId,
    turnId: checkpoint.turnId,
  }
}

function mergeShellSession(
  existing: ProjectionSession | undefined,
  shell: OrchestrationSessionShell,
): ProjectionSession {
  return {
    ...shell,
    pinOrderKey: shell.pinOrderKey ?? null,
    detailSynced: existing?.detailSynced ?? false,
    liveTurn: shell.latestTurn,
    metaSource: 'shell',
    runtimeKnown: true,
    turns: existing?.turns,
    outstandingRequests: existing?.outstandingRequests,
    actionableProposedPlan: existing?.actionableProposedPlan,
    pendingRewind: existing?.pendingRewind,
    latestRewindOutcome: existing?.latestRewindOutcome,
    pendingSourceProposedPlan: existing?.pendingSourceProposedPlan,
  }
}

function mergeHeadSession(
  existing: ProjectionSession | undefined,
  head: OrchestrationSessionHead,
): ProjectionSession {
  if (existing?.metaSource === 'shell') {
    return {
      ...existing,
      detailSynced: true,
      liveTurn: head.session.latestTurn ?? existing.liveTurn,
      outstandingRequests: head.outstandingRequests,
      actionableProposedPlan: head.actionableProposedPlan,
      pendingRewind: head.pendingRewind,
      latestRewindOutcome: head.latestRewindOutcome,
    }
  }
  return {
    ...head.session,
    pinOrderKey: head.session.pinOrderKey ?? null,
    detailSynced: true,
    liveTurn: head.session.latestTurn,
    metaSource: 'detail',
    runtimeKnown: true,
    turns: existing?.turns,
    outstandingRequests: head.outstandingRequests,
    actionableProposedPlan: head.actionableProposedPlan,
    pendingRewind: head.pendingRewind,
    latestRewindOutcome: head.latestRewindOutcome,
    pendingSourceProposedPlan: existing?.pendingSourceProposedPlan,
  }
}

function trimRecordToLimit<TId extends string, TValue>(
  byId: Record<TId, TValue>,
  ids: TId[],
  limit: number,
): {
  readonly byId: Record<TId, TValue>
  readonly ids: TId[]
  readonly trimmed: boolean
  readonly removedIds: TId[]
} {
  if (ids.length <= limit) return { byId, ids, trimmed: false, removedIds: [] }
  const splitIndex = ids.length - limit
  const removedIds = ids.slice(0, splitIndex)
  const keptIds = ids.slice(splitIndex)
  const keptById = {} as Record<TId, TValue>
  for (const id of keptIds) {
    keptById[id] = byId[id]
  }
  return { byId: keptById, ids: keptIds, trimmed: true, removedIds }
}

function buildRewindOutcomeRecord(
  existing: Record<CommandId, OrchestrationRewindOutcome> | undefined,
  incoming: readonly OrchestrationRewindOutcome[],
): Record<CommandId, OrchestrationRewindOutcome> | undefined {
  if (incoming.length === 0) return existing
  const next: Record<CommandId, OrchestrationRewindOutcome> = { ...existing }
  for (const outcome of incoming) {
    next[outcome.commandId] = outcome
  }
  return next
}

function nextRewindOutcomesMap(
  current: Record<SessionId, Record<CommandId, OrchestrationRewindOutcome>>,
  sessionId: SessionId,
  outcomes: Record<CommandId, OrchestrationRewindOutcome> | undefined,
  reset: boolean,
): Record<SessionId, Record<CommandId, OrchestrationRewindOutcome>> {
  if (outcomes) return { ...current, [sessionId]: outcomes }
  if (!reset || current[sessionId] === undefined) return current
  return omitKey(current, sessionId)
}

function isTombstonedAtOrBefore(
  state: ChatProjectionSlice,
  sessionId: SessionId,
  sequence: number,
): boolean {
  const removedSequence = state.removedSessionSequenceById[sessionId]
  return removedSequence !== undefined && sequence <= removedSequence
}

function updateRemovedSessionTombstones(
  current: Record<SessionId, number>,
  removedIds: readonly SessionId[],
  upsertedIds: readonly SessionId[],
  sequence: number,
): Record<SessionId, number> {
  let next = current
  for (const id of removedIds) {
    const prev = next[id] ?? 0
    if (sequence <= prev) continue
    if (next === current) next = { ...current }
    next[id] = sequence
  }
  for (const id of upsertedIds) {
    const prev = next[id]
    if (prev === undefined || sequence <= prev) continue
    if (next === current) next = { ...current }
    delete next[id]
  }
  return next
}

function newerTimelineCursor(
  left: OrchestrationTimelineCursor | null,
  right: OrchestrationTimelineCursor | null,
): OrchestrationTimelineCursor | null {
  if (!left) return right
  if (!right) return left
  return compareTimelineCursor(left, right) >= 0 ? left : right
}

function advanceNextCursorAfterTrim(
  existing: OrchestrationTimelineCursor | null,
  trimmedOldest: OrchestrationTimelineCursor | null,
): OrchestrationTimelineCursor | null {
  return newerTimelineCursor(existing, trimmedOldest)
}

function compareTimelineCursor(
  left: OrchestrationTimelineCursor,
  right: OrchestrationTimelineCursor,
): number {
  if (left.rowTime !== right.rowTime) return left.rowTime < right.rowTime ? -1 : 1
  const rankDiff = TIMELINE_ROW_KIND_RANK[left.kind] - TIMELINE_ROW_KIND_RANK[right.kind]
  if (rankDiff !== 0) return rankDiff
  if (left.rowId === right.rowId) return 0
  return left.rowId < right.rowId ? -1 : 1
}

function omitKey<TKey extends string, TValue>(
  record: Record<TKey, TValue>,
  key: TKey,
): Record<TKey, TValue> {
  const { [key]: _removed, ...rest } = record
  return rest as Record<TKey, TValue>
}

function applyEntityDelta<TId extends string, TEntity extends { readonly id: TId }>(
  byId: Record<TId, TEntity>,
  ids: readonly TId[],
  upserted: readonly TEntity[],
  removed: readonly TId[],
): { byId: Record<TId, TEntity>; ids: TId[] } {
  const nextById = { ...byId }
  const nextIds = new Set(ids)
  for (const id of removed) {
    delete nextById[id]
    nextIds.delete(id)
  }
  for (const item of upserted) {
    nextById[item.id] = item
    nextIds.add(item.id)
  }
  return { byId: nextById, ids: Array.from(nextIds) }
}

function pruneSessionDetailMaps(
  state: ChatProjectionSlice,
  removedIds: readonly SessionId[],
): ChatProjectionSlice {
  const remove = new Set(removedIds)
  return {
    ...state,
    activityBySessionId: omitKeys(state.activityBySessionId, remove),
    activityIdsBySessionId: omitKeys(state.activityIdsBySessionId, remove),
    messageBySessionId: omitKeys(state.messageBySessionId, remove),
    messageIdsBySessionId: omitKeys(state.messageIdsBySessionId, remove),
    proposedPlanBySessionId: omitKeys(state.proposedPlanBySessionId, remove),
    proposedPlanIdsBySessionId: omitKeys(state.proposedPlanIdsBySessionId, remove),
    turnDiffSummaryBySessionId: omitKeys(state.turnDiffSummaryBySessionId, remove),
    turnDiffIdsBySessionId: omitKeys(state.turnDiffIdsBySessionId, remove),
    sessionDetailSequenceById: omitKeys(state.sessionDetailSequenceById, remove),
    sessionHasEarlierById: omitKeys(state.sessionHasEarlierById, remove),
    sessionHistoryGenerationById: omitKeys(state.sessionHistoryGenerationById, remove),
    sessionLoadedEarlierById: omitKeys(state.sessionLoadedEarlierById, remove),
    sessionNextCursorById: omitKeys(state.sessionNextCursorById, remove),
    sessionRewindOutcomesById: omitKeys(state.sessionRewindOutcomesById, remove),
    sessionRowChangeSequenceById: omitKeys(state.sessionRowChangeSequenceById, remove),
    timelineBucketsBySessionId: omitKeys(state.timelineBucketsBySessionId, remove),
  }
}

function omitKeys<TKey extends string, TValue>(
  record: Record<TKey, TValue>,
  remove: ReadonlySet<TKey>,
): Record<TKey, TValue> {
  const next = { ...record }
  for (const key of remove) {
    delete next[key]
  }
  return next
}

function sortedTimelineRecordIds<TId extends string>(
  byId: Record<TId, { readonly createdAt: string; readonly id: TId }>,
): TId[] {
  return (Object.values(byId) as { readonly createdAt: string; readonly id: TId }[])
    .toSorted(compareCreatedThenId)
    .map((item) => item.id)
}

function sortedTurnDiffIds(byId: Record<TurnId, ChatTurnDiffSummary>): TurnId[] {
  return Object.values(byId)
    .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
    .map((item) => item.turnId)
}
