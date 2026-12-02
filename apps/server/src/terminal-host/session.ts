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
const DIRECT_FULL_CHUNK_BYTES = 16 * 1024
const INITIAL_RING_CHUNK_BYTES = 64
const MAX_RING_CHUNKS = 256

export type SessionSubscriber = {
  output(session: HostSession, offset: number, bytes: Uint8Array): void
  gap(session: HostSession, from: number, to: number): void
  exited(session: HostSession, exit: PtyExit): void
  startReplay?(session: HostSession, cursor: number, requireGround: boolean): void
}

export type ReplayStep =
  | {
      readonly kind: 'gap'
      readonly from: number
      readonly to: number
      readonly nextCursor: number
      readonly done: boolean
    }
  | {
      readonly kind: 'output'
      readonly offset: number
      readonly bytes: Uint8Array
      readonly nextCursor: number
      readonly done: boolean
    }
  | {
      readonly kind: 'exited'
      readonly exit: PtyExit
      readonly nextCursor: number
      readonly done: true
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

type RingStep =
  | {
      readonly kind: 'gap'
      readonly from: number
      readonly to: number
      readonly nextCursor: number
    }
  | {
      readonly kind: 'output'
      readonly offset: number
      readonly bytes: Uint8Array
      readonly nextCursor: number
    }

// Append-only below `end`: replay subarrays stay immutable until the chunk is replaced or dropped.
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

  nextStep(cursor: number, requireGround: boolean): RingStep | null {
    for (let index = this.head; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index]!
      const len = chunk.end - chunk.start
      const chunkEnd = chunk.offset + len
      if (chunkEnd <= cursor) continue
      if (chunk.offset > cursor) {
        return { kind: 'gap', from: cursor, to: chunk.offset, nextCursor: chunk.offset }
      }
      const view = chunk.buffer.subarray(chunk.start, chunk.end)
      const skip = cursor - chunk.offset
      const gapTo = midChunkGapEnd(chunk.offset, view, skip, requireGround && chunk.hasEscape)
      if (gapTo > cursor) return { kind: 'gap', from: cursor, to: gapTo, nextCursor: gapTo }
      return { kind: 'output', offset: cursor, bytes: view.subarray(skip), nextCursor: chunkEnd }
    }
    return null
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
    const buffer = Buffer.allocUnsafeSlow(initialChunkCapacity(len))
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
    const grown = Buffer.allocUnsafeSlow(nextChunkCapacity(needed))
    grown.set(chunk.buffer.subarray(chunk.start, chunk.end), 0)
    grown.set(bytes, used)
    chunk.buffer = grown
    chunk.start = 0
    chunk.end = needed
  }

  private sealChunk(chunk: RingChunk) {
    const used = chunk.end - chunk.start
    const spare = chunk.buffer.byteLength - used
    if (spare <= 0 || (spare <= 64 && used * 2 > chunk.buffer.byteLength)) return
    const compact = Buffer.allocUnsafeSlow(used)
    compact.set(chunk.buffer.subarray(chunk.start, chunk.end), 0)
    chunk.buffer = compact
    chunk.start = 0
    chunk.end = used
  }

  private finishAppend(len: number) {
    this.bytes += len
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

function midChunkGapEnd(
  chunkOffset: number,
  view: Uint8Array,
  skip: number,
  needScan: boolean,
): number {
  if (!needScan || skip <= 0) return chunkOffset + skip
  return chunkOffset + findGroundOffsetAtOrAfter(view, skip)
}

function initialChunkCapacity(needed: number): number {
  if (needed >= DIRECT_FULL_CHUNK_BYTES) return REPLAY_FRAME_BYTES
  return nextChunkCapacity(needed)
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

    const startCursor = Math.min(from, this.end)
    const summary = this.computeAttachSummary(startCursor, requireGround)
    options?.onAttached?.(summary)
    if (subscriber.startReplay) {
      subscriber.startReplay(this, startCursor, requireGround)
      return summary
    }
    this.deliverReplaySync(subscriber, startCursor, requireGround)
    return summary
  }

  /** Pulls one bounded replay event at or after `cursor`, or returns `null` when caught up. */
  nextReplayStep(
    subscriber: SessionSubscriber,
    cursor: number,
    requireGround: boolean,
  ): ReplayStep | null {
    const ringStep = this.ring.nextStep(cursor, requireGround)
    if (ringStep) return { ...ringStep, done: false }
    return this.nextTailStep(subscriber, cursor, requireGround)
  }

  private deliverReplaySync(
    subscriber: SessionSubscriber,
    startCursor: number,
    requireGround: boolean,
  ) {
    let cursor = startCursor
    for (;;) {
      const step = this.nextReplayStep(subscriber, cursor, requireGround)
      if (!step) return
      cursor = step.nextCursor
      if (step.kind === 'gap') subscriber.gap(this, step.from, step.to)
      else if (step.kind === 'output') subscriber.output(this, step.offset, step.bytes)
      else subscriber.exited(this, step.exit)
      if (step.done) return
    }
  }

  private computeAttachSummary(startCursor: number, requireGround: boolean): HostAttachSummary {
    let cursor = startCursor
    let replayedBytes = 0
    let gapBytes = 0
    for (;;) {
      const step = this.ring.nextStep(cursor, requireGround)
      if (!step) break
      cursor = step.nextCursor
      if (step.kind === 'gap') gapBytes += step.to - step.from
      else replayedBytes += step.bytes.byteLength
    }
    if (this.tracker.isGround) {
      if (cursor < this.end) gapBytes += this.end - cursor
      return { replayedBytes, gapBytes, atGround: true }
    }
    const seqBytes = this.tracker.snapshotSequenceBytes()
    const sequenceStartOffset = this.end - seqBytes.byteLength
    const canReplaySeq =
      !this.tracker.overflowed &&
      seqBytes.byteLength > 0 &&
      (!requireGround || cursor <= sequenceStartOffset)
    if (canReplaySeq) {
      const replayedFromStart = cursor <= sequenceStartOffset
      if (sequenceStartOffset > cursor) {
        gapBytes += sequenceStartOffset - cursor
        cursor = sequenceStartOffset
      }
      replayedBytes += Math.max(0, this.end - cursor)
      return { replayedBytes, gapBytes, atGround: !requireGround || replayedFromStart }
    }
    if (this.exit) {
      if (cursor < this.end) gapBytes += this.end - cursor
      return { replayedBytes, gapBytes, atGround: true }
    }
    return { replayedBytes, gapBytes, atGround: false }
  }

  private nextTailStep(
    subscriber: SessionSubscriber,
    cursor: number,
    requireGround: boolean,
  ): ReplayStep | null {
    if (this.tracker.isGround) {
      if (cursor < this.end) {
        return { kind: 'gap', from: cursor, to: this.end, nextCursor: this.end, done: !this.exit }
      }
      return this.exit
        ? { kind: 'exited', exit: this.exit, nextCursor: this.end, done: true }
        : null
    }
    const seqBytes = this.tracker.snapshotSequenceBytes()
    const sequenceStartOffset = this.end - seqBytes.byteLength
    const canReplaySeq =
      !this.tracker.overflowed &&
      seqBytes.byteLength > 0 &&
      (!requireGround || cursor <= sequenceStartOffset)
    if (canReplaySeq) {
      if (cursor >= this.end) {
        return this.exit
          ? { kind: 'exited', exit: this.exit, nextCursor: this.end, done: true }
          : null
      }
      if (sequenceStartOffset > cursor) {
        return {
          kind: 'gap',
          from: cursor,
          to: sequenceStartOffset,
          nextCursor: sequenceStartOffset,
          done: false,
        }
      }
      const skip = Math.max(0, cursor - sequenceStartOffset)
      return {
        kind: 'output',
        offset: cursor,
        bytes: seqBytes.subarray(skip),
        nextCursor: this.end,
        done: !this.exit,
      }
    }
    if (this.exit) {
      if (cursor < this.end) {
        return { kind: 'gap', from: cursor, to: this.end, nextCursor: this.end, done: false }
      }
      return { kind: 'exited', exit: this.exit, nextCursor: this.end, done: true }
    }
    this.awaitingHostGround.set(subscriber, cursor)
    return null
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
