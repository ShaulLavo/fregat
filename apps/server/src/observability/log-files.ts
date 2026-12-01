import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { open, readdir, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { errorStringField } from '@workspace/contracts'
import { createStructuredError } from './structured-errors'

const LOG_FILE = /^(?:desktop-)?(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/u
const DAY_MS = 86_400_000
const SCAN_BLOCK_BYTES = 64 * 1024
const PREFIX_SAMPLE_BYTES = 128

export type LogFilePosition = {
  readonly name: string
  readonly generation: string
  readonly end: number
  readonly prefix: string | null
  readonly size: number
  readonly modifiedAt: bigint
}

export type LogFileRecord = {
  readonly generation: string
  readonly start: number
  readonly end: number
  readonly text: string
}

type FileRange = { readonly since?: number; readonly until?: number }
type LogFile = { readonly name: string; readonly day: string; readonly rotation: number }

export async function captureLogFiles(
  dir: string,
  range: FileRange,
  options: { previous?: readonly LogFilePosition[]; signal?: AbortSignal } = {},
): Promise<readonly LogFilePosition[]> {
  const { previous, signal } = options
  signal?.throwIfAborted()
  const previousByName = new Map(previous?.map((position) => [position.name, position]))
  const names = await readdir(dir, { withFileTypes: true }).catch(noLogDirectory)
  const files = names.flatMap((entry) => logFile(entry.isFile(), entry.name, range))
  files.sort(compareLogFiles)
  const frontier: LogFilePosition[] = []
  for (const { name } of files) {
    signal?.throwIfAborted()
    const file = await open(join(dir, name), 'r').catch(noLogFile)
    if (!file) continue
    try {
      const position = await captureLogFile(file, name, previousByName.get(name), signal)
      if (position) frontier.push(position)
    } finally {
      await file.close()
    }
  }
  return frontier
}

export async function* readLogFile(
  dir: string,
  position: LogFilePosition,
  from: number,
  signal?: AbortSignal,
): AsyncGenerator<LogFileRecord> {
  signal?.throwIfAborted()
  const file = await open(join(dir, position.name), 'r').catch(noLogFile)
  if (!file) throw logFileChangedError(position, 'file-removed')
  try {
    await assertPosition(file, position)
    await assertRecordBoundary(file, position, from)
    yield* fileRecords(file, position, from, signal)
  } finally {
    await file.close()
  }
}

export function logFileChanged(error: unknown) {
  return errorStringField(error, 'code') === 'logs.FILE_POSITION_CHANGED'
}

export function coversLogPosition(current: LogFilePosition, previous: LogFilePosition) {
  return (
    current.generation === previous.generation &&
    current.end >= previous.end &&
    (previous.prefix === null || current.prefix === previous.prefix)
  )
}

async function assertRecordBoundary(file: FileHandle, position: LogFilePosition, from: number) {
  if (from === 0) return
  const boundary = Buffer.allocUnsafe(1)
  const { bytesRead } = await file.read(boundary, 0, 1, from - 1)
  if (bytesRead !== 1 || boundary[0] !== 10) throw logFileChangedError(position, 'record-boundary')
}

async function captureLogFile(
  file: FileHandle,
  name: string,
  previous: LogFilePosition | undefined,
  signal?: AbortSignal,
) {
  const info = await file.stat({ bigint: true })
  if (!info.isFile()) return null
  const generation = fileGeneration(info)
  const size = Number(info.size)
  if (
    previous?.generation === generation &&
    previous.size === size &&
    previous.modifiedAt === info.mtimeNs
  )
    return previous
  const end = await completeEnd(file, size, signal)
  const prefix = await filePrefix(file, end)
  return { name, generation, end, prefix, size, modifiedAt: info.mtimeNs }
}

async function assertPosition(file: FileHandle, position: LogFilePosition) {
  const info = await file.stat({ bigint: true })
  if (
    !info.isFile() ||
    fileGeneration(info) !== position.generation ||
    Number(info.size) < position.end
  )
    throw logFileChangedError(position, 'identity-or-size')
  if ((await filePrefix(file, position.end)) !== position.prefix)
    throw logFileChangedError(position, 'prefix-changed')
}

function fileGeneration(info: BigIntStats) {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

async function completeEnd(file: FileHandle, size: number, signal?: AbortSignal) {
  if (size === 0) return 0
  const buffer = Buffer.allocUnsafe(Math.min(size, SCAN_BLOCK_BYTES))
  let end = size
  while (end > 0) {
    signal?.throwIfAborted()
    const start = Math.max(0, end - buffer.length)
    const { bytesRead } = await file.read(buffer, 0, end - start, start)
    const newline = buffer.subarray(0, bytesRead).lastIndexOf(10)
    if (newline !== -1) return start + newline + 1
    end = start
  }
  return 0
}

async function filePrefix(file: FileHandle, end: number) {
  if (end === 0) return null
  const data = Buffer.allocUnsafe(Math.min(end, PREFIX_SAMPLE_BYTES))
  const { bytesRead } = await file.read(data, 0, data.length, 0)
  const prefix = data.subarray(0, bytesRead)
  const newline = prefix.indexOf(10)
  return createHash('sha256')
    .update(newline === -1 ? prefix : prefix.subarray(0, newline + 1))
    .digest('hex')
}

async function* fileRecords(
  file: FileHandle,
  position: LogFilePosition,
  from: number,
  signal?: AbortSignal,
) {
  if (from === position.end) return
  const buffer = Buffer.allocUnsafe(Math.min(position.end - from, SCAN_BLOCK_BYTES))
  let blockStart = from
  let recordStart = from
  let partial: Buffer[] = []
  while (blockStart < position.end) {
    signal?.throwIfAborted()
    const limit = Math.min(buffer.length, position.end - blockStart)
    const { bytesRead } = await file.read(buffer, 0, limit, blockStart)
    if (bytesRead === 0) throw logFileChangedError(position, 'short-read')
    const block = buffer.subarray(0, bytesRead)
    let start = 0
    for (let newline = block.indexOf(10); newline !== -1; newline = block.indexOf(10, start)) {
      signal?.throwIfAborted()
      const part = block.subarray(start, newline)
      const end = blockStart + newline + 1
      yield {
        generation: position.generation,
        start: recordStart,
        end,
        text:
          partial.length === 0
            ? part.toString('utf8')
            : Buffer.concat(partial.concat(part)).toString('utf8'),
      }
      partial = []
      start = newline + 1
      recordStart = end
    }
    if (start < bytesRead) partial.push(Buffer.from(block.subarray(start)))
    blockStart += bytesRead
  }
  if (recordStart !== position.end) throw logFileChangedError(position, 'incomplete-record')
}

function logFile(isFile: boolean, name: string, { since, until }: FileRange): readonly LogFile[] {
  if (!isFile) return []
  const match = LOG_FILE.exec(name)
  const day = match?.[1]
  if (!day) return []
  const start = Date.parse(`${day}T00:00:00.000Z`)
  if (since !== undefined && start + DAY_MS - 1 < since) return []
  if (until !== undefined && start > until) return []
  return [{ name, day, rotation: Number(match[2] ?? 0) }]
}

function compareLogFiles(left: LogFile, right: LogFile) {
  return (
    left.day.localeCompare(right.day) ||
    left.rotation - right.rotation ||
    left.name.localeCompare(right.name)
  )
}

function noLogDirectory(error: unknown) {
  if (errorStringField(error, 'code') !== 'ENOENT') throw error
  return []
}

function noLogFile(error: unknown) {
  if (errorStringField(error, 'code') !== 'ENOENT') throw error
  return null
}

function logFileChangedError(position: LogFilePosition, reason: string) {
  return createStructuredError({
    code: 'logs.FILE_POSITION_CHANGED',
    status: 409,
    message: 'The saved log position expired.',
    why: 'A log file changed while this view was open.',
    fix: 'Refresh the log view.',
    internal: { reason, offset: position.end },
  })
}
