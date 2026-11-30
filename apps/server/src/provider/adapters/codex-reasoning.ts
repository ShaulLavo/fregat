import { asRecord, numberField, stringField } from './utils/records'

export type CodexReasoningItem = {
  content?: unknown
  id: string
  summary?: unknown
  type: 'reasoning'
}

export function isReasoningItem(value: unknown): value is CodexReasoningItem {
  const record = asRecord(value)
  if (stringField(record, 'type') !== 'reasoning') return false

  return Boolean(stringField(record, 'id'))
}

export function codexItemNotificationContext(
  params: unknown,
  timestampKey: 'completedAtMs' | 'startedAtMs',
) {
  const record = asRecord(params)
  const providerTurnId = stringField(record, 'turnId')
  if (!providerTurnId) return null

  return {
    createdAt: isoFromUnixMs(numberField(record, timestampKey)) ?? new Date().toISOString(),
    providerTurnId,
  }
}

function codexReasoningPartContext(params: unknown) {
  const record = asRecord(params)
  const itemId = stringField(record, 'itemId')
  const providerTurnId = stringField(record, 'turnId')
  const summaryIndex = numberField(record, 'summaryIndex')
  if (!itemId || !providerTurnId || summaryIndex === null) return null

  return { itemId, providerTurnId, summaryIndex }
}

export function codexReasoningDeltaContext(
  params: unknown,
  indexKey: 'contentIndex' | 'summaryIndex' = 'summaryIndex',
) {
  const record = asRecord(params)
  const baseContext = codexReasoningPartContext({
    itemId: record.itemId,
    summaryIndex: record[indexKey],
    turnId: record.turnId,
  })
  const delta = stringField(record, 'delta')
  if (!baseContext || !delta) return null

  return {
    ...baseContext,
    contentIndex: indexKey === 'contentIndex' ? baseContext.summaryIndex : 0,
    createdAt: new Date().toISOString(),
    delta,
    summaryIndex: indexKey === 'summaryIndex' ? baseContext.summaryIndex : 0,
  }
}

export function reasoningItemSummary(item: CodexReasoningItem) {
  return (
    normalizeReasoningText(stringArrayValue(item.summary)) ??
    normalizeReasoningText(stringArrayValue(item.content))
  )
}

function normalizeReasoningText(values: readonly string[]) {
  const text = values
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim()

  return text.length > 0 ? text : null
}

function stringArrayValue(value: unknown) {
  if (!Array.isArray(value)) return []

  return value.filter((item): item is string => typeof item === 'string')
}

export function reasoningRuntimeEventId(
  kind: 'complete' | 'start',
  providerTurnId: string,
  itemId: string,
) {
  return `codex-reasoning-${kind}:${providerTurnId}:${itemId}`
}

export function isoFromUnixMs(value: number | null | undefined) {
  if (typeof value !== 'number') return null
  if (!Number.isFinite(value)) return null

  return new Date(value).toISOString()
}
