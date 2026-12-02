export const MAX_SEQUENCE_BUFFER_BYTES = 65_536

export type Ecma48State =
  | 'ground'
  | 'escape'
  | 'escape-intermediate'
  | 'csi'
  | 'osc'
  | 'osc-escape'
  | 'string'
  | 'string-escape'

export type PersistedParserState = {
  readonly inBandResize: boolean
  readonly state: Ecma48State
  readonly overflowed: boolean
  readonly sequenceBufferBase64: string
}

export type GroundRecord = {
  /** Borrowed view valid only during the `onRecord` callback; copy if retained past the call. */
  readonly bytes: Uint8Array
  readonly isSequence: boolean
  /** 1-based byte index within the current `write(bytes)` buffer where this record ended. */
  readonly endIndex: number
  readonly inBandResize: boolean
}

const GROUND_PARSER_STATE_FALSE = JSON.stringify({
  inBandResize: false,
  state: 'ground',
  overflowed: false,
  sequenceBufferBase64: '',
} satisfies PersistedParserState)

const GROUND_PARSER_STATE_TRUE = JSON.stringify({
  inBandResize: true,
  state: 'ground',
  overflowed: false,
  sequenceBufferBase64: '',
} satisfies PersistedParserState)

export function serializeGroundParserState(inBandResize: boolean): string {
  return inBandResize ? GROUND_PARSER_STATE_TRUE : GROUND_PARSER_STATE_FALSE
}

export type GroundSplit = {
  readonly suffix: Uint8Array
  readonly postBoundary: Uint8Array
}

const VALID_STATES = new Set<string>([
  'ground',
  'escape',
  'escape-intermediate',
  'csi',
  'osc',
  'osc-escape',
  'string',
  'string-escape',
])

const ESC = 0x1b
const BEL = 0x07
const CAN = 0x18
const SUB = 0x1a
const BACKSLASH = 0x5c
const ESC_BYTE = new Uint8Array([ESC])

function stepState(state: Ecma48State, byte: number): Ecma48State {
  if (byte === CAN || byte === SUB) return 'ground'
  if (state === 'ground') return byte === ESC ? 'escape' : 'ground'
  if (state === 'escape') return stepEscape(byte)
  if (state === 'escape-intermediate') return stepEscapeIntermediate(byte)
  if (state === 'csi') return stepCsi(byte)
  if (state === 'osc') return stepOsc(byte)
  if (state === 'osc-escape') return stepTerminatorEscape(byte)
  if (state === 'string') return byte === ESC ? 'string-escape' : 'string'
  return stepTerminatorEscape(byte)
}

function stepEscape(byte: number): Ecma48State {
  if (byte === ESC) return 'escape'
  if (byte === 0x5b) return 'csi'
  if (byte === 0x5d) return 'osc'
  if (byte === 0x50 || byte === 0x58 || byte === 0x5e || byte === 0x5f) return 'string'
  if (byte >= 0x20 && byte <= 0x2f) return 'escape-intermediate'
  if (byte >= 0x30 && byte <= 0x7e) return 'ground'
  return 'escape'
}

function stepEscapeIntermediate(byte: number): Ecma48State {
  if (byte === ESC) return 'escape'
  if (byte >= 0x20 && byte <= 0x2f) return 'escape-intermediate'
  if (byte >= 0x30 && byte <= 0x7e) return 'ground'
  return 'escape-intermediate'
}

function stepCsi(byte: number): Ecma48State {
  if (byte === ESC) return 'escape'
  if (byte >= 0x40 && byte <= 0x7e) return 'ground'
  return 'csi'
}

function stepOsc(byte: number): Ecma48State {
  if (byte === BEL) return 'ground'
  if (byte === ESC) return 'osc-escape'
  return 'osc'
}

function stepTerminatorEscape(byte: number): Ecma48State {
  if (byte === BACKSLASH) return 'ground'
  return stepEscape(byte)
}

/**
 * For a buffer that begins in `ground`, returns the smallest offset `>= targetOffset` where the
 * ECMA-48 parser is back in `ground`.
 */
export function findGroundOffsetAtOrAfter(bytes: Uint8Array, targetOffset: number): number {
  if (targetOffset <= 0) return 0
  if (targetOffset >= bytes.byteLength) return bytes.byteLength
  const firstEsc = bytes.subarray(0, targetOffset).indexOf(ESC)
  if (firstEsc === -1) return targetOffset
  let state: Ecma48State = 'escape'
  let i = firstEsc + 1
  while (i < targetOffset) {
    if (state === 'ground') {
      const nextEsc = bytes.subarray(i, targetOffset).indexOf(ESC)
      if (nextEsc === -1) return targetOffset
      state = 'escape'
      i += nextEsc + 1
      continue
    }
    state = stepState(state, bytes[i]!)
    i += 1
  }
  while (i < bytes.byteLength && state !== 'ground') {
    state = stepState(state, bytes[i]!)
    i += 1
  }
  return i
}

function scanCleanSequence(bytes: Uint8Array, escIndex: number): number {
  const limit = Math.min(bytes.byteLength, escIndex + MAX_SEQUENCE_BUFFER_BYTES)
  let state: Ecma48State = 'escape'
  for (let i = escIndex + 1; i < limit; i += 1) {
    const byte = bytes[i]!
    if (byte === CAN || byte === SUB) return -(i + 1)
    if (
      byte === ESC &&
      (state === 'escape' || state === 'escape-intermediate' || state === 'csi')
    ) {
      return 0
    }
    if ((state === 'osc-escape' || state === 'string-escape') && byte !== BACKSLASH) {
      return 0
    }
    state = stepState(state, byte)
    if (state === 'ground') return i + 1
  }
  return 0
}

function applyModeUpdate(sequence: Uint8Array, currentInBandResize: boolean): boolean {
  const escIndex = sequence.lastIndexOf(ESC)
  const active = escIndex > 0 ? sequence.subarray(escIndex) : sequence
  if (active.byteLength === 2 && active[0] === ESC && active[1] === 0x63) return false
  if (active.byteLength < 5 || active[0] !== ESC || active[1] !== 0x5b || active[2] !== 0x3f) {
    return currentInBandResize
  }
  const finalByte = active[active.byteLength - 1]
  if (finalByte !== 0x68 && finalByte !== 0x6c) return currentInBandResize
  let param = 0
  let hasDigits = false
  for (let i = 3; i < active.byteLength - 1; i += 1) {
    const b = active[i]!
    if (b >= 0x30 && b <= 0x39) {
      param = Math.min(100_000, param * 10 + (b - 0x30))
      hasDigits = true
      continue
    }
    if (b === 0x3b) {
      if (hasDigits && param === 2048) return finalByte === 0x68
      param = 0
      hasDigits = false
      continue
    }
    return currentInBandResize
  }
  if (hasDigits && param === 2048) return finalByte === 0x68
  return currentInBandResize
}

function concatBytes(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!.slice()
  const out = new Uint8Array(totalLength)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ''
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

function base64ToBytes(encoded: string): Uint8Array | null {
  if (encoded === '') return new Uint8Array(0)
  try {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(encoded, 'base64'))
    const binary = atob(encoded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

export function parsePersistedParserState(
  raw: string | null | undefined,
): PersistedParserState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed !== 'object' || parsed === null) return null
    if (typeof parsed.inBandResize !== 'boolean') return null
    if (typeof parsed.state !== 'string' || !VALID_STATES.has(parsed.state)) return null
    if (typeof parsed.overflowed !== 'boolean') return null
    if (typeof parsed.sequenceBufferBase64 !== 'string') return null
    const decoded = base64ToBytes(parsed.sequenceBufferBase64)
    if (!decoded || decoded.byteLength > MAX_SEQUENCE_BUFFER_BYTES) return null
    return {
      inBandResize: parsed.inBandResize,
      state: parsed.state as Ecma48State,
      overflowed: parsed.overflowed,
      sequenceBufferBase64: parsed.sequenceBufferBase64,
    }
  } catch {
    return null
  }
}

/**
 * Complete 7-bit ECMA-48 sequence-boundary + `?2048` mode tracker with a bounded 64 KiB sequence buffer.
 */
export class Ecma48SequenceTracker {
  inBandResize = false
  private _state: Ecma48State = 'ground'
  private _overflowed = false
  private seqParts: Uint8Array[] = []
  private seqBytes = 0
  private lastEscOffset = -1

  get state(): Ecma48State {
    return this._state
  }

  get isGround(): boolean {
    return this._state === 'ground'
  }

  get overflowed(): boolean {
    return this._overflowed
  }

  get sequenceByteLength(): number {
    return this.seqBytes
  }

  snapshotSequenceBytes(): Uint8Array {
    if (this._state === 'ground' || this._overflowed || this.seqBytes === 0)
      return new Uint8Array(0)
    return concatBytes(this.seqParts, this.seqBytes)
  }

  reset(clearInBandResize = true): void {
    this._state = 'ground'
    this._overflowed = false
    this.seqParts = []
    this.seqBytes = 0
    this.lastEscOffset = -1
    if (clearInBandResize) this.inBandResize = false
  }

  serialize(): PersistedParserState {
    const seq = this.snapshotSequenceBytes()
    return {
      inBandResize: this.inBandResize,
      state: this._state,
      overflowed: this._overflowed,
      sequenceBufferBase64: bytesToBase64(seq),
    }
  }

  restore(saved: PersistedParserState): void {
    this.inBandResize = saved.inBandResize
    this._state = saved.state
    this._overflowed = saved.overflowed
    this.seqParts = []
    this.seqBytes = 0
    this.lastEscOffset = -1
    if (saved.state === 'ground' || saved.overflowed) return
    const bytes = base64ToBytes(saved.sequenceBufferBase64)
    if (!bytes || bytes.byteLength === 0) return
    if (bytes.byteLength > MAX_SEQUENCE_BUFFER_BYTES) {
      this._overflowed = true
      return
    }
    this.seqParts.push(bytes)
    this.seqBytes = bytes.byteLength
    // In `osc-escape` / `string-escape`, the trailing ESC may be the first byte of an ST (`ESC \`),
    // not a confirmed interruption; search strictly before it to match live tracker `lastEscOffset`.
    const searchFrom =
      saved.state === 'osc-escape' || saved.state === 'string-escape'
        ? bytes.byteLength - 2
        : bytes.byteLength - 1
    const lastEsc = searchFrom > 0 ? bytes.lastIndexOf(ESC, searchFrom) : -1
    this.lastEscOffset = lastEsc > 0 ? lastEsc : -1
  }

  /**
   * When currently mid-sequence (`!isGround`), finds the exact first byte returning to `ground`
   * without mutating this tracker. Returns `null` if `bytes` never reaches `ground`.
   */
  splitAtGround(bytes: Uint8Array): GroundSplit | null {
    if (this._state === 'ground') return { suffix: bytes.subarray(0, 0), postBoundary: bytes }
    let state: Ecma48State = this._state
    for (let i = 0; i < bytes.byteLength; i += 1) {
      state = stepState(state, bytes[i]!)
      if (state === 'ground') {
        return { suffix: bytes.subarray(0, i + 1), postBoundary: bytes.subarray(i + 1) }
      }
    }
    return null
  }

  write(bytes: Uint8Array, onRecord?: (record: GroundRecord) => void): void {
    let i = 0
    while (i < bytes.byteLength) {
      if (this._state === 'ground') {
        i = this.consumeGround(bytes, i, onRecord)
        continue
      }
      i = this.consumeInSequence(bytes, i, onRecord)
    }
  }

  private consumeGround(
    bytes: Uint8Array,
    start: number,
    onRecord?: (record: GroundRecord) => void,
  ): number {
    const esc = bytes.indexOf(ESC, start)
    if (esc === -1) {
      onRecord?.({
        bytes: bytes.subarray(start),
        isSequence: false,
        endIndex: bytes.byteLength,
        inBandResize: this.inBandResize,
      })
      return bytes.byteLength
    }
    if (esc > start) {
      onRecord?.({
        bytes: bytes.subarray(start, esc),
        isSequence: false,
        endIndex: esc,
        inBandResize: this.inBandResize,
      })
    }
    const cleanEnd = scanCleanSequence(bytes, esc)
    if (cleanEnd > 0) {
      const seq = bytes.subarray(esc, cleanEnd)
      if (
        (seq.byteLength === 2 && seq[1] === 0x63) ||
        (seq.byteLength >= 5 && seq[1] === 0x5b && seq[2] === 0x3f)
      ) {
        this.inBandResize = applyModeUpdate(seq, this.inBandResize)
      }
      onRecord?.({
        bytes: seq,
        isSequence: true,
        endIndex: cleanEnd,
        inBandResize: this.inBandResize,
      })
      return cleanEnd
    }
    if (cleanEnd < 0) return -cleanEnd
    this.restartSequence(bytes.subarray(esc, esc + 1), 'escape')
    return esc + 1
  }

  private consumeInSequence(
    bytes: Uint8Array,
    start: number,
    onRecord?: (record: GroundRecord) => void,
  ): number {
    let i = start
    while (i < bytes.byteLength) {
      const byte = bytes[i]!
      const prev = this._state
      // A bare ESC inside escape/csi starts a fresh sequence while keeping retained ranges atomic.
      if (byte === ESC && (prev === 'escape' || prev === 'escape-intermediate' || prev === 'csi')) {
        this.appendSequenceSlice(bytes.subarray(start, i))
        if (this._overflowed) {
          this.restartSequence(bytes.subarray(i, i + 1), 'escape')
          return i + 1
        }
        this.lastEscOffset = this.seqBytes
        this.appendSequenceSlice(bytes.subarray(i, i + 1))
        this._state = 'escape'
        return i + 1
      }
      if (
        (prev === 'osc-escape' || prev === 'string-escape') &&
        byte !== BACKSLASH &&
        byte !== CAN &&
        byte !== SUB
      ) {
        return this.interruptStringWithEscape(bytes, start, i, onRecord)
      }
      const next = stepState(prev, byte)
      this._state = next
      if (byte === CAN || byte === SUB) {
        this._overflowed = false
        this.seqParts = []
        this.seqBytes = 0
        this.lastEscOffset = -1
        return i + 1
      }
      if (next === 'ground') {
        this.appendSequenceSlice(bytes.subarray(start, i + 1))
        this.finishSequence(i + 1, onRecord)
        return i + 1
      }
      i += 1
    }
    this.appendSequenceSlice(bytes.subarray(start, i))
    return i
  }

  private interruptStringWithEscape(
    bytes: Uint8Array,
    start: number,
    index: number,
    onRecord?: (record: GroundRecord) => void,
  ): number {
    const byte = bytes[index]!
    // Append buffered prefix bytes BEFORE checking `_overflowed` so overflow recovery depends only
    // on cumulative byte count, never on where PTY reads split.
    this.appendSequenceSlice(bytes.subarray(start, index))
    if (this._overflowed) {
      if (byte === ESC) {
        this.restartSequence(bytes.subarray(index, index + 1), 'escape')
        return index + 1
      }
      this.restartSequence(ESC_BYTE, 'escape')
    }
    if (byte === ESC) {
      this.lastEscOffset = this.seqBytes
      this.appendSequenceSlice(bytes.subarray(index, index + 1))
      this._state = 'escape'
      return index + 1
    }
    if (this.seqBytes > 1) this.lastEscOffset = this.seqBytes - 1
    const next = stepEscape(byte)
    this._state = next
    this.appendSequenceSlice(bytes.subarray(index, index + 1))
    if (next === 'ground') this.finishSequence(index + 1, onRecord)
    return index + 1
  }

  private restartSequence(initial: Uint8Array, state: Ecma48State): void {
    this._state = state
    this._overflowed = false
    this.seqParts = []
    this.seqBytes = 0
    this.lastEscOffset = -1
    this.appendSequenceSlice(initial)
  }

  private trimToLastEsc(slice: Uint8Array): boolean {
    if (this.lastEscOffset <= 0) return false
    const tailPrefixLen = this.seqBytes - this.lastEscOffset
    if (tailPrefixLen + slice.byteLength > MAX_SEQUENCE_BUFFER_BYTES) return false
    const tail =
      tailPrefixLen > 0
        ? concatBytes(this.seqParts, this.seqBytes).subarray(this.lastEscOffset)
        : null
    this.seqParts = tail ? [tail, slice.slice()] : [slice.slice()]
    this.seqBytes = tailPrefixLen + slice.byteLength
    this.lastEscOffset = -1
    return true
  }

  private appendSequenceSlice(slice: Uint8Array): void {
    if (this._overflowed || slice.byteLength === 0) return
    if (this.seqBytes + slice.byteLength > MAX_SEQUENCE_BUFFER_BYTES) {
      if (this.trimToLastEsc(slice)) return
      this._overflowed = true
      this.seqParts = []
      this.seqBytes = 0
      this.lastEscOffset = -1
      return
    }
    this.seqParts.push(slice.slice())
    this.seqBytes += slice.byteLength
  }

  private finishSequence(endIndex: number, onRecord?: (record: GroundRecord) => void): void {
    const overflowed = this._overflowed
    const total = this.seqBytes
    const parts = this.seqParts
    this._overflowed = false
    this.seqParts = []
    this.seqBytes = 0
    this.lastEscOffset = -1
    if (overflowed || total === 0) return
    const sequence = concatBytes(parts, total)
    this.inBandResize = applyModeUpdate(sequence, this.inBandResize)
    onRecord?.({ bytes: sequence, isSequence: true, endIndex, inBandResize: this.inBandResize })
  }
}

const ALLOWED_SAFE_C0 = new Set([0x07, 0x08, 0x09, 0x0a, 0x0c, 0x0d, CAN])
const ALLOWED_SINGLE_ESC = new Set([
  0x37, // 7 DECSC
  0x38, // 8 DECRC
  0x3d, // = DECKPAM
  0x3e, // > DECKPNM
  0x44, // D IND
  0x45, // E NEL
  0x48, // H HTS
  0x4d, // M RI
  0x63, // c RIS
])
const ALLOWED_PLAIN_CSI_FINALS = new Set([
  0x40, // @ ICH
  0x41, // A CUU
  0x42, // B CUD
  0x43, // C CUF
  0x44, // D CUB
  0x45, // E CNL
  0x46, // F CPL
  0x47, // G CHA
  0x48, // H CUP
  0x4a, // J ED
  0x4b, // K EL
  0x4c, // L IL
  0x4d, // M DL
  0x50, // P DCH
  0x53, // S SU
  0x54, // T SD
  0x58, // X ECH
  0x61, // a HPR
  0x62, // b REP
  0x64, // d VPA
  0x65, // e VPR
  0x66, // f HVP
  0x67, // g TBC
  0x6d, // m SGR
  0x72, // r DECSTBM
  0x73, // s SCOSC
  0x75, // u SCORC
])
const ALLOWED_PRIVATE_MODES = new Set([
  1, 3, 4, 5, 6, 7, 12, 25, 45, 47, 66, 1000, 1002, 1003, 1005, 1006, 1007, 1047, 1048, 1049, 2004,
  2026, 2027,
])
const ALLOWED_OSC_CODES = new Set([0, 1, 2, 7, 8, 133])

function filterGroundText(bytes: Uint8Array): Uint8Array {
  let allSafe = true
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!
    if (b >= 0x20 && b !== 0x7f) continue
    if (ALLOWED_SAFE_C0.has(b)) continue
    allSafe = false
    break
  }
  if (allSafe) return bytes
  const out = new Uint8Array(bytes.byteLength)
  let len = 0
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!
    if ((b >= 0x20 && b !== 0x7f) || ALLOWED_SAFE_C0.has(b)) out[len++] = b
  }
  return out.subarray(0, len)
}

function filterPrivateCsi(
  sequence: Uint8Array,
  predicate: (mode: number) => boolean,
): Uint8Array | null {
  const finalByte = sequence[sequence.byteLength - 1]!
  if (finalByte !== 0x68 && finalByte !== 0x6c) return null
  const body = new TextDecoder().decode(sequence.subarray(3, sequence.byteLength - 1))
  if (!/^[0-9;]+$/.test(body)) return null
  const kept = body
    .split(';')
    .filter((token) => token.length > 0 && predicate(Number.parseInt(token, 10)))
  if (kept.length === 0) return null
  const suffix = String.fromCharCode(finalByte)
  return new TextEncoder().encode(`\x1b[?${kept.join(';')}${suffix}`)
}

function allowObserverEsc(sequence: Uint8Array): Uint8Array | null {
  if (sequence.byteLength === 2 && ALLOWED_SINGLE_ESC.has(sequence[1]!)) return sequence
  if (sequence.byteLength === 3) {
    const inter = sequence[1]!
    if (inter === 0x28 || inter === 0x29 || inter === 0x2a || inter === 0x2b) return sequence
    if (inter === 0x23 && sequence[2] === 0x38) return sequence
  }
  return null
}

function allowObserverCsi(sequence: Uint8Array): Uint8Array | null {
  if (sequence.byteLength < 3) return null
  const prefix = sequence[2]!
  const finalByte = sequence[sequence.byteLength - 1]!
  if (prefix === 0x3f) return filterPrivateCsi(sequence, (mode) => ALLOWED_PRIVATE_MODES.has(mode))
  if (prefix === 0x3d || prefix === 0x3e || prefix === 0x3c) {
    // Kitty keyboard set/push/pop (`CSI = ... u`, `CSI > ... u`, `CSI < ... u`) — never `? u` queries.
    if (finalByte !== 0x75) return null
    const params = sequence.subarray(3, sequence.byteLength - 1)
    for (let i = 0; i < params.byteLength; i += 1) {
      const b = params[i]!
      if (!((b >= 0x30 && b <= 0x39) || b === 0x3b)) return null
    }
    return sequence
  }
  // Allow DECSCUSR cursor style (`CSI Ps SP q`).
  if (
    finalByte === 0x71 &&
    sequence.byteLength >= 4 &&
    sequence[sequence.byteLength - 2] === 0x20
  ) {
    for (let i = 2; i < sequence.byteLength - 2; i += 1) {
      const b = sequence[i]!
      if (b < 0x30 || b > 0x39) return null
    }
    return sequence
  }
  if (!ALLOWED_PLAIN_CSI_FINALS.has(finalByte)) return null
  for (let i = 2; i < sequence.byteLength - 1; i += 1) {
    const b = sequence[i]!
    if (!((b >= 0x30 && b <= 0x3b) || b === 0x3a)) return null
  }
  return sequence
}

function allowObserverOsc(sequence: Uint8Array): Uint8Array | null {
  if (sequence.byteLength < 4) return null
  const termLen = sequence[sequence.byteLength - 1] === BEL ? 1 : 2
  const payload = sequence.subarray(2, sequence.byteLength - termLen)
  const sep = payload.indexOf(0x3b)
  if (sep <= 0) return null
  let code = 0
  for (let i = 0; i < sep; i += 1) {
    const b = payload[i]!
    if (b < 0x30 || b > 0x39) return null
    code = code * 10 + (b - 0x30)
  }
  if (!ALLOWED_OSC_CODES.has(code)) return null
  // Never permit OSC query payloads (`?`).
  if (payload.byteLength - sep - 1 === 1 && payload[sep + 1] === 0x3f) return null
  return sequence
}

const BEL_BYTE = new Uint8Array([BEL])

function allowSingleObserverSequence(sequence: Uint8Array): Uint8Array | null {
  if (sequence.byteLength < 2 || sequence[0] !== ESC) return null
  const second = sequence[1]!
  if (second === 0x5b) return allowObserverCsi(sequence)
  if (second === 0x5d) return allowObserverOsc(sequence)
  if (second === 0x50 || second === 0x58 || second === 0x5e || second === 0x5f) return null
  return allowObserverEsc(sequence)
}

function allowInterruptedObserverPrefix(prefix: Uint8Array): Uint8Array | null {
  // Ghostty executes only an interrupted OSC before starting the interrupting sequence;
  // normalize it with BEL so allowObserverOsc validates it independently and drops unsafe queries.
  if (prefix.byteLength < 3 || prefix[0] !== ESC || prefix[1] !== 0x5d) return null
  return allowObserverOsc(concatBytes([prefix, BEL_BYTE], prefix.byteLength + 1))
}

function allowObserverSequence(sequence: Uint8Array): Uint8Array | null {
  if (sequence.byteLength < 2 || sequence[0] !== ESC) return null
  const firstInnerEsc = sequence.indexOf(ESC, 1)
  if (firstInnerEsc === -1) return allowSingleObserverSequence(sequence)
  if (firstInnerEsc + 2 === sequence.byteLength && sequence[firstInnerEsc + 1] === BACKSLASH) {
    return allowSingleObserverSequence(sequence)
  }
  const kept: Uint8Array[] = []
  let total = 0
  let pos = 0
  while (pos < sequence.byteLength && sequence[pos] === ESC) {
    const nextEsc = sequence.indexOf(ESC, pos + 1)
    const isFinalSt =
      nextEsc !== -1 && nextEsc + 2 === sequence.byteLength && sequence[nextEsc + 1] === BACKSLASH
    if (nextEsc === -1 || isFinalSt) {
      const allowed = allowSingleObserverSequence(sequence.subarray(pos))
      if (allowed && allowed.byteLength > 0) {
        kept.push(allowed)
        total += allowed.byteLength
      }
      break
    }
    const allowed = allowInterruptedObserverPrefix(sequence.subarray(pos, nextEsc))
    if (allowed && allowed.byteLength > 0) {
      kept.push(allowed)
      total += allowed.byteLength
    }
    pos = nextEsc
  }
  if (total === 0) return null
  return concatBytes(kept, total)
}

function stripOnlyMode2048(sequence: Uint8Array): Uint8Array | null {
  if (
    sequence.byteLength < 5 ||
    sequence[0] !== ESC ||
    sequence[1] !== 0x5b ||
    sequence[2] !== 0x3f
  ) {
    return sequence
  }
  const finalByte = sequence[sequence.byteLength - 1]!
  if (finalByte !== 0x68 && finalByte !== 0x6c) return sequence
  const filtered = filterPrivateCsi(sequence, (mode) => mode !== 2048)
  if (filtered === null) {
    // Only drop when the sequence actually parsed as a valid `? ... h/l` whose sole mode was 2048.
    const body = new TextDecoder().decode(sequence.subarray(3, sequence.byteLength - 1))
    return /^[0-9;]+$/.test(body) ? null : sequence
  }
  return filtered
}

export type RawAttachOutputFilter = {
  filterObserver(bytes: Uint8Array): Uint8Array
  filterReplyOwner(bytes: Uint8Array): Uint8Array
  reset(): void
}

/**
 * Mode-aware stateful ECMA-48 output filter for raw TUI host attachment.
 * - Observer (`0x01` replay / `0x00` observer): strict fail-closed allowlist (0 terminal queries).
 * - Reply owner (`0x02` live): native passthrough stripping only server-owned `?2048` resize mode.
 */
export function createRawAttachOutputFilter(): RawAttachOutputFilter {
  const observerTracker = new Ecma48SequenceTracker()
  // Reply-owner passthrough only buffers potential `CSI ? ... h/l` prefixes (<= 256 bytes)
  // so arbitrary large OSC/DCS/APC payloads (e.g. Kitty graphics, OSC 52) stream untouched.
  let ownerPending: number[] = []
  let ownerMode: 'ground' | 'esc' | 'csi' | 'csi-private' = 'ground'
  // Exact parser state of bytes already emitted to the native host terminal, so stripping a
  // `?2048h/l` sequence that interrupted a streamed CSI/OSC/DCS/APC still terminates it cleanly.
  let nativeState: Ecma48State = 'ground'

  function emitNativeByte(b: number, out: number[]): void {
    out.push(b)
    nativeState = stepState(nativeState, b)
  }

  function stepNativeSlice(slice: Uint8Array): void {
    for (let i = 0; i < slice.byteLength; i += 1) {
      nativeState = stepState(nativeState, slice[i]!)
    }
  }

  function filterObserver(bytes: Uint8Array): Uint8Array {
    if (bytes.byteLength === 0) return bytes
    if (bytes[0] === CAN && ownerMode !== 'ground') {
      ownerPending = []
      ownerMode = 'ground'
    }
    const out: Uint8Array[] = []
    let total = 0
    observerTracker.write(bytes, (record) => {
      if (!record.isSequence) {
        const kept = filterGroundText(record.bytes)
        if (kept.byteLength > 0) {
          out.push(kept)
          total += kept.byteLength
        }
        return
      }
      const kept = allowObserverSequence(record.bytes)
      if (kept && kept.byteLength > 0) {
        out.push(kept)
        total += kept.byteLength
      }
    })
    if (total === 0) return new Uint8Array(0)
    const combined = concatBytes(out, total)
    stepNativeSlice(combined)
    return combined
  }

  function flushOwnerPending(out: number[]): void {
    for (const b of ownerPending) emitNativeByte(b, out)
    ownerPending = []
    ownerMode = 'ground'
  }

  function terminateNativeSequenceOnStrip(out: number[]): void {
    if (nativeState === 'ground') return
    // Ghostty executes an OSC interrupted by ESC (BEL) and cancels interrupted CSI/ESC/DCS/APC (CAN).
    emitNativeByte(nativeState === 'osc' || nativeState === 'osc-escape' ? BEL : CAN, out)
  }

  function stepOwnerByte(b: number, out: number[]): void {
    if (ownerMode === 'ground') {
      if (b !== ESC) {
        emitNativeByte(b, out)
        return
      }
      ownerMode = 'esc'
      ownerPending = [b]
      return
    }
    // A new ESC interrupts any buffered esc/csi/csi-private prefix without flushing an unfinished
    // CSI to the native terminal, keeping `?2048` stripping intact across interrupted sequences.
    if (b === ESC) {
      ownerMode = 'esc'
      ownerPending = [b]
      return
    }
    if (ownerMode === 'esc' && b === 0x5b) {
      ownerMode = 'csi'
      ownerPending.push(b)
      return
    }
    if (ownerMode === 'csi' && b === 0x3f) {
      ownerMode = 'csi-private'
      ownerPending.push(b)
      return
    }
    if (ownerMode !== 'csi-private') {
      flushOwnerPending(out)
      stepOwnerByte(b, out)
      return
    }
    ownerPending.push(b)
    if ((b === 0x68 || b === 0x6c) && ownerPending.length >= 5) {
      const filtered = stripOnlyMode2048(new Uint8Array(ownerPending))
      ownerPending = []
      ownerMode = 'ground'
      if (filtered) {
        for (const fb of filtered) emitNativeByte(fb, out)
      } else {
        terminateNativeSequenceOnStrip(out)
      }
      return
    }
    if (!((b >= 0x30 && b <= 0x39) || b === 0x3b) || ownerPending.length >= 256) {
      flushOwnerPending(out)
    }
  }

  function filterReplyOwner(bytes: Uint8Array): Uint8Array {
    if (bytes.byteLength === 0) return bytes
    const out: number[] = []
    for (let i = 0; i < bytes.byteLength; i += 1) stepOwnerByte(bytes[i]!, out)
    return new Uint8Array(out)
  }

  return {
    filterObserver,
    filterReplyOwner,
    reset() {
      observerTracker.reset(true)
      ownerPending = []
      ownerMode = 'ground'
      nativeState = 'ground'
    },
  }
}
