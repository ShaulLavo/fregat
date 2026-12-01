import * as v from 'valibot'
import { sessionLifecycleResultSchema } from './session-lifecycle'
import {
  commandIdSchema,
  environmentIdSchema,
  projectIdSchema,
  worktreeIdSchema,
  sessionIdSchema,
} from './chat-ids'
import {
  isoDateTimeSchema,
  nonNegativeIntegerSchema,
  trimmedNonEmptyStringSchema,
} from './chat-model'
import { clientOrchestrationCommandSchema } from './orchestration-commands'
import { serverUpdateSchema } from './server-update'
import {
  ORCHESTRATION_SESSION_DETAIL_MAX_PAGE_SIZE,
  orchestrationRewindOutcomeResultSchema,
  orchestrationSessionCheckpointsResultSchema,
  orchestrationSessionDetailPageResultSchema,
  orchestrationStreamFrameSchema,
  orchestrationTimelineCursorSchema,
  projectRegistrationResultSchema,
} from './orchestration-snapshots'

/**
 * Bumped whenever a shape in this file changes in a way an older peer cannot
 * read. The server reports it in the connection handshake so a client built
 * against a different protocol detects the skew on connect instead of failing
 * later on a frame it cannot parse.
 *
 * 2 — added the `sessionDetailPage` request.
 * 3 — dropped the `shellSnapshot` and `sessionDetailSnapshot` requests.
 * 4 — added the durable environment identity to the handshake.
 * 8 — added the client `presence` message.
 * 9 — added the `server.update` push (staged release, restart phase, live check).
 * 10 — cut over to multiplexed scoped projected streams (`subscribeStream` +
 *      `subscription.interest`), generation-checked keyset history pages,
 *      `sessionCheckpoints`, and `rewindOutcome`; removed `replayEvents` and
 *      raw public event streams.
 */
export const ORCHESTRATION_WS_PROTOCOL_VERSION = 10

/**
 * How far behind the server's head a subscriber's cursor may be and still be
 * resumed by replay. Past this gap a single snapshot is both cheaper and
 * bounded, so the server resets the client instead of replaying unbounded
 * history.
 */
export const ORCHESTRATION_RESUME_MAX_GAP = 1_000

/**
 * Bounds on server-side session search. The server's SQLite client is
 * synchronous and single-connection, so both the scan input and the response
 * size are bounded: an unbounded search is a request-shaped way for one client
 * to monopolize that connection for every other request in the process.
 */
export const ORCHESTRATION_SESSION_SEARCH_MIN_QUERY_LENGTH = 2
export const ORCHESTRATION_SESSION_SEARCH_MAX_QUERY_LENGTH = 200
export const ORCHESTRATION_SESSION_SEARCH_DEFAULT_LIMIT = 20
export const ORCHESTRATION_SESSION_SEARCH_MAX_LIMIT = 50

/** Long enough to read the phrase in context, short enough that fifty of them stay one frame. */
export const ORCHESTRATION_SESSION_SEARCH_SNIPPET_MAX_LENGTH = 240

export const orchestrationSessionSearchSourceSchema = v.picklist(['user', 'assistant'])

export const orchestrationSearchSessionsInputSchema = v.object({
  query: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(ORCHESTRATION_SESSION_SEARCH_MIN_QUERY_LENGTH),
    v.maxLength(ORCHESTRATION_SESSION_SEARCH_MAX_QUERY_LENGTH),
  ),
  limit: v.optional(
    v.pipe(
      nonNegativeIntegerSchema,
      v.minValue(1),
      v.maxValue(ORCHESTRATION_SESSION_SEARCH_MAX_LIMIT),
    ),
    ORCHESTRATION_SESSION_SEARCH_DEFAULT_LIMIT,
  ),
})

/**
 * One match per session, not per message: the answer to "where did I discuss X"
 * is a session, and a session that says X forty times would otherwise bury every
 * other session out of the bounded result.
 */
export const orchestrationSessionSearchMatchSchema = v.object({
  sessionId: sessionIdSchema,
  projectId: projectIdSchema,
  worktreeId: worktreeIdSchema,
  source: orchestrationSessionSearchSourceSchema,
  snippet: v.pipe(v.string(), v.maxLength(ORCHESTRATION_SESSION_SEARCH_SNIPPET_MAX_LENGTH)),
  messageCreatedAt: isoDateTimeSchema,
})

export const orchestrationSearchSessionsResultSchema = v.object({
  matches: v.array(orchestrationSessionSearchMatchSchema),
})

export const orchestrationWsRequestIdSchema = trimmedNonEmptyStringSchema
export const orchestrationWsSubscriptionIdSchema = trimmedNonEmptyStringSchema

/**
 * The wire form of a generation-checked backwards keyset page read. Cursor and
 * limit carry no defaults here so the frame states exactly what the client asked.
 */
export const orchestrationWsSessionDetailPageInputSchema = v.object({
  sessionId: sessionIdSchema,
  historyGeneration: nonNegativeIntegerSchema,
  before: v.nullish(orchestrationTimelineCursorSchema),
  limit: v.optional(
    v.pipe(
      nonNegativeIntegerSchema,
      v.minValue(1),
      v.maxValue(ORCHESTRATION_SESSION_DETAIL_MAX_PAGE_SIZE),
    ),
  ),
})

export const orchestrationWsSessionCheckpointsInputSchema = v.object({
  sessionId: sessionIdSchema,
  beforeTurnCount: v.nullish(nonNegativeIntegerSchema),
  limit: v.optional(
    v.pipe(
      nonNegativeIntegerSchema,
      v.minValue(1),
      v.maxValue(ORCHESTRATION_SESSION_DETAIL_MAX_PAGE_SIZE),
    ),
  ),
})

export const orchestrationWsRewindOutcomeInputSchema = v.object({
  sessionId: sessionIdSchema,
  commandId: commandIdSchema,
})

export const orchestrationWsRequestSchema = v.variant('method', [
  v.object({
    kind: v.literal('request'),
    requestId: orchestrationWsRequestIdSchema,
    method: v.literal('dispatchCommand'),
    command: clientOrchestrationCommandSchema,
  }),
  v.object({
    kind: v.literal('request'),
    requestId: orchestrationWsRequestIdSchema,
    method: v.literal('sessionDetailPage'),
    input: orchestrationWsSessionDetailPageInputSchema,
  }),
  v.object({
    kind: v.literal('request'),
    requestId: orchestrationWsRequestIdSchema,
    method: v.literal('sessionCheckpoints'),
    input: orchestrationWsSessionCheckpointsInputSchema,
  }),
  v.object({
    kind: v.literal('request'),
    requestId: orchestrationWsRequestIdSchema,
    method: v.literal('rewindOutcome'),
    input: orchestrationWsRewindOutcomeInputSchema,
  }),
  v.object({
    kind: v.literal('request'),
    requestId: orchestrationWsRequestIdSchema,
    method: v.literal('serverConfig'),
  }),
])

export const orchestrationSessionInterestSchema = v.object({
  sessionId: sessionIdSchema,
  interestGeneration: nonNegativeIntegerSchema,
  afterSequence: v.optional(nonNegativeIntegerSchema, 0),
})

export const orchestrationWsSubscribeSchema = v.object({
  kind: v.literal('subscribe'),
  subscriptionId: orchestrationWsSubscriptionIdSchema,
  method: v.literal('subscribeStream'),
  shellAfterSequence: v.optional(nonNegativeIntegerSchema, 0),
  sessions: v.optional(v.array(orchestrationSessionInterestSchema), []),
})

export const orchestrationWsSubscriptionInterestSchema = v.object({
  kind: v.literal('subscription.interest'),
  subscriptionId: orchestrationWsSubscriptionIdSchema,
  add: v.optional(v.array(orchestrationSessionInterestSchema), []),
  remove: v.optional(v.array(sessionIdSchema), []),
})

export const orchestrationWsUnsubscribeSchema = v.object({
  kind: v.literal('unsubscribe'),
  subscriptionId: orchestrationWsSubscriptionIdSchema,
})

export const orchestrationWsPingSchema = v.object({
  kind: v.literal('ping'),
  requestId: orchestrationWsRequestIdSchema,
})

/** Whether the client's window is visible and focused. The server holds push notices while one is. */
const orchestrationWsPresenceSchema = v.object({
  kind: v.literal('presence'),
  focused: v.boolean(),
})

const orchestrationWsSubscriptionAckSchema = v.object({
  kind: v.literal('subscription.ack'),
  subscriptionId: orchestrationWsSubscriptionIdSchema,
  deliveryId: nonNegativeIntegerSchema,
})

export const orchestrationWsClientMessageSchema = v.union([
  orchestrationWsSubscriptionAckSchema,
  orchestrationWsSubscriptionInterestSchema,
  orchestrationWsRequestSchema,
  orchestrationWsSubscribeSchema,
  orchestrationWsUnsubscribeSchema,
  orchestrationWsPingSchema,
  orchestrationWsPresenceSchema,
])

export const orchestrationWsErrorSchema = v.object({
  code: v.optional(v.string()),
  // Present when the server holds a durable rejection for this exact command.
  commandReceipt: v.optional(v.literal('rejected')),
  message: v.string(),
  name: v.optional(v.string()),
  status: v.optional(nonNegativeIntegerSchema),
})

export const orchestrationWsServerConfigSchema = v.object({
  environmentId: environmentIdSchema,
  protocolVersion: nonNegativeIntegerSchema,
  serverVersion: trimmedNonEmptyStringSchema,
  /** New per process: a change means the server restarted and cursors are stale. */
  serverInstanceId: trimmedNonEmptyStringSchema,
  startedAt: isoDateTimeSchema,
  capabilities: v.object({
    resume: v.boolean(),
    synchronizedMarker: v.boolean(),
  }),
  limits: v.object({
    resumeMaxGap: nonNegativeIntegerSchema,
  }),
})

/** Pushed by the server as the first frame on an authenticated connection. */
export const orchestrationWsConnectedMessageSchema = v.object({
  kind: v.literal('connected'),
  config: orchestrationWsServerConfigSchema,
})

export const orchestrationWsResponseMessageSchema = v.variant('ok', [
  v.object({
    kind: v.literal('response'),
    requestId: orchestrationWsRequestIdSchema,
    ok: v.literal(true),
    data: v.unknown(),
  }),
  v.object({
    kind: v.literal('response'),
    requestId: orchestrationWsRequestIdSchema,
    ok: v.literal(false),
    error: orchestrationWsErrorSchema,
  }),
])

// Repeated command ids retain their committed sequence and receipt.
// Lifecycle receipts carry the original state and identity used by guarded Undo/Redo.
export const orchestrationDispatchResultSchema = v.object({
  deduped: v.boolean(),
  sequence: nonNegativeIntegerSchema,
  result: v.nullable(projectRegistrationResultSchema),
  lifecycle: v.optional(sessionLifecycleResultSchema),
})

export const ORCHESTRATION_WS_RESULTS = {
  dispatchCommand: orchestrationDispatchResultSchema,
  rewindOutcome: orchestrationRewindOutcomeResultSchema,
  serverConfig: orchestrationWsServerConfigSchema,
  sessionCheckpoints: orchestrationSessionCheckpointsResultSchema,
  sessionDetailPage: orchestrationSessionDetailPageResultSchema,
} satisfies Record<OrchestrationWsRequest['method'], v.GenericSchema>

export const orchestrationWsSubscriptionItemSchema = orchestrationStreamFrameSchema

export const orchestrationWsSubscriptionNextMessageSchema = v.object({
  kind: v.literal('subscription.next'),
  deliveryId: nonNegativeIntegerSchema,
  subscriptionId: orchestrationWsSubscriptionIdSchema,
  item: orchestrationWsSubscriptionItemSchema,
})

export const orchestrationWsSubscriptionErrorMessageSchema = v.object({
  kind: v.literal('subscription.error'),
  subscriptionId: orchestrationWsSubscriptionIdSchema,
  error: orchestrationWsErrorSchema,
})

export const orchestrationWsSubscriptionCompleteMessageSchema = v.object({
  kind: v.literal('subscription.complete'),
  subscriptionId: orchestrationWsSubscriptionIdSchema,
})

export const orchestrationWsPongMessageSchema = v.object({
  kind: v.literal('pong'),
  requestId: orchestrationWsRequestIdSchema,
})

/** The server's staged-update state, sent after `connected` and on every change (Plan 148). */
export const orchestrationWsServerUpdateMessageSchema = v.object({
  kind: v.literal('server.update'),
  update: serverUpdateSchema,
})

export const orchestrationWsServerMessageSchema = v.union([
  orchestrationWsConnectedMessageSchema,
  orchestrationWsResponseMessageSchema,
  orchestrationWsSubscriptionNextMessageSchema,
  orchestrationWsSubscriptionErrorMessageSchema,
  orchestrationWsSubscriptionCompleteMessageSchema,
  orchestrationWsPongMessageSchema,
  orchestrationWsServerUpdateMessageSchema,
])

export type OrchestrationSearchSessionsInput = v.InferInput<
  typeof orchestrationSearchSessionsInputSchema
>
export type OrchestrationSearchSessionsResult = v.InferOutput<
  typeof orchestrationSearchSessionsResultSchema
>
export type OrchestrationSessionSearchMatch = v.InferOutput<
  typeof orchestrationSessionSearchMatchSchema
>
export type OrchestrationSessionSearchSource = v.InferOutput<
  typeof orchestrationSessionSearchSourceSchema
>
export type OrchestrationSessionInterest = v.InferOutput<typeof orchestrationSessionInterestSchema>
export type OrchestrationWsClientMessage = v.InferOutput<typeof orchestrationWsClientMessageSchema>
export type OrchestrationWsConnectedMessage = v.InferOutput<
  typeof orchestrationWsConnectedMessageSchema
>
export type OrchestrationWsError = v.InferOutput<typeof orchestrationWsErrorSchema>
export type OrchestrationWsSessionDetailPageInput = v.InferOutput<
  typeof orchestrationWsSessionDetailPageInputSchema
>
export type OrchestrationWsSessionCheckpointsInput = v.InferOutput<
  typeof orchestrationWsSessionCheckpointsInputSchema
>
export type OrchestrationWsRewindOutcomeInput = v.InferOutput<
  typeof orchestrationWsRewindOutcomeInputSchema
>
export type OrchestrationWsRequest = v.InferOutput<typeof orchestrationWsRequestSchema>
export type OrchestrationWsRequestId = v.InferOutput<typeof orchestrationWsRequestIdSchema>
export type OrchestrationDispatchResult = v.InferOutput<typeof orchestrationDispatchResultSchema>
/** The single request variant for one method — what a caller builds and sends. */
export type OrchestrationWsRequestOf<M extends OrchestrationWsRequest['method']> = Extract<
  OrchestrationWsRequest,
  { method: M }
>
type OrchestrationWsResults = {
  [M in OrchestrationWsRequest['method']]: v.InferOutput<(typeof ORCHESTRATION_WS_RESULTS)[M]>
}
export type OrchestrationWsResult<M extends OrchestrationWsRequest['method']> =
  OrchestrationWsResults[M]
export type OrchestrationWsResponseMessage = v.InferOutput<
  typeof orchestrationWsResponseMessageSchema
>
export type OrchestrationWsServerConfig = v.InferOutput<typeof orchestrationWsServerConfigSchema>
export type OrchestrationWsServerMessage = v.InferOutput<typeof orchestrationWsServerMessageSchema>
export type OrchestrationWsSubscribe = v.InferOutput<typeof orchestrationWsSubscribeSchema>
export type OrchestrationWsSubscriptionInterest = v.InferOutput<
  typeof orchestrationWsSubscriptionInterestSchema
>
export type OrchestrationWsSubscriptionId = v.InferOutput<
  typeof orchestrationWsSubscriptionIdSchema
>
export type OrchestrationWsSubscriptionItem = v.InferOutput<
  typeof orchestrationWsSubscriptionItemSchema
>
