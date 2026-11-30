import type { ProviderHookOutcome, ProviderRuntimeEvent } from '../types'
import {
  type CodexHookRunSummary,
  CodexMcpServerStatusUpdatedNotificationSchema,
  parseCodexServerNotification,
} from './codex-protocol'
import { asRecord, stringField } from './utils/records'
import { isPresent } from '@workspace/utils/objects'
import path from 'node:path'
import * as v from 'valibot'

type EmitCodexNotification = (
  type: ProviderRuntimeEvent['type'],
  payload: unknown,
  method: string,
  params: unknown,
  options?: { itemId?: string },
) => void

export function emitCodexNotification(
  method: string,
  params: unknown,
  emit: EmitCodexNotification,
  model: string,
) {
  switch (method) {
    case 'thread/status/changed':
      handleSessionStatusChangedNotification(params, emit)
      return
    case 'thread/name/updated':
      handleSessionNameUpdatedNotification(params, emit)
      return
    case 'turn/diff/updated':
      handleTurnDiffUpdatedNotification(params, emit)
      return
    case 'turn/plan/updated':
      handleTurnPlanUpdatedNotification(params, emit)
      return
    case 'item/plan/delta':
      handlePlanDeltaNotification(params, emit)
      return
    case 'command/exec/outputDelta':
    case 'item/commandExecution/outputDelta':
      handleCommandOutputDeltaNotification(method, params, emit)
      return
    case 'item/fileChange/outputDelta':
      handleFileChangeOutputDeltaNotification(params, emit)
      return
    case 'hook/started':
      handleHookStartedNotification(params, emit)
      return
    case 'hook/completed':
      handleHookCompletedNotification(params, emit)
      return
    case 'item/mcpToolCall/progress':
      handleMcpToolCallProgressNotification(params, emit)
      return
    case 'mcpServer/oauthLogin/completed':
      handleMcpOauthCompletedNotification(params, emit)
      return
    case 'mcpServer/startupStatus/updated':
      handleMcpStatusUpdatedNotification(params, emit)
      return
    case 'account/updated':
      handleAccountUpdatedNotification(params, emit)
      return
    case 'model/rerouted':
      handleModelReroutedNotification(params, emit, model)
      return
    case 'warning':
    case 'configWarning':
    case 'deprecationNotice':
      handleWarningLikeNotification(method, params, emit)
      return
    case 'thread/compacted':
      handleSessionCompactedNotification(params, emit)
      return
    case 'thread/realtime/started':
    case 'thread/realtime/itemAdded':
    case 'thread/realtime/outputAudio/delta':
    case 'thread/realtime/error':
    case 'thread/realtime/closed':
      handleRealtimeNotification(method, params, emit)
      return
  }
}

function handleSessionStatusChangedNotification(params: unknown, emit: EmitCodexNotification) {
  const record = asRecord(params)
  const state = threadStateFromValue(
    stringField(asRecord(record.status), 'type') ?? stringField(record, 'status'),
  )
  emit('conversation.state.changed', { detail: params, state }, 'thread/status/changed', params)
}

function handleSessionNameUpdatedNotification(params: unknown, emit: EmitCodexNotification) {
  const name = stringField(asRecord(params), 'name') ?? stringField(asRecord(params), 'title')
  emit(
    'conversation.metadata.updated',
    { metadata: asRecord(params), ...(name ? { name } : {}) },
    'thread/name/updated',
    params,
  )
}

function handleTurnDiffUpdatedNotification(params: unknown, emit: EmitCodexNotification) {
  emit(
    'turn.diff.updated',
    { unifiedDiff: stringField(asRecord(params), 'unifiedDiff') ?? '' },
    'turn/diff/updated',
    params,
  )
}

function handleTurnPlanUpdatedNotification(params: unknown, emit: EmitCodexNotification) {
  emit('turn.plan.updated', turnPlanPayload(params), 'turn/plan/updated', params)
}

function handlePlanDeltaNotification(params: unknown, emit: EmitCodexNotification) {
  const record = asRecord(params)
  emit(
    'content.delta',
    {
      delta: stringField(record, 'delta') ?? '',
      streamKind: 'plan_text',
    },
    'item/plan/delta',
    params,
    { itemId: stringField(record, 'itemId') ?? undefined },
  )
}

function handleCommandOutputDeltaNotification(
  method: string,
  params: unknown,
  emit: EmitCodexNotification,
) {
  const record = asRecord(params)
  emit(
    'content.delta',
    {
      delta: stringField(record, 'delta') ?? stringField(record, 'output') ?? '',
      streamKind: 'command_output',
    },
    method,
    params,
    { itemId: stringField(record, 'itemId') ?? undefined },
  )
}

function handleFileChangeOutputDeltaNotification(params: unknown, emit: EmitCodexNotification) {
  const record = asRecord(params)
  emit(
    'content.delta',
    {
      delta: stringField(record, 'delta') ?? stringField(record, 'output') ?? '',
      streamKind: 'file_change_output',
    },
    'item/fileChange/outputDelta',
    params,
    { itemId: stringField(record, 'itemId') ?? undefined },
  )
}

function handleHookStartedNotification(params: unknown, emit: EmitCodexNotification) {
  const { run } = parseCodexServerNotification('hook/started', params)
  emit('hook.started', codexHookIdentity(run), 'hook/started', params)
}

function handleHookCompletedNotification(params: unknown, emit: EmitCodexNotification) {
  const { run } = parseCodexServerNotification('hook/completed', params)
  const output = run.entries.map((entry) => entry.text).join('\n')
  emit(
    'hook.completed',
    {
      ...codexHookIdentity(run),
      outcome: codexHookOutcome(run.status),
      ...(output ? { output } : {}),
    },
    'hook/completed',
    params,
  )
}

function handleMcpToolCallProgressNotification(params: unknown, emit: EmitCodexNotification) {
  const record = asRecord(params)
  emit(
    'tool.progress',
    {
      summary: stringField(record, 'summary') ?? stringField(record, 'message') ?? undefined,
      toolName: stringField(record, 'toolName') ?? undefined,
      toolUseId: stringField(record, 'toolUseId') ?? undefined,
    },
    'item/mcpToolCall/progress',
    params,
  )
}

function handleMcpOauthCompletedNotification(params: unknown, emit: EmitCodexNotification) {
  const record = asRecord(params)
  emit(
    'mcp.oauth.completed',
    {
      error: stringField(record, 'error') ?? undefined,
      name: stringField(record, 'name') ?? undefined,
      success: Boolean(record.success),
    },
    'mcpServer/oauthLogin/completed',
    params,
  )
}

function handleMcpStatusUpdatedNotification(params: unknown, emit: EmitCodexNotification) {
  const parsed = v.safeParse(CodexMcpServerStatusUpdatedNotificationSchema, params)
  if (parsed.success && parsed.output.name === 'platform' && parsed.output.status === 'failed')
    emit(
      'runtime.warning',
      {
        detail: params,
        message: `Fregat's tools did not start in this session: ${parsed.output.error ?? 'Codex gave no reason'}.`,
      },
      'mcpServer/startupStatus/updated',
      params,
    )
  emit('mcp.status.updated', { status: params }, 'mcpServer/startupStatus/updated', params)
}

function handleAccountUpdatedNotification(params: unknown, emit: EmitCodexNotification) {
  emit('account.updated', { account: params }, 'account/updated', params)
}

function handleModelReroutedNotification(
  params: unknown,
  emit: EmitCodexNotification,
  model: string,
) {
  const record = asRecord(params)
  emit(
    'model.rerouted',
    {
      fromModel: stringField(record, 'fromModel') ?? model,
      reason: stringField(record, 'reason') ?? 'Model rerouted',
      toModel: stringField(record, 'toModel') ?? model,
    },
    'model/rerouted',
    params,
  )
}

function handleWarningLikeNotification(
  method: string,
  params: unknown,
  emit: EmitCodexNotification,
) {
  const record = asRecord(params)
  const summary = stringField(record, 'summary') ?? stringField(record, 'message') ?? method
  if (method === 'configWarning') {
    emit(
      'config.warning',
      {
        details: stringField(record, 'details') ?? undefined,
        path: stringField(record, 'path') ?? undefined,
        range: record.range,
        summary,
      },
      method,
      params,
    )
    return
  }
  if (method === 'deprecationNotice') {
    emit(
      'deprecation.notice',
      { details: stringField(record, 'details') ?? undefined, summary },
      method,
      params,
    )
    return
  }

  emit('runtime.warning', { detail: params, message: summary }, method, params)
}

function handleSessionCompactedNotification(params: unknown, emit: EmitCodexNotification) {
  emit(
    'conversation.state.changed',
    { detail: params, state: 'compacted' },
    'thread/compacted',
    params,
  )
}

function handleRealtimeNotification(method: string, params: unknown, emit: EmitCodexNotification) {
  emit(realtimeEventType(method), realtimePayload(method, params), method, params)
}

function threadStateFromValue(value: string | null) {
  switch (value) {
    case 'systemError':
      return 'error'
    case 'active':
    case 'idle':
    case 'archived':
    case 'closed':
    case 'compacted':
    case 'error':
      return value
    default:
      return 'active'
  }
}

function turnPlanPayload(params: unknown) {
  const record = asRecord(params)
  const rawPlan = Array.isArray(record.plan) ? record.plan : []
  const plan = rawPlan.map(runtimePlanStep).filter(isPresent)

  return {
    explanation: stringField(record, 'explanation'),
    plan,
  }
}

function runtimePlanStep(value: unknown) {
  const record = asRecord(value)
  const step = stringField(record, 'step')
  const status = runtimePlanStepStatus(stringField(record, 'status'))
  if (!step || !status) return null

  return { status, step }
}

function runtimePlanStepStatus(value: string | null) {
  if (value === 'pending' || value === 'inProgress' || value === 'completed') return value

  return null
}

function codexHookIdentity(run: CodexHookRunSummary) {
  return {
    hookEvent: run.eventName,
    hookId: run.id,
    hookName: path.basename(run.sourcePath) || run.handlerType,
  }
}

function codexHookOutcome(status: CodexHookRunSummary['status']): ProviderHookOutcome {
  if (status === 'blocked') return 'blocked'
  if (status === 'failed') return 'error'
  if (status === 'stopped') return 'cancelled'

  return 'success'
}

function realtimeEventType(method: string): ProviderRuntimeEvent['type'] {
  switch (method) {
    case 'thread/realtime/started':
      return 'conversation.realtime.started'
    case 'thread/realtime/itemAdded':
      return 'conversation.realtime.item-added'
    case 'thread/realtime/outputAudio/delta':
      return 'conversation.realtime.audio.delta'
    case 'thread/realtime/error':
      return 'conversation.realtime.error'
    case 'thread/realtime/closed':
      return 'conversation.realtime.closed'
    default:
      return 'conversation.realtime.error'
  }
}

function realtimePayload(method: string, params: unknown) {
  const record = asRecord(params)
  switch (method) {
    case 'thread/realtime/started':
      return { realtimeSessionId: stringField(record, 'realtimeSessionId') ?? undefined }
    case 'thread/realtime/itemAdded':
      return { item: record.item ?? params }
    case 'thread/realtime/outputAudio/delta':
      return { audio: record.audio ?? record.delta ?? params }
    case 'thread/realtime/closed':
      return { reason: stringField(record, 'reason') ?? undefined }
    default:
      return { message: stringField(record, 'message') ?? 'Realtime error' }
  }
}

export function rawNotification(method: string, payload: unknown) {
  return {
    method,
    payload,
    source: 'codex.app-server.notification' as const,
  }
}
