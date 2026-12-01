import { sql } from 'drizzle-orm'
import type { PlatformDatabase } from './client'

export const MESSAGE_SEARCH_FTS_TABLE = 'projection_session_messages_fts'

export const CREATE_MESSAGE_SEARCH_FTS_SQL = `CREATE VIRTUAL TABLE ${MESSAGE_SEARCH_FTS_TABLE} USING fts5(
  text,
  content='',
  contentless_delete=1,
  tokenize='trigram case_sensitive 1'
)`

/**
 * Matches SQLite's built-in ASCII-only case folding for `LIKE`: fold `A`–`Z` to
 * `a`–`z` and leave every non-ASCII code point untouched so the case-sensitive
 * trigram index stays an exact superset of `LIKE`.
 */
function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

/**
 * The FTS5 trigram tokenizer indexes 3-code-point sequences, not UTF-16 code
 * units, so 2 astral emoji (`.length === 4`) still yield zero trigrams.
 */
function hasAtLeastThreeCodePoints(value: string): boolean {
  let count = 0
  for (const _ of value) {
    count += 1
    if (count >= 3) return true
  }
  return false
}

/**
 * FTS5's MATCH parser treats an embedded NUL as C-string termination and
 * rejects quoted phrases containing `\0`. Route NUL and sub-trigram inputs to
 * the literal `LIKE` scan instead.
 */
export function canUseFtsTrigramQuery(query: string): boolean {
  if (query.includes('\0')) return false
  return hasAtLeastThreeCodePoints(query)
}

export function formatFtsTrigramPhrase(query: string): string {
  return `"${foldAsciiCase(query).replaceAll('"', '""')}"`
}

/**
 * `LIKE` reads `%` and `_` as wildcards, so escaping keeps the search pattern
 * literal under `ESCAPE '\\'`.
 */
export function escapeLikePattern(query: string): string {
  return query.replace(/[\\%_]/g, (character) => `\\${character}`)
}

export function isSessionSearchEligible(database: PlatformDatabase, sessionId: string): boolean {
  const rows = database.all<{ ok: number }>(
    sql`SELECT 1 AS ok
        FROM projection_sessions s
        INNER JOIN projection_worktrees w ON w.worktree_id = s.worktree_id
        WHERE s.session_id = ${sessionId} AND s.deleted_at IS NULL
        LIMIT 1`,
  )
  return rows.length > 0
}

export function insertMessageSearchEntry(
  database: PlatformDatabase,
  searchDocId: number,
  text: string,
) {
  insertFoldedMessageSearchEntry(database, searchDocId, foldAsciiCase(text))
}

function deleteMessageSearchEntry(database: PlatformDatabase, searchDocId: number) {
  database.run(sql`DELETE FROM projection_session_messages_fts WHERE rowid = ${searchDocId}`)
}

export function deleteMessageSearchEntries(
  database: PlatformDatabase,
  searchDocIds: readonly number[],
) {
  for (const searchDocId of searchDocIds) deleteMessageSearchEntry(database, searchDocId)
}

export function deleteSessionMessagesFromSearchIndex(
  database: PlatformDatabase,
  sessionId: string,
) {
  database.run(
    sql`DELETE FROM projection_session_messages_fts
        WHERE rowid IN (
          SELECT search_doc_id FROM projection_session_messages WHERE session_id = ${sessionId}
        )`,
  )
}

export function syncMessageSearchEntry(
  database: PlatformDatabase,
  input: {
    readonly existing:
      | {
          readonly searchDocId: number
          readonly role: string
          readonly streaming: boolean
          readonly text: string
        }
      | undefined
    readonly searchDocId: number
    readonly sessionId: string
    readonly role: string
    readonly streaming: boolean
    readonly text: string
  },
) {
  const wasIndexed =
    input.existing !== undefined && !input.existing.streaming && input.existing.role !== 'system'
  const shouldIndex =
    !input.streaming &&
    input.role !== 'system' &&
    isSessionSearchEligible(database, input.sessionId)

  if (!shouldIndex) {
    if (wasIndexed) deleteMessageSearchEntry(database, input.searchDocId)
    return
  }

  const foldedNext = foldAsciiCase(input.text)
  if (wasIndexed) {
    if (foldAsciiCase(input.existing.text) === foldedNext) return
    deleteMessageSearchEntry(database, input.searchDocId)
  }
  insertFoldedMessageSearchEntry(database, input.searchDocId, foldedNext)
}

export function reindexSessionMessagesInSearchIndex(database: PlatformDatabase, sessionId: string) {
  deleteSessionMessagesFromSearchIndex(database, sessionId)
  if (!isSessionSearchEligible(database, sessionId)) return

  const rows = database.all<{ search_doc_id: number; text: string }>(
    sql`SELECT search_doc_id, text
        FROM projection_session_messages
        WHERE session_id = ${sessionId} AND streaming = 0 AND role != 'system'
        ORDER BY search_doc_id ASC`,
  )
  insertMessageSearchRows(database, rows)
}

export function backfillMessageSearchIndex(database: PlatformDatabase) {
  const rows = database.all<{ search_doc_id: number; text: string }>(
    sql`SELECT m.search_doc_id, m.text
        FROM projection_session_messages m
        INNER JOIN projection_sessions s ON s.session_id = m.session_id
        INNER JOIN projection_worktrees w ON w.worktree_id = s.worktree_id
        WHERE m.streaming = 0
          AND m.role != 'system'
          AND s.deleted_at IS NULL
        ORDER BY m.search_doc_id ASC`,
  )
  insertMessageSearchRows(database, rows)
}

function insertFoldedMessageSearchEntry(
  database: PlatformDatabase,
  searchDocId: number,
  foldedText: string,
) {
  database.run(
    sql`INSERT INTO projection_session_messages_fts (rowid, text) VALUES (${searchDocId}, ${foldedText})`,
  )
}

function insertMessageSearchRows(
  database: PlatformDatabase,
  rows: readonly { readonly search_doc_id: number; readonly text: string }[],
) {
  for (const row of rows) {
    insertFoldedMessageSearchEntry(database, row.search_doc_id, foldAsciiCase(row.text))
  }
}
