import { spawnPty, type Pty, type PtyExit } from '@workspace/pty'
import { Ecma48SequenceTracker, TERMINAL_MAX_COLS } from '@workspace/contracts'

import { recordProcessWarning } from '../observability/runtime'
import { RING_BYTES, type HostSessionInfo } from './protocol'

const REDRAW_RESTORE_DELAY_MS = 50

export type SessionSubscriber = {
  output(session: HostSession, offset: number, bytes: Uint8Array): void
  gap(session: HostSession, from: number, to: number): void
  exited(session: HostSession, exit: PtyExit): void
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

type Chunk = {
  readonly offset: number
  readonly bytes: Uint8Array
  readonly isSequence: boolean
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
  private readonly chunks: Chunk[] = []
  private ringBytes = 0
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

    for (const chunk of this.chunks) {
      const chunkEnd = chunk.offset + chunk.bytes.byteLength
      if (chunkEnd <= cursor) continue
      if (chunk.offset > cursor) {
        pushGap(cursor, chunk.offset)
        cursor = chunk.offset
      }
      if (requireGround && chunk.isSequence && cursor > chunk.offset) {
        pushGap(cursor, chunkEnd)
        cursor = chunkEnd
        continue
      }
      const skip = cursor - chunk.offset
      pushOutput(cursor, chunk.bytes.subarray(skip))
      cursor = chunkEnd
    }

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
    options?.onAttached?.(summary)
    for (const event of events) {
      if (event.kind === 'gap') subscriber.gap(this, event.from, event.to)
      else subscriber.output(this, event.offset, event.bytes)
    }
    if (this.exit) subscriber.exited(this, this.exit)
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
    // Copied: the ring outlives the callback, and the runtime may reuse its buffer.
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
    this.tracker.write(bytes, (record) => {
      const endOffset = startOffset + record.endIndex
      const offset = endOffset - record.bytes.byteLength
      this.remember({ offset, bytes: record.bytes.slice(), isSequence: record.isSequence })
    })
  }

  private broadcastLive(offset: number, bytes: Uint8Array) {
    for (const subscriber of this.subscribers) {
      if (this.awaitingHostGround.has(subscriber)) continue
      subscriber.output(this, offset, bytes)
    }
  }

  private remember(chunk: Chunk) {
    const kept = !chunk.isSequence && chunk.bytes.byteLength > RING_BYTES ? keepTail(chunk) : chunk
    this.chunks.push(kept)
    this.ringBytes += kept.bytes.byteLength
    let evicted = false
    while (this.ringBytes > RING_BYTES) {
      this.dropHead()
      evicted = true
    }
    if (evicted) this.alignHeadUtf8()
  }

  /** Always evicts whole Ground-to-Ground records so `chunks[0]` always begins in Ground. */
  private dropHead() {
    const head = this.chunks.shift()
    if (!head) return
    this.ringBytes -= head.bytes.byteLength
  }

  /** Never leave orphaned UTF-8 continuation bytes (`0x80..0xBF`) at the ring head after eviction. */
  private alignHeadUtf8() {
    while (this.chunks.length > 0) {
      const head = this.chunks[0]!
      if (head.isSequence) return
      let skip = 0
      while (skip < head.bytes.byteLength && (head.bytes[skip]! & 0xc0) === 0x80) skip += 1
      if (skip === 0) return
      if (skip >= head.bytes.byteLength) {
        this.dropHead()
        continue
      }
      this.chunks[0] = {
        offset: head.offset + skip,
        bytes: head.bytes.subarray(skip),
        isSequence: false,
      }
      this.ringBytes -= skip
      return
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

function keepTail(chunk: Chunk): Chunk {
  let skip = chunk.bytes.byteLength - RING_BYTES
  // Avoid landing on a UTF-8 continuation byte when trimming oversized plain text.
  while (skip < chunk.bytes.byteLength && (chunk.bytes[skip]! & 0xc0) === 0x80) skip += 1
  return { offset: chunk.offset + skip, bytes: chunk.bytes.subarray(skip), isSequence: false }
}
