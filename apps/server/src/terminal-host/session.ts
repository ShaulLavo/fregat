import { spawnPty, type Pty, type PtyExit } from '@workspace/pty'
import {
  Ecma48SequenceTracker,
  findGroundOffsetAtOrAfter,
  TERMINAL_MAX_COLS,
} from '@workspace/contracts'

import { recordProcessWarning } from '../observability/runtime'
import { RING_BYTES, type HostSessionInfo } from './protocol'

const REDRAW_RESTORE_DELAY_MS = 50
export const REPLAY_FRAME_BYTES = 64 * 1024
const LARGE_PLAIN_VIEW_BYTES = 4 * 1024
const SMALL_PLAIN_VIEW_BYTES = 512
const PLAIN_VIEW_CHUNK_CAP = 192
const INITIAL_RING_CHUNK_BYTES = 64
const MAX_RING_CHUNKS = 256

export type SessionSubscriber = {
  output(session: HostSession, offset: number, bytes: Uint8Array): void
  gap(session: HostSession, from: number, to: number): void
  exited(session: HostSession, exit: PtyExit): void
  startReplay?(session: HostSession, events: readonly ReplayEvent[]): void
}

export type ReplayEvent =
  | { readonly kind: 'gap'; readonly from: number; readonly to: number }
  | { readonly kind: 'output'; readonly offset: number; readonly bytes: Uint8Array }
  | { readonly kind: 'exited'; readonly exit: PtyExit }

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

// Append-only below `end`: replay subarrays stay immutable across async socket drain.
type RingChunk = {
  offset: number
  buffer: Uint8Array
  start: number
  end: number
  hasEscape: boolean
  sealed: boolean
}

class GroundRing {
  private chunks: Array<RingChunk | undefined> = []
  private head = 0
  private bytes = 0
  private openTail = false

  /** Fast path for whole ESC-free PTY reads: skips `.buffer` materialization on fresh Bun Buffers. */
  appendPlainWhole(offset: number, bytes: Uint8Array) {
    const len = bytes.byteLength
    if (len === 0) return
    if (len > RING_BYTES) {
      const trimmed = keepTail(offset, bytes)
      this.appendPlainWhole(trimmed.offset, trimmed.bytes)
      return
    }
    if (
      len >= LARGE_PLAIN_VIEW_BYTES ||
      (len >= SMALL_PLAIN_VIEW_BYTES && this.chunks.length - this.head < PLAIN_VIEW_CHUNK_CAP)
    ) {
      this.pushSealedPlainView(offset, bytes, len)
      return
    }
    this.append(offset, bytes, false)
  }

  append(offset: number, bytes: Uint8Array, isSequence: boolean) {
    const len = bytes.byteLength
    if (len === 0) return
    if (!isSequence && len > RING_BYTES) {
      const trimmed = keepTail(offset, bytes)
      this.appendPlainWhole(trimmed.offset, trimmed.bytes)
      return
    }
    // For sub-slices from mixed escape/plain reads, check backing density before retaining a view.
    if (!isSequence && len >= LARGE_PLAIN_VIEW_BYTES && len * 2 >= bytes.buffer.byteLength) {
      this.pushSealedPlainView(offset, bytes, len)
      return
    }
    const tail = this.tailChunk()
    if (
      tail !== undefined &&
      !tail.sealed &&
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
    if (!isSequence) {
      this.appendPlain(offset, bytes)
      return
    }
    this.appendAtomic(offset, bytes, true)
  }

  private pushSealedPlainView(offset: number, bytes: Uint8Array, len: number) {
    if (this.openTail) this.sealTail()
    this.chunks.push({
      offset,
      buffer: bytes,
      start: 0,
      end: len,
      hasEscape: false,
      sealed: true,
    })
    this.bytes += len
    if (this.bytes > RING_BYTES || this.chunks.length - this.head > MAX_RING_CHUNKS) this.evict()
  }

  /** Seals any open tail before snapshotting so replay references only compact, immutable chunks. */
  sealTail() {
    if (!this.openTail) return
    const tail = this.tailChunk()
    if (tail && !tail.sealed) this.sealChunk(tail)
    this.openTail = false
  }

  collectReplay(
    cursor: number,
    requireGround: boolean,
    pushGap: (from: number, to: number) => void,
    pushOutput: (offset: number, bytes: Uint8Array) => void,
  ): number {
    this.sealTail()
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
        emitBoundedSlices(chunk.offset, view, skip, pushOutput)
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
        !tail.sealed &&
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
      if (!tail.sealed && tail.offset + tailLen === offset && tailLen + len <= REPLAY_FRAME_BYTES) {
        this.writeIntoChunk(tail, bytes, isSequence)
        this.finishAppend(len)
        return
      }
      if (!tail.sealed) this.sealChunk(tail)
    }
    const buffer = Buffer.allocUnsafeSlow(nextChunkCapacity(len))
    buffer.set(bytes, 0)
    this.chunks.push({
      offset,
      buffer,
      start: 0,
      end: len,
      hasEscape: isSequence,
      sealed: false,
    })
    this.openTail = true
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
    chunk.sealed = true
    this.openTail = false
    const used = chunk.end - chunk.start
    if (used * 2 >= chunk.buffer.byteLength) return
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
    if (this.head >= 128 && this.head * 2 >= this.chunks.length) this.compact()
  }

  private trimOrDropHead(): boolean {
    const first = this.chunks[this.head]!
    const firstLen = first.end - first.start
    const excess = this.bytes - RING_BYTES
    if (
      excess >= firstLen ||
      (first.sealed &&
        !first.hasEscape &&
        firstLen >= SMALL_PLAIN_VIEW_BYTES &&
        firstLen <= REPLAY_FRAME_BYTES)
    ) {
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
    this.chunks[this.head] = undefined
    this.bytes -= head.end - head.start
    this.head += 1
    if (this.head >= this.chunks.length) {
      this.chunks.length = 0
      this.head = 0
      this.openTail = false
    }
  }

  /** Never leave orphaned UTF-8 continuation bytes (`0x80..0xBF`) at the ring head after eviction. */
  private alignHeadUtf8() {
    while (this.head < this.chunks.length) {
      const head = this.chunks[this.head]!
      if ((head.buffer[head.start]! & 0xc0) !== 0x80) return
      let skip = 1
      const len = head.end - head.start
      while (skip < len && (head.buffer[head.start + skip]! & 0xc0) === 0x80) skip += 1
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

function emitBoundedSlices(
  chunkOffset: number,
  view: Uint8Array,
  skip: number,
  pushOutput: (offset: number, bytes: Uint8Array) => void,
) {
  const len = view.byteLength
  if (len - skip <= REPLAY_FRAME_BYTES) {
    pushOutput(chunkOffset + skip, skip === 0 ? view : view.subarray(skip))
    return
  }
  for (let pos = skip; pos < len; pos += REPLAY_FRAME_BYTES) {
    const end = Math.min(len, pos + REPLAY_FRAME_BYTES)
    pushOutput(chunkOffset + pos, view.subarray(pos, end))
  }
}

function alignReplaySkip(
  chunkOffset: number,
  view: Uint8Array,
  cursor: number,
  needScan: boolean,
  pushGap: (from: number, to: number) => void,
): number {
  const skip = cursor - chunkOffset
  if (!needScan || skip <= 0) return skip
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

    // Snapshot references to sealed chunks (no byte copies); bounded by one ring per session.
    const events: ReplayEvent[] = []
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

    cursor = this.ring.collectReplay(cursor, requireGround, pushGap, pushOutput)
    const atGround = this.appendAttachTail(subscriber, cursor, requireGround, pushGap, pushOutput)
    if (this.exit) events.push({ kind: 'exited', exit: this.exit })

    const summary: HostAttachSummary = { replayedBytes, gapBytes, atGround }
    options?.onAttached?.(summary)
    if (subscriber.startReplay) {
      subscriber.startReplay(this, events)
      return summary
    }
    for (const event of events) {
      if (event.kind === 'gap') subscriber.gap(this, event.from, event.to)
      else if (event.kind === 'output') subscriber.output(this, event.offset, event.bytes)
      else subscriber.exited(this, event.exit)
    }
    return summary
  }

  private appendAttachTail(
    subscriber: SessionSubscriber,
    cursor: number,
    requireGround: boolean,
    pushGap: (from: number, to: number) => void,
    pushOutput: (offset: number, bytes: Uint8Array) => void,
  ): boolean {
    if (this.tracker.isGround) {
      if (cursor < this.end) pushGap(cursor, this.end)
      return true
    }
    const seqLen = this.tracker.sequenceByteLength
    const sequenceStartOffset = this.end - seqLen
    const canReplaySeq =
      !this.tracker.overflowed && seqLen > 0 && (!requireGround || cursor <= sequenceStartOffset)
    if (canReplaySeq) {
      const replayedFromStart = cursor <= sequenceStartOffset
      if (sequenceStartOffset > cursor) {
        pushGap(cursor, sequenceStartOffset)
        cursor = sequenceStartOffset
      }
      const skip = Math.max(0, cursor - sequenceStartOffset)
      if (skip < seqLen) pushOutput(cursor, this.tracker.snapshotSequenceBytes().subarray(skip))
      return !requireGround || replayedFromStart
    }
    if (this.exit) {
      if (cursor < this.end) pushGap(cursor, this.end)
      return true
    }
    this.awaitingHostGround.set(subscriber, cursor)
    return false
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
    // Node Buffers from Bun PTY are fresh per read (zero-copy view); plain Uint8Arrays copy safely.
    const bytes = data.slice()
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
    // Fast path for ESC-free plain text while in Ground: avoids tracker record and closure allocations.
    if (this.tracker.isGround && bytes.indexOf(0x1b) === -1) {
      this.ring.appendPlainWhole(startOffset, bytes)
      return
    }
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
  const tailLen = bytes.byteLength - skip
  const copy = Buffer.allocUnsafeSlow(tailLen)
  copy.set(bytes.subarray(skip), 0)
  return { offset: offset + skip, bytes: copy }
}
