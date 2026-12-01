import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { unpackSessionDetail } from './session-detail-helpers'
import { Elysia } from 'elysia'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE,
  ORCHESTRATION_SESSION_SEARCH_MAX_QUERY_LENGTH,
  ORCHESTRATION_SESSION_SEARCH_SNIPPET_MAX_LENGTH,
  type OrchestrationSearchSessionsResult,
} from '@workspace/contracts'
import { createMetadataDatabase, type MetadataDatabaseHandle } from '../../db/client'
import { initializePlatformDatabase } from '../../db/initialize'
import {
  escapeLikePattern,
  formatFtsTrigramPhrase,
  MESSAGE_SEARCH_FTS_TABLE,
} from '../../db/message-search-index'
import { projectionSessionMessages } from '../../db/schema'
import { createWorkspacePaths } from '../../fs/path'
import { GitService } from '../../git/service'
import { OrchestrationCheckpointHunks } from '../checkpoints/checkpoint-hunks'
import { OrchestrationCheckpointDiffQuery } from '../checkpoints/checkpoint-diff-query'
import { OrchestrationEngine } from '../engine'
import { OrchestrationEventStore, type OrchestrationDatabase } from '../event-store'
import { OrchestrationProjectionPipeline } from '../projection-pipeline'
import { orchestrationRoutes } from '../routes'
import {
  INDEXED_SESSION_SEARCH_SQL,
  LITERAL_SESSION_SEARCH_SQL,
  OrchestrationSessionSearchQuery,
} from '../session-lifecycle/session-search-query'
import {
  createProjectionFixture,
  pendingEvent,
  PROJECT_ID,
  SESSION_ID,
  sessionBootstrapEvents,
  turnDiffCompletedEvent,
  turnStartEvent,
} from './factories/projection'
import {
  searchMessageEvent,
  searchSessionCreatedEvent,
  searchSessionDeletedEvent,
} from './factories/session-search'

const NOISE_MESSAGE_COUNT = 260
const BURIED_AT = '2026-05-24T00:01:00.000Z'
const BURIED_TEXT = 'Long ago we settled on a pelican crossing for the north intersection.'
const RECENT_SESSION_MATCH_AT = '2026-05-25T02:00:00.000Z'
const NEWEST_SESSION_MATCH_AT = '2026-05-26T00:30:00.000Z'
const LONG_MESSAGE_MATCH = 'a wombat appeared here'

let fixture: ReturnType<typeof createProjectionFixture>
let search: OrchestrationSessionSearchQuery
let app: ReturnType<typeof createSearchApp>

beforeAll(() => {
  fixture = createProjectionFixture()
  fixture.pipeline.applyEvents(fixture.append(seedEvents()))
  search = new OrchestrationSessionSearchQuery(fixture.database)
  app = createSearchApp(fixture.database, search)
})

afterAll(() => {
  fixture.close()
})

describe('orchestration session search', () => {
  it('finds a phrase in a message the session detail window no longer carries', () => {
    const detail = unpackSessionDetail(fixture.snapshots.sessionDetailSnapshot(SESSION_ID))
    expect(detail.session.messages).toHaveLength(ORCHESTRATION_SESSION_DETAIL_PAGE_SIZE)
    expect(detail.session.messages.some((message) => message.text === BURIED_TEXT)).toBe(false)

    const matches = search.search({ query: 'pelican crossing' }).matches

    expect(matches).toEqual([
      {
        messageCreatedAt: BURIED_AT,
        projectId: PROJECT_ID,
        worktreeId: '20000000-0000-4000-8000-000000000001',
        snippet: BURIED_TEXT,
        source: 'assistant',
        sessionId: SESSION_ID,
      },
    ])
  })

  it('collapses a session to its newest hit and orders sessions by it', () => {
    const matches = search.search({ query: 'pelican' }).matches

    expect(matches.map((match) => match.sessionId)).toEqual([
      '287d7571-b9f0-5489-8ea1-7dc0decb92ee',
      '19e557ea-fa7c-515a-9051-e990f8aa54c6',
      SESSION_ID,
    ])
    expect(matches.map((match) => match.messageCreatedAt)).toEqual([
      NEWEST_SESSION_MATCH_AT,
      RECENT_SESSION_MATCH_AT,
      BURIED_AT,
    ])
  })

  it('bounds the result to the requested limit', () => {
    expect(search.search({ limit: 2, query: 'pelican' }).matches).toHaveLength(2)
    expect(
      search.search({ limit: 1, query: 'pelican' }).matches.map((match) => match.sessionId),
    ).toEqual(['287d7571-b9f0-5489-8ea1-7dc0decb92ee'])
  })

  it('windows the snippet around the match and caps its length', () => {
    const matches = search.search({ query: 'wombat' }).matches
    expect(matches).toHaveLength(1)

    const snippet = matches[0]?.snippet ?? ''
    expect(snippet.length).toBeLessThanOrEqual(ORCHESTRATION_SESSION_SEARCH_SNIPPET_MAX_LENGTH)
    expect(snippet).toContain(LONG_MESSAGE_MATCH)
    expect(snippet.startsWith('…')).toBe(true)
  })

  it('treats LIKE wildcards as literal text', () => {
    expect(search.search({ query: '%%' }).matches).toEqual([])
    expect(search.search({ query: '_'.repeat(20) }).matches).toEqual([])
    expect(
      search.search({ query: '%'.repeat(ORCHESTRATION_SESSION_SEARCH_MAX_QUERY_LENGTH) }).matches,
    ).toEqual([])
  })

  it('rejects an out-of-bounds query before it reaches the database', () => {
    expect(() =>
      search.search({ query: 'x'.repeat(ORCHESTRATION_SESSION_SEARCH_MAX_QUERY_LENGTH + 1) }),
    ).toThrow()
    expect(() => search.search({ query: 'x' })).toThrow()
    expect(() => search.search({ limit: 5_000, query: 'pelican' })).toThrow()
  })

  it('answers over the route and stays usable after a rejected query', async () => {
    const rejected = await postSearch({
      query: 'x'.repeat(ORCHESTRATION_SESSION_SEARCH_MAX_QUERY_LENGTH + 1),
    })
    expect(rejected.status).toBe(422)

    const response = await postSearch({ limit: 2, query: 'pelican' })
    expect(response.status).toBe(200)

    const payload = (await response.json()) as OrchestrationSearchSessionsResult
    expect(payload.matches.map((match) => match.sessionId)).toEqual([
      '287d7571-b9f0-5489-8ea1-7dc0decb92ee',
      '19e557ea-fa7c-515a-9051-e990f8aa54c6',
    ])
  })
})

const ownedFixtures: ReturnType<typeof createProjectionFixture>[] = []
const ownedHandles: MetadataDatabaseHandle[] = []
const ownedDirs: string[] = []

afterEach(() => {
  for (const owned of ownedFixtures.splice(0)) owned.close()
  for (const handle of ownedHandles.splice(0)) handle.close()
  for (const dir of ownedDirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})

describe('orchestration session search FTS5 trigram index', () => {
  it('uses the FTS5 virtual table and streaming partial index in EXPLAIN QUERY PLAN', () => {
    const local = openProjectionFixture()
    const plan = local.database.$client
      .query<{ detail: string }, [string, string, number]>(
        `EXPLAIN QUERY PLAN ${INDEXED_SESSION_SEARCH_SQL}`,
      )
      .all('"pelican"', '%pelican%', 20)
      .map((row) => row.detail)

    expect(plan).toEqual(
      expect.arrayContaining([
        expect.stringContaining('VIRTUAL TABLE INDEX'),
        expect.stringContaining('USING INTEGER PRIMARY KEY'),
        expect.stringContaining('USING INDEX projection_session_messages_streaming_idx'),
      ]),
    )

    const literalPlan = local.database.$client
      .query<{ detail: string }, [string, number]>(
        `EXPLAIN QUERY PLAN ${LITERAL_SESSION_SEARCH_SQL}`,
      )
      .all('%th%', 20)
      .map((row) => row.detail)

    expect(literalPlan).toEqual(
      expect.arrayContaining([
        'SCAN m',
        expect.stringContaining(
          'SEARCH m USING INDEX projection_session_messages_session_created_idx (session_id=? AND created_at=?)',
        ),
        expect.stringContaining('USING INTEGER PRIMARY KEY'),
      ]),
    )
    expect(literalPlan).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'SCAN m USING INDEX projection_session_messages_session_created_idx',
        ),
      ]),
    )
  })

  it('matches literal search across case, non-ASCII, short/astral terms, wildcards, quotes, NUL, whitespace, and tie-breaks', () => {
    const local = openProjectionFixture()
    const sessionA = '40000000-0000-4000-8000-000000000001'
    const sessionB = '40000000-0000-4000-8000-000000000002'
    const sessionDeleted = '40000000-0000-4000-8000-000000000003'
    const tiedAt = '2026-06-10T12:00:00.000Z'

    local.pipeline.applyEvents(
      local.append(
        sessionBootstrapEvents().concat([
          searchSessionCreatedEvent({ createdAt: '2026-06-10T00:00:00.000Z', sessionId: sessionA }),
          searchSessionCreatedEvent({ createdAt: '2026-06-10T00:00:00.000Z', sessionId: sessionB }),
          searchSessionCreatedEvent({
            createdAt: '2026-06-10T00:00:00.000Z',
            sessionId: sessionDeleted,
          }),
          // Equal timestamps in the same session: messageId DESC must win.
          searchMessageEvent({
            createdAt: tiedAt,
            messageId: 'tie-msg-1',
            role: 'user',
            sessionId: sessionA,
            text: 'tiebreak older-id alpha',
          }),
          searchMessageEvent({
            createdAt: tiedAt,
            messageId: 'tie-msg-9',
            role: 'assistant',
            sessionId: sessionA,
            text: 'tiebreak newer-id alpha',
          }),
          // Equal timestamps and equal message order across sessions: sessionId DESC must win.
          searchMessageEvent({
            createdAt: tiedAt,
            messageId: 'tie-msg-9b',
            role: 'assistant',
            sessionId: sessionB,
            text: 'tiebreak session-b alpha',
          }),
          searchMessageEvent({
            createdAt: '2026-06-10T12:01:00.000Z',
            messageId: 'msg-special',
            role: 'assistant',
            sessionId: sessionA,
            text: [
              'MixedCase ZebraToken',
              'Über Café 日本語テスト',
              'emoji 🚀🔥 and 🚀🔥✨',
              'wildcards 100% done alpha_beta path\\to\\file',
              'quoted "exact ""phrase""" and don\'t break',
              'spaces   tab\t\nnewline',
              'embedded nul\0split payload',
            ].join(' | '),
          }),
          searchMessageEvent({
            createdAt: '2026-06-10T12:02:00.000Z',
            messageId: 'msg-system',
            role: 'system',
            sessionId: sessionA,
            text: 'SystemOnlyMarker should never match',
          }),
          searchMessageEvent({
            createdAt: '2026-06-10T12:03:00.000Z',
            messageId: 'msg-deleted-session',
            role: 'user',
            sessionId: sessionDeleted,
            text: 'DeletedOnlyMarker ZebraToken',
          }),
          searchSessionDeletedEvent({
            deletedAt: '2026-06-10T12:04:00.000Z',
            sessionId: sessionDeleted,
          }),
        ]),
      ),
    )

    const localSearch = new OrchestrationSessionSearchQuery(local.database)

    const queries = [
      'tiebreak',
      'alpha',
      'zebratoken',
      'ZEBRATOKEN',
      'ZebraToken',
      'Über',
      'über',
      '日本語',
      '🚀🔥',
      '🚀🔥✨',
      '100% done',
      'alpha_beta',
      'path\\to\\file',
      '%%%',
      '___',
      'quoted "exact ""phrase"""',
      '"""',
      "don't",
      'spaces   tab',
      'tab\t\nnewline',
      'nul\0split',
      'embedded nul',
      'SystemOnlyMarker',
      'DeletedOnlyMarker',
      'ab',
    ]

    for (const term of queries) {
      expectParityWithLiteral(local.database, localSearch, term, 20)
    }

    // Verify deterministic within-session and cross-session tie-breaking.
    const tieMatches = localSearch.search({ query: 'tiebreak', limit: 1 }).matches
    expect(tieMatches).toHaveLength(1)
    expect(tieMatches[0]).toMatchObject({
      sessionId: sessionB,
      messageCreatedAt: tiedAt,
      snippet: 'tiebreak session-b alpha',
    })
    const allTieMatches = localSearch.search({ query: 'tiebreak', limit: 10 }).matches
    expect(allTieMatches.map((m) => m.sessionId)).toEqual([sessionB, sessionA])
    expect(allTieMatches[1]?.snippet).toBe('tiebreak newer-id alpha')

    // Non-ASCII case remains exact (matching SQLite LIKE).
    expect(localSearch.search({ query: 'Über' }).matches).toHaveLength(1)
    expect(localSearch.search({ query: 'über' }).matches).toEqual([])
    // System and deleted-session messages are excluded from both search and FTS.
    expect(localSearch.search({ query: 'SystemOnlyMarker' }).matches).toEqual([])
    expect(localSearch.search({ query: 'DeletedOnlyMarker' }).matches).toEqual([])
    expect(ftsRowIdsFor(local.database, 'SystemOnlyMarker')).toEqual([])
    expect(ftsRowIdsFor(local.database, 'DeletedOnlyMarker')).toEqual([])
  })

  it('writes zero FTS rows per intermediate streaming chunk and indexes once on completion', () => {
    const local = openProjectionFixture()
    local.pipeline.applyEvents(local.append(sessionBootstrapEvents()))
    const localSearch = new OrchestrationSessionSearchQuery(local.database)

    const streamMsgId = 'msg-stream-1'
    const chunks = ['StreamPartOne ', 'StreamPartTwo ', 'StreamPartThree ']
    for (const [index, chunk] of chunks.entries()) {
      const at = `2026-06-11T00:00:0${index}.000Z`
      const ftsBefore = countFtsDataBytes(local.database)
      local.pipeline.applyEvents(
        local.append([
          searchMessageEvent({
            createdAt: '2026-06-11T00:00:00.000Z',
            messageId: streamMsgId,
            role: 'assistant',
            sessionId: SESSION_ID,
            streaming: true,
            text: chunk,
            updatedAt: at,
          }),
        ]),
      )
      // Zero FTS writes during streaming deltas.
      expect(countFtsDataBytes(local.database)).toBe(ftsBefore)
      expect(countFtsRows(local.database)).toBe(0)
      expect(ftsRowIdsFor(local.database, 'StreamPartOne')).toEqual([])
      // Still searchable immediately via the streaming partial index.
      expectParityWithLiteral(local.database, localSearch, 'StreamPartOne', 20)
      expect(localSearch.search({ query: 'StreamPartOne' }).matches).toHaveLength(1)
    }

    // Bare completion keeps the streamed buffer and admits the message to FTS once.
    local.pipeline.applyEvents(
      local.append([
        searchMessageEvent({
          createdAt: '2026-06-11T00:00:00.000Z',
          messageId: streamMsgId,
          role: 'assistant',
          sessionId: SESSION_ID,
          streaming: false,
          text: '',
          updatedAt: '2026-06-11T00:00:09.000Z',
        }),
      ]),
    )
    const saved = local.database
      .select()
      .from(projectionSessionMessages)
      .where(eq(projectionSessionMessages.messageId, streamMsgId))
      .get()
    expect(saved?.streaming).toBe(false)
    expect(countFtsRows(local.database)).toBe(1)
    expect(ftsRowIdsFor(local.database, 'StreamPartOne')).toEqual([saved?.searchDocId])
    expect(ftsRowIdsFor(local.database, 'StreamPartThree')).toEqual([saved?.searchDocId])
    expectParityWithLiteral(local.database, localSearch, 'StreamPartOne', 20)
    expectParityWithLiteral(local.database, localSearch, 'StreamPartThree', 20)

    // Updating a completed message replaces its FTS entry cleanly.
    local.pipeline.applyEvents(
      local.append([
        searchMessageEvent({
          createdAt: '2026-06-11T00:00:00.000Z',
          messageId: streamMsgId,
          role: 'assistant',
          sessionId: SESSION_ID,
          streaming: false,
          text: 'CompletelyReplacedContent',
          updatedAt: '2026-06-11T00:00:10.000Z',
        }),
      ]),
    )
    expect(ftsRowIdsFor(local.database, 'StreamPartOne')).toEqual([])
    expect(ftsRowIdsFor(local.database, 'CompletelyReplacedContent')).toEqual([saved?.searchDocId])
    expectParityWithLiteral(local.database, localSearch, 'StreamPartOne', 20)
    expectParityWithLiteral(local.database, localSearch, 'CompletelyReplacedContent', 20)

    // Reverting a completed message back to streaming removes it from FTS while keeping it searchable.
    local.pipeline.applyEvents(
      local.append([
        searchMessageEvent({
          createdAt: '2026-06-11T00:00:00.000Z',
          messageId: streamMsgId,
          role: 'assistant',
          sessionId: SESSION_ID,
          streaming: true,
          text: ' ReopenedStreamTail',
          updatedAt: '2026-06-11T00:00:11.000Z',
        }),
      ]),
    )
    expect(ftsRowIdsFor(local.database, 'CompletelyReplacedContent')).toEqual([])
    expect(ftsRowIdsFor(local.database, 'ReopenedStreamTail')).toEqual([])
    expect(localSearch.search({ query: 'ReopenedStreamTail' }).matches).toHaveLength(1)
    expectParityWithLiteral(local.database, localSearch, 'ReopenedStreamTail', 20)
  })

  it('maintains FTS index parity across import, rewind, session deletion, and full event replay', () => {
    const local = openProjectionFixture()
    const events = sessionBootstrapEvents().concat([
      turnStartEvent('turn-1', '2026-06-12T00:00:01.000Z'),
      searchMessageEvent({
        createdAt: '2026-06-12T00:00:02.000Z',
        messageId: 'msg-t1-user',
        role: 'user',
        sessionId: SESSION_ID,
        text: 'TurnOneKeepToken prompt',
        turnId: 'turn-1',
      }),
      searchMessageEvent({
        createdAt: '2026-06-12T00:00:03.000Z',
        messageId: 'msg-t1-assistant',
        role: 'assistant',
        sessionId: SESSION_ID,
        text: 'TurnOneKeepToken answer',
        turnId: 'turn-1',
      }),
      turnDiffCompletedEvent({
        assistantMessageId: 'msg-t1-assistant',
        checkpointTurnCount: 1,
        completedAt: '2026-06-12T00:00:04.000Z',
        turnId: 'turn-1',
      }),
      turnStartEvent('turn-2', '2026-06-12T00:01:01.000Z'),
      searchMessageEvent({
        createdAt: '2026-06-12T00:01:02.000Z',
        messageId: 'msg-t2-assistant',
        role: 'assistant',
        sessionId: SESSION_ID,
        text: 'TurnTwoRewindToken answer',
        turnId: 'turn-2',
      }),
      turnDiffCompletedEvent({
        assistantMessageId: 'msg-t2-assistant',
        checkpointTurnCount: 2,
        completedAt: '2026-06-12T00:01:03.000Z',
        turnId: 'turn-2',
      }),
    ])
    local.pipeline.applyEvents(local.append(events))
    const localSearch = new OrchestrationSessionSearchQuery(local.database)

    const survivingBeforeRewind = local.database
      .select({
        messageId: projectionSessionMessages.messageId,
        searchDocId: projectionSessionMessages.searchDocId,
      })
      .from(projectionSessionMessages)
      .where(eq(projectionSessionMessages.messageId, 'msg-t1-assistant'))
      .get()

    // Rewind to turn 1: turn-2 message leaves FTS, surviving turn-1 row keeps its search_doc_id.
    local.pipeline.applyEvents(
      local.append([
        pendingEvent(
          'session.reverted',
          {
            revertedAt: '2026-06-12T00:02:00.000Z',
            sessionId: SESSION_ID,
            turnCount: 1,
          },
          '2026-06-12T00:02:00.000Z',
        ),
      ]),
    )
    const survivingAfterRewind = local.database
      .select({
        messageId: projectionSessionMessages.messageId,
        searchDocId: projectionSessionMessages.searchDocId,
      })
      .from(projectionSessionMessages)
      .where(eq(projectionSessionMessages.messageId, 'msg-t1-assistant'))
      .get()
    expect(survivingAfterRewind).toEqual(survivingBeforeRewind)
    expect(ftsRowIdsFor(local.database, 'TurnTwoRewindToken')).toEqual([])
    expect(localSearch.search({ query: 'TurnTwoRewindToken' }).matches).toEqual([])
    expectParityWithLiteral(local.database, localSearch, 'TurnOneKeepToken', 20)
    expectParityWithLiteral(local.database, localSearch, 'TurnTwoRewindToken', 20)

    // Import replaces history: old FTS IDs deleted, imported messages indexed.
    local.pipeline.applyEvents(
      local.append([
        pendingEvent(
          'session.history-imported',
          {
            messages: [
              {
                attachments: [],
                createdAt: '2026-06-12T00:03:01.000Z',
                id: 'msg-imp-1',
                role: 'user',
                text: 'ImportedAlphaToken question',
                turnId: null,
              },
              {
                attachments: [],
                createdAt: '2026-06-12T00:03:03.000Z',
                id: 'msg-imp-2',
                role: 'assistant',
                text: 'ImportedBetaToken answer',
                turnId: null,
              },
            ],
            sessionId: SESSION_ID,
            sourceUpdatedAt: '2026-06-12T00:03:03.000Z',
          },
          '2026-06-12T00:03:03.000Z',
        ),
      ]),
    )
    expect(ftsRowIdsFor(local.database, 'TurnOneKeepToken')).toEqual([])
    expect(localSearch.search({ query: 'TurnOneKeepToken' }).matches).toEqual([])
    expectParityWithLiteral(local.database, localSearch, 'ImportedAlphaToken', 20)
    expectParityWithLiteral(local.database, localSearch, 'ImportedBetaToken', 20)

    // Replay the entire event log into a fresh database and verify exact parity.
    const replayed = openProjectionFixture()
    const rawEvents = local.database.$client
      .query<
        {
          sequence: number
          event_id: string
          aggregate_kind: string
          aggregate_id: string
          stream_version: number
          event_type: string
          occurred_at: string
          command_id: string | null
          causation_event_id: string | null
          correlation_id: string | null
          actor_kind: string
          payload_json: string
          metadata_json: string
        },
        []
      >('SELECT * FROM orchestration_events ORDER BY sequence ASC')
      .all()
    replayed.database.$client.transaction(() => {
      for (const stored of rawEvents) {
        replayed.database.$client
          .query(
            `INSERT INTO orchestration_events (
              sequence, event_id, aggregate_kind, aggregate_id, stream_version,
              event_type, occurred_at, command_id, causation_event_id, correlation_id,
              actor_kind, payload_json, metadata_json
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
          )
          .run(
            stored.sequence,
            stored.event_id,
            stored.aggregate_kind,
            stored.aggregate_id,
            stored.stream_version,
            stored.event_type,
            stored.occurred_at,
            stored.command_id,
            stored.causation_event_id,
            stored.correlation_id,
            stored.actor_kind,
            stored.payload_json,
            stored.metadata_json,
          )
      }
    })()
    replayed.pipeline.catchUp()
    const replayedSearch = new OrchestrationSessionSearchQuery(replayed.database)
    for (const term of [
      'ImportedAlphaToken',
      'ImportedBetaToken',
      'TurnOneKeepToken',
      'TurnTwoRewindToken',
    ]) {
      expect(replayedSearch.search({ query: term })).toEqual(localSearch.search({ query: term }))
      expectParityWithLiteral(replayed.database, replayedSearch, term, 20)
    }

    // Deleting the session clears FTS; reviving it re-indexes eligible completed messages.
    local.pipeline.applyEvents(
      local.append([
        searchSessionDeletedEvent({
          deletedAt: '2026-06-12T00:04:00.000Z',
          sessionId: SESSION_ID,
        }),
      ]),
    )
    expect(ftsRowIdsFor(local.database, 'ImportedBetaToken')).toEqual([])
    expect(localSearch.search({ query: 'ImportedBetaToken' }).matches).toEqual([])
    expectParityWithLiteral(local.database, localSearch, 'ImportedBetaToken', 20)

    local.pipeline.applyEvents(
      local.append([
        searchSessionCreatedEvent({
          createdAt: '2026-06-12T00:05:00.000Z',
          sessionId: SESSION_ID,
        }),
      ]),
    )
    expect(ftsRowIdsFor(local.database, 'ImportedBetaToken')).toHaveLength(1)
    expect(localSearch.search({ query: 'ImportedBetaToken' }).matches).toHaveLength(1)
    expectParityWithLiteral(local.database, localSearch, 'ImportedBetaToken', 20)
  })

  it('preserves explicit search_doc_id and FTS joins across SQLite VACUUM after deletions', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fregat-search-vacuum-'))
    ownedDirs.push(dir)
    const handle = createMetadataDatabase({ databasePath: path.join(dir, 'platform.sqlite') })
    ownedHandles.push(handle)
    initializePlatformDatabase(handle.db)
    const eventStore = new OrchestrationEventStore(handle.db)
    const pipeline = new OrchestrationProjectionPipeline(handle.db, eventStore)
    const fileSearch = new OrchestrationSessionSearchQuery(handle.db)

    const sessionKeep = '50000000-0000-4000-8000-000000000001'
    pipeline.applyEvents(
      eventStore.append(
        sessionBootstrapEvents().concat([
          searchSessionCreatedEvent({
            createdAt: '2026-06-13T00:00:00.000Z',
            sessionId: sessionKeep,
          }),
          // Messages on SESSION_ID will be deleted by import replacement to create ID gaps.
          searchMessageEvent({
            createdAt: '2026-06-13T00:01:00.000Z',
            messageId: 'gap-1',
            sessionId: SESSION_ID,
            text: 'VacuumGoneOne marker',
          }),
          searchMessageEvent({
            createdAt: '2026-06-13T00:02:00.000Z',
            messageId: 'keep-1',
            sessionId: sessionKeep,
            text: 'VacuumKeepAlpha marker',
          }),
          searchMessageEvent({
            createdAt: '2026-06-13T00:03:00.000Z',
            messageId: 'gap-2',
            sessionId: SESSION_ID,
            text: 'VacuumGoneTwo marker',
          }),
          searchMessageEvent({
            createdAt: '2026-06-13T00:04:00.000Z',
            messageId: 'keep-2',
            sessionId: sessionKeep,
            text: 'VacuumKeepBeta marker',
          }),
          // Replace SESSION_ID messages with an empty history to leave gaps before keep-1 and keep-2.
          pendingEvent(
            'session.history-imported',
            {
              messages: [],
              sessionId: SESSION_ID,
              sourceUpdatedAt: '2026-06-13T00:05:00.000Z',
            },
            '2026-06-13T00:05:00.000Z',
          ),
        ]),
      ),
    )

    const idsBeforeVacuum = handle.db
      .select({
        messageId: projectionSessionMessages.messageId,
        searchDocId: projectionSessionMessages.searchDocId,
      })
      .from(projectionSessionMessages)
      .all()
    expect(idsBeforeVacuum.map((row) => row.searchDocId)).toEqual([2, 4])

    handle.db.$client.exec('VACUUM')

    const idsAfterVacuum = handle.db
      .select({
        messageId: projectionSessionMessages.messageId,
        searchDocId: projectionSessionMessages.searchDocId,
      })
      .from(projectionSessionMessages)
      .all()
    expect(idsAfterVacuum).toEqual(idsBeforeVacuum)
    expect(ftsRowIdsFor(handle.db, 'VacuumKeepAlpha')).toEqual([2])
    expect(ftsRowIdsFor(handle.db, 'VacuumKeepBeta')).toEqual([4])
    expect(ftsRowIdsFor(handle.db, 'VacuumGoneOne')).toEqual([])
    expectParityWithLiteral(handle.db, fileSearch, 'VacuumKeepAlpha', 20)
    expectParityWithLiteral(handle.db, fileSearch, 'VacuumKeepBeta', 20)
    expectParityWithLiteral(handle.db, fileSearch, 'VacuumGoneOne', 20)
  })

  it('keeps FTS candidate counts constant for rare hits and misses as the corpus grows', () => {
    const small = seedGrowingCorpus(100)
    const large = seedGrowingCorpus(1_000)

    expect(ftsRowIdsFor(small.database, 'RareQuasarNeedle')).toHaveLength(2)
    expect(ftsRowIdsFor(large.database, 'RareQuasarNeedle')).toHaveLength(2)
    expect(ftsRowIdsFor(small.database, 'AbsentZephyrNeedle')).toHaveLength(0)
    expect(ftsRowIdsFor(large.database, 'AbsentZephyrNeedle')).toHaveLength(0)

    expectParityWithLiteral(
      large.database,
      new OrchestrationSessionSearchQuery(large.database),
      'RareQuasarNeedle',
      20,
    )
    expectParityWithLiteral(
      large.database,
      new OrchestrationSessionSearchQuery(large.database),
      'AbsentZephyrNeedle',
      20,
    )
  })

  it('orders created_at DESC then message_id DESC directly even when created_at contains a NUL byte', () => {
    const local = openProjectionFixture()
    const baseAt = '2026-06-14T12:00:00.000Z'
    const longerNulAt = `${baseAt}\0a`

    local.pipeline.applyEvents(
      local.append(
        sessionBootstrapEvents().concat([
          searchMessageEvent({
            createdAt: baseAt,
            messageId: 'z',
            role: 'user',
            sessionId: SESSION_ID,
            text: 'NulOrderProbe zx older timestamp',
          }),
          searchMessageEvent({
            createdAt: longerNulAt,
            messageId: 'b',
            role: 'assistant',
            sessionId: SESSION_ID,
            text: 'NulOrderProbe zx newer timestamp',
          }),
        ]),
      ),
    )

    const localSearch = new OrchestrationSessionSearchQuery(local.database)
    // Indexed (>= 3 code points) path
    const indexed = localSearch.search({ query: 'NulOrderProbe', limit: 5 }).matches
    expect(indexed).toHaveLength(1)
    expect(indexed[0]).toMatchObject({
      messageCreatedAt: longerNulAt,
      snippet: 'NulOrderProbe zx newer timestamp',
      source: 'assistant',
    })
    // Literal (< 3 code points) path
    const literal = localSearch.search({ query: 'zx', limit: 5 }).matches
    expect(literal).toHaveLength(1)
    expect(literal[0]).toMatchObject({
      messageCreatedAt: longerNulAt,
      snippet: 'NulOrderProbe zx newer timestamp',
      source: 'assistant',
    })
    expectParityWithLiteral(local.database, localSearch, 'NulOrderProbe', 5)
    expectParityWithLiteral(local.database, localSearch, 'zx', 5)
  })
})

function openProjectionFixture() {
  const local = createProjectionFixture()
  ownedFixtures.push(local)
  return local
}

function seedGrowingCorpus(messageCount: number) {
  const local = openProjectionFixture()
  const events = sessionBootstrapEvents().concat(
    Array.from({ length: messageCount }, (_, index) =>
      searchMessageEvent({
        createdAt: new Date(Date.UTC(2026, 5, 1, 0, 0, index)).toISOString(),
        messageId: `corpus-msg-${index}`,
        sessionId: SESSION_ID,
        text:
          index === 5 || index === messageCount - 5
            ? `Message ${index} mentions RareQuasarNeedle here`
            : `Ordinary log entry ${index} with routine workspace notes`,
      }),
    ),
  )
  local.pipeline.applyEvents(local.append(events))
  return local
}

function ftsRowIdsFor(database: OrchestrationDatabase, term: string): number[] {
  return database.$client
    .query<{ rowid: number }, [string]>(
      `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1 ORDER BY rowid ASC`,
    )
    .all(formatFtsTrigramPhrase(term))
    .map((row) => row.rowid)
}

function countFtsDataBytes(database: OrchestrationDatabase): number {
  const row = database.$client
    .query<{ total: number | null }, []>(
      `SELECT sum(length(block)) AS total FROM ${MESSAGE_SEARCH_FTS_TABLE}_data`,
    )
    .get()
  return row?.total ?? 0
}

function countFtsRows(database: OrchestrationDatabase): number {
  const row = database.$client
    .query<{ total: number }, []>(`SELECT count(*) AS total FROM ${MESSAGE_SEARCH_FTS_TABLE}`)
    .get()
  return row?.total ?? 0
}

function expectParityWithLiteral(
  database: OrchestrationDatabase,
  searchQuery: OrchestrationSessionSearchQuery,
  query: string,
  limit: number,
) {
  const indexed = searchQuery.search({ query, limit })
  const likePattern = `%${escapeLikePattern(query)}%`
  const literalRows = database.$client
    .query<
      {
        messageCreatedAt: string
        projectId: string
        worktreeId: string
        role: 'user' | 'assistant'
        text: string
        sessionId: string
      },
      [string, number]
    >(LITERAL_SESSION_SEARCH_SQL)
    .all(likePattern, limit)

  expect(
    indexed.matches.map((match) => ({
      messageCreatedAt: match.messageCreatedAt,
      projectId: match.projectId,
      worktreeId: match.worktreeId,
      source: match.source,
      sessionId: match.sessionId,
    })),
  ).toEqual(
    literalRows.map((row) => ({
      messageCreatedAt: row.messageCreatedAt,
      projectId: row.projectId,
      worktreeId: row.worktreeId,
      source: row.role,
      sessionId: row.sessionId,
    })),
  )
}

/** The real routes plugin, so the bounds under test are the ones a client meets. */
function createSearchApp(
  database: OrchestrationDatabase,
  sessionSearch: OrchestrationSessionSearchQuery,
) {
  const engine = new OrchestrationEngine(database)
  const git = new GitService(createWorkspacePaths())
  const checkpointDiff = new OrchestrationCheckpointDiffQuery(database, git)
  const checkpointHunks = new OrchestrationCheckpointHunks({
    runWorkspaceOperation: (sessionId, operation) =>
      engine.runWorkspaceOperation(sessionId, operation),
    activeRuntimes: async () => [],
    diffs: checkpointDiff,
    git,
    readModel: () => engine.readModelSnapshot(),
  })
  return new Elysia().use(
    orchestrationRoutes(engine, checkpointDiff, sessionSearch, checkpointHunks),
  )
}

function postSearch(body: unknown) {
  return app.handle(
    new Request('http://local/orchestration/session-search', {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }),
  )
}

/**
 * One project, four sessions of real projected messages. The phrase under test
 * sits at the very start of the busiest session so the search has to reach past
 * the detail window to find it.
 */
function seedEvents() {
  return sessionBootstrapEvents().concat(
    [
      searchMessageEvent({
        createdAt: BURIED_AT,
        messageId: 'message-buried',
        text: BURIED_TEXT,
        sessionId: SESSION_ID,
      }),
    ],
    Array.from({ length: NOISE_MESSAGE_COUNT }, (_, index) =>
      searchMessageEvent({
        createdAt: noiseCreatedAt(index),
        messageId: `message-noise-${index}`,
        text: `routine status update ${index}`,
        sessionId: SESSION_ID,
      }),
    ),
    [
      searchSessionCreatedEvent({
        createdAt: '2026-05-25T00:00:00.000Z',
        sessionId: '19e557ea-fa7c-515a-9051-e990f8aa54c6',
      }),
      searchMessageEvent({
        createdAt: '2026-05-25T00:30:00.000Z',
        messageId: 'message-2a',
        role: 'user',
        text: 'the first pelican mention in this session',
        sessionId: '19e557ea-fa7c-515a-9051-e990f8aa54c6',
      }),
      searchMessageEvent({
        createdAt: RECENT_SESSION_MATCH_AT,
        messageId: 'message-2b',
        text: 'the second pelican mention, which is the newer one',
        sessionId: '19e557ea-fa7c-515a-9051-e990f8aa54c6',
      }),
      searchSessionCreatedEvent({
        createdAt: '2026-05-26T00:00:00.000Z',
        sessionId: '287d7571-b9f0-5489-8ea1-7dc0decb92ee',
      }),
      searchMessageEvent({
        createdAt: NEWEST_SESSION_MATCH_AT,
        messageId: 'message-3a',
        text: 'a pelican in the newest session',
        sessionId: '287d7571-b9f0-5489-8ea1-7dc0decb92ee',
      }),
      searchSessionCreatedEvent({
        createdAt: '2026-05-20T00:00:00.000Z',
        sessionId: '20ec4a31-6791-57a0-85a7-9ffb0330fa7a',
      }),
      searchMessageEvent({
        createdAt: '2026-05-20T00:30:00.000Z',
        messageId: 'message-4a',
        text: `${'filler '.repeat(300)}${LONG_MESSAGE_MATCH}${' trailing'.repeat(300)}`,
        sessionId: '20ec4a31-6791-57a0-85a7-9ffb0330fa7a',
      }),
    ],
  )
}

function noiseCreatedAt(index: number) {
  return new Date(Date.UTC(2026, 4, 24, 1, index)).toISOString()
}
