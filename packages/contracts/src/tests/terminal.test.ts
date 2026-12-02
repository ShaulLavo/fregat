import { describe, expect, it } from 'vitest'

import {
  createRawAttachOutputFilter,
  Ecma48SequenceTracker,
  findGroundOffsetAtOrAfter,
  MAX_SEQUENCE_BUFFER_BYTES,
  parsePersistedParserState,
  type GroundRecord,
} from '../ecma48'
import {
  encodeTerminalClientMessage,
  encodeTerminalServerMessage,
  parseTerminalClientMessage,
  parseTerminalServerMessage,
  TERMINAL_CLIENT_TAG_INPUT,
  TERMINAL_CLIENT_TAG_REPLY,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TERMINAL_SERVER_TAG_OUTPUT_OBSERVER,
  TERMINAL_SERVER_TAG_OUTPUT_REPLY,
  TERMINAL_SERVER_TAG_REPLAY,
} from '../terminal'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

describe('terminal protocol', () => {
  it('preserves tagged binary input, reply, replay, and output including invalid UTF-8 and view boundaries', () => {
    const buffer = new Uint8Array([42, 0, 255, 192, 128, 27, 42])
    const data = buffer.subarray(1, -1)

    const inputFrame = encodeTerminalClientMessage({ type: 'input', data }) as Uint8Array
    expect(inputFrame[0]).toBe(TERMINAL_CLIENT_TAG_INPUT)
    expect(parseTerminalClientMessage(inputFrame)).toEqual({ type: 'input', data })
    expect(parseTerminalClientMessage(inputFrame.slice().buffer)).toEqual({ type: 'input', data })

    const replyFrame = encodeTerminalClientMessage({
      type: 'reply',
      generation: 0x01020304,
      data,
    }) as Uint8Array
    expect(replyFrame[0]).toBe(TERMINAL_CLIENT_TAG_REPLY)
    expect(parseTerminalClientMessage(replyFrame)).toEqual({
      type: 'reply',
      generation: 0x01020304,
      data,
    })

    const observerFrame = encodeTerminalServerMessage({
      type: 'output',
      data,
      replyEligible: false,
    }) as Uint8Array
    expect(observerFrame[0]).toBe(TERMINAL_SERVER_TAG_OUTPUT_OBSERVER)
    expect(parseTerminalServerMessage(observerFrame)).toEqual({
      type: 'output',
      data,
      replyEligible: false,
    })

    const replayFrame = encodeTerminalServerMessage({ type: 'replay', data }) as Uint8Array
    expect(replayFrame[0]).toBe(TERMINAL_SERVER_TAG_REPLAY)
    expect(parseTerminalServerMessage(replayFrame)).toEqual({ type: 'replay', data })
    expect(parseTerminalServerMessage(replayFrame.slice().buffer)).toEqual({ type: 'replay', data })

    const ownerFrame = encodeTerminalServerMessage({
      type: 'output',
      data,
      replyEligible: true,
    }) as Uint8Array
    expect(ownerFrame[0]).toBe(TERMINAL_SERVER_TAG_OUTPUT_REPLY)
    expect(parseTerminalServerMessage(ownerFrame)).toEqual({
      type: 'output',
      data,
      replyEligible: true,
    })
  })

  it('does not interpret tagged binary JSON-looking bytes as controls', () => {
    const data = encoder.encode('{"type":"dispose"}')
    const clientFrame = encodeTerminalClientMessage({ type: 'input', data })
    const serverFrame = encodeTerminalServerMessage({ type: 'output', data, replyEligible: false })
    expect(parseTerminalClientMessage(clientFrame)).toEqual({ type: 'input', data })
    expect(parseTerminalServerMessage(serverFrame)).toEqual({
      type: 'output',
      data,
      replyEligible: false,
    })
  })

  it('rejects empty, truncated, or unknown binary frame tags', () => {
    expect(parseTerminalClientMessage(new Uint8Array([]))).toBeNull()
    expect(parseTerminalClientMessage(new Uint8Array([0x02, 1, 2]))).toBeNull()
    expect(
      parseTerminalClientMessage(new Uint8Array([TERMINAL_CLIENT_TAG_REPLY, 0, 0, 1])),
    ).toBeNull()
    expect(parseTerminalServerMessage(new Uint8Array([]))).toBeNull()
    expect(parseTerminalServerMessage(new Uint8Array([0x03, 1, 2]))).toBeNull()
  })

  it('rejects text envelopes for terminal bytes', () => {
    expect(parseTerminalClientMessage({ type: 'input', data: 'pwd\r' })).toBeNull()
    expect(parseTerminalClientMessage('{"type":"input","data":"ls\\r"}')).toBeNull()
    expect(parseTerminalServerMessage({ type: 'output', data: 'ok' })).toBeNull()
    expect(parseTerminalServerMessage('{"type":"output","data":"ok"}')).toBeNull()
  })

  it('normalizes client resize dimensions to bounded integers', () => {
    expect(
      parseTerminalClientMessage({
        cols: TERMINAL_MAX_COLS + 50,
        rows: TERMINAL_MIN_ROWS + 0.8,
        type: 'resize',
      }),
    ).toEqual({
      cols: TERMINAL_MAX_COLS,
      rows: TERMINAL_MIN_ROWS,
      type: 'resize',
    })
    expect(
      parseTerminalClientMessage({
        cols: TERMINAL_MIN_COLS - 100,
        rows: TERMINAL_MAX_ROWS + 100,
        type: 'resize',
      }),
    ).toEqual({
      cols: TERMINAL_MIN_COLS,
      rows: TERMINAL_MAX_ROWS,
      type: 'resize',
    })
  })

  it('parses client dispose messages', () => {
    expect(parseTerminalClientMessage({ type: 'dispose' })).toEqual({ type: 'dispose' })
    expect(parseTerminalClientMessage('{"type":"dispose"}')).toEqual({ type: 'dispose' })
  })

  it('rejects malformed client messages', () => {
    expect(parseTerminalClientMessage('{')).toBeNull()
    expect(parseTerminalClientMessage({ type: 'input', data: 1 })).toBeNull()
    expect(parseTerminalClientMessage({ type: 'resize', cols: '80', rows: 24 })).toBeNull()
    expect(parseTerminalClientMessage({ type: 'unknown' })).toBeNull()
  })

  it('parses server messages including ready generation and rejects malformed payloads', () => {
    expect(
      parseTerminalServerMessage({
        cwd: '/workspace',
        generation: 7,
        shell: '/bin/zsh',
        type: 'ready',
        restoredHistory: false,
      }),
    ).toEqual({
      cwd: '/workspace',
      generation: 7,
      shell: '/bin/zsh',
      type: 'ready',
      restoredHistory: false,
    })
    expect(
      parseTerminalServerMessage({
        cwd: '/workspace',
        shell: '/bin/zsh',
        type: 'ready',
        restoredHistory: false,
      }),
    ).toBeNull()
    expect(parseTerminalServerMessage({ type: 'process', name: 'nvim' })).toEqual({
      name: 'nvim',
      type: 'process',
    })
    expect(parseTerminalServerMessage({ type: 'process', name: 1 })).toBeNull()
    expect(parseTerminalServerMessage({ type: 'exit', exitCode: null })).toEqual({
      exitCode: null,
      type: 'exit',
    })
    expect(parseTerminalServerMessage({ type: 'error', message: 'failed' })).toEqual({
      message: 'failed',
      type: 'error',
    })
    expect(
      parseTerminalServerMessage({ type: 'warning', message: 'history write failed' }),
    ).toEqual({
      message: 'history write failed',
      type: 'warning',
    })
    expect(parseTerminalServerMessage({ type: 'warning', message: null })).toBeNull()
    expect(parseTerminalServerMessage({ type: 'exit', exitCode: Number.NaN })).toBeNull()
  })
})

describe('Ecma48SequenceTracker', () => {
  it('tracks CSI, OSC (BEL and ST), and ?2048 across split chunks while treating 0x9b as UTF-8 ground', () => {
    const tracker = new Ecma48SequenceTracker()
    const records: GroundRecord[] = []
    tracker.write(new Uint8Array([0x9b, 0x36, 0x6e]), (rec) => records.push(rec))
    expect(tracker.isGround).toBe(true)
    expect(records).toHaveLength(1)
    expect(records[0]!.isSequence).toBe(false)

    tracker.write(encoder.encode('\x1b[?2048'), (rec) => records.push(rec))
    expect(tracker.isGround).toBe(false)
    expect(tracker.inBandResize).toBe(false)
    const split = tracker.splitAtGround(encoder.encode('hHELLO'))
    expect(split).not.toBeNull()
    expect(decoder.decode(split!.suffix)).toBe('h')
    expect(decoder.decode(split!.postBoundary)).toBe('HELLO')

    tracker.write(split!.suffix, (rec) => records.push(rec))
    expect(tracker.isGround).toBe(true)
    expect(tracker.inBandResize).toBe(true)
    expect(decoder.decode(records.at(-1)!.bytes)).toBe('\x1b[?2048h')
    expect(records.at(-1)!.inBandResize).toBe(true)

    const saved = JSON.stringify(tracker.serialize())
    const restored = new Ecma48SequenceTracker()
    restored.restore(parsePersistedParserState(saved)!)
    expect(restored.inBandResize).toBe(true)
    expect(restored.isGround).toBe(true)
  })

  it('releases sequenceBuffer on > 64 KiB overflow and commits 0 bytes when terminated', () => {
    const tracker = new Ecma48SequenceTracker()
    const records: GroundRecord[] = []
    tracker.write(encoder.encode('\x1b]0;'), (rec) => records.push(rec))
    tracker.write(new Uint8Array(MAX_SEQUENCE_BUFFER_BYTES + 100).fill(0x61), (rec) =>
      records.push(rec),
    )
    expect(tracker.isGround).toBe(false)
    expect(tracker.overflowed).toBe(true)
    expect(tracker.sequenceByteLength).toBe(0)
    expect(tracker.snapshotSequenceBytes().byteLength).toBe(0)

    tracker.write(encoder.encode('\x07HELLO'), (rec) => records.push(rec))
    expect(tracker.isGround).toBe(true)
    expect(tracker.overflowed).toBe(false)
    expect(records).toHaveLength(1)
    expect(decoder.decode(records[0]!.bytes)).toBe('HELLO')
  })

  it('finds Ground boundaries at or after arbitrary offsets across plain text, CSI, OSC, and ESC interruptions', () => {
    const plain = encoder.encode('hello world')
    expect(findGroundOffsetAtOrAfter(plain, 0)).toBe(0)
    expect(findGroundOffsetAtOrAfter(plain, 5)).toBe(5)
    expect(findGroundOffsetAtOrAfter(plain, plain.byteLength)).toBe(plain.byteLength)

    const mixed = encoder.encode('AB\x1b[38;5;12mCD\x1b]0;title\x1b[?2004hEF')
    expect(findGroundOffsetAtOrAfter(mixed, 2)).toBe(2)
    expect(findGroundOffsetAtOrAfter(mixed, 3)).toBe(12)
    expect(findGroundOffsetAtOrAfter(mixed, 12)).toBe(12)
    expect(findGroundOffsetAtOrAfter(mixed, 13)).toBe(13)
    expect(findGroundOffsetAtOrAfter(mixed, 14)).toBe(14)
    expect(findGroundOffsetAtOrAfter(mixed, 15)).toBe(31)
    expect(findGroundOffsetAtOrAfter(mixed, 24)).toBe(31)
    expect(findGroundOffsetAtOrAfter(mixed, 31)).toBe(31)
  })

  it('delivers identical copied record bytes across single and split writes even when the caller reuses its input buffer', () => {
    const sample = '\x1b[38;5;12mHELLO\x1b]0;title\x07'
    const singleInput = encoder.encode(sample)
    const singleTracker = new Ecma48SequenceTracker()
    const singleCopied: Uint8Array[] = []
    singleTracker.write(singleInput, (record) => singleCopied.push(record.bytes.slice()))
    singleInput.fill(0x58)

    const splitTracker = new Ecma48SequenceTracker()
    const splitCopied: Uint8Array[] = []
    for (const part of ['\x1b[38;5;', '12mHEL', 'LO\x1b]0;', 'title\x07']) {
      const buf = encoder.encode(part)
      splitTracker.write(buf, (record) => splitCopied.push(record.bytes.slice()))
      buf.fill(0x58)
    }

    expect(singleCopied.map((bytes) => decoder.decode(bytes)).join('')).toBe(sample)
    expect(splitCopied.map((bytes) => decoder.decode(bytes)).join('')).toBe(sample)
  })

  it('resynchronizes when ESC interrupts OSC, DCS, or APC in one chunk or split across reads', () => {
    for (const [label, chunks, expected] of [
      ['osc single', ['\x1b]0;Title\x1b[31mHELLO'], ['\x1b]0;Title\x1b[31m', 'HELLO']],
      ['osc split', ['\x1b]0;Title\x1b', '[31mHELLO'], ['\x1b]0;Title\x1b[31m', 'HELLO']],
      ['dcs single', ['\x1bPfoo\x1b[31mHELLO'], ['\x1bPfoo\x1b[31m', 'HELLO']],
      ['dcs split', ['\x1bPfoo\x1b', '[31mHELLO'], ['\x1bPfoo\x1b[31m', 'HELLO']],
      ['apc single', ['\x1b_foo\x1b[31mHELLO'], ['\x1b_foo\x1b[31m', 'HELLO']],
      ['apc split', ['\x1b_foo\x1b', '[31mHELLO'], ['\x1b_foo\x1b[31m', 'HELLO']],
      ['osc esc7', ['\x1b]0;Title\x1b', '7HELLO'], ['\x1b]0;Title\x1b7', 'HELLO']],
      ['osc double esc', ['\x1b]0;Title\x1b\x1b[31mHELLO'], ['\x1b]0;Title\x1b\x1b[31m', 'HELLO']],
    ] as const) {
      const tracker = new Ecma48SequenceTracker()
      const records: Array<{ start: number; end: number; text: string }> = []
      let base = 0
      for (const chunk of chunks) {
        const encoded = encoder.encode(chunk)
        tracker.write(encoded, (rec) => {
          const end = base + rec.endIndex
          const start = end - rec.bytes.byteLength
          records.push({ start, end, text: decoder.decode(rec.bytes) })
        })
        base += encoded.byteLength
      }
      expect(tracker.isGround, label).toBe(true)
      expect(
        records.map((rec) => rec.text),
        label,
      ).toEqual([...expected])
      // Retained records must be contiguous and non-overlapping across the entire input span.
      expect(records[0]?.start, label).toBe(0)
      expect(records.at(-1)?.end, label).toBe(base)
      for (let i = 1; i < records.length; i += 1) {
        expect(records[i]!.start, label).toBe(records[i - 1]!.end)
      }
    }

    // ?2048h following an ESC-interrupted OSC updates inBandResize accurately.
    const modeTracker = new Ecma48SequenceTracker()
    modeTracker.write(encoder.encode('\x1b]0;Title\x1b'))
    modeTracker.write(encoder.encode('[?2048h'))
    expect(modeTracker.isGround).toBe(true)
    expect(modeTracker.inBandResize).toBe(true)

    // splitAtGround matches ESC-interrupted string boundaries across reads.
    const splitTracker = new Ecma48SequenceTracker()
    splitTracker.write(encoder.encode('\x1b]0;Title\x1b'))
    expect(splitTracker.state).toBe('osc-escape')
    const split = splitTracker.splitAtGround(encoder.encode('[31mHELLO'))
    expect(split).not.toBeNull()
    expect(decoder.decode(split!.suffix)).toBe('[31m')
    expect(decoder.decode(split!.postBoundary)).toBe('HELLO')

    // Restoring a checkpoint in osc-escape at 64 KiB must match live tracker behavior when ST (`\`) lands.
    const capOscEsc = encoder.encode(`\x1b]0;${'a'.repeat(MAX_SEQUENCE_BUFFER_BYTES - 5)}\x1b`)
    const liveTracker = new Ecma48SequenceTracker()
    liveTracker.write(capOscEsc)
    const restoredTracker = new Ecma48SequenceTracker()
    restoredTracker.restore(liveTracker.serialize())
    const liveRecs: string[] = []
    const restoredRecs: string[] = []
    liveTracker.write(encoder.encode('\\HELLO'), (rec) => liveRecs.push(decoder.decode(rec.bytes)))
    restoredTracker.write(encoder.encode('\\HELLO'), (rec) =>
      restoredRecs.push(decoder.decode(rec.bytes)),
    )
    expect(restoredRecs).toEqual(liveRecs)
    expect(restoredRecs).toEqual(['HELLO'])
  })

  it('recovers at an interrupting ESC identically across lengths around 64 KiB and read boundaries', () => {
    const assertSplitRecovery = (
      prefixLen: number,
      label: string,
      chunks: readonly Uint8Array[],
    ) => {
      const tracker = new Ecma48SequenceTracker()
      const records: Array<{ start: number; end: number; text: string }> = []
      let base = 0
      for (const chunk of chunks) {
        tracker.write(chunk, (rec) => {
          const end = base + rec.endIndex
          const start = end - rec.bytes.byteLength
          records.push({ start, end, text: decoder.decode(rec.bytes) })
        })
        base += chunk.byteLength
      }
      expect(tracker.isGround, label).toBe(true)
      expect(tracker.inBandResize, label).toBe(true)
      expect(records, label).toEqual([
        { start: prefixLen, end: prefixLen + 8, text: '\x1b[?2048h' },
        { start: prefixLen + 8, end: prefixLen + 13, text: 'HELLO' },
      ])
    }

    for (const [kind, opener] of [
      ['osc', '\x1b]0;'],
      ['dcs', '\x1bP'],
      ['apc', '\x1b_'],
      ['csi', '\x1b['],
    ] as const) {
      const fillerChar = kind === 'csi' ? '1' : 'a'
      for (const prefixLen of [
        MAX_SEQUENCE_BUFFER_BYTES - 5,
        MAX_SEQUENCE_BUFFER_BYTES - 1,
        MAX_SEQUENCE_BUFFER_BYTES,
        MAX_SEQUENCE_BUFFER_BYTES + 4,
      ]) {
        const prefix = `${opener}${fillerChar.repeat(prefixLen - opener.length)}`
        const full = encoder.encode(`${prefix}\x1b[?2048hHELLO`)
        const fourKib = Array.from({ length: Math.ceil(full.byteLength / 4096) }, (_, idx) =>
          full.subarray(idx * 4096, Math.min(full.byteLength, (idx + 1) * 4096)),
        )
        assertSplitRecovery(prefixLen, `${kind} len=${prefixLen} single`, [full])
        assertSplitRecovery(prefixLen, `${kind} len=${prefixLen} before-ESC`, [
          full.subarray(0, prefixLen),
          full.subarray(prefixLen),
        ])
        assertSplitRecovery(prefixLen, `${kind} len=${prefixLen} after-ESC`, [
          full.subarray(0, prefixLen + 1),
          full.subarray(prefixLen + 1),
        ])
        assertSplitRecovery(prefixLen, `${kind} len=${prefixLen} 4KiB`, fourKib)
      }
    }
  })
})

describe('createRawAttachOutputFilter', () => {
  it('enforces a fail-closed allowlist in observer mode while preserving rendering and input modes', () => {
    const filter = createRawAttachOutputFilter()
    const input = encoder.encode(
      'A\x05\x1b[c\x1b[>c\x1b[6n\x1b[18t\x1b]10;?\x07\x1b[?2048h\x1b[?1004h\x1b[?2031h' +
        '\x1b[?2004h\x1b[?1000;1006h\x1b[>1u\x1b[31mhi\x1b[0m\x1b]0;Title\x07',
    )
    const out = decoder.decode(filter.filterObserver(input))
    expect(out).toBe('A\x1b[?2004h\x1b[?1000;1006h\x1b[>1u\x1b[31mhi\x1b[0m\x1b]0;Title\x07')
  })

  it('preserves CAN cancellation bytes in observer gap frames after live reply-owner prefixes and drops unsafe interrupted OSCs', () => {
    const filter = createRawAttachOutputFilter()
    const ownerPrefix = filter.filterReplyOwner(encoder.encode('\x1b]0;Unfinished'))
    const gapFrame = filter.filterObserver(encoder.encode('\x18\r\nGAP\r\n'))
    const liveAfter = filter.filterReplyOwner(encoder.encode('LIVE'))
    expect(decoder.decode(ownerPrefix)).toBe('\x1b]0;Unfinished')
    expect(decoder.decode(gapFrame)).toBe('\x18\r\nGAP\r\n')
    expect(decoder.decode(liveAfter)).toBe('LIVE')

    // Interrupted unsafe OSC query followed by CSI in observer mode still strips the unsafe OSC.
    const unsafeInterrupted = filter.filterObserver(encoder.encode('\x1b]10;?\x1b[31mSAFE'))
    expect(decoder.decode(unsafeInterrupted)).toBe('\x1b[31mSAFE')
  })

  it('passes live 0x02 owner traffic through untouched (including large OSC) while stripping only ?2048', () => {
    const filter = createRawAttachOutputFilter()
    const largeOsc = `\x1b]52;c;${'A'.repeat(100_000)}\x07`
    const chunk1 = encoder.encode(`\x1b[c\x1b[?2048`)
    const chunk2 = encoder.encode(`h\x1b[?2004;2048h\x1b[18t${largeOsc}`)
    const out =
      decoder.decode(filter.filterReplyOwner(chunk1)) +
      decoder.decode(filter.filterReplyOwner(chunk2))
    expect(out).toBe(`\x1b[c\x1b[?2004h\x1b[18t${largeOsc}`)

    // Interrupted esc/csi/private-csi prefixes must not leak ?2048h or leave unfinished CSIs behind.
    for (const [chunks, expected] of [
      [['\x1b[?2004', '\x1b[?2048hHELLO'], 'HELLO'],
      [['\x1b[?2004\x1b[?2048hHELLO'], 'HELLO'],
      [['\x1b[\x1b[?2048hHELLO'], 'HELLO'],
      [['\x1b\x1b[?2048hHELLO'], 'HELLO'],
      [['\x1b[?1000', '\x1b[?2004;2048hHELLO'], '\x1b[?2004hHELLO'],
    ] as const) {
      const f = createRawAttachOutputFilter()
      const rendered = chunks
        .map((c) => decoder.decode(f.filterReplyOwner(encoder.encode(c))))
        .join('')
      expect(rendered).toBe(expected)
    }

    // Streamed CSI/256B-private-CSI/OSC/DCS/APC prefixes canceled cleanly when ?2048h/l is stripped.
    const longPrivateCsi = `\x1b[?${'1;'.repeat(130)}`
    for (const [chunks, expected] of [
      [['\x1b[31\x1b[?2048hHELLO'], '\x1b[31\x18HELLO'],
      [['\x1b[31', '\x1b[?2048lHELLO'], '\x1b[31\x18HELLO'],
      [['\x1b[31\x1b', '[?2048hHELLO'], '\x1b[31\x18HELLO'],
      [[`${longPrivateCsi}\x1b[?2048hHELLO`], `${longPrivateCsi}\x18HELLO`],
      [['\x1b]0;Title\x1b[?2048hHELLO'], '\x1b]0;Title\x07HELLO'],
      [['\x1bPfoo\x1b[?2048hHELLO'], '\x1bPfoo\x18HELLO'],
      [['\x1b_foo\x1b[?2048hHELLO'], '\x1b_foo\x18HELLO'],
    ] as const) {
      const f = createRawAttachOutputFilter()
      const rendered = chunks
        .map((c) => decoder.decode(f.filterReplyOwner(encoder.encode(c))))
        .join('')
      expect(rendered).toBe(expected)
      const downstream = new Ecma48SequenceTracker()
      const textParts: string[] = []
      downstream.write(encoder.encode(rendered), (rec) => {
        if (!rec.isSequence) textParts.push(decoder.decode(rec.bytes))
      })
      expect(downstream.isGround).toBe(true)
      expect(downstream.inBandResize).toBe(false)
      expect(textParts.join('')).toBe('HELLO')
    }
  })
})
