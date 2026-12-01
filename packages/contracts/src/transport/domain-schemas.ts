import * as v from 'valibot'
import {
  commandIdSchema,
  providerInstanceIdSchema,
  sessionIdSchema,
  worktreeIdSchema,
} from '../chat-ids'
import { trimmedNonEmptyStringSchema } from '../chat-model'
import { modelSelectionSchema } from '../orchestration-runtime'
import { providerGoalActionSchema } from '../provider'
import { providerMcpServerNameSchema } from '../provider-mcp'
import { pathSchema } from './fs-schemas'

// System
export const systemIdentityQuerySchema = v.object({
  challenge: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{16,128}$/))),
})

// Settings
const settingsRawTargetSchema = v.optional(v.picklist(['user', 'workspace'] as const), 'user')
export const settingsRawQuerySchema = v.object({ target: settingsRawTargetSchema })

// LSP
export const lspMatchQuerySchema = v.object({
  path: pathSchema,
  root: v.optional(pathSchema, ''),
  server: v.optional(v.string()),
})

// Observability
const logLevelQueryValueSchema = v.union([
  v.literal('debug'),
  v.literal('error'),
  v.literal('info'),
  v.literal('warn'),
])

const logDashboardQueryEntries = {
  areas: v.optional(stringListQueryValueSchema()),
  levels: v.optional(logLevelListQueryValueSchema()),
  search: v.optional(v.string()),
  since: v.optional(v.string()),
  slowMs: v.optional(logIntegerQueryValueSchema('500', 60_000)),
  sources: v.optional(stringListQueryValueSchema()),
  until: v.optional(v.string()),
}

export const logHistoryQuerySchema = v.object({
  ...logDashboardQueryEntries,
  cursor: v.optional(v.string()),
  token: v.optional(v.string()),
  limit: v.optional(logIntegerQueryValueSchema('200', 1_000)),
})

export const logEventQuerySchema = v.object({
  ...logDashboardQueryEntries,
  id: v.string(),
})

export const logLiveQuerySchema = v.object({
  ...logDashboardQueryEntries,
  pollIntervalMs: v.optional(logIntegerQueryValueSchema('500', 5_000)),
  token: v.string(),
})

function stringListQueryValueSchema() {
  return v.pipe(
    v.union([v.string(), v.array(v.string())]),
    v.transform((value) => queryList(value)),
  )
}

function logLevelListQueryValueSchema() {
  return v.pipe(
    v.union([logLevelQueryValueSchema, v.array(logLevelQueryValueSchema)]),
    v.transform((value) => (Array.isArray(value) ? value : [value])),
  )
}

function queryList(value: string | string[]) {
  const values = Array.isArray(value) ? value : value.split(',')

  return values.map((item) => item.trim()).filter(Boolean)
}

function logIntegerQueryValueSchema(fallback: string, max: number) {
  return v.pipe(
    v.optional(v.string(), fallback),
    v.transform((value) => Number.parseInt(value, 10)),
    v.integer(),
    v.minValue(1),
    v.maxValue(max),
  )
}

// Orchestration
const turnCountQueryValueSchema = v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(0))
/** Query strings arrive as text; only the exact "true" opts in. */
const exactTrueQueryValueSchema = v.pipe(
  v.string(),
  v.transform((value) => value === 'true'),
)

export const orchestrationSessionDetailQuerySchema = v.object({
  sessionId: sessionIdSchema,
})

export const orchestrationTurnDiffQuerySchema = v.object({
  fromTurnCount: turnCountQueryValueSchema,
  ignoreWhitespace: v.optional(exactTrueQueryValueSchema),
  sessionId: sessionIdSchema,
  toTurnCount: turnCountQueryValueSchema,
})

export const orchestrationCheckpointHunksQuerySchema = v.object({
  sessionId: sessionIdSchema,
  turnCount: turnCountQueryValueSchema,
})

export const orchestrationFullSessionDiffQuerySchema = v.object({
  ignoreWhitespace: v.optional(exactTrueQueryValueSchema),
  sessionId: sessionIdSchema,
  toTurnCount: turnCountQueryValueSchema,
})

export const orchestrationSessionCheckpointsQuerySchema = v.object({
  sessionId: sessionIdSchema,
  beforeTurnCount: v.optional(turnCountQueryValueSchema),
  limit: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1), v.maxValue(1000))),
})

export const orchestrationRewindOutcomeQuerySchema = v.object({
  sessionId: sessionIdSchema,
  commandId: commandIdSchema,
})

export const orchestrationPullRequestSessionBodySchema = v.object({
  commandId: commandIdSchema,
  worktreeId: worktreeIdSchema,
  reference: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2048)),
  modelSelection: modelSelectionSchema,
  waitForCheckout: v.optional(v.boolean()),
})

export const orchestrationSessionImportBodySchema = v.object({
  providerInstanceId: providerInstanceIdSchema,
})

export const orchestrationWorktreePreviewQuerySchema = v.object({
  worktreeId: worktreeIdSchema,
})

// Provider
export const providerInstanceParamsSchema = v.object({
  providerInstanceId: providerInstanceIdSchema,
})

export const providerAttemptParamsSchema = v.object({
  providerInstanceId: providerInstanceIdSchema,
  attemptId: trimmedNonEmptyStringSchema,
})

/** Skills and project commands are per-directory files, so the project's cwd selects them. */
export const providerCommandCatalogQuerySchema = v.object({
  cwd: v.optional(trimmedNonEmptyStringSchema),
})

export const providerSessionParamsSchema = v.object({
  sessionId: sessionIdSchema,
})

export const providerSessionServerParamsSchema = v.object({
  name: trimmedNonEmptyStringSchema,
  sessionId: sessionIdSchema,
})

export const providerSessionTaskParamsSchema = v.object({
  sessionId: sessionIdSchema,
  taskId: trimmedNonEmptyStringSchema,
})

export const providerSessionGoalBodySchema = v.object({
  action: providerGoalActionSchema,
})

export const providerMcpAttemptParamsSchema = v.object({
  attemptId: v.pipe(v.string(), v.uuid()),
})

export const providerMcpServerParamsSchema = v.object({
  providerInstanceId: providerInstanceIdSchema,
  name: providerMcpServerNameSchema,
})
