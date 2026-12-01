import * as v from 'valibot'
import {
  ORCHESTRATION_SESSION_SEARCH_SNIPPET_MAX_LENGTH,
  orchestrationSearchSessionsInputSchema,
  orchestrationSearchSessionsResultSchema,
  type OrchestrationSearchSessionsInput,
  type OrchestrationSearchSessionsResult,
} from '@workspace/contracts'
import {
  canUseFtsTrigramQuery,
  escapeLikePattern,
  formatFtsTrigramPhrase,
  MESSAGE_SEARCH_FTS_TABLE,
} from '../../db/message-search-index'
import type { OrchestrationDatabase } from '../event-store'

const ELLIPSIS = '…'

/** Characters kept before the match so the snippet reads as a sentence, not a fragment. */
const SNIPPET_LEAD_CHARS = 40

type SearchMatchRow = {
  readonly messageCreatedAt: string
  readonly projectId: string
  readonly worktreeId: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly sessionId: string
}

// Two-step aggregate: compute `MAX(created_at)` per session over the full candidate
// set without per-row string concatenation or encoding, then break equal-timestamp
// ties on `MAX(message_id)` over the <=1-per-session winning timestamps via
// `projection_session_messages_session_created_idx` (exact binary order, including `\0`).
export const INDEXED_SESSION_SEARCH_SQL = `
WITH session_max_time AS (
  SELECT
    c.session_id AS sessionId,
    MAX(c.created_at) AS maxCreatedAt
  FROM (
    SELECT m.session_id, m.created_at
    FROM ${MESSAGE_SEARCH_FTS_TABLE}
    INNER JOIN projection_session_messages m
      ON m.search_doc_id = ${MESSAGE_SEARCH_FTS_TABLE}.rowid
    WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1
      AND m.streaming = 0
      AND m.role != 'system'
      AND m.text LIKE ?2 ESCAPE '\\'
    UNION ALL
    SELECT m.session_id, m.created_at
    FROM projection_session_messages m
    WHERE m.streaming = 1
      AND m.role != 'system'
      AND m.text LIKE ?2 ESCAPE '\\'
  ) c
  GROUP BY c.session_id
),
per_session AS (
  SELECT
    t.sessionId,
    t.maxCreatedAt AS messageCreatedAt,
    MAX(m.message_id) AS messageId,
    m.search_doc_id AS searchDocId
  FROM session_max_time t
  INNER JOIN projection_session_messages m
    ON m.session_id = t.sessionId
    AND m.created_at = t.maxCreatedAt
  WHERE m.role != 'system'
    AND m.text LIKE ?2 ESCAPE '\\'
  GROUP BY t.sessionId
),
winners AS (
  SELECT
    p.searchDocId,
    p.messageCreatedAt,
    p.messageId,
    p.sessionId,
    s.worktree_id AS worktreeId,
    w.project_id AS projectId
  FROM per_session p
  INNER JOIN projection_sessions s ON s.session_id = p.sessionId
  INNER JOIN projection_worktrees w ON w.worktree_id = s.worktree_id
  WHERE s.deleted_at IS NULL
  ORDER BY p.messageCreatedAt DESC, p.messageId DESC, p.sessionId DESC
  LIMIT ?3
)
SELECT
  win.messageCreatedAt,
  win.projectId,
  win.worktreeId,
  m.role AS role,
  m.text AS text,
  win.sessionId
FROM winners win
INNER JOIN projection_session_messages m ON m.search_doc_id = win.searchDocId
ORDER BY win.messageCreatedAt DESC, win.messageId DESC, win.sessionId DESC
`

/**
 * Groups matching rows sequentially (`+m.session_id` avoids random table lookups
 * through `session_created_idx`), resolves equal-timestamp ties on the winning
 * timestamps only, and defers reading `m.text` for final results until after `LIMIT`.
 */
export const LITERAL_SESSION_SEARCH_SQL = `
WITH session_max_time AS (
  SELECT
    m.session_id AS sessionId,
    MAX(m.created_at) AS maxCreatedAt
  FROM projection_session_messages m
  WHERE m.role != 'system'
    AND m.text LIKE ?1 ESCAPE '\\'
  GROUP BY +m.session_id
),
per_session AS (
  SELECT
    t.sessionId,
    t.maxCreatedAt AS messageCreatedAt,
    MAX(m.message_id) AS messageId,
    m.search_doc_id AS searchDocId
  FROM session_max_time t
  INNER JOIN projection_session_messages m
    ON m.session_id = t.sessionId
    AND m.created_at = t.maxCreatedAt
  WHERE m.role != 'system'
    AND m.text LIKE ?1 ESCAPE '\\'
  GROUP BY t.sessionId
),
winners AS (
  SELECT
    p.searchDocId,
    p.messageCreatedAt,
    p.messageId,
    p.sessionId,
    s.worktree_id AS worktreeId,
    w.project_id AS projectId
  FROM per_session p
  INNER JOIN projection_sessions s ON s.session_id = p.sessionId
  INNER JOIN projection_worktrees w ON w.worktree_id = s.worktree_id
  WHERE s.deleted_at IS NULL
  ORDER BY p.messageCreatedAt DESC, p.messageId DESC, p.sessionId DESC
  LIMIT ?2
)
SELECT
  win.messageCreatedAt,
  win.projectId,
  win.worktreeId,
  m.role AS role,
  m.text AS text,
  win.sessionId
FROM winners win
INNER JOIN projection_session_messages m ON m.search_doc_id = win.searchDocId
ORDER BY win.messageCreatedAt DESC, win.messageId DESC, win.sessionId DESC
`

/**
 * Searches persisted message content, which is the only place an answer to
 * "where did I discuss X" exists — titles and branches were never written by
 * the conversation. Every query runs against the projection, so a match is
 * always something the session actually said.
 */
export class OrchestrationSessionSearchQuery {
  /**
   * Required, like every other query in this folder. A default that reached for
   * the process-wide database made a forgotten wiring site look like it worked:
   * the route answered from the developer's real SQLite file even when the app
   * had been handed an in-memory one, so a test could pass for the wrong reason.
   */
  private readonly database: OrchestrationDatabase

  constructor(database: OrchestrationDatabase) {
    this.database = database
  }

  search(input: OrchestrationSearchSessionsInput): OrchestrationSearchSessionsResult {
    const query = v.parse(orchestrationSearchSessionsInputSchema, input)
    const rows = this.newestMatchPerSession(query.query, query.limit)

    return formatSearchResult(rows, query.query)
  }

  private newestMatchPerSession(query: string, limit: number): SearchMatchRow[] {
    const likePattern = `%${escapeLikePattern(query)}%`
    if (!canUseFtsTrigramQuery(query)) {
      return this.database.$client
        .query<SearchMatchRow, [string, number]>(LITERAL_SESSION_SEARCH_SQL)
        .all(likePattern, limit)
    }

    const phrase = formatFtsTrigramPhrase(query)
    return this.database.$client
      .query<SearchMatchRow, [string, string, number]>(INDEXED_SESSION_SEARCH_SQL)
      .all(phrase, likePattern, limit)
  }
}

function formatSearchResult(
  rows: readonly SearchMatchRow[],
  query: string,
): OrchestrationSearchSessionsResult {
  return v.parse(orchestrationSearchSessionsResultSchema, {
    matches: rows.map((row) => ({
      messageCreatedAt: row.messageCreatedAt,
      projectId: row.projectId,
      worktreeId: row.worktreeId,
      snippet: buildSnippet(row.text, query),
      source: row.role,
      sessionId: row.sessionId,
    })),
  })
}

/**
 * A window around the first occurrence rather than the head of the message: a
 * hit two thousand characters into a long answer has to be visible in the
 * result, or the search cannot be trusted to have found anything.
 */
function buildSnippet(text: string, query: string) {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  const matchIndex = collapsed.toLowerCase().indexOf(query.toLowerCase())
  const start = Math.max(0, Math.max(matchIndex, 0) - SNIPPET_LEAD_CHARS)
  const lead = start > 0 ? ELLIPSIS : ''
  const budget = ORCHESTRATION_SESSION_SEARCH_SNIPPET_MAX_LENGTH - lead.length
  const tail = collapsed.slice(start)
  if (tail.length <= budget) return lead + tail

  return lead + tail.slice(0, budget - ELLIPSIS.length) + ELLIPSIS
}
