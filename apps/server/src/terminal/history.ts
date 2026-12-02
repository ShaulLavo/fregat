import {
  findGroundOffsetAtOrAfter,
  serializeGroundParserState,
  type Ecma48SequenceTracker,
  type SessionId,
} from '@workspace/contracts'
import { and, asc, eq, like, lt } from 'drizzle-orm'
import type { PlatformDatabase } from '../db/client'
import { terminalHistoryChunks, terminalSessionCleanup, terminalSessionOffsets } from '../db/schema'

const MAX_BYTES = 8 * 1024 * 1024
const MAX_LINES = 5_000
const CHUNK_BYTES = 16 * 1024
const INITIAL_CHUNK_CAPACITY = 64
const DIRECT_FULL_CHUNK_BYTES = 4 * 1024
export const HISTORY_FLUSH_BYTES = 64 * 1024
const EMPTY_BUFFER = Buffer.alloc(0)

export const GAP_MESSAGE = Buffer.from(
  '\r\nTerminal output is unavailable for part of this session.\r\n',
)
export const INTERRUPTION_MESSAGE = Buffer.from('\r\nTerminal history was interrupted.\r\n')

type HistoryChunk = Omit<typeof terminalHistoryChunks.$inferSelect, 'owner'>
type HistoryCursor = Omit<typeof terminalSessionOffsets.$inferSelect, 'owner'>
type CursorWriter = Pick<PlatformDatabase, 'insert'>

type BufferedChunk = HistoryChunk & { capacity?: Buffer }
type WritableChunk = BufferedChunk & { capacity: Buffer }
type HistoryHead = {
  sequence: number
  bytes: number
  lineBreaks: number
  chunk: HistoryChunk | null
}

const emptyCursor: HistoryCursor = {
  offset: 0,
  epoch: null,
  retainedBytes: 0,
  retainedLineBreaks: 0,
  clearedThrough: null,
  finalOffset: null,
  hostSession: null,
  parserStateJson: null,
}

export class TerminalHistory {
  private readonly chunks = new Map<number, HistoryChunk>()
  private readonly dirty = new Map<number, BufferedChunk>()
  private cursor: HistoryCursor
  private first: number
  private last: number
  private bufferedLast: number
  private bufferedOffset: number
  private bufferedHostSession: number | null
  private bufferedParserStateJson: string | null
  private cursorDirty = false
  private bufferedBytes = 0
  private bufferedLineBreaks = 0
  private tail: WritableChunk | null = null

  private readonly database: PlatformDatabase
  private readonly owner: string

  constructor(database: PlatformDatabase, owner: string) {
    this.database = database
    this.owner = owner
    const rows = database
      .select()
      .from(terminalHistoryChunks)
      .where(eq(terminalHistoryChunks.owner, owner))
      .orderBy(asc(terminalHistoryChunks.sequence))
      .all()
    for (const { owner: _, ...chunk } of rows) this.chunks.set(chunk.sequence, chunk)
    this.first = rows[0]?.sequence ?? 1
    this.last = rows.at(-1)?.sequence ?? 0
    this.cursor =
      database
        .select({
          offset: terminalSessionOffsets.offset,
          epoch: terminalSessionOffsets.epoch,
          retainedBytes: terminalSessionOffsets.retainedBytes,
          retainedLineBreaks: terminalSessionOffsets.retainedLineBreaks,
          clearedThrough: terminalSessionOffsets.clearedThrough,
          finalOffset: terminalSessionOffsets.finalOffset,
          hostSession: terminalSessionOffsets.hostSession,
          parserStateJson: terminalSessionOffsets.parserStateJson,
        })
        .from(terminalSessionOffsets)
        .where(eq(terminalSessionOffsets.owner, owner))
        .get() ?? emptyCursor
    this.bufferedLast = this.last
    this.bufferedOffset = this.cursor.offset
    this.bufferedHostSession = this.cursor.hostSession
    this.bufferedParserStateJson = this.cursor.parserStateJson
  }

  get epoch() {
    return this.cursor.epoch
  }

  get offset() {
    return this.cursor.offset
  }

  get finalOffset() {
    return this.cursor.finalOffset
  }

  get hostSession() {
    return this.cursor.hostSession
  }

  get parserStateJson() {
    return this.cursor.parserStateJson
  }

  get pendingOffset() {
    return this.bufferedOffset
  }

  get pendingBytes() {
    return this.bufferedBytes
  }

  get hasPending() {
    return this.dirty.size > 0 || this.cursorDirty
  }

  get hasOutput() {
    return this.first <= this.bufferedLast
  }

  beginEpoch(epoch: string, hostSession: number | null = null) {
    if (epoch === this.cursor.epoch) {
      if (hostSession !== null && hostSession !== this.bufferedHostSession) {
        this.bufferedHostSession = hostSession
        this.cursorDirty = true
      }
      return
    }
    const head = this.trimmedHead()
    const cursor: HistoryCursor = {
      offset: 0,
      epoch,
      retainedBytes: head.bytes,
      retainedLineBreaks: head.lineBreaks,
      clearedThrough: null,
      finalOffset: null,
      hostSession,
      parserStateJson: null,
    }
    this.commit(cursor, head)
  }

  values(): readonly Uint8Array[] {
    const result: Uint8Array[] = []
    const head = this.trimmedHead()
    for (let sequence = head.sequence; sequence <= this.bufferedLast; sequence += 1) {
      const chunk = sequence === head.sequence ? head.chunk : this.chunk(sequence)
      if (chunk) result.push(displayBytes(chunk))
    }
    return result
  }

  /** Returns how many input bytes are covered by committed or buffered data. */
  append(epoch: string, offset: number, bytes: Uint8Array): number {
    if (epoch !== this.cursor.epoch || offset > this.bufferedOffset) return 0
    let consumed = Math.min(bytes.length, this.bufferedOffset - offset)
    const available = Math.min(bytes.length - consumed, HISTORY_FLUSH_BYTES - this.bufferedBytes)
    const end = consumed + available
    while (consumed < end) {
      const remaining = end - consumed
      const tail = this.writableChunk(epoch, this.bufferedOffset, 1, remaining)
      const start = tail.data.byteLength
      const count = Math.min(remaining, CHUNK_BYTES - start)
      this.ensureTailCapacity(tail, count)
      const part = bytes.subarray(consumed, consumed + count)
      const lines = lineBreaks(part)
      tail.capacity.set(part, start)
      tail.data = tail.capacity.subarray(0, start + count)
      tail.lineBreaks += lines
      this.bufferedOffset += count
      tail.endOffset = this.bufferedOffset
      this.bufferedBytes += count
      this.bufferedLineBreaks += lines
      consumed += count
    }
    return consumed
  }

  appendSequence(
    epoch: string,
    startOffset: number,
    endOffset: number,
    bytes: Uint8Array,
  ): boolean {
    if (epoch !== this.cursor.epoch || bytes.byteLength === 0) return false
    const lines = lineBreaks(bytes)
    if (bytes.byteLength > CHUNK_BYTES) {
      this.sealTail()
      const sequence = ++this.bufferedLast
      const data = copyCompact(bytes)
      this.dirty.set(sequence, {
        sequence,
        kind: 'bytes',
        data,
        epoch,
        startOffset,
        endOffset,
        lineBreaks: lines,
      })
      this.bufferedOffset = Math.max(this.bufferedOffset, endOffset)
      this.bufferedBytes += data.byteLength
      this.bufferedLineBreaks += lines
      return true
    }
    const tail = this.writableChunk(epoch, startOffset, bytes.byteLength, bytes.byteLength)
    const start = tail.data.byteLength
    this.ensureTailCapacity(tail, bytes.byteLength)
    tail.capacity.set(bytes, start)
    tail.data = tail.capacity.subarray(0, start + bytes.byteLength)
    tail.endOffset = endOffset
    tail.lineBreaks += lines
    this.bufferedOffset = Math.max(this.bufferedOffset, endOffset)
    if (tail.endOffset !== this.bufferedOffset) this.sealTail()
    this.bufferedBytes += bytes.byteLength
    this.bufferedLineBreaks += lines
    return true
  }

  advanceOffset(epoch: string, toOffset: number): boolean {
    if (epoch !== this.cursor.epoch || toOffset <= this.bufferedOffset) return false
    this.bufferedOffset = toOffset
    this.sealTail()
    this.cursorDirty = true
    return true
  }

  setCheckpoint(hostSession: number | null, parserStateJson: string | null) {
    if (
      hostSession === this.bufferedHostSession &&
      parserStateJson === this.bufferedParserStateJson
    )
      return
    this.bufferedHostSession = hostSession
    this.bufferedParserStateJson = parserStateJson
    this.cursorDirty = true
  }

  clearParserState(hostSession: number | null = this.cursor.hostSession) {
    this.setCheckpoint(hostSession, null)
    this.flush()
  }

  commitTrustedGround(hostSession: number | null, inBandResize = false) {
    this.setCheckpoint(hostSession, serializeGroundParserState(inBandResize))
    this.flush()
  }

  gap(epoch: string, from: number, to: number): boolean {
    if (epoch !== this.cursor.epoch || from > this.bufferedOffset) return false
    if (to <= this.bufferedOffset) return true
    this.appendMarker('gap', epoch, this.bufferedOffset, to)
    this.bufferedOffset = to
    return true
  }

  interrupt() {
    const epoch = this.cursor.epoch
    if (epoch === null || this.chunk(this.bufferedLast)?.kind === 'interruption') return
    this.appendMarker('interruption', epoch, null, null)
  }

  discardPending() {
    this.dirty.clear()
    this.tail = null
    this.bufferedLast = this.last
    this.bufferedOffset = this.cursor.offset
    this.bufferedHostSession = this.cursor.hostSession
    this.bufferedParserStateJson = this.cursor.parserStateJson
    this.cursorDirty = false
    this.bufferedBytes = 0
    this.bufferedLineBreaks = 0
  }

  flush(finalOffset = this.cursor.finalOffset) {
    if (!this.hasPending && finalOffset === this.cursor.finalOffset) return
    const head = this.trimmedHead()
    const cursor: HistoryCursor = {
      ...this.cursor,
      offset: this.bufferedOffset,
      finalOffset,
      hostSession: this.bufferedHostSession,
      parserStateJson: this.bufferedParserStateJson,
      retainedBytes: head.bytes,
      retainedLineBreaks: head.lineBreaks,
    }
    this.commit(cursor, head)
  }

  private commit(cursor: HistoryCursor, head: HistoryHead) {
    const writes = new Map(this.dirty)
    if (head.chunk && head.chunk !== this.chunk(head.sequence))
      writes.set(head.sequence, head.chunk)

    this.database.transaction((transaction) => {
      if (head.sequence > this.first)
        transaction
          .delete(terminalHistoryChunks)
          .where(
            and(
              eq(terminalHistoryChunks.owner, this.owner),
              lt(terminalHistoryChunks.sequence, head.sequence),
            ),
          )
          .run()
      for (const [sequence, chunk] of writes) {
        if (sequence < head.sequence) continue
        const { capacity: _, ...entry } = chunk
        transaction
          .insert(terminalHistoryChunks)
          .values({ owner: this.owner, ...entry })
          .onConflictDoUpdate({
            target: [terminalHistoryChunks.owner, terminalHistoryChunks.sequence],
            set: entry,
          })
          .run()
      }
      this.writeCursor(transaction, cursor)
    })

    for (let sequence = this.first; sequence < head.sequence; sequence += 1)
      this.chunks.delete(sequence)
    for (const [sequence, chunk] of writes) {
      if (sequence < head.sequence) continue
      const { capacity: _, ...entry } = chunk
      const data =
        entry.data.byteLength < entry.data.buffer.byteLength ? copyCompact(entry.data) : entry.data
      this.chunks.set(sequence, data === entry.data ? entry : { ...entry, data })
    }
    this.first = head.sequence
    this.last = this.bufferedLast
    this.cursor = cursor
    this.discardPending()
  }

  clear(
    through?: number,
    checkpoint?: { readonly hostSession?: number | null; readonly parserStateJson?: string | null },
  ) {
    const cursor =
      through === undefined
        ? emptyCursor
        : {
            ...emptyCursor,
            epoch: this.cursor.epoch,
            offset: Math.max(through, this.cursor.offset),
            clearedThrough: Math.max(through, this.cursor.offset),
            finalOffset: this.cursor.finalOffset,
            hostSession:
              checkpoint?.hostSession !== undefined
                ? checkpoint.hostSession
                : this.cursor.hostSession,
            parserStateJson:
              checkpoint?.parserStateJson !== undefined
                ? checkpoint.parserStateJson
                : this.cursor.parserStateJson,
          }
    this.database.transaction((transaction) => {
      transaction
        .delete(terminalHistoryChunks)
        .where(eq(terminalHistoryChunks.owner, this.owner))
        .run()
      if (through !== undefined) {
        this.writeCursor(transaction, cursor)
        return
      }
      transaction
        .delete(terminalSessionOffsets)
        .where(eq(terminalSessionOffsets.owner, this.owner))
        .run()
    })
    this.chunks.clear()
    this.first = 1
    this.last = 0
    this.cursor = cursor
    this.discardPending()
  }

  private chunk(sequence: number) {
    return this.dirty.get(sequence) ?? this.chunks.get(sequence)
  }

  private writableChunk(
    epoch: string,
    startOffset: number,
    minSpace: number,
    desiredWrite: number,
  ): WritableChunk {
    if (
      this.tail &&
      this.tail.epoch === epoch &&
      this.tail.endOffset === startOffset &&
      this.tail.data.length + minSpace <= CHUNK_BYTES
    ) {
      return this.tail
    }
    this.sealTail()
    const tail = this.chunk(this.bufferedLast)
    if (
      tail?.kind === 'bytes' &&
      tail.epoch === epoch &&
      tail.endOffset === startOffset &&
      tail.data.length + minSpace <= CHUNK_BYTES
    ) {
      return this.bufferChunk(tail, tail.data.length + desiredWrite)
    }
    return this.bufferChunk(
      {
        sequence: ++this.bufferedLast,
        kind: 'bytes',
        data: EMPTY_BUFFER,
        epoch,
        startOffset,
        endOffset: startOffset,
        lineBreaks: 0,
      },
      desiredWrite,
    )
  }

  private bufferChunk(chunk: BufferedChunk, neededBytes: number): WritableChunk {
    if (chunk.capacity) {
      this.tail = chunk as WritableChunk
      return this.tail
    }
    const capacity = Buffer.allocUnsafeSlow(initialHistoryCapacity(neededBytes))
    capacity.set(chunk.data)
    const buffered = { ...chunk, data: capacity.subarray(0, chunk.data.byteLength), capacity }
    this.dirty.set(chunk.sequence, buffered)
    this.tail = buffered
    return buffered
  }

  private ensureTailCapacity(tail: WritableChunk, extraBytes: number) {
    const needed = tail.data.byteLength + extraBytes
    if (needed <= tail.capacity.byteLength) return
    const grown = Buffer.allocUnsafeSlow(nextHistoryCapacity(needed))
    grown.set(tail.data)
    tail.capacity = grown
    tail.data = grown.subarray(0, tail.data.byteLength)
  }

  private sealTail() {
    const tail = this.tail
    if (!tail) return
    this.tail = null
    const { capacity: _, ...entry } = tail
    if (entry.data.byteLength < tail.capacity.byteLength) entry.data = copyCompact(entry.data)
    this.dirty.set(entry.sequence, entry)
  }

  private appendMarker(
    kind: 'gap' | 'interruption',
    epoch: string,
    from: number | null,
    to: number | null,
  ) {
    this.sealTail()
    const sequence = ++this.bufferedLast
    this.dirty.set(sequence, {
      sequence,
      kind,
      data: EMPTY_BUFFER,
      epoch,
      startOffset: from,
      endOffset: to,
      lineBreaks: 2,
    })
    this.bufferedLineBreaks += 2
  }

  private trimmedHead(): HistoryHead {
    const tail = this.chunk(this.bufferedLast)
    const incompleteLine = tail?.kind === 'bytes' && tail.data.at(-1) !== 10 ? 1 : 0
    const head = {
      sequence: this.first,
      bytes: this.cursor.retainedBytes + this.bufferedBytes,
      lineBreaks: this.cursor.retainedLineBreaks + this.bufferedLineBreaks,
      chunk: this.chunk(this.first) ?? null,
    }
    while (head.chunk && (head.bytes > MAX_BYTES || head.lineBreaks + incompleteLine > MAX_LINES)) {
      const chunk = head.chunk
      if (chunk.kind !== 'bytes') {
        this.dropHead(head)
        continue
      }
      const rawSkip = trimOffset(
        chunk.data,
        head.bytes - MAX_BYTES,
        head.lineBreaks + incompleteLine - MAX_LINES,
      )
      const skip = findGroundOffsetAtOrAfter(chunk.data, rawSkip)
      if (skip >= chunk.data.length) {
        this.dropHead(head)
        continue
      }
      trimHeadBytes(head, skip)
    }
    if (head.sequence !== this.first || head.chunk !== this.chunk(this.first))
      this.trimContinuation(head)
    return head
  }

  private dropHead(head: HistoryHead) {
    const chunk = head.chunk
    if (!chunk) return
    head.bytes -= chunk.data.length
    head.lineBreaks -= chunk.lineBreaks
    head.sequence += 1
    head.chunk = this.chunk(head.sequence) ?? null
  }

  private trimContinuation(head: HistoryHead) {
    let remaining = 3
    while (remaining > 0 && head.chunk?.kind === 'bytes') {
      const data = head.chunk.data
      let skip = 0
      while (skip < data.length && skip < remaining && (data[skip]! & 0xc0) === 0x80) skip += 1
      if (skip === 0) return
      if (skip < data.length) {
        trimHeadBytes(head, skip)
        return
      }
      this.dropHead(head)
      remaining -= skip
    }
  }

  private writeCursor(database: CursorWriter, cursor: HistoryCursor) {
    database
      .insert(terminalSessionOffsets)
      .values({ owner: this.owner, ...cursor })
      .onConflictDoUpdate({ target: terminalSessionOffsets.owner, set: cursor })
      .run()
  }
}

function displayBytes(chunk: HistoryChunk) {
  if (chunk.kind === 'gap') return GAP_MESSAGE
  if (chunk.kind === 'interruption') return INTERRUPTION_MESSAGE
  return chunk.data
}

function trimHeadBytes(head: HistoryHead, skip: number) {
  const chunk = head.chunk
  if (!chunk) return
  const removedLines = lineBreaks(chunk.data.subarray(0, skip))
  head.chunk = {
    ...chunk,
    data: chunk.data.subarray(skip),
    startOffset: chunk.startOffset === null ? null : chunk.startOffset + skip,
    lineBreaks: chunk.lineBreaks - removedLines,
  }
  head.bytes -= skip
  head.lineBreaks -= removedLines
}

function trimOffset(data: Uint8Array, bytes: number, lines: number) {
  let offset = 0
  while (offset < data.length && (offset < bytes || lines > 0)) {
    if (data[offset] === 10) lines -= 1
    offset += 1
  }
  return offset
}

function copyCompact(bytes: Uint8Array): Buffer {
  if (bytes.byteLength === 0) return EMPTY_BUFFER
  const copy = Buffer.allocUnsafeSlow(bytes.byteLength)
  copy.set(bytes)
  return copy
}

function initialHistoryCapacity(needed: number): number {
  if (needed >= DIRECT_FULL_CHUNK_BYTES) return CHUNK_BYTES
  return nextHistoryCapacity(needed)
}

function nextHistoryCapacity(needed: number): number {
  let capacity = INITIAL_CHUNK_CAPACITY
  while (capacity < needed && capacity < CHUNK_BYTES) capacity *= 2
  return Math.min(Math.max(capacity, needed), CHUNK_BYTES)
}

function lineBreaks(data: Uint8Array) {
  let count = 0
  for (const byte of data) if (byte === 10) count += 1
  return count
}

/** Deletes the saved chunks and stream offsets of one session's agent terminals, in any worktree. */
export function deleteAgentHistory(database: PlatformDatabase, sessionId: SessionId) {
  // Owners are JSON `[worktreeId, kind, id]`; `%` and `_` cannot occur in a session id.
  const owners = `%,${JSON.stringify(['agent', sessionId]).slice(1)}`
  database.transaction((transaction) => {
    transaction.delete(terminalHistoryChunks).where(like(terminalHistoryChunks.owner, owners)).run()
    transaction
      .delete(terminalSessionOffsets)
      .where(like(terminalSessionOffsets.owner, owners))
      .run()
    transaction.insert(terminalSessionCleanup).values({ sessionId }).onConflictDoNothing().run()
  })
}

export function agentHistoryCleaned(database: PlatformDatabase, sessionId: SessionId) {
  return (
    database
      .select()
      .from(terminalSessionCleanup)
      .where(eq(terminalSessionCleanup.sessionId, sessionId))
      .get() !== undefined
  )
}

function bufferTerminalOutput(
  history: TerminalHistory,
  epoch: string,
  offset: number,
  data: Uint8Array,
) {
  let consumed = 0
  while (consumed < data.length) {
    consumed += history.append(epoch, offset + consumed, data.subarray(consumed))
    if (consumed === data.length || history.pendingBytes < HISTORY_FLUSH_BYTES) return
    history.flush()
  }
}

export function bufferGroundTerminalOutput(
  history: TerminalHistory,
  tracker: Ecma48SequenceTracker,
  epoch: string,
  offset: number,
  data: Uint8Array,
  hostSession: number | null,
  allowFlush = true,
): number {
  if (epoch !== history.epoch || offset > history.pendingOffset) return 0
  const skip = Math.min(data.byteLength, history.pendingOffset - offset)
  if (skip >= data.byteLength) return data.byteLength
  const visible = data.subarray(skip)
  const baseOffset = offset + skip
  let truncated = false
  let consumedThrough = baseOffset
  tracker.write(visible, (record) => {
    if (truncated) return
    const endOffset = baseOffset + record.endIndex
    const startOffset = endOffset - record.bytes.byteLength
    if (record.isSequence) {
      if (
        allowFlush &&
        history.pendingBytes + record.bytes.byteLength > HISTORY_FLUSH_BYTES &&
        history.hasPending
      ) {
        history.flush()
      }
      if (!allowFlush && history.pendingBytes + record.bytes.byteLength > HISTORY_FLUSH_BYTES) {
        truncated = true
        return
      }
      history.appendSequence(epoch, startOffset, endOffset, record.bytes)
      history.setCheckpoint(hostSession, serializeGroundParserState(record.inBandResize))
      consumedThrough = endOffset
      return
    }
    if (startOffset > history.pendingOffset) history.advanceOffset(epoch, startOffset)
    history.setCheckpoint(hostSession, serializeGroundParserState(record.inBandResize))
    if (allowFlush) {
      bufferTerminalOutput(history, epoch, startOffset, record.bytes)
      consumedThrough = endOffset
      return
    }
    const written = history.append(epoch, startOffset, record.bytes)
    consumedThrough = startOffset + written
    if (written < record.bytes.byteLength) truncated = true
  })
  if (truncated) return Math.max(0, consumedThrough - offset)
  const finalOffset = offset + data.byteLength
  if (finalOffset > history.pendingOffset) history.advanceOffset(epoch, finalOffset)
  history.setCheckpoint(hostSession, JSON.stringify(tracker.serialize()))
  if (allowFlush && history.pendingBytes >= HISTORY_FLUSH_BYTES) history.flush()
  return data.byteLength
}
