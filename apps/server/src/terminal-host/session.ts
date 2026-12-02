import { spawnPty, type Pty, type PtyExit } from '@workspace/pty'
import {
  Ecma48SequenceTracker,
  findGroundOffsetAtOrAfter,
  TERMINAL_MAX_COLS,
} from '@workspace/contracts'

import { recordProcessWarning } from '../observability/runtime'
import { RING_BYTES, type HostSessionInfo } from './protocol'

const REDRAW_RESTORE_DELAY_MS = 50
const REPLAY_FRAME_BYTES = 64 * 1024
const MAX_RING_CHUNKS = 256
const INITIAL_RING_CHUNK_BYTES = 1024

export type SessionSubscriber = {
  output(session: HostSession, offset: number, bytes: Uint8Array): void
  gap(session: HostSession, from: number, to: number): void
  exited(session: HostSession, exit: PtyExit): void
  replay?(session: HostSession, deliver: () => void): void
}

export type HostSessionOptions = {
  readonly id: number
  readonly epoch: string
  readonly key: string
  readonly command: readonly [string, ...string[]]
  readonly cwd?: string
  readonly env: Readonly<Record<string, string>>
  readonly cols: number
  readonly rows: number
  readonly onExit: (session: HostSession) => void
  readonly spawn?: typeof spawnPty
}

export type HostAttachSummary = {
  readonly replayedBytes: number
  readonly gapBytes: number
  readonly atGround: boolean
}

// Append-only below `end`: queued async replay subarrays stay immutable across socket drain.
type RingChunk = {
  offset: number
  buffer: Uint8Array
  start: number
  end: number
  hasEscape: boolean
}

class GroundRing {
  private chunks: RingChunk[] = []
  private head = 0
  private bytes = 0
  private totalWritten = 0

  append(offset: number, bytes: Uint8Array, isSequence: boolean) {
    const len = bytes.byteLength
    if (len === 0) return
    const tail = this.tailChunk()
    if (
      tail !== undefined &&
      tail.offset + (tail.end - tail.start) === offset &&
      tail.end + len <= tail.buffer.byteLength &&
      tail.end - tail.start + len <= REPLAY_FRAME_BYTES
    ) {
      tail.buffer.set(bytes, tail.end)
      tail.end += len
      if (isSequence) tail.hasEscape = true
      this.finishAppend(len)
      return
    }
    if (!isSequence && len > RING_BYTES) {
      const trimmed = keepTail(offset, bytes)
      this.appendPlain(trimmed.offset, trimmed.bytes)
      return
    }
    if (!isSequence) {
      this.appendPlain(offset, bytes)
      return
    }
    this.appendAtomic(offset, bytes, true)
  }

  replay(
    cursor: number,
    requireGround: boolean,
    pushGap: (from: number, to: number) => void,
    pushOutput: (offset: number, bytes: Uint8Array) => void,
  ): number {
    for (let index = this.head; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index]!
      const len = chunk.end - chunk.start
      const chunkEnd = chunk.offset + len
      if (chunkEnd <= cursor) continue
      if (chunk.offset > cursor) {
        pushGap(cursor, chunk.offset)
        cursor = chunk.offset
      }
      const view = chunk.buffer.subarray(chunk.start, chunk.end)
      const skip = alignReplaySkip(
        chunk.offset,
        view,
        cursor,
        requireGround && chunk.hasEscape,
        pushGap,
      )
      cursor = chunk.offset + skip
      if (skip < len) {
        pushOutput(cursor, view.subarray(skip))
        cursor = chunkEnd
      }
    }
    return cursor
  }

  private chunkCount() {
    return this.chunks.length - this.head
  }

  private tailChunk(): RingChunk | undefined {
    if (this.head >= this.chunks.length) return undefined
    return this.chunks[this.chunks.length - 1]
  }

  private appendPlain(offset: number, bytes: Uint8Array) {
    let cursor = 0
    while (cursor < bytes.byteLength) {
      const tail = this.tailChunk()
      const tailLen = tail ? tail.end - tail.start : 0
      const canContinue =
        tail !== undefined &&
        tail.offset + tailLen === offset + cursor &&
        tailLen < REPLAY_FRAME_BYTES
      const space = canContinue ? REPLAY_FRAME_BYTES - tailLen : REPLAY_FRAME_BYTES
      const count = Math.min(bytes.byteLength - cursor, space)
      this.appendAtomic(offset + cursor, bytes.subarray(cursor, cursor + count), false)
      cursor += count
    }
  }

  private appendAtomic(offset: number, bytes: Uint8Array, isSequence: boolean) {
    const len = bytes.byteLength
    const tail = this.tailChunk()
    if (tail !== undefined) {
      const tailLen = tail.end - tail.start
      if (tail.offset + tailLen === offset && tailLen + len <= REPLAY_FRAME_BYTES) {
        this.writeIntoChunk(tail, bytes, isSequence)
        this.finishAppend(len)
        return
      }
      this.sealChunk(tail)
    }
    const capacity =
      this.totalWritten >= REPLAY_FRAME_BYTES ? REPLAY_FRAME_BYTES : nextChunkCapacity(len)
    const buffer = Buffer.allocUnsafe(capacity)
    buffer.set(bytes, 0)
    this.chunks.push({ offset, buffer, start: 0, end: len, hasEscape: isSequence })
    this.finishAppend(len)
  }

  private writeIntoChunk(chunk: RingChunk, bytes: Uint8Array, isSequence: boolean) {
    const len = bytes.byteLength
    if (isSequence) chunk.hasEscape = true
    if (chunk.end + len <= chunk.buffer.byteLength) {
      chunk.buffer.set(bytes, chunk.end)
      chunk.end += len
      return
    }
    const used = chunk.end - chunk.start
    const needed = used + len
    const nextCapacity =
      this.totalWritten >= REPLAY_FRAME_BYTES ? REPLAY_FRAME_BYTES : nextChunkCapacity(needed)
    const grown = Buffer.allocUnsafe(nextCapacity)
    grown.set(chunk.buffer.subarray(chunk.start, chunk.end), 0)
    grown.set(bytes, used)
    chunk.buffer = grown
    chunk.start = 0
    chunk.end = needed
  }

  private sealChunk(chunk: RingChunk) {
    const used = chunk.end - chunk.start
    if (used >= chunk.buffer.byteLength / 2) return
    chunk.buffer = chunk.buffer.slice(chunk.start, chunk.end)
    chunk.start = 0
    chunk.end = used
  }

  private finishAppend(len: number) {
    this.bytes += len
    this.totalWritten += len
    if (this.bytes > RING_BYTES || this.chunkCount() > MAX_RING_CHUNKS) this.evict()
  }

  private evict() {
    let evicted = false
    while (this.head < this.chunks.length && this.chunkCount() > MAX_RING_CHUNKS) {
      this.dropHead()
      evicted = true
    }
    while (this.head < this.chunks.length && this.bytes > RING_BYTES) {
      if (this.trimOrDropHead()) evicted = true
    }
    if (evicted) this.alignHeadUtf8()
    if (this.head >= 32) this.compact()
  }

  private trimOrDropHead(): boolean {
    const first = this.chunks[this.head]!
    const firstLen = first.end - first.start
    const excess = this.bytes - RING_BYTES
    if (excess >= firstLen) {
      this.dropHead()
      return true
    }
    const skip = first.hasEscape
      ? findGroundOffsetAtOrAfter(first.buffer.subarray(first.start, first.end), excess)
      : excess
    if (skip >= firstLen) {
      this.dropHead()
      return true
    }
    first.start += skip
    first.offset += skip
    this.bytes -= skip
    return true
  }

  private dropHead() {
    const head = this.chunks[this.head]
    if (!head) return
    this.bytes -= head.end - head.start
    this.head += 1
  }

  /** Never leave orphaned UTF-8 continuation bytes (`0x80..0xBF`) at the ring head after eviction. */
  private alignHeadUtf8() {
    while (this.head < this.chunks.length) {
      const head = this.chunks[this.head]!
      let skip = 0
      const len = head.end - head.start
      while (skip < len && (head.buffer[head.start + skip]! & 0xc0) === 0x80) skip += 1
      if (skip === 0) return
      if (skip >= len) {
        this.dropHead()
        continue
      }
      head.start += skip
      head.offset += skip
      this.bytes -= skip
      return
    }
  }

  private compact() {
    this.chunks = this.chunks.slice(this.head)
    this.head = 0
  }
}

function alignReplaySkip(
  chunkOffset: number,
  view: Uint8Array,
  cursor: number,
  requireGround: boolean,
  pushGap: (from: number, to: number) => void,
): number {
  const skip = cursor - chunkOffset
  if (!requireGround || skip <= 0) return skip
  const groundSkip = findGroundOffsetAtOrAfter(view, skip)
  if (groundSkip > skip) pushGap(cursor, chunkOffset + groundSkip)
  return groundSkip
}

function nextChunkCapacity(needed: number): number {
  let capacity = INITIAL_RING_CHUNK_BYTES
  while (capacity < needed && capacity < REPLAY_FRAME_BYTES) capacity *= 2
  return Math.min(Math.max(capacity, needed), REPLAY_FRAME_BYTES)
}

/** One shell and the Ground-aligned output ring that covers a server's absence. Offsets only grow. */
export class HostSession {
  readonly id: number
  readonly epoch: string
  readonly key: string
  readonly startedAt = new Date().toISOString()
  readonly pty: Pty
  private readonly subscribers = new Set<SessionSubscriber>()
  private readonly awaitingHostGround = new Map<SessionSubscriber, number>()
  private readonly tracker = new Ecma48SequenceTracker()
  private readonly ring = new GroundRing()
  private end = 0
  private cols: number
  private rows: number
  private pendingRedraw: { timer: ReturnType<typeof setTimeout>; inBandResize: boolean } | null =
    null
  exit: PtyExit | null = null

  constructor(options: HostSessionOptions) {
    this.id = options.id
    this.epoch = options.epoch
    this.key = options.key
    this.cols = options.cols
    this.rows = options.rows
    this.pty = (options.spawn ?? spawnPty)({
      command: options.command,
      cwd: options.cwd,
      env: options.env,
      cols: options.cols,
      rows: options.rows,
      onData: (bytes) => this.append(bytes),
    })
    this.pty.exited.then(
      (exit) => this.finish(exit, options.onExit),
      () => this.finish({ exitCode: 1, signal: null }, options.onExit),
    )
  }

  get pid() {
    return this.pty.pid
  }

  get offset() {
    return this.end
  }

  info(): HostSessionInfo {
    return {
      key: this.key,
      session: this.id,
      epoch: this.epoch,
      pid: this.pid,
      startedAt: this.startedAt,
      offset: this.end,
      exited: this.exit !== null,
    }
  }

  subscribe(subscriber: SessionSubscriber) {
    this.subscribers.add(subscriber)
  }

  /**
   * Replays from `from` along Ground-aligned records. When `requireGround` is set and the host is
   * mid-sequence past `from` (or an unfinished sequence overflowed), defers live delivery until the
   * next Ground boundary (`atGround: false`) and emits one gap covering the skipped span.
   */
  attach(
    subscriber: SessionSubscriber,
    from: number,
    options?: {
      readonly requireGround?: boolean
      readonly onAttached?: (summary: HostAttachSummary) => void
    },
  ): HostAttachSummary {
    const requireGround = options?.requireGround === true
    this.subscribers.add(subscriber)
    this.awaitingHostGround.delete(subscriber)

    const events: Array<
      | { readonly kind: 'gap'; readonly from: number; readonly to: number }
      | { readonly kind: 'output'; readonly offset: number; readonly bytes: Uint8Array }
    > = []
    let cursor = Math.min(from, this.end)
    let replayedBytes = 0
    let gapBytes = 0

    const pushGap = (gapFrom: number, gapTo: number) => {
      if (gapTo <= gapFrom) return
      gapBytes += gapTo - gapFrom
      events.push({ kind: 'gap', from: gapFrom, to: gapTo })
    }
    const pushOutput = (offset: number, bytes: Uint8Array) => {
      if (bytes.byteLength === 0) return
      replayedBytes += bytes.byteLength
      events.push({ kind: 'output', offset, bytes })
    }

    cursor = this.ring.replay(cursor, requireGround, pushGap, pushOutput)

    let atGround = true
    if (this.tracker.isGround) {
      if (cursor < this.end) {
        pushGap(cursor, this.end)
        cursor = this.end
      }
    } else {
      const seqBytes = this.tracker.snapshotSequenceBytes()
      const sequenceStartOffset = this.end - seqBytes.byteLength
      const canReplaySeq =
        !this.tracker.overflowed &&
        seqBytes.byteLength > 0 &&
        (!requireGround || cursor <= sequenceStartOffset)
      if (canReplaySeq) {
        const replayedFromStart = cursor <= sequenceStartOffset
        if (sequenceStartOffset > cursor) {
          pushGap(cursor, sequenceStartOffset)
          cursor = sequenceStartOffset
        }
        const skip = Math.max(0, cursor - sequenceStartOffset)
        pushOutput(cursor, seqBytes.subarray(skip))
        cursor = this.end
        atGround = !requireGround || replayedFromStart
      } else if (this.exit) {
        if (cursor < this.end) {
          pushGap(cursor, this.end)
          cursor = this.end
        }
        atGround = true
      } else {
        this.awaitingHostGround.set(subscriber, cursor)
        atGround = false
      }
    }

    const summary: HostAttachSummary = { replayedBytes, gapBytes, atGround }
    const deliver = () => {
      options?.onAttached?.(summary)
      for (const event of events) {
        if (event.kind === 'gap') subscriber.gap(this, event.from, event.to)
        else subscriber.output(this, event.offset, event.bytes)
      }
      if (this.exit) subscriber.exited(this, this.exit)
    }
    if (subscriber.replay) subscriber.replay(this, deliver)
    else deliver()
    return summary
  }

  unsubscribe(subscriber: SessionSubscriber) {
    this.subscribers.delete(subscriber)
    this.awaitingHostGround.delete(subscriber)
  }

  resize(cols: number, rows: number) {
    this.cancelRedraw()
    this.pty.resize(cols, rows)
    this.cols = cols
    this.rows = rows
  }

  redraw(inBandResize: boolean) {
    if (this.pendingRedraw) return
    const delta = this.cols >= TERMINAL_MAX_COLS ? -1 : 1
    // Output confirms the foreground program has seen the first size change.
    const timer = setTimeout(() => this.finishRedraw(), REDRAW_RESTORE_DELAY_MS)
    timer.unref?.()
    this.pendingRedraw = { timer, inBandResize }
    this.resizeForRedraw(this.cols + delta, inBandResize)
  }

  private finishRedraw() {
    const pending = this.pendingRedraw
    if (!pending) return
    this.cancelRedraw()
    this.resizeForRedraw(this.cols, pending.inBandResize)
  }

  private cancelRedraw() {
    if (!this.pendingRedraw) return
    clearTimeout(this.pendingRedraw.timer)
    this.pendingRedraw = null
  }

  private resizeForRedraw(cols: number, inBandResize: boolean) {
    try {
      this.pty.resize(cols, this.rows)
      if (inBandResize) this.pty.write(`\x1b[48;${this.rows};${cols};0;0t`)
    } catch (error) {
      recordProcessWarning('terminal.session.repaint_failed', { area: 'terminal', error })
    }
  }

  append(data: Uint8Array) {
    // Only copy when live subscribers can retain the buffer; the ring and tracker copy what they keep.
    const bytes = this.subscribers.size > 0 ? data.slice() : data
    const chunkStart = this.end
    this.end += bytes.byteLength
    this.processChunk(bytes, chunkStart)
    this.finishRedraw()
  }

  private processChunk(bytes: Uint8Array, chunkStart: number) {
    if (this.awaitingHostGround.size > 0 && !this.tracker.isGround) {
      const split = this.tracker.splitAtGround(bytes)
      if (!split) {
        this.recordGroundSlices(bytes, chunkStart)
        this.broadcastLive(chunkStart, bytes)
        return
      }
      if (split.suffix.byteLength > 0) {
        this.recordGroundSlices(split.suffix, chunkStart)
        this.broadcastLive(chunkStart, split.suffix)
      }
      const groundOffset = chunkStart + split.suffix.byteLength
      const waiting = Array.from(this.awaitingHostGround.entries())
      this.awaitingHostGround.clear()
      for (const [subscriber, gapStart] of waiting) {
        subscriber.gap(this, gapStart, groundOffset)
      }
      if (split.postBoundary.byteLength > 0) {
        this.processChunk(split.postBoundary, groundOffset)
      }
      return
    }
    this.recordGroundSlices(bytes, chunkStart)
    this.broadcastLive(chunkStart, bytes)
  }

  private recordGroundSlices(bytes: Uint8Array, startOffset: number) {
    this.tracker.write(bytes, (record) => {
      const endOffset = startOffset + record.endIndex
      const offset = endOffset - record.bytes.byteLength
      this.ring.append(offset, record.bytes, record.isSequence)
    })
  }

  private broadcastLive(offset: number, bytes: Uint8Array) {
    for (const subscriber of this.subscribers) {
      if (this.awaitingHostGround.has(subscriber)) continue
      subscriber.output(this, offset, bytes)
    }
  }

  private finish(exit: PtyExit, onExit: (session: HostSession) => void) {
    this.cancelRedraw()
    this.exit = exit
    const waiting = Array.from(this.awaitingHostGround.entries())
    this.awaitingHostGround.clear()
    for (const [subscriber, gapStart] of waiting) {
      if (gapStart < this.end) subscriber.gap(this, gapStart, this.end)
    }
    for (const subscriber of this.subscribers) subscriber.exited(this, exit)
    onExit(this)
  }
}

function keepTail(offset: number, bytes: Uint8Array): { offset: number; bytes: Uint8Array } {
  let skip = bytes.byteLength - RING_BYTES
  // Avoid landing on a UTF-8 continuation byte when trimming oversized plain text.
  while (skip < bytes.byteLength && (bytes[skip]! & 0xc0) === 0x80) skip += 1
  return { offset: offset + skip, bytes: bytes.subarray(skip) }
}
