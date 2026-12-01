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

export const INDEXED_SESSION_SEARCH_SQL = `
WITH candidates AS (
  SELECT m.search_doc_id, m.message_id, m.session_id, m.role, m.text, m.created_at
  FROM ${MESSAGE_SEARCH_FTS_TABLE}
  INNER JOIN projection_session_messages m
    ON m.search_doc_id = ${MESSAGE_SEARCH_FTS_TABLE}.rowid
  WHERE ${MESSAGE_SEARCH_FTS_TABLE} MATCH ?1
    AND m.streaming = 0
  UNION ALL
  SELECT m.search_doc_id, m.message_id, m.session_id, m.role, m.text, m.created_at
  FROM projection_session_messages m
  WHERE m.streaming = 1
),
ranked AS (
  SELECT
    c.created_at AS messageCreatedAt,
    c.message_id AS messageId,
    w.project_id AS projectId,
    s.worktree_id AS worktreeId,
    c.role AS role,
    c.text AS text,
    c.session_id AS sessionId,
    ROW_NUMBER() OVER (
      PARTITION BY c.session_id
      ORDER BY c.created_at DESC, c.message_id DESC
    ) AS sessionRank
  FROM candidates c
  INNER JOIN projection_sessions s ON s.session_id = c.session_id
  INNER JOIN projection_worktrees w ON w.worktree_id = s.worktree_id
  WHERE s.deleted_at IS NULL
    AND c.role != 'system'
    AND c.text LIKE ?2 ESCAPE '\\'
)
SELECT messageCreatedAt, projectId, worktreeId, role, text, sessionId
FROM ranked
WHERE sessionRank = 1
ORDER BY messageCreatedAt DESC, messageId DESC, sessionId DESC
LIMIT ?3
`

export const LITERAL_SESSION_SEARCH_SQL = `
WITH ranked AS (
  SELECT
    m.created_at AS messageCreatedAt,
    m.message_id AS messageId,
    w.project_id AS projectId,
    s.worktree_id AS worktreeId,
    m.role AS role,
    m.text AS text,
    m.session_id AS sessionId,
    ROW_NUMBER() OVER (
      PARTITION BY m.session_id
      ORDER BY m.created_at DESC, m.message_id DESC
    ) AS sessionRank
  FROM projection_session_messages m
  INNER JOIN projection_sessions s ON s.session_id = m.session_id
  INNER JOIN projection_worktrees w ON w.worktree_id = s.worktree_id
  WHERE s.deleted_at IS NULL
    AND m.role != 'system'
    AND m.text LIKE ?1 ESCAPE '\\'
)
SELECT messageCreatedAt, projectId, worktreeId, role, text, sessionId
FROM ranked
WHERE sessionRank = 1
ORDER BY messageCreatedAt DESC, messageId DESC, sessionId DESC
LIMIT ?2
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
