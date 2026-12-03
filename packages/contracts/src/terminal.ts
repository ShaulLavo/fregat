import * as v from 'valibot'
import { worktreeIdSchema, sessionIdSchema } from './chat-ids'
import { isRecord } from '@workspace/utils/objects'

export const TERMINAL_MIN_COLS = 2
export const TERMINAL_MAX_COLS = 500
export const TERMINAL_MIN_ROWS = 1
export const TERMINAL_MAX_ROWS = 200

export const terminalOpenInputSchema = v.object({
  worktreeId: worktreeIdSchema,
  agentSessionId: v.optional(sessionIdSchema),
  terminalId: v.pipe(v.string(), v.trim(), v.minLength(1)),
  cols: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(TERMINAL_MIN_COLS), v.maxValue(TERMINAL_MAX_COLS)),
  ),
  rows: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(TERMINAL_MIN_ROWS), v.maxValue(TERMINAL_MAX_ROWS)),
  ),
  claimReply: v.optional(v.boolean()),
})

export type TerminalOpenInput = v.InferOutput<typeof terminalOpenInputSchema>

export const terminalKillInputSchema = v.object({
  worktreeId: worktreeIdSchema,
  terminalId: v.pipe(v.string(), v.trim(), v.minLength(1)),
})

export const terminalClearInputSchema = v.pick(terminalOpenInputSchema, [
  'worktreeId',
  'terminalId',
])
export const terminalRestartInputSchema = v.pick(terminalOpenInputSchema, [
  'worktreeId',
  'terminalId',
])
export type TerminalRestartInput = v.InferOutput<typeof terminalRestartInputSchema>
export type TerminalClearInput = v.InferOutput<typeof terminalClearInputSchema>

export type TerminalKillInput = v.InferOutput<typeof terminalKillInputSchema>

export const TERMINAL_SERVER_TAG_OUTPUT_OBSERVER = 0x00
export const TERMINAL_SERVER_TAG_REPLAY = 0x01
export const TERMINAL_SERVER_TAG_OUTPUT_REPLY = 0x02

export const TERMINAL_CLIENT_TAG_INPUT = 0x00
export const TERMINAL_CLIENT_TAG_REPLY = 0x01

/** Maximum client-to-server WebSocket frame size accepted by `/terminal`. */
export const TERMINAL_MAX_CLIENT_FRAME_BYTES = 1024 * 1024
/** Maximum input bytes per WebSocket frame sent by terminal clients. */
export const TERMINAL_INPUT_CHUNK_BYTES = 64 * 1024

export type TerminalHostHello = {
  type: 'hello'
  version: number
  capabilities: string[]
  pid: number
  cgroup: string | null
  startedAt: string
  build: {
    release: string | null
    commit: string | null
    dirtyFiles: number | null
  }
}

export type TerminalClientMessage =
  | { type: 'input'; data: Uint8Array }
  | { type: 'reply'; generation: number; data: Uint8Array }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'dispose' }

export type TerminalServerMessage =
  | { type: 'ready'; generation: number; shell: string; cwd: string; restoredHistory: boolean }
  | { type: 'cleared' }
  | { type: 'replay-complete' }
  | { type: 'replay'; data: Uint8Array }
  | { type: 'output'; data: Uint8Array; replyEligible: boolean }
  | { type: 'exit'; exitCode: number | null }
  | { type: 'error'; message: string }
  | { type: 'warning'; message: string }
  | { type: 'process'; name: string | null }

export function encodeTerminalClientMessage(message: TerminalClientMessage): string | Uint8Array {
  if (message.type === 'input') {
    const frame = new Uint8Array(1 + message.data.byteLength)
    frame[0] = TERMINAL_CLIENT_TAG_INPUT
    frame.set(message.data, 1)
    return frame
  }
  if (message.type === 'reply') {
    const frame = new Uint8Array(5 + message.data.byteLength)
    frame[0] = TERMINAL_CLIENT_TAG_REPLY
    new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(
      1,
      message.generation >>> 0,
    )
    frame.set(message.data, 5)
    return frame
  }
  return JSON.stringify(message)
}

export function encodeTerminalServerMessage(message: TerminalServerMessage): string | Uint8Array {
  if (message.type === 'replay') {
    const frame = new Uint8Array(1 + message.data.byteLength)
    frame[0] = TERMINAL_SERVER_TAG_REPLAY
    frame.set(message.data, 1)
    return frame
  }
  if (message.type === 'output') {
    const frame = new Uint8Array(1 + message.data.byteLength)
    frame[0] = message.replyEligible
      ? TERMINAL_SERVER_TAG_OUTPUT_REPLY
      : TERMINAL_SERVER_TAG_OUTPUT_OBSERVER
    frame.set(message.data, 1)
    return frame
  }
  return JSON.stringify(message)
}

export function parseTerminalClientMessage(value: unknown): TerminalClientMessage | null {
  const bytes = terminalBytes(value)
  if (bytes) {
    if (bytes.byteLength < 1) return null
    const tag = bytes[0]
    if (tag === TERMINAL_CLIENT_TAG_INPUT) return { type: 'input', data: bytes.subarray(1) }
    if (tag === TERMINAL_CLIENT_TAG_REPLY) {
      if (bytes.byteLength < 5) return null
      const generation = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1)
      return { type: 'reply', generation, data: bytes.subarray(5) }
    }
    return null
  }
  const parsed = parseJsonValue(value)
  if (!isRecord(parsed)) return null
  if (parsed.type === 'resize') return terminalResizeMessage(parsed)
  if (parsed.type === 'dispose') return { type: 'dispose' }

  return null
}

export function parseTerminalServerMessage(value: unknown): TerminalServerMessage | null {
  const bytes = terminalBytes(value)
  if (bytes) {
    if (bytes.byteLength < 1) return null
    const tag = bytes[0]
    if (tag === TERMINAL_SERVER_TAG_OUTPUT_OBSERVER) {
      return { type: 'output', data: bytes.subarray(1), replyEligible: false }
    }
    if (tag === TERMINAL_SERVER_TAG_REPLAY) return { type: 'replay', data: bytes.subarray(1) }
    if (tag === TERMINAL_SERVER_TAG_OUTPUT_REPLY) {
      return { type: 'output', data: bytes.subarray(1), replyEligible: true }
    }
    return null
  }
  const parsed = parseJsonValue(value)
  if (!isRecord(parsed)) return null
  if (parsed.type === 'replay-complete') return { type: 'replay-complete' }
  if (parsed.type === 'cleared') return { type: 'cleared' }
  if (parsed.type === 'ready') return terminalReadyMessage(parsed)
  if (parsed.type === 'exit') return terminalExitMessage(parsed)
  if (parsed.type === 'error' || parsed.type === 'warning')
    return terminalDiagnosticMessage(parsed.type, parsed.message)
  if (parsed.type === 'process') return terminalProcessMessage(parsed)

  return null
}

export function normalizeTerminalCols(value: unknown) {
  return normalizeTerminalDimension(value, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS)
}

export function normalizeTerminalRows(value: unknown) {
  return normalizeTerminalDimension(value, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS)
}

function terminalBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return null
}

function terminalResizeMessage(value: Record<string, unknown>): TerminalClientMessage | null {
  const cols = normalizeTerminalCols(value.cols)
  const rows = normalizeTerminalRows(value.rows)
  if (cols === null || rows === null) return null

  return { type: 'resize', cols, rows }
}

function terminalReadyMessage(value: Record<string, unknown>): TerminalServerMessage | null {
  if (
    typeof value.generation !== 'number' ||
    !Number.isInteger(value.generation) ||
    value.generation < 0 ||
    value.generation > 0xffff_ffff
  ) {
    return null
  }
  if (typeof value.shell !== 'string') return null
  if (typeof value.cwd !== 'string') return null
  if (typeof value.restoredHistory !== 'boolean') return null
  return {
    type: 'ready',
    generation: value.generation,
    shell: value.shell,
    cwd: value.cwd,
    restoredHistory: value.restoredHistory,
  }
}

function terminalExitMessage(value: Record<string, unknown>): TerminalServerMessage | null {
  if (value.exitCode !== null && typeof value.exitCode !== 'number') return null
  if (typeof value.exitCode === 'number' && !Number.isFinite(value.exitCode)) return null

  return { type: 'exit', exitCode: value.exitCode }
}

function terminalDiagnosticMessage(
  type: 'error' | 'warning',
  message: unknown,
): TerminalServerMessage | null {
  if (typeof message !== 'string') return null

  return { type, message }
}

function terminalProcessMessage(value: Record<string, unknown>): TerminalServerMessage | null {
  if (value.name !== null && typeof value.name !== 'string') return null

  return { type: 'process', name: value.name }
}

function normalizeTerminalDimension(value: unknown, min: number, max: number) {
  if (typeof value !== 'number') return null
  if (!Number.isFinite(value)) return null

  return Math.max(min, Math.min(max, Math.floor(value)))
}

function parseJsonValue(value: unknown) {
  if (typeof value !== 'string') return value

  try {
    return JSON.parse(value) as unknown
  } catch {
    return null
  }
}
