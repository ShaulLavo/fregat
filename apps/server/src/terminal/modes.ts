import {
  Ecma48SequenceTracker,
  parsePersistedParserState,
  type GroundRecord,
  type PersistedParserState,
} from '@workspace/contracts'

export type { GroundRecord, PersistedParserState }

export class TerminalModes {
  private readonly tracker = new Ecma48SequenceTracker()

  get inBandResize() {
    return this.tracker.inBandResize
  }

  set inBandResize(value: boolean) {
    this.tracker.inBandResize = value
  }

  get atGround() {
    return this.tracker.isGround
  }

  get state() {
    return this.tracker.state
  }

  get overflowed() {
    return this.tracker.overflowed
  }

  get sequenceBufferLength() {
    return this.tracker.sequenceByteLength
  }

  snapshotSequenceBytes(): Uint8Array {
    return this.tracker.snapshotSequenceBytes()
  }

  write(bytes: Uint8Array, onRecord?: (record: GroundRecord) => void): void {
    this.tracker.write(bytes, onRecord)
  }

  splitAtGround(bytes: Uint8Array) {
    return this.tracker.splitAtGround(bytes)
  }

  resetToGround(resetModes = true) {
    this.tracker.reset(resetModes)
  }

  serialize(): PersistedParserState {
    return this.tracker.serialize()
  }

  serializeJson(): string {
    return JSON.stringify(this.tracker.serialize())
  }

  restore(snapshot: PersistedParserState) {
    this.tracker.restore(snapshot)
  }

  restoreJson(raw: string | null | undefined): boolean {
    if (!raw) return false
    const parsed = parsePersistedParserState(raw)
    if (!parsed) return false
    this.tracker.restore(parsed)
    return true
  }
}
