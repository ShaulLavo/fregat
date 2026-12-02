import { test, expect } from '../../../../test/fixtures'
import { onTestFinished } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOrchestrationFixture } from '../../../../../server/test/factories/orchestration'
import { createMetadataDatabase } from '../../../../../server/src/db/client'
import { initializePlatformDatabase } from '../../../../../server/src/db/initialize'
import { HISTORY_FLUSH_BYTES, TerminalHistory } from '../../../../../server/src/terminal/history'

function appendBuffered(
  history: TerminalHistory,
  epoch: string,
  offset: number,
  bytes: Uint8Array,
) {
  let consumed = 0
  while (consumed < bytes.length) {
    consumed += history.append(epoch, offset + consumed, bytes.subarray(consumed))
    if (consumed < bytes.length && history.pendingBytes >= HISTORY_FLUSH_BYTES) history.flush()
  }
  return offset + bytes.length
}

// SQLite is the persistence boundary; no simulated storage or PTY is involved here.
test('reopening the database retains raw bytes and clear affects only the selected owner', async () => {
  // Reopening needs a file on disk; the orchestration fixture's database lives in memory.
  const directory = await mkdtemp(join(tmpdir(), 'platform-terminal-history-'))
  const databasePath = join(directory, 'metadata.sqlite')
  const writer = createMetadataDatabase({ databasePath })
  initializePlatformDatabase(writer.db)
  onTestFinished(async () => {
    writer.close()
    await rm(directory, { force: true, recursive: true })
  })
  const history = new TerminalHistory(writer.db, 'first')
  const bytes = Buffer.from([0xff, 0, 0xf0, 0x9f, 0x98, 0x80])
  history.beginEpoch('host:first')
  let offset = appendBuffered(history, 'host:first', 0, bytes.subarray(0, 4))
  appendBuffered(history, 'host:first', offset, bytes.subarray(4))
  history.flush()

  const second = new TerminalHistory(writer.db, 'second')
  second.beginEpoch('host:second')
  appendBuffered(second, 'host:second', 0, Buffer.from('other owner'))
  second.flush()

  const reopened = createMetadataDatabase({ databasePath })
  try {
    const restored = new TerminalHistory(reopened.db, 'first')
    expect(Buffer.concat(restored.values())).toEqual(bytes)
    restored.clear()
    expect(new TerminalHistory(reopened.db, 'first').values()).toEqual([])
    expect(Buffer.concat(new TerminalHistory(reopened.db, 'second').values()).toString()).toBe(
      'other owner',
    )
  } finally {
    reopened.close()
  }
})

test('retains the latest five thousand lines across append boundaries and database reload', async () => {
  const fixture = await createOrchestrationFixture()
  onTestFinished(() => fixture.close())
  const history = new TerminalHistory(fixture.database, 'lines')
  const epoch = 'host:lines'
  history.beginEpoch(epoch)
  const lines = Array.from({ length: 5_100 }, (_, index) => `line ${index}\n`)
  let offset = appendBuffered(history, epoch, 0, Buffer.from(lines.slice(0, 2_500).join('')))
  offset = appendBuffered(history, epoch, offset, Buffer.from(lines.slice(2_500).join('')))
  history.flush()
  const expected = lines.slice(-5_000).join('')
  expect(Buffer.concat(history.values()).toString()).toBe(expected)
  expect(Buffer.concat(new TerminalHistory(fixture.database, 'lines').values()).toString()).toBe(
    expected,
  )
  appendBuffered(history, epoch, offset, Buffer.from('partial last line'))
  history.flush()
  expect(Buffer.concat(history.values()).toString()).toBe(
    lines.slice(-4_999).join('') + 'partial last line',
  )
})

test('a failed persistence transaction preserves the previously accepted replay', async () => {
  const fixture = await createOrchestrationFixture()
  onTestFinished(() => fixture.close())
  const history = new TerminalHistory(fixture.database, 'failure')
  const epoch = 'host:failure'
  history.beginEpoch(epoch)
  const accepted = Buffer.from('accepted')
  const offset = appendBuffered(history, epoch, 0, accepted)
  history.flush()
  fixture.sqlite.run(
    "CREATE TRIGGER refuse_terminal_history BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'injected history failure'); END",
  )
  appendBuffered(history, epoch, offset, Buffer.from('rejected'))
  expect(() => history.flush()).toThrow('injected history failure')
  expect(history.offset).toBe(accepted.length)
  expect(Buffer.concat(new TerminalHistory(fixture.database, 'failure').values()).toString()).toBe(
    'accepted',
  )
  history.discardPending()
  expect(Buffer.concat(history.values()).toString()).toBe('accepted')
})
