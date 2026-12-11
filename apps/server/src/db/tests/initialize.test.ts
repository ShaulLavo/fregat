import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { is, sql } from 'drizzle-orm'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { afterEach, describe, expect, it } from 'vitest'
import { DOMAIN_IDS } from '../../orchestration/tests/factories/session-domain'
import { createMetadataDatabase, type MetadataDatabaseHandle } from '../client'
import { readEnvironmentIdentity } from '../environment-identity'
import { initializePlatformDatabase, SCHEMA_VERSION } from '../initialize'
import { MESSAGE_SEARCH_FTS_TABLE } from '../message-search-index'
import * as schema from '../schema'
import { environmentIdentity } from '../schema'
import { TerminalHistory } from '../../terminal/history'

const openHandles: MetadataDatabaseHandle[] = []
const tempDirs: string[] = []

afterEach(() => {
  for (const handle of openHandles.splice(0)) handle.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})

const drizzleTables = Object.values(schema)
  .filter((table) => is(table, SQLiteTable))
  .map((table) => getTableConfig(table))

describe('platform database schema', () => {
  it('creates every table the code reads, with its columns, indexes and foreign keys', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)

    expect(userVersion(handle)).toBe(SCHEMA_VERSION)
    const tables = tableNames(handle).filter(
      (name) => name !== 'sqlite_sequence' && !isMessageSearchFtsObject(name),
    )
    expect(tables).toEqual(drizzleTables.map((config) => config.name).toSorted())
    expect(tableNames(handle)).toContain(MESSAGE_SEARCH_FTS_TABLE)
    for (const config of drizzleTables) {
      expect(columnNames(handle, config.name).toSorted()).toEqual(
        config.columns.map((column) => column.name).toSorted(),
      )
      expect(indexNames(handle, config.name)).toEqual(
        expect.arrayContaining(config.indexes.map((index) => index.config.name)),
      )
      expect(rows(handle, sql`SELECT * FROM pragma_foreign_key_list(${config.name})`)).toHaveLength(
        config.foreignKeys.length,
      )
    }
  })

  it('proves packaged SQLite supports stored-content FTS5 case-sensitive trigram indexing and deletion', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)

    const ddl = rows<{ sql: string }>(
      handle,
      sql`SELECT sql FROM sqlite_master WHERE name = ${MESSAGE_SEARCH_FTS_TABLE}`,
    )[0]?.sql
    expect(ddl).toContain("tokenize='trigram case_sensitive 1'")
    expect(ddl).not.toContain('contentless_delete')

    handle.db.$client
      .query(`INSERT INTO ${MESSAGE_SEARCH_FTS_TABLE} (rowid, folded_text) VALUES (?1, ?2)`)
      .run(42, 'alpha_beta_gamma')
    expect(
      handle.db.$client
        .query<{ rowid: number }, [string]>(
          `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1`,
        )
        .all('"alpha_beta"'),
    ).toEqual([{ rowid: 42 }])
    expect(
      handle.db.$client
        .query<{ rowid: number }, [string]>(
          `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1`,
        )
        .all('"ALPHA_BETA"'),
    ).toEqual([])

    handle.db.$client.query(`DELETE FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE rowid = ?1`).run(42)
    expect(
      handle.db.$client
        .query<{ rowid: number }, [string]>(
          `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1`,
        )
        .all('"alpha_beta"'),
    ).toEqual([])
  })

  it('creates one durable identity and leaves a current database as it is', () => {
    const first = openTempDatabase()
    initializePlatformDatabase(first.db)
    const identity = readEnvironmentIdentity(first.db)
    const objects = schemaObjects(first)

    const second = openTempDatabase(first.databasePath)
    initializePlatformDatabase(second.db)
    initializePlatformDatabase(second.db)

    expect(identity.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(second.db.select().from(environmentIdentity).all()).toEqual([identity])
    expect(schemaObjects(second)).toEqual(objects)
  })

  it('upgrades v1 without deleting sessions or inferring checkout evidence', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    insertTopology(handle)
    const identity = readEnvironmentIdentity(handle.db)
    downgradeToV2(handle)
    handle.db.run(sql`ALTER TABLE projection_worktrees DROP COLUMN checkout_json`)
    handle.db.run(sql`ALTER TABLE projection_worktrees DROP COLUMN pull_request_origin_json`)
    handle.db.run(
      sql`ALTER TABLE projection_worktrees ADD COLUMN path_kind TEXT NOT NULL DEFAULT 'legacy'`,
    )
    handle.db.run(
      sql`UPDATE projection_worktrees SET kind = 'linked', ownership = 'platform', path_kind = 'id-derived'`,
    )
    handle.db.run(sql`PRAGMA user_version = 1`)

    initializePlatformDatabase(handle.db)

    expect(userVersion(handle)).toBe(SCHEMA_VERSION)
    expect(readEnvironmentIdentity(handle.db)).toEqual(identity)
    expect(handle.db.select().from(schema.projectionWorktrees).all()).toMatchObject([
      { ownership: 'platform', checkoutJson: null, pullRequestOriginJson: null },
    ])
    expect(rows(handle, sql`PRAGMA foreign_key_check`)).toEqual([])
  })

  it('upgrades v3 preserving sessions and backfilling requests, row times, generations, and rewind outcomes', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    insertTopology(handle)
    handle.db.run(
      sql`INSERT INTO projection_sessions (session_id, worktree_id, origin, attention_state, title, runtime_mode, interaction_mode, model_selection_json, created_at, updated_at) VALUES ('session-1', 'worktree', 'platform', 'needs-input', 'Owner Session', 'full-access', 'default', '{}', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_session_messages (message_id, session_id, turn_id, role, text, attachments_json, streaming, created_at, updated_at) VALUES ('msg-1', 'session-1', 'turn-1', 'assistant', 'hello', '[]', 0, '2026-06-01T00:01:00.000Z', '2026-06-01T00:01:00.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_session_checkpoints (session_id, turn_id, checkpoint_turn_count, checkpoint_ref, status, files_json, assistant_message_id, completed_at) VALUES ('session-1', 'turn-1', 1, 'ref-1', 'ready', '[]', 'msg-1', '2026-06-01T00:02:00.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_session_checkpoints (session_id, turn_id, checkpoint_turn_count, checkpoint_ref, status, files_json, assistant_message_id, completed_at) VALUES ('session-1', 'turn-2', 2, 'ref-2', 'ready', '[]', NULL, '2026-06-01T00:03:00.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_session_activities (activity_id, session_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) VALUES ('act-1', 'session-1', 'turn-1', 'approval', 'approval.requested', 'Approve', '{"requestId":"req-app-1","requestType":"command_execution_approval"}', 1, '2026-06-01T00:01:01.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_session_activities (activity_id, session_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) VALUES ('act-2', 'session-1', 'turn-1', 'info', 'user-input.requested', 'Question', '{"requestId":"req-msg-1","responseMode":"message","questions":[{"id":"q1","prompt":"Pick one","answerKind":"text","options":[],"allowOther":true,"secret":false}]}', 2, '2026-06-01T00:01:02.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_session_activities (activity_id, session_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) VALUES ('act-3', 'session-1', 'turn-1', 'info', 'user-input.requested', 'Native', '{"requestId":"req-native-1","responseMode":"native","questions":[]}', 3, '2026-06-01T00:01:03.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, aggregate_id, stream_version, event_type, occurred_at, command_id, correlation_id, actor_kind, payload_json, metadata_json) VALUES (10, 'evt-revert-req', 'session', 'session-1', 1, 'session.checkpoint-revert-requested', '2026-06-01T00:04:00.000Z', 'cmd-rewind-1', NULL, 'client', '{"sessionId":"session-1","turnCount":1,"restoreFiles":true,"createdAt":"2026-06-01T00:04:00.000Z"}', '{}')`,
    )
    handle.db.run(
      sql`INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, aggregate_id, stream_version, event_type, occurred_at, command_id, correlation_id, actor_kind, payload_json, metadata_json) VALUES (11, 'evt-reverted', 'session', 'session-1', 2, 'session.reverted', '2026-06-01T00:04:05.000Z', 'cmd-complete-1', 'cmd-rewind-1', 'server', '{"sessionId":"session-1","turnCount":1,"revertedAt":"2026-06-01T00:04:05.000Z"}', '{}')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at) VALUES ('orchestration', 11, '2026-06-01T00:04:05.000Z')`,
    )
    downgradeChatToV3(handle)
    handle.db.run(sql`PRAGMA user_version = 3`)

    initializePlatformDatabase(handle.db)

    expect(userVersion(handle)).toBe(SCHEMA_VERSION)
    expect(rows(handle, sql`PRAGMA foreign_key_check`)).toEqual([])
    const [session] = handle.db.select().from(schema.projectionSessions).all()
    expect(session).toMatchObject({
      sessionId: 'session-1',
      historyGeneration: 11,
      pendingApprovalCount: 1,
      pendingUserInputCount: 2,
      pendingMessageQuestionCount: 1,
    })
    const checkpoints = handle.db.select().from(schema.projectionSessionCheckpoints).all()
    expect(checkpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ turnId: 'turn-1', rowTime: '2026-06-01T00:01:00.000Z' }),
        expect.objectContaining({ turnId: 'turn-2', rowTime: '2026-06-01T00:03:00.000Z' }),
      ]),
    )
    const requests = handle.db.select().from(schema.projectionSessionRequests).all()
    expect(requests).toHaveLength(3)
    const outcomes = handle.db.select().from(schema.projectionRewindOutcomes).all()
    expect(outcomes).toEqual([
      expect.objectContaining({
        sessionId: 'session-1',
        commandId: 'cmd-rewind-1',
        status: 'reverted',
        turnCount: 1,
        restoreFiles: true,
        sequence: 11,
      }),
    ])
    const ftsHits = handle.db.$client
      .query<{ rowid: number }, [string]>(
        `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1`,
      )
      .all('"hello"')
    expect(ftsHits).toHaveLength(1)
  })

  it('upgrades v4 to v5 atomically, adding search_doc_id and backfilling only completed eligible messages', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    insertTopology(handle)
    handle.db.run(
      sql`INSERT INTO projection_sessions (session_id, worktree_id, origin, attention_state, title, runtime_mode, interaction_mode, model_selection_json, created_at, updated_at) VALUES ('session-live', 'worktree', 'platform', 'settled', 'Live Session', 'full-access', 'default', '{}', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`,
    )
    handle.db.run(
      sql`INSERT INTO projection_sessions (session_id, worktree_id, origin, attention_state, title, runtime_mode, interaction_mode, model_selection_json, created_at, updated_at, deleted_at) VALUES ('session-deleted', 'worktree', 'platform', 'settled', 'Deleted Session', 'full-access', 'default', '{}', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-01T00:05:00.000Z')`,
    )
    downgradeMessageSearchToV4(handle)
    handle.db.run(
      sql`INSERT INTO projection_session_messages (message_id, session_id, turn_id, role, text, attachments_json, streaming, created_at, updated_at, last_change_sequence) VALUES
        ('msg-eligible-ascii', 'session-live', 'turn-1', 'assistant', 'Backfill QuartzMarker Über', '[]', 0, '2026-06-01T00:01:00.000Z', '2026-06-01T00:01:00.000Z', 1),
        ('msg-streaming', 'session-live', 'turn-1', 'assistant', 'Streaming QuartzMarker live', '[]', 1, '2026-06-01T00:02:00.000Z', '2026-06-01T00:02:00.000Z', 2),
        ('msg-system', 'session-live', 'turn-1', 'system', 'System QuartzMarker hidden', '[]', 0, '2026-06-01T00:03:00.000Z', '2026-06-01T00:03:00.000Z', 3),
        ('msg-deleted', 'session-deleted', 'turn-1', 'user', 'Deleted QuartzMarker gone', '[]', 0, '2026-06-01T00:04:00.000Z', '2026-06-01T00:04:00.000Z', 4)`,
    )
    handle.db.run(sql`PRAGMA user_version = 4`)

    initializePlatformDatabase(handle.db)

    expect(userVersion(handle)).toBe(SCHEMA_VERSION)
    expect(rows(handle, sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(columnNames(handle, 'projection_session_messages')).toContain('search_doc_id')
    expect(indexNames(handle, 'projection_session_messages')).toEqual(
      expect.arrayContaining([
        'projection_session_messages_message_id_idx',
        'projection_session_messages_session_created_idx',
        'projection_session_messages_streaming_idx',
      ]),
    )

    const migratedRows = handle.db.select().from(schema.projectionSessionMessages).all()
    expect(migratedRows).toHaveLength(4)
    const eligibleRow = migratedRows.find((row) => row.messageId === 'msg-eligible-ascii')
    expect(eligibleRow?.searchDocId).toBeGreaterThan(0)

    const ftsHits = handle.db.$client
      .query<{ rowid: number }, [string]>(
        `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1`,
      )
      .all('"quartzmarker"')
    expect(ftsHits).toEqual([{ rowid: eligibleRow?.searchDocId }])

    // Non-ASCII case stays case-sensitive in FTS5 while ASCII is folded.
    expect(
      handle.db.$client
        .query<{ rowid: number }, [string]>(
          `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1`,
        )
        .all('"Über"'),
    ).toEqual([{ rowid: eligibleRow?.searchDocId }])
    expect(
      handle.db.$client
        .query<{ rowid: number }, [string]>(
          `SELECT rowid FROM ${MESSAGE_SEARCH_FTS_TABLE} WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1`,
        )
        .all('"über"'),
    ).toEqual([])
  })

  it('rolls back v4 to v5 migration cleanly on failure', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    insertTopology(handle)
    handle.db.run(
      sql`INSERT INTO projection_sessions (session_id, worktree_id, origin, attention_state, title, runtime_mode, interaction_mode, model_selection_json, created_at, updated_at) VALUES ('session-1', 'worktree', 'platform', 'settled', 'Owner Session', 'full-access', 'default', '{}', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`,
    )
    downgradeMessageSearchToV4(handle)
    handle.db.run(
      sql`INSERT INTO projection_session_messages (message_id, session_id, turn_id, role, text, attachments_json, streaming, created_at, updated_at, last_change_sequence) VALUES ('msg-1', 'session-1', 'turn-1', 'assistant', 'rollback test', '[]', 0, '2026-06-01T00:01:00.000Z', '2026-06-01T00:01:00.000Z', 1)`,
    )
    // Pre-create a conflicting table name so the v4->v5 upgrade aborts mid-transaction.
    handle.db.run(sql`CREATE TABLE projection_session_messages_fts (id INTEGER)`)
    handle.db.run(sql`PRAGMA user_version = 4`)

    expect(() => initializePlatformDatabase(handle.db)).toThrow()
    expect(userVersion(handle)).toBe(4)
    expect(columnNames(handle, 'projection_session_messages')).not.toContain('search_doc_id')
    expect(rows(handle, sql`SELECT message_id FROM projection_session_messages`)).toEqual([
      { message_id: 'msg-1' },
    ])
  })

  it('uses WAL and NORMAL synchronous mode for file-backed platform connections', () => {
    const handle = openTempDatabase()
    const second = openTempDatabase(handle.databasePath)
    for (const connection of [handle, second]) {
      expect(rows(connection, sql`PRAGMA journal_mode`)).toEqual([{ journal_mode: 'wal' }])
      expect(rows(connection, sql`PRAGMA synchronous`)).toEqual([{ synchronous: 1 }])
    }
  })

  it('clears legacy v2 terminal history chunks and offsets when upgrading through v6', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    downgradeToV2(handle)
    const data = Buffer.from([0, 0xff, 10, 27, 10])
    handle.db.run(sql`INSERT INTO terminal_history_chunks VALUES ('old', 7, ${data})`)
    handle.db.run(sql`INSERT INTO terminal_session_offsets VALUES ('old', 9000)`)
    handle.db.run(sql`PRAGMA user_version = 2`)

    initializePlatformDatabase(handle.db)

    expect(userVersion(handle)).toBe(SCHEMA_VERSION)
    expect(handle.db.select().from(schema.terminalHistoryChunks).all()).toEqual([])
    expect(handle.db.select().from(schema.terminalSessionOffsets).all()).toEqual([])
  })

  it('rolls back the terminal backfill if it cannot record the interruption', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    downgradeToV2(handle)
    handle.db.run(sql`INSERT INTO terminal_history_chunks VALUES ('old', 1, X'0A')`)
    handle.db.run(sql`INSERT INTO terminal_session_offsets VALUES ('old', 7)`)
    handle.db.run(sql`CREATE TRIGGER refuse_interruption BEFORE INSERT ON terminal_history_chunks
      BEGIN SELECT RAISE(ABORT, 'terminal backfill interrupted'); END`)
    handle.db.run(sql`PRAGMA user_version = 2`)

    expect(() => initializePlatformDatabase(handle.db)).toThrow()
    expect(userVersion(handle)).toBe(2)
    expect(columnNames(handle, 'terminal_history_chunks')).toEqual(['owner', 'sequence', 'data'])
    expect(rows(handle, sql`SELECT * FROM terminal_session_offsets`)).toEqual([
      { owner: 'old', offset: 7 },
    ])
  })

  it('refuses a database written by the migration ledger and leaves it untouched', () => {
    const handle = openTempDatabase()
    handle.db.run(
      sql`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL)`,
    )
    handle.db.run(
      sql`INSERT INTO schema_migrations VALUES (38, 'provider_reset_credit_attempts', 'now')`,
    )
    const objects = schemaObjects(handle)

    const error = captureError(() => initializePlatformDatabase(handle.db))

    expect(error).toMatchObject({ code: 'db.SCHEMA_VERSION_MISMATCH' })
    expect(error).toHaveProperty(
      'message',
      `${handle.databasePath} holds schema version 0, which this server cannot open`,
    )
    expect(error).toHaveProperty('internal', {
      databasePath: handle.databasePath,
      expectedVersion: SCHEMA_VERSION,
      foundVersion: 0,
      objectCount: 1,
    })
    expect(error).toHaveProperty('why', expect.stringContaining('repairs nothing'))
    expect(error).toHaveProperty('fix', expect.stringContaining('delete the database file'))
    expect(schemaObjects(handle)).toEqual(objects)
    expect(userVersion(handle)).toBe(0)
  })

  it('refuses a database stamped with another schema version', () => {
    const handle = openTempDatabase()
    handle.db.run(sql.raw(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`))

    const error = captureError(() => initializePlatformDatabase(handle.db))

    expect(error).toMatchObject({ code: 'db.SCHEMA_VERSION_MISMATCH' })
    expect(error).toHaveProperty('internal.foundVersion', SCHEMA_VERSION + 1)
    expect(error).toHaveProperty('internal.objectCount', 0)
    expect(tableNames(handle)).toEqual([])
  })

  it('serves pagination and request probe orders from indexes without temp sorting', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)

    for (const [query, params, expectedIndex] of [
      [
        `SELECT * FROM projection_session_messages WHERE session_id = ? AND (created_at, message_id) < (?, ?) ORDER BY created_at DESC, message_id DESC LIMIT 201`,
        [DOMAIN_IDS.session, '2026-06-01T00:00:00.000Z', 'msg-1'],
        'projection_session_messages_session_created_idx',
      ],
      [
        `SELECT * FROM projection_session_activities WHERE session_id = ? AND (created_at, activity_id) < (?, ?) ORDER BY created_at DESC, activity_id DESC LIMIT 201`,
        [DOMAIN_IDS.session, '2026-06-01T00:00:00.000Z', 'act-1'],
        'projection_session_activities_session_created_id_idx',
      ],
      [
        `SELECT * FROM projection_turns WHERE session_id = ? AND (requested_at, turn_id) < (?, ?) ORDER BY requested_at DESC, turn_id DESC LIMIT 201`,
        [DOMAIN_IDS.session, '2026-06-01T00:00:00.000Z', 'turn-1'],
        'projection_turns_session_requested_turn_idx',
      ],
      [
        `SELECT * FROM projection_session_proposed_plans WHERE session_id = ? AND (created_at, plan_id) < (?, ?) ORDER BY created_at DESC, plan_id DESC LIMIT 201`,
        [DOMAIN_IDS.session, '2026-06-01T00:00:00.000Z', 'plan-1'],
        'projection_session_proposed_plans_session_created_id_idx',
      ],
      [
        `SELECT * FROM projection_session_checkpoints WHERE session_id = ? AND (row_time, turn_id) < (?, ?) ORDER BY row_time DESC, turn_id DESC LIMIT 201`,
        [DOMAIN_IDS.session, '2026-06-01T00:00:00.000Z', 'turn-1'],
        'projection_session_checkpoints_session_row_time_idx',
      ],
    ] as const) {
      const plan = explainPlan(handle, query, params)
      expect(plan).toEqual(
        expect.arrayContaining([expect.stringContaining(`USING INDEX ${expectedIndex}`)]),
      )
      expect(plan).not.toEqual(expect.arrayContaining([expect.stringContaining('TEMP B-TREE')]))
    }

    const requestProbePlan = explainPlan(
      handle,
      `SELECT * FROM projection_session_activities
       WHERE session_id = ? AND request_id = ? AND request_transition = ?
       ORDER BY sequence DESC, created_at DESC, activity_id DESC LIMIT 1`,
      [DOMAIN_IDS.session, 'req-1', 'approval.open'],
    )
    expect(requestProbePlan).toEqual(
      expect.arrayContaining([
        expect.stringContaining('USING INDEX projection_session_activities_request_idx'),
      ]),
    )
    expect(requestProbePlan).not.toEqual(
      expect.arrayContaining([expect.stringContaining('TEMP B-TREE')]),
    )

    const activeRequestsPlan = explainPlan(
      handle,
      `SELECT * FROM projection_session_requests
       WHERE session_id = ? AND kind = ? AND state IN ('open', 'answering')
       ORDER BY created_at ASC, opening_sequence ASC, request_id ASC`,
      [DOMAIN_IDS.session, 'approval'],
    )
    expect(activeRequestsPlan).toEqual(
      expect.arrayContaining([
        expect.stringContaining('USING INDEX projection_session_requests_active_idx'),
      ]),
    )
    expect(activeRequestsPlan).not.toEqual(
      expect.arrayContaining([expect.stringContaining('TEMP B-TREE')]),
    )
  })

  it('enforces removal timestamps and nonnegative terminal ownership counts', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    insertTopology(handle)
    expect(() =>
      handle.db.run(sql`UPDATE projection_worktrees SET lifecycle_state = 'removed'`),
    ).toThrow()
    expect(() => handle.db.run(sql`UPDATE projection_worktrees SET removed_at = 'now'`)).toThrow()
    expect(() =>
      handle.db.run(sql`UPDATE projection_worktrees SET active_terminal_count = -1`),
    ).toThrow()
  })

  it('enforces one current worktree per project, live paths and live repositories', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    insertTopology(handle)
    expect(rows(handle, sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(() =>
      handle.db.run(
        sql`INSERT INTO projection_worktrees (worktree_id, project_id, registration_generation, canonical_path, path, kind, ownership, created_at, updated_at) VALUES ('other', 'project', 0, '/other', '/other', 'current', 'protected', 'now', 'now')`,
      ),
    ).toThrow()
    expect(() =>
      handle.db.run(
        sql`INSERT INTO projection_worktrees (worktree_id, project_id, registration_generation, canonical_path, path, kind, ownership, created_at, updated_at) VALUES ('other', 'project', 0, '/root', '/root', 'linked', 'external', 'now', 'now')`,
      ),
    ).toThrow()
    expect(() =>
      handle.db.run(
        sql`INSERT INTO projection_projects (project_id, title, repository_key, repository_kind, repository_identity_json, created_at, updated_at) VALUES ('duplicate', 'Duplicate', 'repository', 'directory', '{}', 'now', 'now')`,
      ),
    ).toThrow()
  })

  it('enforces accepted versus rejected receipt sequence invariants', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    expect(() =>
      handle.db.run(
        sql`INSERT INTO orchestration_command_receipts (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, status, command_json, intent_fingerprint) VALUES ('invalid', 'project.create', 'project', 'project', 'now', 'accepted', '{}', 'fingerprint')`,
      ),
    ).toThrow()
    handle.db.run(
      sql`INSERT INTO orchestration_command_receipts (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, status, command_json, intent_fingerprint, result_sequence) VALUES ('valid', 'project.create', 'project', 'project', 'now', 'accepted', '{}', 'fingerprint', 0)`,
    )
    expect(rows(handle, sql`SELECT result_sequence FROM orchestration_command_receipts`)).toEqual([
      { result_sequence: 0 },
    ])
  })

  it('refuses a missing identity instead of recreating it', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    handle.db.delete(environmentIdentity).run()

    expect(captureError(() => readEnvironmentIdentity(handle.db))).toMatchObject({
      code: 'db.ENVIRONMENT_IDENTITY_INVALID',
    })
    initializePlatformDatabase(handle.db)
    expect(handle.db.select().from(environmentIdentity).all()).toEqual([])
  })

  it('migrates schema v5 to v6 invalidating pre-cutover terminal history chunks and offsets', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    downgradeTerminalToV5(handle)
    // Seed a pre-cutover chunk ending mid-OSC (`\x1b]0;unfinished`).
    handle.db.run(
      sql`INSERT INTO terminal_history_chunks (owner, sequence, data, kind, epoch, start_offset, end_offset, line_breaks)
          VALUES ('legacy-owner', 1, X'1b5d303b756e66696e6973686564', 'bytes', 'ep:1', 0, 14, 0)`,
    )
    handle.db.run(
      sql`INSERT INTO terminal_session_offsets (owner, offset, epoch, retained_bytes, retained_line_breaks)
          VALUES ('legacy-owner', 14, 'ep:1', 14, 0)`,
    )
    handle.db.run(sql`PRAGMA user_version = 5`)

    initializePlatformDatabase(handle.db)

    expect(userVersion(handle)).toBe(SCHEMA_VERSION)
    expect(
      rows<{ owner: string; sequence: number }>(
        handle,
        sql`SELECT owner, sequence FROM terminal_history_chunks WHERE owner = 'legacy-owner'`,
      ),
    ).toEqual([])
    expect(
      rows<{
        owner: string
        offset: number
        host_session: number | null
        parser_state_json: string | null
      }>(
        handle,
        sql`SELECT owner, offset, host_session, parser_state_json FROM terminal_session_offsets WHERE owner = 'legacy-owner'`,
      ),
    ).toEqual([])
    expect(columnNames(handle, 'terminal_session_offsets')).toEqual(
      expect.arrayContaining(['host_session', 'parser_state_json']),
    )
    expect(new TerminalHistory(handle.db, 'legacy-owner').values()).toEqual([])
  })

  it('migrates schema v6 to v7 by dropping owners with retired sequence rows while keeping clean owners', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    handle.db.run(
      sql`INSERT INTO terminal_history_chunks (owner, sequence, data, kind, epoch, start_offset, end_offset, line_breaks)
          VALUES ('legacy-seq', 1, X'1B5B306D', 'sequence', 'ep:1', 0, 4, 0),
                 ('legacy-seq', 2, X'41', 'bytes', 'ep:1', 4, 5, 0),
                 ('clean-bytes', 1, X'4849', 'bytes', 'ep:2', 0, 2, 0)`,
    )
    handle.db.run(
      sql`INSERT INTO terminal_session_offsets (owner, offset, epoch, retained_bytes, retained_line_breaks, host_session)
          VALUES ('legacy-seq', 5, 'ep:1', 5, 0, 1),
                 ('clean-bytes', 2, 'ep:2', 2, 0, 2)`,
    )
    handle.db.run(sql`PRAGMA user_version = 6`)

    initializePlatformDatabase(handle.db)

    expect(userVersion(handle)).toBe(SCHEMA_VERSION)
    expect(handle.db.select().from(schema.terminalHistoryChunks).all()).toMatchObject([
      { owner: 'clean-bytes', sequence: 1, kind: 'bytes', startOffset: 0, endOffset: 2 },
    ])
    expect(handle.db.select().from(schema.terminalSessionOffsets).all()).toMatchObject([
      { owner: 'clean-bytes', offset: 2, epoch: 'ep:2', hostSession: 2 },
    ])
    const legacy = new TerminalHistory(handle.db, 'legacy-seq')
    expect(legacy.values()).toEqual([])
    expect(legacy.offset).toBe(0)
    const clean = new TerminalHistory(handle.db, 'clean-bytes')
    expect(Buffer.concat(clean.values()).toString()).toBe('HI')
    expect(clean.offset).toBe(2)
  })

  it('refuses an ambiguous database identity', () => {
    const handle = openTempDatabase()
    initializePlatformDatabase(handle.db)
    handle.db
      .insert(environmentIdentity)
      .values({ id: 'unexpected-second-identity', createdAt: '2026-09-05T00:00:00.000Z' })
      .run()

    expect(captureError(() => readEnvironmentIdentity(handle.db))).toMatchObject({
      code: 'db.ENVIRONMENT_IDENTITY_INVALID',
    })
    expect(handle.db.select().from(environmentIdentity).all()).toHaveLength(2)
  })
})

function restoreLegacyTerminalSchema(handle: MetadataDatabaseHandle) {
  handle.db.run(sql`DROP TABLE terminal_history_chunks`)
  handle.db.run(sql`DROP TABLE terminal_session_offsets`)
  handle.db.run(sql`CREATE TABLE terminal_history_chunks (
    owner TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (owner, sequence)
  )`)
  handle.db.run(sql`CREATE TABLE terminal_session_offsets (
    owner TEXT PRIMARY KEY NOT NULL,
    offset INTEGER NOT NULL
  )`)
}

function openTempDatabase(databasePath?: string) {
  const handle = createMetadataDatabase({ databasePath: databasePath ?? tempDatabasePath() })
  openHandles.push(handle)

  return handle
}

function tempDatabasePath() {
  const directory = mkdtempSync(path.join(tmpdir(), 'platform-schema-'))
  tempDirs.push(directory)

  return path.join(directory, 'platform.sqlite')
}

function captureError(run: () => unknown) {
  try {
    run()
  } catch (error) {
    return error
  }

  return expect.unreachable('expected the call to throw')
}

function userVersion(handle: MetadataDatabaseHandle) {
  return rows<{ user_version: number }>(handle, sql`PRAGMA user_version`)[0]?.user_version
}

function schemaObjects(handle: MetadataDatabaseHandle) {
  return rows(handle, sql`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`)
}

function tableNames(handle: MetadataDatabaseHandle) {
  return rows<{ name: string }>(
    handle,
    sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
  ).map((row) => row.name)
}

function columnNames(handle: MetadataDatabaseHandle, tableName: string) {
  return rows<{ name: string }>(
    handle,
    sql`SELECT name FROM pragma_table_info(${tableName}) ORDER BY cid`,
  ).map((row) => row.name)
}

function indexNames(handle: MetadataDatabaseHandle, tableName: string) {
  return rows<{ name: string }>(
    handle,
    sql`SELECT name FROM pragma_index_list(${tableName}) ORDER BY name`,
  ).map((row) => row.name)
}

function explainPlan(handle: MetadataDatabaseHandle, query: string, params: readonly string[]) {
  return handle.db.$client
    .query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${query}`)
    .all(...params)
    .map((row) => row.detail)
}

function isMessageSearchFtsObject(name: string) {
  return name === MESSAGE_SEARCH_FTS_TABLE || name.startsWith(`${MESSAGE_SEARCH_FTS_TABLE}_`)
}

function downgradeTerminalToV5(handle: MetadataDatabaseHandle) {
  handle.db.run(sql`DROP TABLE terminal_session_offsets`)
  handle.db.run(sql`CREATE TABLE terminal_session_offsets (
    owner TEXT PRIMARY KEY NOT NULL,
    offset INTEGER NOT NULL,
    epoch TEXT,
    retained_bytes INTEGER NOT NULL DEFAULT 0,
    retained_line_breaks INTEGER NOT NULL DEFAULT 0,
    cleared_through INTEGER,
    final_offset INTEGER
  )`)
}

function downgradeMessageSearchToV4(handle: MetadataDatabaseHandle) {
  downgradeTerminalToV5(handle)
  handle.db.run(sql.raw(`DROP TABLE IF EXISTS ${MESSAGE_SEARCH_FTS_TABLE}`))
  handle.db.run(
    sql`ALTER TABLE projection_session_messages RENAME TO projection_session_messages_v5`,
  )
  handle.db.run(sql`CREATE TABLE "projection_session_messages" (
    "message_id" text PRIMARY KEY NOT NULL,
    "session_id" text NOT NULL,
    "turn_id" text,
    "role" text NOT NULL,
    "text" text NOT NULL,
    "attachments_json" text NOT NULL DEFAULT '[]',
    "streaming" integer NOT NULL,
    "created_at" text NOT NULL,
    "updated_at" text NOT NULL,
    model_selection_json TEXT,
    last_change_sequence INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY ("session_id") REFERENCES "projection_sessions" ("session_id")
  )`)
  handle.db.run(sql`INSERT INTO projection_session_messages (
    message_id, session_id, turn_id, role, text, attachments_json, streaming, created_at, updated_at, model_selection_json, last_change_sequence
  )
  SELECT
    message_id, session_id, turn_id, role, text, attachments_json, streaming, created_at, updated_at, model_selection_json, last_change_sequence
  FROM projection_session_messages_v5
  ORDER BY search_doc_id ASC`)
  handle.db.run(sql`DROP TABLE projection_session_messages_v5`)
  handle.db.run(
    sql`CREATE INDEX projection_session_messages_session_created_idx ON projection_session_messages (session_id, created_at, message_id)`,
  )
}

function downgradeChatToV3(handle: MetadataDatabaseHandle) {
  downgradeMessageSearchToV4(handle)
  handle.db.run(sql`DROP TABLE projection_session_requests`)
  handle.db.run(sql`DROP TABLE projection_rewind_outcomes`)
  handle.db.run(sql`DROP INDEX projection_session_activities_session_created_id_idx`)
  handle.db.run(sql`DROP INDEX projection_session_activities_request_idx`)
  handle.db.run(sql`DROP INDEX projection_turns_session_requested_turn_idx`)
  handle.db.run(sql`DROP INDEX projection_session_proposed_plans_session_created_id_idx`)
  handle.db.run(sql`DROP INDEX projection_session_checkpoints_session_row_time_idx`)
  handle.db.run(sql`ALTER TABLE projection_sessions DROP COLUMN pending_message_question_count`)
  handle.db.run(sql`ALTER TABLE projection_sessions DROP COLUMN history_generation`)
  handle.db.run(sql`ALTER TABLE projection_session_messages DROP COLUMN last_change_sequence`)
  handle.db.run(sql`ALTER TABLE projection_session_activities DROP COLUMN request_id`)
  handle.db.run(sql`ALTER TABLE projection_session_activities DROP COLUMN request_transition`)
  handle.db.run(sql`ALTER TABLE projection_session_activities DROP COLUMN last_change_sequence`)
  handle.db.run(sql`ALTER TABLE projection_turns DROP COLUMN last_change_sequence`)
  handle.db.run(sql`ALTER TABLE projection_session_proposed_plans DROP COLUMN last_change_sequence`)
  handle.db.run(sql`ALTER TABLE projection_session_checkpoints DROP COLUMN row_time`)
  handle.db.run(sql`ALTER TABLE projection_session_checkpoints DROP COLUMN last_change_sequence`)
}

function downgradeToV2(handle: MetadataDatabaseHandle) {
  downgradeChatToV3(handle)
  restoreLegacyTerminalSchema(handle)
}

function rows<T>(handle: MetadataDatabaseHandle, query: ReturnType<typeof sql>) {
  return handle.db.all<T>(query)
}

function insertTopology(handle: MetadataDatabaseHandle) {
  handle.db.run(
    sql`INSERT INTO projection_projects (project_id, title, repository_key, repository_kind, repository_identity_json, created_at, updated_at) VALUES ('project', 'Project', 'repository', 'directory', '{}', 'now', 'now')`,
  )
  handle.db.run(
    sql`INSERT INTO projection_worktrees (worktree_id, project_id, registration_generation, canonical_path, path, kind, ownership, created_at, updated_at) VALUES ('worktree', 'project', 0, '/root', '/root', 'current', 'protected', 'now', 'now')`,
  )
}
