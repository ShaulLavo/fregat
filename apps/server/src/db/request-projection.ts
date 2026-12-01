import { nonEmptyText } from '@workspace/utils/strings'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import * as v from 'valibot'
import {
  APPROVAL_ANSWER_SUBMITTED_KIND,
  approvalRequestIdSchema,
  DEFAULT_APPROVAL_OPTIONS,
  providerApprovalOptionSchema,
  userInputQuestionSchema,
  type ApprovalRequestId,
  type OrchestrationLatestTurn,
  type OrchestrationOutstandingRequests,
  type OrchestrationPendingApproval,
  type OrchestrationPendingApprovalKind,
  type OrchestrationPendingUserInput,
  type TurnId,
  type UserInputQuestion,
} from '@workspace/contracts'
import type { PlatformDatabase } from './client'
import {
  projectionSessionActivities,
  projectionSessionRequests,
  projectionSessions,
  type ProjectionSessionRequestRow,
} from './schema'

const REQUEST_GONE_ERROR_CODE = 'provider.REQUEST_GONE'

/**
 * Null — never a throw — for a row whose payload no longer parses: the fold
 * treats it as a non-request activity instead of poisoning the projection.
 */
export function parseActivityPayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson) as unknown
  } catch {
    return null
  }
}

export type ApprovalRequestState =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'open'; readonly turnId: TurnId | null }
  | { readonly kind: 'answering'; readonly decision: string; readonly turnId: TurnId | null }
  | { readonly kind: 'decided'; readonly decision: string }
  | { readonly kind: 'ended' }

export type OpenApprovalRequest = {
  readonly requestId: string
  readonly requestKind: unknown
  readonly requestType: unknown
  readonly turnId: TurnId | null
}

/** The `requestId` an activity payload carries, or null. */
export function activityRequestId(payload: unknown): string | null {
  const record = payloadRecord(payload)
  if (typeof record?.requestId !== 'string') return null

  const requestId = record.requestId.trim()
  return requestId.length > 0 ? requestId : null
}

type RequestTransition =
  | 'approval.open'
  | 'approval.answering'
  | 'approval.resolved'
  | 'approval.failed-gone'
  | 'approval.failed-retryable'
  | 'user-input.open'
  | 'user-input.resolved'
  | 'user-input.failed-gone'
  | 'user-input.failed-retryable'

export const REQUEST_TRANSITION_ACTIVITY_KINDS: readonly string[] = [
  'approval.requested',
  APPROVAL_ANSWER_SUBMITTED_KIND,
  'approval.resolved',
  'provider.approval.respond.failed',
  'user-input.requested',
  'user-input.resolved',
  'provider.user-input.respond.failed',
]

export type ActiveApprovalRequest = {
  readonly state: Extract<ApprovalRequestState, { kind: 'open' | 'answering' }>
  readonly request: OpenApprovalRequest
  readonly hasOpeningPayload: boolean
}

export type ActiveUserInputRequest = {
  readonly requestId: ApprovalRequestId
  readonly responseMode: 'native' | 'message'
  readonly dismissibleMessageQuestion: boolean
  readonly questions: readonly UserInputQuestion[]
  readonly turnId: TurnId | null
  readonly openingActivityId: string | null
  readonly createdAt: string
}

export type ActiveSessionRequests = {
  readonly activeApprovals: Map<string, ActiveApprovalRequest>
  readonly activeUserInputs: Map<string, ActiveUserInputRequest>
}

export type RequestClassification = {
  readonly requestId: string | null
  readonly requestTransition: RequestTransition | null
}

type ProbedActivityRow = {
  readonly activityId: string
  readonly sessionId: string
  readonly turnId: string | null
  readonly kind: string
  readonly payloadJson: string
  readonly sequence: number | null
  readonly createdAt: string
  readonly requestTransition: RequestTransition
}

type RawProbedRow = {
  activity_id: string
  session_id: string
  turn_id: string | null
  kind: string
  payload_json: string
  sequence: number | null
  created_at: string
  request_transition: RequestTransition
}

type RequestCountContribution = {
  readonly approvals: number
  readonly userInputs: number
  readonly messageQuestions: number
}

const PROBE_TRANSITIONS: readonly RequestTransition[] = [
  'approval.open',
  'approval.answering',
  'approval.resolved',
  'approval.failed-gone',
  'approval.failed-retryable',
  'user-input.open',
  'user-input.resolved',
  'user-input.failed-gone',
]

const STATE_SETTING_TRANSITIONS: readonly RequestTransition[] = [
  'approval.open',
  'approval.answering',
  'approval.resolved',
  'approval.failed-gone',
  'user-input.open',
  'user-input.resolved',
  'user-input.failed-gone',
]

const APPROVAL_CLOSE_TRANSITIONS: readonly RequestTransition[] = [
  'approval.resolved',
  'approval.failed-gone',
  'user-input.open',
  'user-input.resolved',
  'user-input.failed-gone',
]

const approvalOpeningPayloadSchema = v.object({
  requestId: approvalRequestIdSchema,
  requestKind: v.nullish(v.string()),
  requestType: v.nullish(v.string()),
  detail: v.nullish(v.string()),
  defaultToNo: v.nullish(v.boolean()),
  options: v.optional(v.array(providerApprovalOptionSchema)),
  args: v.optional(v.fallback(v.record(v.string(), v.string()), {})),
})

const messageQuestionPayloadSchema = v.object({
  requestId: approvalRequestIdSchema,
  responseMode: v.literal('message'),
  questions: v.optional(v.array(userInputQuestionSchema), []),
})

type ApprovalDisplayPayload = {
  readonly options: OrchestrationPendingApproval['options']
  readonly defaultToNo: boolean
  readonly args: OrchestrationPendingApproval['args']
  readonly detail: string | null
  readonly requestKind: OrchestrationPendingApprovalKind | null
  readonly requestType: string | null
}

type UserInputDisplayPayload = {
  readonly questions: readonly UserInputQuestion[]
}

export function classifyRequestActivity(kind: string, payload: unknown): RequestClassification {
  const requestId = activityRequestId(payload)
  if (requestId === null) return { requestId: null, requestTransition: null }

  const transition = classifyTransition(kind, payload)
  if (transition === null) return { requestId: null, requestTransition: null }

  return { requestId, requestTransition: transition }
}

export function recomputeSessionRequestKeys(
  database: PlatformDatabase,
  sessionId: string,
  requestIds: Iterable<string>,
): { readonly changed: boolean; readonly countersChanged: boolean } {
  const uniqueIds = new Set(requestIds)
  if (uniqueIds.size === 0) return { changed: false, countersChanged: false }

  let approvalDelta = 0
  let userInputDelta = 0
  let messageQuestionDelta = 0
  let changed = false

  for (const requestId of uniqueIds) {
    const previous = selectRequestRow(database, sessionId, requestId)
    const next = computeProjectedRequestRow(database, sessionId, requestId)
    const oldCounts = rowCountContribution(previous)
    const nextCounts = rowCountContribution(next)

    approvalDelta += nextCounts.approvals - oldCounts.approvals
    userInputDelta += nextCounts.userInputs - oldCounts.userInputs
    messageQuestionDelta += nextCounts.messageQuestions - oldCounts.messageQuestions

    if (next === null) {
      if (previous !== undefined) {
        database
          .delete(projectionSessionRequests)
          .where(
            and(
              eq(projectionSessionRequests.sessionId, sessionId),
              eq(projectionSessionRequests.requestId, requestId),
            ),
          )
          .run()
        changed = true
      }
      continue
    }

    upsertRequestRow(database, next)
    changed = true
  }

  const countersChanged = approvalDelta !== 0 || userInputDelta !== 0 || messageQuestionDelta !== 0
  if (countersChanged) {
    database
      .update(projectionSessions)
      .set({
        pendingApprovalCount: sql`max(0, ${projectionSessions.pendingApprovalCount} + ${approvalDelta})`,
        pendingUserInputCount: sql`max(0, ${projectionSessions.pendingUserInputCount} + ${userInputDelta})`,
        pendingMessageQuestionCount: sql`max(0, ${projectionSessions.pendingMessageQuestionCount} + ${messageQuestionDelta})`,
      })
      .where(eq(projectionSessions.sessionId, sessionId))
      .run()
  }

  return { changed, countersChanged }
}

function rebuildSessionRequests(database: PlatformDatabase, sessionId: string) {
  database
    .delete(projectionSessionRequests)
    .where(eq(projectionSessionRequests.sessionId, sessionId))
    .run()
  database
    .update(projectionSessions)
    .set({
      pendingApprovalCount: 0,
      pendingUserInputCount: 0,
      pendingMessageQuestionCount: 0,
    })
    .where(eq(projectionSessions.sessionId, sessionId))
    .run()

  const rows = database.all<{ request_id: string }>(
    sql`SELECT DISTINCT request_id FROM projection_session_activities WHERE session_id = ${sessionId} AND request_id IS NOT NULL`,
  )
  if (rows.length === 0) return

  recomputeSessionRequestKeys(
    database,
    sessionId,
    rows.map((row) => row.request_id),
  )
}

/** Classifies existing request activities and rebuilds projected requests during schema upgrade. */
export function backfillSessionRequestProjections(database: PlatformDatabase) {
  const candidates = database
    .select({
      activityId: projectionSessionActivities.activityId,
      sessionId: projectionSessionActivities.sessionId,
      kind: projectionSessionActivities.kind,
      payloadJson: projectionSessionActivities.payloadJson,
    })
    .from(projectionSessionActivities)
    .where(inArray(projectionSessionActivities.kind, REQUEST_TRANSITION_ACTIVITY_KINDS))
    .all()

  const touchedSessions = new Set<string>()
  for (const row of candidates) {
    const classified = classifyRequestActivity(row.kind, parseActivityPayload(row.payloadJson))
    if (classified.requestId === null) continue
    database
      .update(projectionSessionActivities)
      .set({
        requestId: classified.requestId,
        requestTransition: classified.requestTransition,
      })
      .where(eq(projectionSessionActivities.activityId, row.activityId))
      .run()
    touchedSessions.add(row.sessionId)
  }

  database
    .update(projectionSessions)
    .set({
      pendingApprovalCount: 0,
      pendingUserInputCount: 0,
      pendingMessageQuestionCount: 0,
    })
    .run()

  for (const sessionId of touchedSessions) {
    rebuildSessionRequests(database, sessionId)
  }
}

export function lookupApprovalRequestState(
  database: PlatformDatabase,
  sessionId: string,
  requestId: string,
): ApprovalRequestState {
  const row = selectRequestRow(database, sessionId, requestId)
  if (!row) return { kind: 'unknown' }
  if (row.kind !== 'approval') {
    return row.state === 'ended' ? { kind: 'ended' } : { kind: 'unknown' }
  }
  return approvalStateFromRow(row)
}

export function createEmptyActiveRequests(): ActiveSessionRequests {
  return {
    activeApprovals: new Map(),
    activeUserInputs: new Map(),
  }
}

export function readActiveSessionRequests(
  database: PlatformDatabase,
  sessionId: string,
): ActiveSessionRequests {
  const active = createEmptyActiveRequests()
  for (const row of selectActiveRequestRows(database, sessionId)) addActiveRequestRow(active, row)
  return active
}

export function readActiveSessionRequestsForAllSessions(
  database: PlatformDatabase,
): Map<string, ActiveSessionRequests> {
  const rows = database
    .select()
    .from(projectionSessionRequests)
    .where(sql`${projectionSessionRequests.state} IN ('open', 'answering')`)
    .orderBy(
      asc(projectionSessionRequests.createdAt),
      asc(projectionSessionRequests.openingSequence),
      asc(projectionSessionRequests.requestId),
    )
    .all()

  const bySession = new Map<string, ActiveSessionRequests>()
  for (const row of rows) {
    let bucket = bySession.get(row.sessionId)
    if (!bucket) {
      bucket = createEmptyActiveRequests()
      bySession.set(row.sessionId, bucket)
    }
    addActiveRequestRow(bucket, row)
  }
  return bySession
}

export function readOutstandingRequests(
  database: PlatformDatabase,
  sessionId: string,
  latestTurn: Pick<OrchestrationLatestTurn, 'state' | 'turnId'> | null = null,
): OrchestrationOutstandingRequests {
  const approvals: OrchestrationPendingApproval[] = []
  const userInputs: OrchestrationPendingUserInput[] = []

  for (const row of selectActiveRequestRows(database, sessionId)) {
    if (row.kind === 'approval') {
      const approval = pendingApprovalFromRow(row, latestTurn)
      if (approval) approvals.push(approval)
      continue
    }
    const userInput = pendingUserInputFromRow(row)
    if (userInput) userInputs.push(userInput)
  }

  return { approvals, userInputs }
}

function selectActiveRequestRows(database: PlatformDatabase, sessionId: string) {
  return database
    .select()
    .from(projectionSessionRequests)
    .where(
      and(
        eq(projectionSessionRequests.sessionId, sessionId),
        sql`${projectionSessionRequests.state} IN ('open', 'answering')`,
      ),
    )
    .orderBy(
      asc(projectionSessionRequests.createdAt),
      asc(projectionSessionRequests.openingSequence),
      asc(projectionSessionRequests.requestId),
    )
    .all()
}

function classifyTransition(kind: string, payload: unknown): RequestTransition | null {
  switch (kind) {
    case 'approval.requested':
      return 'approval.open'
    case APPROVAL_ANSWER_SUBMITTED_KIND:
      return 'approval.answering'
    case 'approval.resolved':
      return 'approval.resolved'
    case 'provider.approval.respond.failed':
      return isRequestGone(payload) ? 'approval.failed-gone' : 'approval.failed-retryable'
    case 'user-input.requested':
      return 'user-input.open'
    case 'user-input.resolved':
      return 'user-input.resolved'
    case 'provider.user-input.respond.failed':
      return isRequestGone(payload) ? 'user-input.failed-gone' : 'user-input.failed-retryable'
    default:
      return null
  }
}

function isRequestGone(payload: unknown) {
  const record = payloadRecord(payload)
  return record?.code === REQUEST_GONE_ERROR_CODE
}

function selectRequestRow(
  database: PlatformDatabase,
  sessionId: string,
  requestId: string,
): ProjectionSessionRequestRow | undefined {
  return database
    .select()
    .from(projectionSessionRequests)
    .where(
      and(
        eq(projectionSessionRequests.sessionId, sessionId),
        eq(projectionSessionRequests.requestId, requestId),
      ),
    )
    .get()
}

function upsertRequestRow(database: PlatformDatabase, row: ProjectionSessionRequestRow) {
  database
    .insert(projectionSessionRequests)
    .values(row)
    .onConflictDoUpdate({
      target: [projectionSessionRequests.sessionId, projectionSessionRequests.requestId],
      set: {
        kind: row.kind,
        state: row.state,
        responseMode: row.responseMode,
        turnId: row.turnId,
        openingActivityId: row.openingActivityId,
        hasOpeningPayload: row.hasOpeningPayload,
        dismissibleMessageQuestion: row.dismissibleMessageQuestion,
        submittedDecision: row.submittedDecision,
        decidedDecision: row.decidedDecision,
        requestKind: row.requestKind,
        requestType: row.requestType,
        payloadJson: row.payloadJson,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        openingSequence: row.openingSequence,
        lastSequence: row.lastSequence,
      },
    })
    .run()
}

function probeLatestTransitions(
  database: PlatformDatabase,
  sessionId: string,
  requestId: string,
): Map<RequestTransition, ProbedActivityRow> {
  const branches = PROBE_TRANSITIONS.map(
    (transition) => sql`SELECT * FROM (
      SELECT activity_id, session_id, turn_id, kind, payload_json, sequence, created_at, request_transition
      FROM projection_session_activities
      WHERE session_id = ${sessionId} AND request_id = ${requestId} AND request_transition = ${transition}
      ORDER BY sequence DESC, created_at DESC, activity_id DESC
      LIMIT 1
    )`,
  )
  const rows = database.all<RawProbedRow>(sql.join(branches, sql.raw('\nUNION ALL\n')))
  const map = new Map<RequestTransition, ProbedActivityRow>()
  for (const raw of rows) {
    map.set(raw.request_transition, {
      activityId: raw.activity_id,
      sessionId: raw.session_id,
      turnId: raw.turn_id,
      kind: raw.kind,
      payloadJson: raw.payload_json,
      sequence: raw.sequence,
      createdAt: raw.created_at,
      requestTransition: raw.request_transition,
    })
  }
  return map
}

function computeProjectedRequestRow(
  database: PlatformDatabase,
  sessionId: string,
  requestId: string,
): ProjectionSessionRequestRow | null {
  const latestByTransition = probeLatestTransitions(database, sessionId, requestId)
  const latestState = maxTransitionRow(latestByTransition, STATE_SETTING_TRANSITIONS)
  if (!latestState) return null

  if (latestState.requestTransition.startsWith('approval.')) {
    return computeApprovalRequestRow(sessionId, requestId, latestState, latestByTransition)
  }
  return computeUserInputRequestRow(sessionId, requestId, latestState, latestByTransition)
}

function computeApprovalRequestRow(
  sessionId: string,
  requestId: string,
  latestState: ProbedActivityRow,
  latestByTransition: Map<RequestTransition, ProbedActivityRow>,
): ProjectionSessionRequestRow {
  const openingRow = latestByTransition.get('approval.open') ?? null
  const latestClose = maxTransitionRow(latestByTransition, APPROVAL_CLOSE_TRANSITIONS)
  const openingStillActive =
    openingRow !== null && (!latestClose || compareActivityPos(openingRow, latestClose) > 0)

  const stateInfo = resolveApprovalState(latestState, latestByTransition)
  const isActive = stateInfo.state === 'open' || stateInfo.state === 'answering'
  const openingPayload = openingRow ? parseActivityPayload(openingRow.payloadJson) : null
  const parsedOpening =
    openingRow !== null ? v.safeParse(approvalOpeningPayloadSchema, openingPayload) : null
  const hasOpeningPayload =
    parsedOpening !== null && parsedOpening.success && (!isActive || openingStillActive)

  const displayPayload =
    parsedOpening !== null && parsedOpening.success
      ? buildApprovalDisplayPayload(parsedOpening.output)
      : null
  const fallbackRecord = payloadRecord(
    openingRow ? openingPayload : parseActivityPayload(latestState.payloadJson),
  )

  const openingActivityId =
    !isActive || openingStillActive ? (openingRow?.activityId ?? null) : null

  return {
    sessionId,
    requestId,
    kind: 'approval',
    state: stateInfo.state,
    responseMode: null,
    turnId: openingRow?.turnId ?? latestState.turnId,
    openingActivityId,
    hasOpeningPayload,
    dismissibleMessageQuestion: false,
    submittedDecision: stateInfo.submittedDecision,
    decidedDecision: stateInfo.decidedDecision,
    requestKind: displayPayload?.requestKind ?? stringOrNull(fallbackRecord?.requestKind),
    requestType: displayPayload?.requestType ?? stringOrNull(fallbackRecord?.requestType),
    payloadJson: displayPayload ? JSON.stringify(displayPayload) : '{}',
    createdAt: openingRow?.createdAt ?? latestState.createdAt,
    updatedAt: stateInfo.updatedAt,
    openingSequence: openingRow?.sequence ?? latestState.sequence ?? 0,
    lastSequence: stateInfo.lastSequence,
  }
}

function resolveApprovalState(
  latestState: ProbedActivityRow,
  latestByTransition: Map<RequestTransition, ProbedActivityRow>,
): {
  readonly state: ProjectionSessionRequestRow['state']
  readonly submittedDecision: string | null
  readonly decidedDecision: string | null
  readonly updatedAt: string
  readonly lastSequence: number
} {
  if (latestState.requestTransition === 'approval.open') {
    return {
      state: 'open',
      submittedDecision: null,
      decidedDecision: null,
      updatedAt: latestState.createdAt,
      lastSequence: latestState.sequence ?? 0,
    }
  }
  if (latestState.requestTransition === 'approval.answering') {
    const retryable = latestByTransition.get('approval.failed-retryable')
    if (retryable && compareActivityPos(retryable, latestState) > 0) {
      return {
        state: 'open',
        submittedDecision: null,
        decidedDecision: null,
        updatedAt: retryable.createdAt,
        lastSequence: retryable.sequence ?? latestState.sequence ?? 0,
      }
    }
    const payload = payloadRecord(parseActivityPayload(latestState.payloadJson))
    return {
      state: 'answering',
      submittedDecision: String(payload?.decision),
      decidedDecision: null,
      updatedAt: latestState.createdAt,
      lastSequence: latestState.sequence ?? 0,
    }
  }
  if (latestState.requestTransition === 'approval.resolved') {
    const payload = payloadRecord(parseActivityPayload(latestState.payloadJson))
    const decided =
      typeof payload?.decision === 'string' &&
      payload.resolution !== 'ended' &&
      payload.resolution !== 'stale'
    return {
      state: decided ? 'decided' : 'ended',
      submittedDecision: null,
      decidedDecision: decided ? (payload.decision as string) : null,
      updatedAt: latestState.createdAt,
      lastSequence: latestState.sequence ?? 0,
    }
  }
  return {
    state: 'ended',
    submittedDecision: null,
    decidedDecision: null,
    updatedAt: latestState.createdAt,
    lastSequence: latestState.sequence ?? 0,
  }
}

function computeUserInputRequestRow(
  sessionId: string,
  requestId: string,
  latestState: ProbedActivityRow,
  latestByTransition: Map<RequestTransition, ProbedActivityRow>,
): ProjectionSessionRequestRow {
  const openingRow = latestByTransition.get('user-input.open') ?? null
  const isOpen = latestState.requestTransition === 'user-input.open'
  const openingPayload = openingRow ? parseActivityPayload(openingRow.payloadJson) : null
  const openingRecord = payloadRecord(openingPayload)
  const responseMode: 'native' | 'message' =
    openingRecord?.responseMode === 'message' ? 'message' : 'native'
  const dismissibleMessageQuestion =
    isOpen &&
    openingRow !== null &&
    v.safeParse(messageQuestionPayloadSchema, openingPayload).success
  const questions =
    isOpen && openingRow !== null ? parseUserInputQuestions(openingRecord?.questions) : []
  const displayPayload: UserInputDisplayPayload = { questions }

  return {
    sessionId,
    requestId,
    kind: 'user-input',
    state: isOpen ? 'open' : 'ended',
    responseMode,
    turnId: openingRow?.turnId ?? latestState.turnId,
    openingActivityId: openingRow?.activityId ?? null,
    hasOpeningPayload: isOpen && openingRow !== null,
    dismissibleMessageQuestion,
    submittedDecision: null,
    decidedDecision: null,
    requestKind: null,
    requestType: null,
    payloadJson: JSON.stringify(displayPayload),
    createdAt: openingRow?.createdAt ?? latestState.createdAt,
    updatedAt: latestState.createdAt,
    openingSequence: openingRow?.sequence ?? latestState.sequence ?? 0,
    lastSequence: latestState.sequence ?? 0,
  }
}

function rowCountContribution(
  row: ProjectionSessionRequestRow | null | undefined,
): RequestCountContribution {
  if (!row) return { approvals: 0, userInputs: 0, messageQuestions: 0 }
  if (row.state !== 'open' && row.state !== 'answering') {
    return { approvals: 0, userInputs: 0, messageQuestions: 0 }
  }
  if (row.kind === 'approval') {
    return { approvals: row.openingActivityId !== null ? 1 : 0, userInputs: 0, messageQuestions: 0 }
  }
  return {
    approvals: 0,
    userInputs: 1,
    messageQuestions: row.dismissibleMessageQuestion ? 1 : 0,
  }
}

function addActiveRequestRow(active: ActiveSessionRequests, row: ProjectionSessionRequestRow) {
  if (row.kind === 'approval') {
    const state = approvalStateFromRow(row)
    if (state.kind !== 'open' && state.kind !== 'answering') return
    active.activeApprovals.set(row.requestId, {
      state,
      hasOpeningPayload: row.hasOpeningPayload,
      request: {
        requestId: row.requestId,
        requestKind: row.requestKind ?? undefined,
        requestType: row.requestType ?? undefined,
        turnId: (row.turnId as TurnId | null) ?? null,
      },
    })
    return
  }

  const parsedPayload = parseActivityPayload(row.payloadJson) as UserInputDisplayPayload | null
  const questions = Array.isArray(parsedPayload?.questions) ? parsedPayload.questions : []
  active.activeUserInputs.set(row.requestId, {
    requestId: row.requestId as ApprovalRequestId,
    responseMode: row.responseMode === 'message' ? 'message' : 'native',
    dismissibleMessageQuestion: row.dismissibleMessageQuestion,
    questions,
    turnId: (row.turnId as TurnId | null) ?? null,
    openingActivityId: row.openingActivityId,
    createdAt: row.createdAt,
  })
}

function approvalStateFromRow(row: ProjectionSessionRequestRow): ApprovalRequestState {
  const turnId = (row.turnId as TurnId | null) ?? null
  if (row.state === 'open') return { kind: 'open', turnId }
  if (row.state === 'answering') {
    return { kind: 'answering', decision: row.submittedDecision ?? '', turnId }
  }
  if (row.state === 'decided') {
    return { kind: 'decided', decision: row.decidedDecision ?? '' }
  }
  return { kind: 'ended' }
}

function pendingApprovalFromRow(
  row: ProjectionSessionRequestRow,
  latestTurn: Pick<OrchestrationLatestTurn, 'state' | 'turnId'> | null,
): OrchestrationPendingApproval | null {
  if (!row.hasOpeningPayload) return null
  if (latestTurn && latestTurn.state !== 'running' && row.turnId === latestTurn.turnId) return null

  const parsedRequestId = v.safeParse(approvalRequestIdSchema, row.requestId)
  if (!parsedRequestId.success) return null
  const display = parseActivityPayload(row.payloadJson) as ApprovalDisplayPayload | null

  return {
    options: display?.options ?? DEFAULT_APPROVAL_OPTIONS.slice(),
    defaultToNo: display?.defaultToNo === true,
    createdAt: row.createdAt,
    args: display?.args ?? [],
    detail: display?.detail ?? null,
    requestId: parsedRequestId.output,
    requestKind: display?.requestKind ?? null,
    requestType: display?.requestType ?? null,
    turnId: (row.turnId as TurnId | null) ?? null,
    submittedDecision: row.state === 'answering' ? row.submittedDecision : null,
  }
}

function pendingUserInputFromRow(
  row: ProjectionSessionRequestRow,
): OrchestrationPendingUserInput | null {
  if (!row.hasOpeningPayload) return null
  const parsedRequestId = v.safeParse(approvalRequestIdSchema, row.requestId)
  if (!parsedRequestId.success) return null
  const display = parseActivityPayload(row.payloadJson) as UserInputDisplayPayload | null
  const questions = Array.isArray(display?.questions) ? display.questions : []
  if (questions.length === 0) return null

  return {
    responseMode: row.responseMode === 'message' ? 'message' : 'native',
    createdAt: row.createdAt,
    questions,
    requestId: parsedRequestId.output,
    turnId: (row.turnId as TurnId | null) ?? null,
  }
}

function buildApprovalDisplayPayload(
  payload: v.InferOutput<typeof approvalOpeningPayloadSchema>,
): ApprovalDisplayPayload {
  return {
    options: payload.options ?? DEFAULT_APPROVAL_OPTIONS.slice(),
    defaultToNo: payload.defaultToNo === true,
    args: Object.entries(payload.args ?? {}),
    detail: nonEmptyText(payload.detail),
    requestKind: approvalKind(payload.requestKind, payload.requestType),
    requestType: nonEmptyText(payload.requestType),
  }
}

function approvalKind(
  requestKind: string | null | undefined,
  requestType: string | null | undefined,
): OrchestrationPendingApprovalKind | null {
  if (
    requestKind === 'command' ||
    requestKind === 'file-change' ||
    requestKind === 'file-read' ||
    requestKind === 'app-access'
  ) {
    return requestKind
  }
  switch (requestType) {
    case 'mcp_elicitation_approval':
      return 'app-access'
    case 'apply_patch_approval':
    case 'file_change_approval':
      return 'file-change'
    case 'command_execution_approval':
    case 'dynamic_tool_call':
    case 'exec_command_approval':
      return 'command'
    case 'file_read_approval':
      return 'file-read'
    default:
      return null
  }
}

function parseUserInputQuestions(rawQuestions: unknown): UserInputQuestion[] {
  if (!Array.isArray(rawQuestions)) return []
  const questions: UserInputQuestion[] = []
  for (const raw of rawQuestions) {
    const parsed = v.safeParse(userInputQuestionSchema, raw)
    if (!parsed.success) continue
    questions.push(parsed.output)
  }
  return questions
}

function maxTransitionRow(
  byTransition: Map<RequestTransition, ProbedActivityRow>,
  transitions: readonly RequestTransition[],
): ProbedActivityRow | null {
  let latest: ProbedActivityRow | null = null
  for (const transition of transitions) {
    const candidate = byTransition.get(transition)
    if (!candidate) continue
    if (!latest || compareActivityPos(candidate, latest) > 0) latest = candidate
  }
  return latest
}

function compareActivityPos(
  left: {
    readonly sequence: number | null
    readonly createdAt: string
    readonly activityId: string
  },
  right: {
    readonly sequence: number | null
    readonly createdAt: string
    readonly activityId: string
  },
) {
  if (left.sequence !== right.sequence) {
    if (left.sequence === null) return -1
    if (right.sequence === null) return 1
    return left.sequence - right.sequence
  }
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  if (left.activityId === right.activityId) return 0
  return left.activityId < right.activityId ? -1 : 1
}

function payloadRecord(payload: unknown): Record<string, unknown> | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  return payload as Record<string, unknown>
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}
