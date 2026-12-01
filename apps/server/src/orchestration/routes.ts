import { Elysia } from 'elysia'
import * as v from 'valibot'
import {
  ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  worktreeIdSchema,
  providerInstanceIdSchema,
  orchestrationSearchSessionsInputSchema,
  clientOrchestrationCommandSchema,
  orchestrationReplayEventsInputSchema,
  orchestrationRevertCheckpointHunkInputSchema,
  sessionIdSchema,
  modelSelectionSchema,
  commandIdSchema,
} from '@workspace/contracts'

import type { OrchestrationEngine } from './engine'
import type { OrchestrationCheckpointDiffQuery } from './checkpoints/checkpoint-diff-query'
import type { OrchestrationCheckpointHunks } from './checkpoints/checkpoint-hunks'
import type { OrchestrationSessionSearchQuery } from './session-lifecycle/session-search-query'
import { observeRequestOperation } from '../observability'
import { chatOperationContext } from '../observability/chat-pipeline'
import { orchestrationReplaySummary } from '@workspace/contracts'

const sessionDetailQuerySchema = v.object({
  sessionId: sessionIdSchema,
})

const turnCountQueryValueSchema = v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(0))

/** Query strings arrive as text; only the exact "true" opts in. */
const booleanQueryValueSchema = v.pipe(
  v.string(),
  v.transform((value) => value === 'true'),
)

const turnDiffQuerySchema = v.object({
  fromTurnCount: turnCountQueryValueSchema,
  ignoreWhitespace: v.optional(booleanQueryValueSchema),
  sessionId: sessionIdSchema,
  toTurnCount: turnCountQueryValueSchema,
})

const checkpointHunksQuerySchema = v.object({
  sessionId: sessionIdSchema,
  turnCount: turnCountQueryValueSchema,
})

const fullSessionDiffQuerySchema = v.object({
  ignoreWhitespace: v.optional(booleanQueryValueSchema),
  sessionId: sessionIdSchema,
  toTurnCount: turnCountQueryValueSchema,
})

const sessionCheckpointsQuerySchema = v.object({
  sessionId: sessionIdSchema,
  beforeTurnCount: v.optional(turnCountQueryValueSchema),
  limit: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1), v.maxValue(1000))),
})

const rewindOutcomeQuerySchema = v.object({
  sessionId: sessionIdSchema,
  commandId: commandIdSchema,
})

export function orchestrationRoutes(
  engine: OrchestrationEngine,
  checkpointDiff: OrchestrationCheckpointDiffQuery,
  sessionSearch: OrchestrationSessionSearchQuery,
  checkpointHunks: OrchestrationCheckpointHunks,
) {
  return new Elysia({ name: 'orchestration-routes' }).group('/orchestration', (app) =>
    app
      .get('/session-import', () => engine.sessionImportSources())
      .post(
        '/pull-request-session',
        ({ body, request, server }) => {
          server?.timeout(request, 0)
          const { waitForCheckout, ...input } = body
          return engine.startPullRequestSession(input, { signal: request.signal, waitForCheckout })
        },
        {
          body: v.object({
            commandId: commandIdSchema,
            worktreeId: worktreeIdSchema,
            reference: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2048)),
            modelSelection: modelSelectionSchema,
            waitForCheckout: v.optional(v.boolean()),
          }),
        },
      )
      .post(
        '/session-import',
        ({ body, request, server }) => {
          // A local history import can outlast Bun's idle HTTP timeout.
          server?.timeout(request, 0)
          return observeRequestOperation(
            chatOperationContext('orchestration.session_import', {
              providerInstanceId: body.providerInstanceId,
            }),
            () => engine.importSessions(body.providerInstanceId),
            (result) => ({
              scanned: result.scanned,
              imported: result.imported,
              refreshed: result.refreshed,
              messageCount: result.messages,
              failureCount: result.failures.length,
              skipped: result.skipped,
            }),
          )
        },
        { body: v.object({ providerInstanceId: providerInstanceIdSchema }) },
      )
      .post(
        '/commands',
        ({ body }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.commands', {
              commandId: body.commandId,
              commandType: body.type,
            }),
            async () => engine.dispatchClientCommand(body),
            (result) => ({
              deduped: result.deduped,
              sequence: result.sequence,
            }),
          ),
        {
          body: clientOrchestrationCommandSchema,
        },
      )
      .get(
        '/worktree-cleanup-preview',
        ({ query }) => engine.worktreeCleanupPreview(query.worktreeId),
        {
          query: v.object({ worktreeId: worktreeIdSchema }),
        },
      )
      .get(
        '/worktree-missing-preview',
        ({ query }) => engine.worktreeMissingPreview(query.worktreeId),
        {
          query: v.object({ worktreeId: worktreeIdSchema }),
        },
      )
      .get('/shell-snapshot', () =>
        observeRequestOperation(
          chatOperationContext('orchestration.shell_snapshot'),
          async () => engine.shellSnapshot(),
          (snapshot) => ({
            projectCount: snapshot.projects.length,
            snapshotSequence: snapshot.snapshotSequence,
            sessionCount: snapshot.sessions.length,
          }),
        ),
      )
      .get(
        '/session-detail',
        ({ query }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.session_detail_snapshot', {
              sessionId: query.sessionId,
            }),
            async () => engine.sessionDetailSnapshot(query.sessionId),
            (snapshot) => ({
              activityCount: snapshot.session.activities.length,
              // A full window means the session is longer than the snapshot: the
              // rest is reachable only if the client pages backwards, so these
              // are the fields that tell a truncated timeline from a short one.
              activityWindowFull:
                snapshot.session.activities.length === ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
              messageCount: snapshot.session.messages.length,
              messageWindowFull:
                snapshot.session.messages.length === ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
              snapshotSequence: snapshot.snapshotSequence,
              windowSize: ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
            }),
          ),
        {
          query: sessionDetailQuerySchema,
        },
      )
      .get(
        '/session-checkpoints',
        ({ query }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.session_checkpoints', {
              sessionId: query.sessionId,
            }),
            async () =>
              engine.sessionCheckpoints({
                sessionId: query.sessionId,
                beforeTurnCount: query.beforeTurnCount ?? null,
                limit: query.limit,
              }),
            (result) => ({
              checkpointCount: result.checkpoints.length,
              hasEarlier: result.hasEarlier,
              historyGeneration: result.historyGeneration,
            }),
          ),
        { query: sessionCheckpointsQuerySchema },
      )
      .get(
        '/rewind-outcome',
        ({ query }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.rewind_outcome', {
              sessionId: query.sessionId,
              commandId: query.commandId,
            }),
            async () => engine.rewindOutcome(query),
            (result) => ({
              status: result.outcome?.status ?? 'missing',
              snapshotSequence: result.snapshotSequence,
            }),
          ),
        { query: rewindOutcomeQuerySchema },
      )
      .get(
        '/session-transcript',
        ({ query }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.session_transcript', {
              sessionId: query.sessionId,
            }),
            async () => engine.sessionTranscript(query.sessionId),
            (transcript) => ({
              activityCount: transcript.session.activities.length,
              messageCount: transcript.session.messages.length,
              proposedPlanCount: transcript.proposedPlans.length,
            }),
          ),
        {
          query: sessionDetailQuerySchema,
        },
      )
      .post(
        '/session-search',
        ({ body }) =>
          observeRequestOperation(
            // The query text is user content and stays off the wide event; its
            // length is what explains a slow scan or a bounds rejection.
            chatOperationContext('orchestration.session_search', {
              limit: body.limit,
              queryLength: body.query.length,
            }),
            async () => {
              await engine.ready
              return sessionSearch.search(body)
            },
            (result) => ({ matchCount: result.matches.length }),
          ),
        {
          body: orchestrationSearchSessionsInputSchema,
        },
      )
      .get(
        '/turn-diff',
        ({ query }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.turn_diff', {
              fromTurnCount: query.fromTurnCount,
              ignoreWhitespace: query.ignoreWhitespace ?? false,
              sessionId: query.sessionId,
              toTurnCount: query.toTurnCount,
            }),
            async () => {
              await engine.ready
              return checkpointDiff.turnDiff(query)
            },
            (diffs) => ({ diffCount: diffs.length }),
          ),
        {
          query: turnDiffQuerySchema,
        },
      )
      .get(
        '/checkpoint-hunks',
        ({ query }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.checkpoint_hunks', {
              sessionId: query.sessionId,
              turnCount: query.turnCount,
            }),
            async () => {
              await engine.ready
              return checkpointHunks.states(query)
            },
            (hunks) => ({
              hunkCount: hunks.length,
              revertedCount: hunks.filter((hunk) => hunk.state === 'reverted').length,
              changedCount: hunks.filter((hunk) => hunk.state === 'changed').length,
            }),
          ),
        { query: checkpointHunksQuerySchema },
      )
      .post(
        '/checkpoint-hunks/revert',
        ({ body }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.checkpoint_hunk_revert', {
              reapply: body.reapply ?? false,
              sessionId: body.sessionId,
              turnCount: body.turnCount,
              whole: body.hunkId === null,
            }),
            async () => {
              await engine.ready
              return checkpointHunks.revert(body)
            },
            (status) => ({ changedFileCount: status.files.length }),
          ),
        { body: orchestrationRevertCheckpointHunkInputSchema },
      )
      .get(
        '/full-session-diff',
        ({ query }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.full_session_diff', {
              ignoreWhitespace: query.ignoreWhitespace ?? false,
              sessionId: query.sessionId,
              toTurnCount: query.toTurnCount,
            }),
            async () => {
              await engine.ready
              return checkpointDiff.fullSessionDiff(query)
            },
            (diffs) => ({ diffCount: diffs.length }),
          ),
        {
          query: fullSessionDiffQuerySchema,
        },
      )
      .post(
        '/replay',
        ({ body }) =>
          observeRequestOperation(
            chatOperationContext('orchestration.replay', orchestrationReplaySummary(body)),
            async () => engine.replay(body),
            (result) => ({
              eventCount: result.events.length,
              maxSequence: result.events.at(-1)?.sequence ?? body.afterSequence,
            }),
          ),
        {
          body: orchestrationReplayEventsInputSchema,
        },
      ),
  )
}
