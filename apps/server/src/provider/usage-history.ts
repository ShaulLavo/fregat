import type {
  ProviderUsageCostSource,
  ProviderUsageDayModel,
  ProviderUsageDayRow,
  ProviderUsageHistory,
  ProviderUsageHistoryQuery,
  ProviderUsageModelRow,
  ProviderUsagePurpose,
  ProviderUsagePurposeRow,
  ProviderUsageRates,
  ProviderUsageSessionTotal,
} from '@workspace/contracts'
import { usageTokenCount } from '@workspace/contracts'
import { and, eq, gte, ne, sql } from 'drizzle-orm'
import type { PlatformDatabase } from '../db/client'
import { providerUsageTurns as turns } from '../db/schema'
import { readSessionCache } from './session-cache'
import { nativeTranscriptDriverKinds } from './utils/transcript-scan'
import type { TranscriptRecord } from './utils/transcript-records'

const DAY_MS = 24 * 60 * 60_000
const COST_SOURCE_RANK: Record<ProviderUsageCostSource, number> = {
  provider: 0,
  catalog: 1,
  none: 2,
}

type UsageGroup = {
  day: string
  model: string
  driverKind: string
  purpose: ProviderUsagePurpose
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  costUsd: number | null
  costSource: ProviderUsageCostSource
}

/** Aggregates recorded costs without repricing history from the current catalog. */
export class ProviderUsageHistoryReader {
  private readonly database: PlatformDatabase
  private readonly now: () => number

  constructor(database: PlatformDatabase, options: { now?: () => number } = {}) {
    this.database = database
    this.now = options.now ?? Date.now
  }

  read(query: ProviderUsageHistoryQuery): ProviderUsageHistory {
    const since = rangeStart(this.now(), query)
    const groups = this.groups(query, since)

    const rates = this.modelRates(since)
    return {
      daily: dailyRows(groups),
      days: query.days,
      models: modelRows(groups).map((row) => ({
        ...row,
        rates: row.costSource === 'catalog' ? (rates.get(modelKey(row)) ?? null) : null,
      })),
      purposes: this.purposeRows(groups, since),
      since,
      totals: {
        costUsd: sumKnownCost(groups),
        tokens: sum(groups, usageTokenCount),
        turns: this.distinctTurns(since),
        unpricedTokens: sum(
          groups.filter((group) => group.costSource === 'none'),
          usageTokenCount,
        ),
      },
    }
  }

  /** Isolated generations disable native persistence in both adapters; recorded chat turns stay separate. */
  readUtilities(
    query: ProviderUsageHistoryQuery,
  ): import('./utils/transcript-records').TranscriptRecord[] {
    const since = rangeStart(this.now(), query)
    return this.database
      .select()
      .from(turns)
      .where(and(gte(turns.recordedAt, since), ne(turns.purpose, 'turn')))
      .all()
      .map((row) => recordedTranscriptRow(row, 'fregat-utility'))
  }

  /** Recorder chat rows remain authoritative for drivers without a native transcript reader. */
  readUncoveredSessions(query: ProviderUsageHistoryQuery): TranscriptRecord[] {
    return this.database
      .select()
      .from(turns)
      .where(
        and(
          gte(turns.recordedAt, rangeStart(this.now(), query)),
          eq(turns.purpose, 'turn'),
          ...nativeTranscriptDriverKinds.map((driver) => ne(turns.driverKind, driver)),
        ),
      )
      .all()
      .map((row) => recordedTranscriptRow(row, 'fregat-session'))
  }

  /** One set of rates per model, only when every catalog-priced turn in the range used it. */
  private modelRates(since: string) {
    const rows = this.database
      .selectDistinct({
        driverKind: turns.driverKind,
        model: turns.model,
        priceSnapshot: turns.priceSnapshot,
      })
      .from(turns)
      .where(sql`${turns.recordedAt} >= ${since} AND ${turns.priceSnapshot} IS NOT NULL`)
      .all()
    const byModel = new Map<string, ProviderUsageRates[]>()
    for (const row of rows) {
      if (!row.priceSnapshot) continue
      const key = modelKey(row)
      const { cacheRead, cacheWrite, input, output } = row.priceSnapshot
      byModel.set(key, (byModel.get(key) ?? []).concat([{ cacheRead, cacheWrite, input, output }]))
    }
    const rates = new Map<string, ProviderUsageRates>()
    for (const [key, entries] of byModel) {
      const distinct = new Set(entries.map((entry) => JSON.stringify(entry)))
      if (distinct.size === 1 && entries[0]) rates.set(key, entries[0])
    }
    return rates
  }

  /** Everything recorded for one session, every purpose included. */
  readSession(sessionId: string): ProviderUsageSessionTotal {
    const row = this.database
      .select({
        cacheReadTokens: sql<number>`coalesce(sum(${turns.cacheReadTokens}), 0)`,
        cacheWriteTokens: sql<number>`coalesce(sum(${turns.cacheWriteTokens}), 0)`,
        costUsd: sql<number | null>`sum(${turns.costUsd})`,
        inputTokens: sql<number>`coalesce(sum(${turns.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${turns.outputTokens}), 0)`,
        turns: sql<number>`count(DISTINCT ${turns.turnId})`,
        unpricedTokens: sql<number>`coalesce(sum(CASE WHEN ${turns.costUsd} IS NULL THEN ${turns.inputTokens} + ${turns.outputTokens} + ${turns.cacheReadTokens} + ${turns.cacheWriteTokens} ELSE 0 END), 0)`,
      })
      .from(turns)
      .where(eq(turns.sessionId, sessionId))
      .get()

    return {
      costUsd: row?.costUsd ?? null,
      tokens: row ? usageTokenCount(row) : 0,
      turns: row?.turns ?? 0,
      unpricedTokens: row?.unpricedTokens ?? 0,
      cache: readSessionCache(this.database, sessionId),
    }
  }

  /** One row per viewer-local day, model, purpose and whether the provider priced it. */
  private groups(query: ProviderUsageHistoryQuery, since: string) {
    const day = sql<string>`date(${turns.recordedAt}, ${offsetModifier(query.utcOffsetMinutes)})`
    const costSource = sql<ProviderUsageCostSource>`CASE WHEN ${turns.costUsd} IS NULL THEN 'none' WHEN ${turns.priceSnapshot} IS NULL THEN 'provider' ELSE 'catalog' END`

    return this.database
      .select({
        cacheReadTokens: sql<number>`sum(${turns.cacheReadTokens})`,
        cacheWriteTokens: sql<number>`sum(${turns.cacheWriteTokens})`,
        costUsd: sql<number | null>`sum(${turns.costUsd})`,
        day,
        driverKind: turns.driverKind,
        inputTokens: sql<number>`sum(${turns.inputTokens})`,
        model: turns.model,
        outputTokens: sql<number>`sum(${turns.outputTokens})`,
        purpose: turns.purpose,
        reasoningTokens: sql<number>`sum(${turns.reasoningTokens})`,
        turns: sql<number>`count(*)`,
        costSource,
      })
      .from(turns)
      .where(gte(turns.recordedAt, since))
      .groupBy(day, turns.model, turns.driverKind, turns.purpose, costSource)
      .all()
  }

  /** A turn that used two models is one turn, so turns are counted apart from token rows. */
  private distinctTurns(since: string, purpose?: ProviderUsagePurpose) {
    const row = this.database
      .select({ turns: sql<number>`count(DISTINCT ${turns.sessionId} || ':' || ${turns.turnId})` })
      .from(turns)
      .where(
        purpose
          ? sql`${turns.recordedAt} >= ${since} AND ${turns.purpose} = ${purpose}`
          : gte(turns.recordedAt, since),
      )
      .get()

    return row?.turns ?? 0
  }

  private purposeRows(groups: readonly UsageGroup[], since: string): ProviderUsagePurposeRow[] {
    const byPurpose = new Map<ProviderUsagePurpose, UsageGroup[]>()
    for (const group of groups) {
      const rows = byPurpose.get(group.purpose) ?? []
      rows.push(group)
      byPurpose.set(group.purpose, rows)
    }

    return [...byPurpose].map(([purpose, rows]) => ({
      costUsd: sumKnownCost(rows),
      purpose,
      tokens: sum(rows, usageTokenCount),
      turns: this.distinctTurns(since, purpose),
    }))
  }
}

/** Local midnight `days - 1` days ago, as a UTC instant the stored ISO stamps compare against. */
function rangeStart(nowMs: number, query: ProviderUsageHistoryQuery) {
  const offsetMs = query.utcOffsetMinutes * 60_000
  const localNow = nowMs + offsetMs
  const localMidnight = localNow - (((localNow % DAY_MS) + DAY_MS) % DAY_MS)

  return new Date(localMidnight - (query.days - 1) * DAY_MS - offsetMs).toISOString()
}

function offsetModifier(utcOffsetMinutes: number) {
  return `${utcOffsetMinutes >= 0 ? '+' : ''}${utcOffsetMinutes} minutes`
}

function modelKey(row: { readonly driverKind: string; readonly model: string }) {
  return `${row.driverKind}\0${row.model}`
}

type ModelTotals = Omit<ProviderUsageModelRow, 'rates'>

function modelRows(groups: readonly UsageGroup[]): ModelTotals[] {
  const byModel = new Map<string, ModelTotals>()
  for (const group of groups) {
    const key = modelKey(group)
    const row = byModel.get(key)
    byModel.set(key, row ? addModelGroup(row, group) : modelRow(group))
  }

  const modelTotals = [...byModel.values()]
  modelTotals.sort(
    (left, right) =>
      (right.costUsd ?? 0) - (left.costUsd ?? 0) || usageTokenCount(right) - usageTokenCount(left),
  )
  return modelTotals
}

function modelRow(group: UsageGroup): ModelTotals {
  return {
    cacheReadTokens: group.cacheReadTokens,
    cacheWriteTokens: group.cacheWriteTokens,
    costSource: group.costSource,
    costUsd: group.costUsd,
    driverKind: group.driverKind,
    inputTokens: group.inputTokens,
    model: group.model,
    outputTokens: group.outputTokens,
    reasoningTokens: group.reasoningTokens,
    turns: group.turns,
  }
}

/** The weakest source wins, so a model with any unpriced usage says its cost is incomplete. */
function addModelGroup(row: ModelTotals, group: UsageGroup): ModelTotals {
  const costSource =
    COST_SOURCE_RANK[group.costSource] > COST_SOURCE_RANK[row.costSource]
      ? group.costSource
      : row.costSource

  return {
    ...row,
    cacheReadTokens: row.cacheReadTokens + group.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens + group.cacheWriteTokens,
    costSource,
    costUsd: addCost(row.costUsd, group.costUsd),
    inputTokens: row.inputTokens + group.inputTokens,
    outputTokens: row.outputTokens + group.outputTokens,
    reasoningTokens: row.reasoningTokens + group.reasoningTokens,
    turns: row.turns + group.turns,
  }
}

function dailyRows(groups: readonly UsageGroup[]): ProviderUsageDayRow[] {
  const byDay = new Map<string, ProviderUsageDayRow>()
  for (const group of groups) {
    const row = byDay.get(group.day) ?? {
      costUsd: null,
      day: group.day,
      models: [],
      tokens: 0,
      unpricedTokens: 0,
    }
    const tokens = usageTokenCount(group)
    byDay.set(group.day, {
      costUsd: addCost(row.costUsd, group.costUsd),
      day: group.day,
      models: addDayModel(row.models, group, tokens),
      tokens: row.tokens + tokens,
      unpricedTokens: row.unpricedTokens + (group.costSource === 'none' ? tokens : 0),
    })
  }

  const ordered = [...byDay.values()]
  ordered.sort((left, right) => left.day.localeCompare(right.day))
  return ordered
}

function addDayModel(
  models: readonly ProviderUsageDayModel[],
  group: UsageGroup,
  tokens: number,
): ProviderUsageDayModel[] {
  const existing = models.find(
    (model) => model.model === group.model && model.driverKind === group.driverKind,
  )
  if (!existing)
    return models.concat([
      { costUsd: group.costUsd, driverKind: group.driverKind, model: group.model, tokens },
    ])

  return models.map((model) =>
    model === existing
      ? { ...model, costUsd: addCost(model.costUsd, group.costUsd), tokens: model.tokens + tokens }
      : model,
  )
}

function addCost(left: number | null, right: number | null) {
  if (left === null) return right
  if (right === null) return left

  return left + right
}

function sumKnownCost(groups: readonly UsageGroup[]) {
  if (groups.length > 0 && groups.every((group) => group.costUsd === null)) return null
  return groups.reduce((total, group) => total + (group.costUsd ?? 0), 0)
}

function sum<Row>(rows: readonly Row[], value: (row: Row) => number) {
  return rows.reduce((total, row) => total + value(row), 0)
}

/** The transcript ledger reuses recorded-history grouping and viewer-local midnight semantics. */
export function aggregateTranscriptHistory(
  records: readonly import('./utils/transcript-records').TranscriptRecord[],
  query: ProviderUsageHistoryQuery,
  now: number,
): ProviderUsageHistory {
  const since = rangeStart(now, query)
  const selected = records.filter(
    (row) => row.recordedAt >= since && Date.parse(row.recordedAt) <= now,
  )
  const groups: UsageGroup[] = selected.map((row) => ({
    ...row,
    day: new Date(Date.parse(row.recordedAt) + query.utcOffsetMinutes * 60_000)
      .toISOString()
      .slice(0, 10),
    purpose: row.purpose,
    turns: 1,
    costSource: transcriptCostSource(row),
  }))
  return {
    days: query.days,
    since,
    daily: dailyRows(groups),
    models: modelRows(groups).map((row) => ({
      ...row,
      rates: transcriptModelRates(selected, row),
    })),
    purposes: [...new Set(groups.map((row) => row.purpose))].map((purpose) => {
      const rows = groups.filter((row) => row.purpose === purpose)
      return {
        purpose,
        turns: transcriptTurnCount(selected.filter((row) => row.purpose === purpose)),
        tokens: sum(rows, usageTokenCount),
        costUsd: sumKnownCost(rows),
      }
    }),
    totals: {
      turns: transcriptTurnCount(selected),
      tokens: sum(groups, usageTokenCount),
      costUsd: sumKnownCost(groups),
      unpricedTokens: sum(
        groups.filter((row) => row.costSource === 'none'),
        usageTokenCount,
      ),
    },
  }
}

function transcriptModelRates(
  records: readonly import('./utils/transcript-records').TranscriptRecord[],
  model: ModelTotals,
): ProviderUsageRates | null {
  if (model.costSource !== 'catalog') return null
  const rates = records
    .filter((row) => modelKey(row) === modelKey(model))
    .map((row) => {
      if (!row.price) return null
      const { input, output, cacheRead, cacheWrite } = row.price
      return { input, output, cacheRead, cacheWrite }
    })
  if (new Set(rates.map((row) => JSON.stringify(row))).size !== 1) return null
  return rates[0] ?? null
}

function transcriptTurnCount(
  records: readonly import('./utils/transcript-records').TranscriptRecord[],
) {
  return new Set(records.map((row) => JSON.stringify([row.driverKind, row.turnKey]))).size
}

function transcriptCostSource(
  row: import('./utils/transcript-records').TranscriptRecord,
): ProviderUsageCostSource {
  if (row.costUsd === null) return 'none'
  if (row.reportedCostUsd !== null) return 'provider'
  return 'catalog'
}

function recordedTranscriptRow(row: typeof turns.$inferSelect, source: string): TranscriptRecord {
  return {
    ...row,
    billingKey: JSON.stringify([source, row.sessionId, row.turnId]),
    turnKey: JSON.stringify([row.sessionId, row.turnId]),
    identityKind: 'source',
    price: row.priceSnapshot,
    reportedCostUsd: row.priceSnapshot ? null : row.costUsd,
  }
}
