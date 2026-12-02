import { Ecma48SequenceTracker } from '@workspace/contracts'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { afterEach, expect, it } from 'vitest'
import { closeTestApps, createTestDatabase } from '../../../test/server'
import { initializePlatformDatabase } from '../../db/initialize'
import * as schema from '../../db/schema'
import { terminalHistoryChunks, terminalSessionOffsets } from '../../db/schema'
import {
  bufferGroundTerminalOutput,
  GAP_MESSAGE,
  HISTORY_FLUSH_BYTES,
  TerminalHistory,
} from '../history'

afterEach(closeTestApps)

it('stores an explicit replay gap and clear at the committed host cursor', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'gap')
  history.beginEpoch('host:1')
  history.append('host:1', 0, Buffer.from('before'))
  expect(history.gap('host:1', 6, 1_000)).toBe(true)
  history.append('host:1', 1_000, Buffer.from('tail'))
  history.flush()

  const reopened = new TerminalHistory(db, 'gap')
  expect(reopened.offset).toBe(1_004)
  expect(Buffer.concat(reopened.values())).toEqual(
    Buffer.concat([Buffer.from('before'), GAP_MESSAGE, Buffer.from('tail')]),
  )
  expect(db.select().from(terminalHistoryChunks).all()).toMatchObject([
    { kind: 'bytes', startOffset: 0, endOffset: 6 },
    { kind: 'gap', startOffset: 6, endOffset: 1_000, data: Buffer.alloc(0) },
    { kind: 'bytes', startOffset: 1_000, endOffset: 1_004 },
  ])

  reopened.clear(1_004)
  const cleared = new TerminalHistory(db, 'gap')
  expect(cleared.values()).toEqual([])
  expect(cleared.offset).toBe(1_004)
  expect(db.select().from(terminalSessionOffsets).get()?.clearedThrough).toBe(1_004)
})

it('starts a replacement epoch at zero and fences late output from the previous epoch', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'replacement')
  history.beginEpoch('host:1')
  history.append('host:1', 0, Buffer.from('earlier output'))
  history.beginEpoch('host:2')

  expect(new TerminalHistory(db, 'replacement').offset).toBe(0)
  expect(Buffer.concat(history.values()).toString()).toBe('earlier output')
  expect(history.append('host:1', 14, Buffer.from('old output'))).toBe(0)
  history.append('host:2', 0, Buffer.from('new output'))
  history.flush()
  const reopened = new TerminalHistory(db, 'replacement')
  expect(reopened.offset).toBe(10)
  expect(reopened.epoch).toBe('host:2')
  expect(Buffer.concat(reopened.values()).toString()).toBe('earlier outputnew output')
})

it('keeps the recovery cursor at the first unsaved byte after a failed append', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'failed-append')
  history.beginEpoch('host:1')
  history.append('host:1', 0, Buffer.from('saved'))
  history.flush()
  db.run(sql`CREATE TRIGGER refused_append BEFORE INSERT ON terminal_history_chunks
    BEGIN SELECT RAISE(ABORT, 'history write failed'); END`)
  history.append('host:1', 5, Buffer.from('missing'))
  expect(() => history.flush()).toThrow()
  db.run(sql`DROP TRIGGER refused_append`)

  const reopened = new TerminalHistory(db, 'failed-append')
  expect(reopened.append('host:1', 12, Buffer.from('later'))).toBe(0)
  reopened.flush()
  expect(reopened.offset).toBe(5)
  expect(Buffer.concat(reopened.values()).toString()).toBe('saved')

  reopened.append('host:1', 0, Buffer.from('savedmissinglater'))
  reopened.flush()
  expect(reopened.offset).toBe(17)
  expect(Buffer.concat(reopened.values()).toString()).toBe('savedmissinglater')
})

it('buffers a bounded batch without writing and reuses the last chunk across flushes', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'batched')
  history.beginEpoch('host:1')
  const bytes = Buffer.alloc(HISTORY_FLUSH_BYTES + 7, 65)
  expect(history.append('host:1', 0, bytes)).toBe(HISTORY_FLUSH_BYTES)
  expect(history.offset).toBe(0)
  expect(db.select().from(terminalHistoryChunks).all()).toHaveLength(0)
  history.flush()
  expect(history.append('host:1', HISTORY_FLUSH_BYTES, bytes.subarray(-7))).toBe(7)
  history.flush()
  expect(history.append('host:1', bytes.length, Buffer.from('more'))).toBe(4)
  history.flush()
  const reopened = new TerminalHistory(db, 'batched')
  expect(reopened.values()).toHaveLength(5)
  expect(reopened.offset).toBe(bytes.length + 4)
  expect(Buffer.concat(reopened.values())).toEqual(Buffer.concat([bytes, Buffer.from('more')]))
})

it('preserves the old cursor and the pending suffix if clear fails', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'clear')
  history.beginEpoch('host:1')
  history.append('host:1', 0, Buffer.from('saved'))
  history.flush()
  history.append('host:1', 5, Buffer.from('pending'))
  db.run(sql`CREATE TRIGGER refused_clear BEFORE DELETE ON terminal_history_chunks
    BEGIN SELECT RAISE(ABORT, 'history clear failed'); END`)
  expect(() => history.clear(12)).toThrow()
  db.run(sql`DROP TRIGGER refused_clear`)
  expect(history.offset).toBe(5)
  expect(history.pendingOffset).toBe(12)
  expect(Buffer.concat(history.values()).toString()).toBe('savedpending')

  history.clear(12)
  history.append('host:1', 5, Buffer.from('pending'))
  history.append('host:1', 12, Buffer.from('after'))
  history.flush()
  expect(Buffer.concat(history.values()).toString()).toBe('after')
  expect(new TerminalHistory(db, 'clear').offset).toBe(17)
})

it('trims split UTF-8 continuation bytes across a chunk boundary and persists the clean head', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'utf8-boundary')
  const epoch = 'host:utf8'
  history.beginEpoch(epoch)
  const prefix = Buffer.alloc(16 * 1024 - 1, 97)
  const emoji = Buffer.from('😀')
  const fill = Buffer.alloc(8 * 1024 * 1024 - 6, 98)
  const tail = Buffer.from('end')
  const parts = [prefix, emoji, fill, tail]
  let offset = 0
  for (const part of parts) {
    let consumed = 0
    while (consumed < part.length) {
      consumed += history.append(epoch, offset + consumed, part.subarray(consumed))
      if (consumed < part.length && history.pendingBytes >= HISTORY_FLUSH_BYTES) history.flush()
    }
    offset += part.length
  }
  history.flush()

  const reopened = new TerminalHistory(db, 'utf8-boundary')
  const replay = Buffer.concat(reopened.values())
  expect(replay.subarray(0, 4).toString()).toBe('bbbb')
  expect(replay.subarray(-3).toString()).toBe('end')
  expect(replay.length).toBe(fill.length + tail.length)
})

it('bounds SQLite commits, chunk writes, and blob bytes rewritten under a full scrollback', () => {
  const { db } = createTestDatabase()
  const counters = {
    cursorWrites: 0,
    chunkWrites: 0,
    chunkDeletes: 0,
    chunkSelects: 0,
    writtenBlobBytes: 0,
  }
  const counted = drizzle({
    client: db.$client,
    schema,
    logger: {
      logQuery(query: string, params: unknown[]) {
        if (query.startsWith('insert into "terminal_session_offsets"')) counters.cursorWrites += 1
        if (query.startsWith('delete from "terminal_history_chunks"')) counters.chunkDeletes += 1
        if (query.startsWith('select ') && query.includes('"terminal_history_chunks"'))
          counters.chunkSelects += 1
        if (!query.startsWith('insert into "terminal_history_chunks"')) return
        counters.chunkWrites += 1
        const blob = params.find((value) => value instanceof Uint8Array)
        counters.writtenBlobBytes += blob?.byteLength ?? 0
      },
    },
  })
  initializePlatformDatabase(counted)
  const history = new TerminalHistory(counted, 'bounded-work')
  const epoch = 'host:full'
  history.beginEpoch(epoch)
  const fullBlock = Buffer.alloc(16 * 1024, 65)
  fullBlock[fullBlock.length - 1] = 10
  let offset = 0
  for (let index = 0; index < 512; index += 1) {
    let consumed = 0
    while (consumed < fullBlock.length) {
      consumed += history.append(epoch, offset + consumed, fullBlock.subarray(consumed))
      if (history.pendingBytes >= HISTORY_FLUSH_BYTES) history.flush()
    }
    offset += fullBlock.length
  }
  history.flush()

  counters.cursorWrites = 0
  counters.chunkWrites = 0
  counters.chunkDeletes = 0
  counters.chunkSelects = 0
  counters.writtenBlobBytes = 0

  const burst = Array.from({ length: 128 }, (_, index) =>
    Buffer.from(`line ${index} ${'x'.repeat(2500)}\n`),
  )
  let burstBytes = 0
  for (const frame of burst) {
    let consumed = 0
    while (consumed < frame.length) {
      consumed += history.append(epoch, offset + consumed, frame.subarray(consumed))
      if (history.pendingBytes >= HISTORY_FLUSH_BYTES) history.flush()
    }
    offset += frame.length
    burstBytes += frame.length
  }
  history.flush()

  expect(counters.chunkSelects).toBe(0)
  expect(counters.cursorWrites).toBeLessThanOrEqual(Math.ceil(burstBytes / HISTORY_FLUSH_BYTES) + 1)
  expect(counters.chunkWrites).toBeLessThanOrEqual(40)
  expect(counters.writtenBlobBytes).toBeLessThan(burstBytes * 2)
  expect(counters.chunkDeletes).toBeGreaterThan(0)
  expect(new TerminalHistory(db, 'bounded-work').offset).toBe(offset)
})

it('rolls back pending history and gap writes with a failed epoch transition and commits both on retry', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'atomic-epoch')
  history.beginEpoch('host:1')
  history.append('host:1', 0, Buffer.from('saved'))
  history.flush()

  history.append('host:1', 5, Buffer.from('pending'))
  expect(history.gap('host:1', 12, 20)).toBe(true)
  db.run(sql`CREATE TRIGGER refuse_epoch_cursor BEFORE UPDATE ON terminal_session_offsets
    BEGIN SELECT RAISE(ABORT, 'epoch cursor write failed'); END`)
  try {
    expect(() => history.beginEpoch('host:2')).toThrow('epoch cursor write failed')
  } finally {
    db.run(sql`DROP TRIGGER refuse_epoch_cursor`)
  }

  const afterFailure = new TerminalHistory(db, 'atomic-epoch')
  expect(afterFailure.epoch).toBe('host:1')
  expect(afterFailure.offset).toBe(5)
  expect(Buffer.concat(afterFailure.values()).toString()).toBe('saved')
  expect(db.select().from(terminalHistoryChunks).all()).toHaveLength(1)
  expect(history.epoch).toBe('host:1')

  history.beginEpoch('host:2')
  const afterRetry = new TerminalHistory(db, 'atomic-epoch')
  expect(afterRetry.epoch).toBe('host:2')
  expect(afterRetry.offset).toBe(0)
  expect(Buffer.concat(afterRetry.values())).toEqual(
    Buffer.concat([Buffer.from('savedpending'), GAP_MESSAGE]),
  )
  expect(db.select().from(terminalHistoryChunks).all()).toMatchObject([
    { kind: 'bytes', epoch: 'host:1', startOffset: 0, endOffset: 12 },
    { kind: 'gap', epoch: 'host:1', startOffset: 12, endOffset: 20 },
  ])
})

it('packs escape-dense output into bounded SQLite upserts and replay frames while preserving byte-identical output', () => {
  const { db } = createTestDatabase()
  let chunkUpserts = 0
  const counted = drizzle({
    client: db.$client,
    schema,
    logger: {
      logQuery(query: string) {
        if (query.startsWith('insert into "terminal_history_chunks"')) chunkUpserts += 1
      },
    },
  })
  initializePlatformDatabase(counted)
  const history = new TerminalHistory(counted, 'escape-packed')
  const epoch = 'host:escape'
  history.beginEpoch(epoch, 1)
  const tracker = new Ecma48SequenceTracker()
  const unit = Buffer.from('\x1b[0m')
  const shortSeqs = Buffer.alloc(HISTORY_FLUSH_BYTES)
  for (let offset = 0; offset < shortSeqs.byteLength; offset += unit.byteLength) {
    unit.copy(shortSeqs, offset)
  }

  chunkUpserts = 0
  bufferGroundTerminalOutput(history, tracker, epoch, 0, shortSeqs, 1)
  history.flush()

  expect(chunkUpserts).toBeLessThanOrEqual(8)
  const reopened = new TerminalHistory(db, 'escape-packed')
  expect(reopened.values().length).toBeLessThanOrEqual(8)
  expect(Buffer.concat(reopened.values()).equals(shortSeqs)).toBe(true)

  const denseUnit = Buffer.from('\x1b[38;5;12mx')
  const denseBytes = Math.floor((256 * 1024) / denseUnit.byteLength) * denseUnit.byteLength
  const dense = Buffer.alloc(denseBytes)
  for (let offset = 0; offset < dense.byteLength; offset += denseUnit.byteLength) {
    denseUnit.copy(dense, offset)
  }
  const startOffset = shortSeqs.byteLength
  chunkUpserts = 0
  for (let offset = 0; offset < dense.byteLength; offset += 16 * 1024) {
    const slice = dense.subarray(offset, Math.min(dense.byteLength, offset + 16 * 1024))
    bufferGroundTerminalOutput(history, tracker, epoch, startOffset + offset, slice, 1)
  }
  history.flush()

  expect(chunkUpserts).toBeLessThanOrEqual(32)
  const reopenedAll = new TerminalHistory(db, 'escape-packed')
  expect(reopenedAll.values().length).toBeLessThanOrEqual(24)
  expect(Buffer.concat(reopenedAll.values()).equals(Buffer.concat([shortSeqs, dense]))).toBe(true)
})

it('trims packed escape-dense history at a Ground boundary when line limits evict the head', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'escape-trim')
  const epoch = 'host:trim'
  history.beginEpoch(epoch, 1)
  const tracker = new Ecma48SequenceTracker()
  const lines = Array.from({ length: 5_100 }, (_, index) =>
    Buffer.from(`\x1b[38;5;12mline-${index}\x1b[0m\n`),
  )
  const full = Buffer.concat(lines)

  let offset = 0
  for (let cursor = 0; cursor < full.byteLength; cursor += 16 * 1024) {
    const slice = full.subarray(cursor, Math.min(full.byteLength, cursor + 16 * 1024))
    bufferGroundTerminalOutput(history, tracker, epoch, offset, slice, 1)
    offset += slice.byteLength
  }
  history.flush()

  const reopened = new TerminalHistory(db, 'escape-trim')
  const replay = Buffer.concat(reopened.values())
  expect(replay.length).toBeLessThan(full.length)
  expect(full.subarray(full.length - replay.length).equals(replay)).toBe(true)
  expect(replay.toString().startsWith('\x1b[38;5;12mline-')).toBe(true)
  expect(reopened.values().length).toBeLessThanOrEqual(32)
})

function distinctBackingBytes(chunks: readonly Uint8Array[]): number {
  const buffers = new Set<ArrayBufferLike>()
  for (const chunk of chunks) buffers.add(chunk.buffer)
  let total = 0
  for (const buffer of buffers) total += buffer.byteLength
  return total
}

it('keeps backing buffer bytes compact before and after flush under discontinuous short sequences', () => {
  const { db } = createTestDatabase()
  initializePlatformDatabase(db)
  const history = new TerminalHistory(db, 'discontinuous-sgr')
  const epoch = 'host:disc'
  history.beginEpoch(epoch, 1)
  const tracker = new Ecma48SequenceTracker()
  const unit = Buffer.from('\x1b[0m\x1b[1\x18')

  let offset = 0
  for (let index = 0; index < 400; index += 1) {
    bufferGroundTerminalOutput(history, tracker, epoch, offset, unit, 1)
    offset += unit.byteLength
  }

  const pendingValues = history.values()
  expect(pendingValues).toHaveLength(400)
  expect(Buffer.concat(pendingValues).byteLength).toBe(1_600)
  expect(distinctBackingBytes(pendingValues)).toBeLessThanOrEqual(4 * 1024)

  history.flush()

  const committedValues = history.values()
  expect(committedValues).toHaveLength(400)
  expect(Buffer.concat(committedValues).byteLength).toBe(1_600)
  expect(distinctBackingBytes(committedValues)).toBe(1_600)

  const reopened = new TerminalHistory(db, 'discontinuous-sgr')
  expect(Buffer.concat(reopened.values()).equals(Buffer.from('\x1b[0m'.repeat(400)))).toBe(true)
})
