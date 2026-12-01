import { readdir, unlink } from 'node:fs/promises'
import path from 'node:path'

const DAY_MS = 86_400_000
const LOG_FILE = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/u

/** Deletes files older than the retained UTC days. Zero keeps every date. */
export async function pruneExpiredLogs(
  dir: string,
  days: number,
  now = Date.now(),
  filePrefix: 'desktop-' | '' = '',
) {
  if (days <= 0) return 0
  return (await pruneLogs(dir, filePrefix, oldestDay(now, days), 0, { unlinkFile: unlink })).removed
}

export type LogRetentionOptions = {
  maxFiles?: number
  onBeforeDelete?: () => void
  onAfterDelete?: () => void
  unlinkFile?: (filePath: string) => Promise<void>
}

/** Applies the file cap on writes and the date window when the day or setting changes. */
export function createLogRetention(
  dir: string,
  readDays: () => number,
  onFailure: (error: unknown) => void,
  filePrefix: 'desktop-' | '' = '',
  options: LogRetentionOptions = {},
) {
  const { maxFiles = 0, onBeforeDelete, onAfterDelete, unlinkFile = unlink } = options
  let prunedFor = ''
  let failing = false
  const reportFailure = (error: unknown) => {
    if (!failing) onFailure(error)
    failing = true
  }
  return async (now = Date.now()) => {
    try {
      const days = readDays()
      const key = `${utcDay(now)}:${days}`
      if (key === prunedFor && maxFiles === 0) return 0
      const cutoff = key === prunedFor || days <= 0 ? undefined : oldestDay(now, days)
      const pruned = await pruneLogs(dir, filePrefix, cutoff, maxFiles, {
        onBeforeDelete,
        onAfterDelete,
        unlinkFile,
      })
      if (pruned.failure !== null) {
        reportFailure(pruned.failure)
        return pruned.expired
      }
      prunedFor = key
      failing = false
      return pruned.expired
    } catch (error) {
      reportFailure(error)
      return 0
    }
  }
}

async function pruneLogs(
  dir: string,
  filePrefix: 'desktop-' | '',
  cutoff: string | undefined,
  maxFiles: number,
  hooks: {
    onBeforeDelete?: () => void
    onAfterDelete?: () => void
    unlinkFile: (filePath: string) => Promise<void>
  },
) {
  if (cutoff === undefined && maxFiles === 0) return { removed: 0, expired: 0, failure: null }
  const names = await readdir(dir).catch(() => [])
  const files = names.flatMap((name) => logFile(name, filePrefix))
  if (maxFiles > 0)
    files.sort((left, right) => left.day.localeCompare(right.day) || left.index - right.index)
  const remove = maxFiles > 0 ? Math.max(0, files.length - maxFiles) : 0
  const expired = files.filter(
    (file, index) => index < remove || (cutoff !== undefined && file.day < cutoff),
  )
  if (expired.length === 0) return { removed: 0, expired: 0, failure: null }
  // Publish the loss fence before unlink so no concurrent poll can observe a missing rotation at the prior revision.
  hooks.onBeforeDelete?.()
  try {
    const results = await Promise.allSettled(
      expired.map(({ name }) => hooks.unlinkFile(path.join(dir, name))),
    )
    return summarizePruneResults(results, expired, cutoff)
  } finally {
    hooks.onAfterDelete?.()
  }
}

function summarizePruneResults(
  results: readonly PromiseSettledResult<void>[],
  expired: readonly { day: string }[],
  cutoff: string | undefined,
) {
  let removed = 0
  let expiredByDate = 0
  let failure: unknown = null
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      removed += 1
      if (cutoff !== undefined && expired[index]!.day < cutoff) expiredByDate += 1
      continue
    }
    if (errorCode(result.reason) === 'ENOENT') continue
    failure ??= result.reason
  }
  return { removed, expired: expiredByDate, failure }
}

function errorCode(error: unknown) {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function logFile(name: string, prefix: 'desktop-' | '') {
  if (!name.startsWith(prefix)) return []
  const match = LOG_FILE.exec(name.slice(prefix.length))
  if (!match?.[1]) return []
  return [{ name, day: match[1], index: Number(match[2] ?? 0) }]
}

function oldestDay(now: number, days: number) {
  return utcDay(now - (days - 1) * DAY_MS)
}

function utcDay(ms: number) {
  return new Date(ms).toISOString().slice(0, 10)
}
