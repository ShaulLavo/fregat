import { roundMs } from '@workspace/utils/timing'
import { setTimeout as delay } from 'node:timers/promises'
import { logFileRevision } from '@workspace/observability'
import type {
  LogDashboardBreakdownItem,
  LogDashboardFilters,
  LogDashboardLevel,
  LogDashboardSummary,
  LogDashboardTimelineBucket,
  LogEventDetail,
  LogHistoryFacets,
  LogHistoryResult,
  LogEventSummary,
  LogLiveStreamItem,
} from '@workspace/contracts'
import { errorStringField, logDashboardTimelineBucketCount } from '@workspace/contracts'
import { isRecord } from '@workspace/utils/objects'

import {
  captureLogFiles,
  coversLogPosition,
  logFileChanged,
  readLogFile,
  type LogFilePosition,
  type LogFileRecord,
} from './log-files'
import {
  compareLogOrder,
  decodeLogOrder,
  decodeLogRecord,
  encodeLogPosition,
  LogPageWinners,
  logRecordId,
  type LogOrderKey,
} from './log-order'
import { observabilityConfig } from './runtime'
import { nonEmptyText } from '@workspace/utils/strings'

export type LogTailInput = LogDashboardFilters & {
  pollIntervalMs?: number
  signal?: AbortSignal
  token: string
}

export type LogHistoryInput = LogDashboardFilters & {
  cursor?: string
  token?: string
  limit?: number
  signal?: AbortSignal
}

type HistoryScope = {
  readonly filters: LogDashboardFilters
  readonly areas: ReadonlySet<string> | undefined
  readonly levels: ReadonlySet<LogDashboardLevel> | undefined
  readonly search: string | undefined
  readonly sources: ReadonlySet<string> | undefined
  readonly since: number | undefined
  readonly until: number | undefined
  readonly key: string
}

type LivePosition = {
  readonly streamId: string
  readonly scope: HistoryScope
  readonly frontier: readonly LogFilePosition[]
  readonly revision: string | null
}

type HistoryView = LivePosition & {
  readonly summary: LogDashboardSummary
  readonly facets: LogHistoryFacets
}

type PositionedEvent = NormalizedLogEvent & { order: LogOrderKey }

type LogEventFields = Omit<LogEventSummary, 'id'>

type NormalizedLogEvent = {
  fields: LogEventFields
  rawJson: Record<string, unknown>
  timestampMs: number
}

type IdentifiedLogEvent = NormalizedLogEvent & { summary: LogEventSummary }

type TimelineRange = {
  endMs: number
  startMs: number
}

const defaultEventLimit = 200
const maxEventLimit = 1_000
const defaultSlowMs = 500
const maxBreakdownItems = 12
const maxDetailCacheEvents = 5_000
const maxHistoryViews = 64
const maxLiveStreams = 64
const maxPositionsPerStream = 8
const livePositionBatchSize = 64
const MAX_DATE_MS = 8_640_000_000_000_000
const FALLBACK_TIMESTAMP_MS = 0
const validLevels: ReadonlySet<string> = new Set(['debug', 'error', 'info', 'warn'])

export class LogReaderService {
  private readonly dir: string
  private readonly views = new Map<string, HistoryView>()
  private readonly streamPositions = new Map<string, Map<string, LivePosition>>()
  private readonly positionStream = new Map<string, string>()
  private readonly revision: () => string | null
  private readonly detailCache = new Map<string, IdentifiedLogEvent>()

  constructor(options: { dir?: string; revision?: () => string | null } = {}) {
    this.dir = options.dir ?? observabilityConfig().logDir
    this.revision = options.revision ?? (() => logFileRevision(this.dir))
  }

  async history(input: LogHistoryInput = {}): Promise<LogHistoryResult> {
    const scope = historyScope(input)
    try {
      if (input.token !== undefined) return await this.continueHistory(scope, input)
      if (input.cursor !== undefined) return { kind: 'reset', reason: 'expired' }
      const revision = this.revision()
      const frontier = await captureLogFiles(this.dir, scope, { signal: input.signal })
      const capturedAt = Date.now()
      const aggregation = new HistoryAggregation(scope, capturedAt)
      const page = await this.scanPage(frontier, scope, eventLimit(input.limit), {
        aggregation,
        signal: input.signal,
      })
      if (this.revision() !== revision) return { kind: 'reset', reason: 'history-changed' }
      const token = crypto.randomUUID()
      const view: HistoryView = {
        streamId: token,
        scope,
        frontier,
        revision,
        summary: aggregation.summary(capturedAt),
        facets: aggregation.facets(),
      }
      this.views.set(token, view)
      const oldest = this.views.keys().next().value
      if (this.views.size > maxHistoryViews && oldest) this.views.delete(oldest)
      return this.historyResult(token, view, page, eventLimit(input.limit))
    } catch (error) {
      if (!logFileChanged(error)) throw error
      return { kind: 'reset', reason: 'history-changed' }
    }
  }

  private async continueHistory(scope: HistoryScope, input: LogHistoryInput) {
    const token = input.token ?? ''
    const view = this.views.get(token)
    const cursor = input.cursor === undefined ? undefined : decodeLogOrder(input.cursor)
    if (!view || view.scope.key !== scope.key || cursor === null)
      return { kind: 'reset', reason: 'expired' } as const
    if (this.revision() !== view.revision)
      return { kind: 'reset', reason: 'history-changed' } as const
    const current = await captureLogFiles(this.dir, scope, {
      previous: view.frontier,
      signal: input.signal,
    })
    const frontier = coveredFiles(view.frontier, current)
    if (!frontier) return { kind: 'reset', reason: 'history-changed' } as const
    const limit = eventLimit(input.limit)
    const page = await this.scanPage(frontier, scope, limit, {
      before: cursor,
      signal: input.signal,
    })
    if (this.revision() !== view.revision)
      return { kind: 'reset', reason: 'history-changed' } as const
    this.views.delete(token)
    this.views.set(token, view)
    return this.historyResult(token, view, page, limit)
  }

  private async scanPage(
    frontier: readonly LogFilePosition[],
    scope: HistoryScope,
    limit: number,
    options: { before?: LogOrderKey; aggregation?: HistoryAggregation; signal?: AbortSignal },
  ) {
    const winners = new LogPageWinners<PositionedEvent>(limit + 1)
    for (const position of frontier) {
      for await (const record of readLogFile(this.dir, position, 0, options.signal)) {
        this.considerRecord(record, scope, winners, options)
      }
    }
    return winners.newestFirst()
  }

  private considerRecord(
    record: LogFileRecord,
    scope: HistoryScope,
    winners: LogPageWinners<PositionedEvent>,
    options: { before?: LogOrderKey; aggregation?: HistoryAggregation },
  ) {
    const event = parseLogRecord(record, scope)
    if (!event || !matchesSearch(event, scope.search)) return
    options.aggregation?.countFacet(event.fields)
    if (!matchesAreaAndSource(event, scope)) return
    options.aggregation?.addEvent(event)
    if (options.before && compareLogOrder(event.order, options.before) >= 0) return
    winners.add(event)
  }

  private historyResult(token: string, view: HistoryView, page: PositionedEvent[], limit: number) {
    const hasEarlier = page.length > limit
    if (hasEarlier) page.pop()
    const oldest = page.at(-1)
    const events = page.map(identifyPositioned)
    for (const event of events) this.rememberEvent(event)
    return {
      kind: 'history',
      token,
      nextCursor: hasEarlier && oldest ? encodeLogPosition(oldest.order) : null,
      events: events.map((event) => event.summary),
      detailsById: eventDetailsById(events),
      summary: view.summary,
      facets: view.facets,
    } as const
  }

  async event(id: string, filters: LogDashboardFilters = {}): Promise<LogEventDetail | null> {
    const scope = historyScope(filters)
    const cached = this.detailCache.get(id)
    if (cached) {
      if (!matchesReadScope(cached.rawJson, scope) || !matchesFilters(cached, scope)) return null
      return eventDetail(cached)
    }
    const physical = decodeLogRecord(id)
    return physical ? this.readDetail(physical, scope) : null
  }

  private async readDetail([generation, offset]: readonly [string, number], scope: HistoryScope) {
    const frontier = await captureLogFiles(this.dir, scope)
    const position = frontier.find((file) => file.generation === generation)
    if (!position || offset >= position.end) return null
    try {
      for await (const record of readLogFile(this.dir, position, offset)) {
        const event = parseLogRecord(record, scope)
        if (!event || !matchesFilters(event, scope)) return null
        const identified = identifyPositioned(event)
        this.rememberEvent(identified)
        return eventDetail(identified)
      }
    } catch (error) {
      if (!logFileChanged(error)) throw error
    }
    return null
  }

  async *live(input: LogTailInput): AsyncGenerator<LogLiveStreamItem> {
    const scope = historyScope(input)
    const position = this.lookupLivePosition(input.token)
    if (!position || position.scope.key !== scope.key) {
      yield { kind: 'reset', reason: 'expired' }
      return
    }

    try {
      yield* this.followLogPosition(position, input)
    } catch (error) {
      if (input.signal?.aborted) return
      if (!logFileChanged(error)) throw error
      yield { kind: 'reset', reason: 'history-changed' }
    }
  }

  private async *followLogPosition(
    position: LivePosition,
    input: LogTailInput,
  ): AsyncGenerator<LogLiveStreamItem> {
    let frontier = position.frontier
    while (!input.signal?.aborted) {
      const current = await captureLogFiles(this.dir, position.scope, {
        previous: frontier,
        signal: input.signal,
      })
      const covered = coveredFiles(frontier, current)
      if (this.revision() !== position.revision || !covered) {
        yield { kind: 'reset', reason: 'history-changed' }
        return
      }
      yield* this.liveRecords(current, covered, position, input.signal)
      if (this.revision() !== position.revision) {
        yield { kind: 'reset', reason: 'history-changed' }
        return
      }
      frontier = current
      await delay(input.pollIntervalMs ?? 500, undefined, { signal: input.signal })
    }
  }

  private async *liveRecords(
    frontier: readonly LogFilePosition[],
    previous: readonly LogFilePosition[],
    position: LivePosition,
    signal?: AbortSignal,
  ): AsyncGenerator<LogLiveStreamItem> {
    const applied = new Map(previous.map((file) => [file.generation, file]))
    let changes = false
    let batchSize = 0
    for (const file of frontier) {
      const prior = applied.get(file.generation)
      if (!prior || prior.end !== file.end) changes = true
      const from = prior?.end ?? 0
      for await (const record of recordsAfter(this.dir, file, from, signal)) {
        const event = parseLogRecord(record, position.scope)
        if (!event || !matchesFilters(event, position.scope)) continue
        const identified = identifyPositioned(event)
        this.rememberEvent(identified)
        yield { kind: 'event', event: identified.summary, detail: eventDetail(identified) }
        batchSize += 1
        if (batchSize < livePositionBatchSize) continue
        if (this.revision() !== position.revision) return
        applied.set(file.generation, { ...file, end: record.end, size: record.end })
        yield {
          kind: 'position',
          token: this.rememberPosition({ ...position, frontier: Array.from(applied.values()) }),
        }
        changes = record.end < file.end
        batchSize = 0
      }
      applied.set(file.generation, file)
    }
    if (this.revision() !== position.revision) return
    if (changes) yield { kind: 'position', token: this.rememberPosition({ ...position, frontier }) }
  }

  private lookupLivePosition(token: string): LivePosition | undefined {
    const streamId = this.positionStream.get(token)
    if (streamId) {
      const stream = this.streamPositions.get(streamId)
      const found = stream?.get(token)
      if (!stream || !found) return undefined
      this.streamPositions.delete(streamId)
      this.streamPositions.set(streamId, stream)
      return found
    }
    return this.views.get(token)
  }

  private rememberPosition(position: LivePosition) {
    const token = crypto.randomUUID()
    const streamId = position.streamId
    const stream = this.streamPositions.get(streamId) ?? new Map<string, LivePosition>()
    this.streamPositions.delete(streamId)
    this.streamPositions.set(streamId, stream)
    stream.set(token, position)
    this.positionStream.set(token, streamId)
    if (stream.size > maxPositionsPerStream) {
      const oldestToken = stream.keys().next().value
      if (oldestToken) {
        stream.delete(oldestToken)
        this.positionStream.delete(oldestToken)
      }
    }
    if (this.streamPositions.size > maxLiveStreams) this.evictOldestStream()
    return token
  }

  private evictOldestStream() {
    const oldestStreamId = this.streamPositions.keys().next().value
    if (!oldestStreamId) return
    const evicted = this.streamPositions.get(oldestStreamId)
    this.streamPositions.delete(oldestStreamId)
    if (!evicted) return
    for (const token of evicted.keys()) this.positionStream.delete(token)
  }

  private rememberEvent(event: IdentifiedLogEvent) {
    this.detailCache.delete(event.summary.id)
    this.detailCache.set(event.summary.id, event)

    while (this.detailCache.size > maxDetailCacheEvents) {
      const oldestId = this.detailCache.keys().next().value
      if (!oldestId) return

      this.detailCache.delete(oldestId)
    }
  }
}

export function normalizeLogEvent(event: unknown): NormalizedLogEvent {
  const rawJson = rawEventRecord(event)
  const timestampMs = parseTimestampMs(rawJson.timestamp) ?? FALLBACK_TIMESTAMP_MS
  const fields: LogEventFields = {
    action: stringField(rawJson.action),
    area: stringField(rawJson.area),
    durationMs: durationMs(rawJson),
    environment: stringField(rawJson.environment),
    errorCode: stringField(errorStringField(rawJson.error, 'code')),
    errorMessage: stringField(errorStringField(rawJson.error, 'message')),
    errorName: stringField(errorStringField(rawJson.error, 'name')),
    level: logLevel(rawJson.level),
    message: stringField(rawJson.message),
    method: stringField(rawJson.method),
    operation: stringField(rawJson.operation),
    outcome: stringField(rawJson.outcome),
    path: stringField(rawJson.path),
    requestId: stringField(rawJson.requestId),
    service: stringField(rawJson.service),
    source: stringField(rawJson.source),
    status: numberField(rawJson.status),
    sessionId: stringField(rawJson.sessionId),
    timestamp: safeIsoDate(timestampMs),
  }

  return { fields, rawJson, timestampMs }
}

function matchesFilters(event: NormalizedLogEvent, scope: HistoryScope) {
  return matchesAreaAndSource(event, scope) && matchesSearch(event, scope.search)
}

function matchesAreaAndSource(event: NormalizedLogEvent, scope: HistoryScope) {
  return (
    includesNullable(scope.areas, event.fields.area) &&
    includesNullable(scope.sources, event.fields.source)
  )
}

function eventDetail(event: IdentifiedLogEvent): LogEventDetail {
  return { event: event.summary, rawJson: event.rawJson }
}

function eventDetailsById(events: readonly IdentifiedLogEvent[]) {
  const detailsById: Record<string, LogEventDetail> = {}

  for (const event of events) {
    detailsById[event.summary.id] = eventDetail(event)
  }

  return detailsById
}

function historyScope(filters: LogDashboardFilters): HistoryScope {
  const normalized = {
    areas: filterValues(filters.areas),
    levels: filterValues(filters.levels),
    search: nonEmptyText(filters.search)?.toLowerCase() ?? undefined,
    since: filters.since,
    slowMs: filters.slowMs ?? defaultSlowMs,
    sources: filterValues(filters.sources),
    until: filters.until,
  }
  return {
    filters: normalized,
    areas: normalized.areas ? new Set(normalized.areas) : undefined,
    levels: normalized.levels ? new Set(normalized.levels) : undefined,
    search: normalized.search,
    sources: normalized.sources ? new Set(normalized.sources) : undefined,
    since: timestampFromFilter(normalized.since),
    until: timestampFromFilter(normalized.until),
    key: JSON.stringify(normalized),
  }
}

function filterValues<T extends string>(values: readonly T[] | undefined) {
  if (!values?.length) return undefined
  const ordered = Array.from(new Set(values))
  ordered.sort()
  return ordered
}

function coveredFiles(previous: readonly LogFilePosition[], current: readonly LogFilePosition[]) {
  const positions = new Map(current.map((file) => [file.generation, file]))
  const result: LogFilePosition[] = []
  for (const file of previous) {
    const physical = positions.get(file.generation)
    if (!physical || !coversLogPosition(physical, file)) return null
    result.push({ ...file, name: physical.name })
  }
  return result
}

async function* recordsAfter(
  dir: string,
  file: LogFilePosition,
  from: number,
  signal?: AbortSignal,
) {
  if (from < file.end) yield* readLogFile(dir, file, from, signal)
}

function parseLogRecord(record: LogFileRecord, scope: HistoryScope): PositionedEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(record.text)
  } catch {
    return null
  }
  if (!isRecord(raw) || !matchesReadScope(raw, scope)) return null
  const event = normalizeLogEvent(raw)
  return { ...event, order: [event.timestampMs, record.generation, record.start] }
}

function matchesReadScope(raw: Record<string, unknown>, scope: HistoryScope) {
  if (
    scope.levels &&
    (typeof raw.level !== 'string' || !scope.levels.has(raw.level as LogDashboardLevel))
  )
    return false
  if (scope.since === undefined && scope.until === undefined) return true
  const timestamp = parseTimestampMs(raw.timestamp)
  if (timestamp === null) return false
  if (scope.since !== undefined && timestamp < scope.since) return false
  if (scope.until !== undefined && timestamp > scope.until) return false
  return true
}

function identifyPositioned(event: PositionedEvent): IdentifiedLogEvent {
  const [, generation, offset] = event.order
  return { ...event, summary: { ...event.fields, id: logRecordId(generation, offset) } }
}

const FLAG_ERROR = 1
const FLAG_WARN = 2
const FLAG_SLOW = 4

class HistoryAggregation {
  private readonly slowMs: number
  private readonly endMs: number
  private readonly fixedRange: TimelineRange | null
  private readonly fixedBucketMs: number
  private readonly fixedBuckets: LogDashboardTimelineBucket[] | null
  private readonly facetAreas = new Map<string, number>()
  private readonly facetSources = new Map<string, number>()
  private readonly actions = new Map<string, number>()
  private readonly areas = new Map<string, number>()
  private readonly levels = new Map<string, number>()
  private readonly sources = new Map<string, number>()
  private readonly durations: number[] = []
  private readonly timelineTimestamps: number[] = []
  private readonly timelineFlags: number[] = []
  private total = 0
  private errorCount = 0
  private warnCount = 0
  private slowCount = 0
  private firstMs = Number.POSITIVE_INFINITY
  private lastMs = Number.NEGATIVE_INFINITY

  constructor(scope: HistoryScope, capturedAt: number) {
    this.slowMs = scope.filters.slowMs ?? defaultSlowMs
    this.endMs = scope.until ?? capturedAt
    if (scope.since !== undefined) {
      this.fixedRange = normalizedTimelineRange(scope.since, this.endMs)
      this.fixedBucketMs = timelineBucketMs(this.fixedRange)
      this.fixedBuckets = createTimelineBuckets(this.fixedRange.startMs, this.fixedBucketMs)
      return
    }
    this.fixedRange = null
    this.fixedBucketMs = 0
    this.fixedBuckets = null
  }

  countFacet({ area, source }: LogEventFields) {
    countBreakdown(this.facetAreas, area)
    countBreakdown(this.facetSources, source)
  }

  addEvent(event: NormalizedLogEvent) {
    const { action, area, durationMs, level, source } = event.fields
    const ms = event.timestampMs
    const isError = level === 'error'
    const isWarn = level === 'warn'
    const isSlow = durationMs !== null && durationMs >= this.slowMs

    this.total += 1
    if (isError) this.errorCount += 1
    if (isWarn) this.warnCount += 1
    if (isSlow) this.slowCount += 1
    if (ms < this.firstMs) this.firstMs = ms
    if (ms > this.lastMs) this.lastMs = ms

    countBreakdown(this.actions, action)
    countBreakdown(this.areas, area)
    countBreakdown(this.levels, level)
    countBreakdown(this.sources, source)
    if (durationMs !== null && Number.isFinite(durationMs)) this.durations.push(durationMs)

    const flags = (isError ? FLAG_ERROR : 0) | (isWarn ? FLAG_WARN : 0) | (isSlow ? FLAG_SLOW : 0)
    if (this.fixedBuckets && this.fixedRange) {
      addFlagsToTimelineBucket(
        this.fixedBuckets,
        ms,
        flags,
        this.fixedRange.startMs,
        this.fixedBucketMs,
      )
      return
    }
    this.timelineTimestamps.push(ms)
    this.timelineFlags.push(flags)
  }

  summary(capturedAt: number): LogDashboardSummary {
    this.durations.sort((left, right) => left - right)
    return {
      actions: breakdownItems(this.actions),
      areas: breakdownItems(this.areas),
      durationP95Ms: percentile(this.durations, 0.95),
      errorCount: this.errorCount,
      firstTimestamp: this.total === 0 ? null : safeIsoDate(this.firstMs),
      generatedAt: safeIsoDate(capturedAt),
      lastTimestamp: this.total === 0 ? null : safeIsoDate(this.lastMs),
      levels: breakdownItems(this.levels),
      slowCount: this.slowCount,
      sources: breakdownItems(this.sources),
      timeline: this.buildTimeline(),
      total: this.total,
      warnCount: this.warnCount,
    }
  }

  facets(): LogHistoryFacets {
    return { areas: breakdownItems(this.facetAreas), sources: breakdownItems(this.facetSources) }
  }

  private buildTimeline(): LogDashboardTimelineBucket[] {
    if (this.fixedBuckets) return this.fixedBuckets
    const startMs = this.total === 0 ? this.endMs - 60 * 60 * 1_000 : this.firstMs
    const range = normalizedTimelineRange(startMs, this.endMs)
    const bucketMs = timelineBucketMs(range)
    const buckets = createTimelineBuckets(range.startMs, bucketMs)
    for (let index = 0; index < this.timelineTimestamps.length; index += 1) {
      addFlagsToTimelineBucket(
        buckets,
        this.timelineTimestamps[index]!,
        this.timelineFlags[index]!,
        range.startMs,
        bucketMs,
      )
    }
    return buckets
  }
}

function includesNullable(values: ReadonlySet<string> | undefined, value: string | null) {
  if (!values) return true
  if (value === null) return values.has('(none)')

  return values.has(value)
}

function matchesSearch(event: NormalizedLogEvent, search: string | undefined) {
  if (!search) return true
  if (search.includes('\n')) return searchText(event).includes(search)
  if (matchesSearchFields(event.fields, search)) return true

  return JSON.stringify(event.rawJson).toLowerCase().includes(search)
}

function matchesSearchFields(fields: LogEventFields, search: string) {
  return (
    containsIgnoreCase(fields.action, search) ||
    containsIgnoreCase(fields.area, search) ||
    containsIgnoreCase(fields.errorCode, search) ||
    containsIgnoreCase(fields.errorMessage, search) ||
    containsIgnoreCase(fields.message, search) ||
    containsIgnoreCase(fields.operation, search) ||
    containsIgnoreCase(fields.path, search) ||
    containsIgnoreCase(fields.requestId, search) ||
    containsIgnoreCase(fields.source, search) ||
    containsIgnoreCase(fields.sessionId, search)
  )
}

function containsIgnoreCase(value: string | null, search: string) {
  return value !== null && value.toLowerCase().includes(search)
}

function searchText(event: NormalizedLogEvent) {
  return [
    event.fields.action,
    event.fields.area,
    event.fields.errorCode,
    event.fields.errorMessage,
    event.fields.message,
    event.fields.operation,
    event.fields.path,
    event.fields.requestId,
    event.fields.source,
    event.fields.sessionId,
    JSON.stringify(event.rawJson),
  ]
    .filter((value): value is string => typeof value === 'string')
    .join('\n')
    .toLowerCase()
}

function countBreakdown(counts: Map<string, number>, value: string | null) {
  const key = value ?? '(none)'
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

function breakdownItems(counts: ReadonlyMap<string, number>) {
  const ordered2 = Array.from(counts, ([value, count]) => ({ count, value }))
  ordered2.sort(compareBreakdownItems)
  return ordered2.slice(0, maxBreakdownItems)
}

function compareBreakdownItems(left: LogDashboardBreakdownItem, right: LogDashboardBreakdownItem) {
  return right.count - left.count || left.value.localeCompare(right.value)
}

function normalizedTimelineRange(startMs: number, endMs: number): TimelineRange {
  return startMs < endMs ? { endMs, startMs } : { endMs: endMs + 1, startMs: endMs }
}

function timelineBucketMs(range: TimelineRange) {
  return Math.max(1, Math.ceil((range.endMs - range.startMs) / logDashboardTimelineBucketCount))
}

function createTimelineBuckets(startMs: number, bucketMs: number) {
  return Array.from({ length: logDashboardTimelineBucketCount }, (_, index) => ({
    end: safeIsoDate(startMs + bucketMs * (index + 1)),
    error: 0,
    slow: 0,
    start: safeIsoDate(startMs + bucketMs * index),
    total: 0,
    warn: 0,
  }))
}

function addFlagsToTimelineBucket(
  buckets: LogDashboardTimelineBucket[],
  ms: number,
  flags: number,
  startMs: number,
  bucketMs: number,
) {
  const index = Math.min(buckets.length - 1, Math.max(0, Math.floor((ms - startMs) / bucketMs)))
  const bucket = buckets[index]!

  bucket.total += 1
  if (flags & FLAG_ERROR) bucket.error += 1
  if (flags & FLAG_WARN) bucket.warn += 1
  if (flags & FLAG_SLOW) bucket.slow += 1
}

function timestampFromFilter(value: string | undefined) {
  if (!value) return undefined
  return parseTimestampMs(value) ?? undefined
}

function percentile(values: readonly number[], percentileValue: number) {
  if (!values.length) return null

  const index = Math.min(values.length - 1, Math.ceil(values.length * percentileValue) - 1)
  return roundMs(values[index]!)
}

function eventLimit(limit: number | undefined) {
  if (!Number.isFinite(limit)) return defaultEventLimit
  if (limit === undefined) return defaultEventLimit

  return Math.min(maxEventLimit, Math.max(1, Math.trunc(limit)))
}

function rawEventRecord(event: unknown) {
  return isRecord(event) ? (event as Record<string, unknown>) : { value: event }
}

function logLevel(value: unknown): LogDashboardLevel {
  if (typeof value === 'string' && validLevels.has(value)) return value as LogDashboardLevel

  return 'info'
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS ? parsed : null
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS ? value : null
  }
  return null
}

function safeIsoDate(ms: number) {
  const clamped = Math.min(MAX_DATE_MS, Math.max(-MAX_DATE_MS, ms))
  return new Date(clamped).toISOString()
}

function durationMs(event: Record<string, unknown>) {
  const numeric = numberField(event.durationMs)
  if (numeric !== null) return roundMs(numeric)
  if (typeof event.duration !== 'string') return null

  return durationTextMs(event.duration)
}

function durationTextMs(value: string) {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/u)
  if (!match) return null

  const amount = Number(match[1])
  if (!Number.isFinite(amount)) return null

  return roundMs(amount * durationUnitMultiplier(match[2]))
}

function durationUnitMultiplier(unit: string | undefined) {
  if (unit === 's') return 1_000
  if (unit === 'm') return 60_000

  return 1
}

function stringField(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : null
}

function numberField(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}
