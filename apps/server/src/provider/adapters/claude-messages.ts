import {
  recordChatPipelineInfo,
  recordChatPipelineWarning,
} from '../../observability/chat-pipeline'
import type { ProviderHookOutcome, ProviderRuntimeEvent } from '../types'
import { asRecord, numberField, stringField } from './utils/records'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

import type { SessionId } from '@workspace/contracts'

export type EmitClaudeNotification = <Type extends ProviderRuntimeEvent['type']>(
  type: Type,
  payload: ClaudeRuntimeEventPayload<Type>,
  message: SDKMessage,
  options?: { itemId?: string },
) => void

export class ClaudeMessages {
  private readonly sessionId: SessionId
  private readonly emitRuntimeNotification: EmitClaudeNotification
  private readonly hasActiveTurn: () => boolean
  private readonly reasoningScope: () => string
  private readonly onTaskNotification: () => void

  constructor(
    sessionId: SessionId,
    emitRuntimeNotification: EmitClaudeNotification,
    hasActiveTurn: () => boolean,
    reasoningScope: () => string,
    onTaskNotification: () => void,
  ) {
    this.sessionId = sessionId
    this.emitRuntimeNotification = emitRuntimeNotification
    this.hasActiveTurn = hasActiveTurn
    this.reasoningScope = reasoningScope
    this.onTaskNotification = onTaskNotification
  }

  clearTurnTools() {
    this.inFlightTools.clear()
  }

  private readonly taskTypes = new Map<string, string>()
  private readonly inFlightTools = new Map<string, InFlightClaudeTool>()

  /**
   * `system` is a 28-subtype envelope, and a bare session start already emits
   * `hook_started`/`hook_response` several times before any model output. Every
   * subtype therefore lands on a real runtime event or is dropped on purpose:
   * the old catch-all turned that routine traffic into user-visible warning rows.
   */
  handleSystemMessage(message: Exclude<ClaudeSystemMessage, { subtype: 'init' }>) {
    switch (message.subtype) {
      case 'status':
        this.emitSessionState(message, claudeStatusState(message.status), {
          reason: `status:${message.status ?? 'active'}`,
        })
        return
      case 'session_state_changed':
        // The CLI's own turn-over signal, which is authoritative over ours.
        this.emitSessionState(message, claudeSessionState(message.state), {
          reason: `session_state:${message.state}`,
        })
        return
      // Transport-level retry heartbeat. A single 502 storm emits a dozen of
      // these; as warning rows they buried the work log, and the terminal
      // `result` reports the real failure anyway. Keep the session visibly alive
      // instead.
      case 'api_retry':
        this.emitSessionState(message, 'running', {
          reason: `api_retry:${message.attempt}/${message.max_retries}`,
        })
        return
      case 'control_request_progress':
        this.emitSessionState(message, 'running', {
          reason: `control_request:${message.status}`,
        })
        return
      case 'worker_shutting_down':
        this.emitRuntimeNotification(
          'runtime.exited',
          { exitKind: 'graceful', reason: message.reason, recoverable: true },
          message,
        )
        return
      case 'compact_boundary':
        this.emitRuntimeNotification(
          'conversation.state.changed',
          { detail: message, state: 'compacted' },
          message,
        )
        return
      case 'hook_started':
        this.emitRuntimeNotification(
          'hook.started',
          {
            hookEvent: message.hook_event,
            hookId: message.hook_id,
            hookName: message.hook_name,
          },
          message,
        )
        return
      case 'hook_progress':
        this.emitRuntimeNotification(
          'hook.progress',
          {
            hookId: message.hook_id,
            output: message.output,
            stderr: message.stderr,
            stdout: message.stdout,
          },
          message,
        )
        return
      case 'hook_response':
        this.emitRuntimeNotification(
          'hook.completed',
          {
            exitCode: message.exit_code,
            hookEvent: message.hook_event,
            hookId: message.hook_id,
            hookName: message.hook_name,
            outcome: claudeHookOutcome(message),
            output: message.output,
            stderr: message.stderr,
            stdout: message.stdout,
          },
          message,
        )
        return
      case 'task_started':
        this.rememberTaskType(message.task_id, message.task_type ?? message.subagent_type)
        this.emitRuntimeNotification(
          'task.started',
          {
            description: message.description,
            taskId: message.task_id,
            taskType: message.task_type ?? message.subagent_type,
          },
          message,
        )
        return
      case 'task_progress':
        this.emitRuntimeNotification(
          'task.progress',
          {
            description: message.description,
            lastToolName: message.last_tool_name,
            summary: message.summary,
            taskId: message.task_id,
            taskType: this.taskTypes.get(message.task_id),
            usage: message.usage,
          },
          message,
        )
        return
      case 'task_updated':
        this.handleTaskUpdated(message)
        return
      case 'task_notification':
        // With no turn running, the harness is about to start one to read this; with the owner's
        // prompt still queued, that turn runs first and its result is not the owner's.
        this.onTaskNotification()
        this.emitRuntimeNotification(
          'task.completed',
          {
            status: message.status,
            summary: message.summary,
            taskId: message.task_id,
            taskType: this.taskTypes.get(message.task_id),
            usage: message.usage,
          },
          message,
        )
        this.taskTypes.delete(message.task_id)
        return
      case 'files_persisted':
        this.emitRuntimeNotification(
          'files.persisted',
          {
            failed: message.failed.map((entry) => ({
              error: entry.error,
              filename: entry.filename,
            })),
            files: message.files.map((file) => ({
              fileId: file.file_id,
              filename: file.filename,
            })),
          },
          message,
        )
        return
      case 'permission_denied':
        this.handlePermissionDenied(message)
        return
      // A refusal that swapped models is a reroute, exactly like codex's
      // `model/rerouted` — not a failure the user has to read about.
      case 'model_refusal_fallback':
        this.emitRuntimeNotification(
          'model.rerouted',
          {
            fromModel: message.original_model,
            reason: `refusal:${message.api_refusal_category ?? message.trigger}`,
            toModel: message.fallback_model,
          },
          message,
        )
        return
      // Nothing caught the refusal, so the user is the one who has to act on it
      // (rephrase, or pick another model). That earns a real warning row.
      case 'model_refusal_no_fallback':
        this.emitUserFacingWarning(message, message.content)
        return
      case 'mirror_error':
        this.emitRuntimeNotification(
          'runtime.error',
          {
            class: 'provider_mirror_error',
            detail: message.key,
            message: `Claude workspace mirror error: ${message.error}`,
          },
          message,
        )
        return
      case 'notification':
        this.handleNotification(message)
        return
      case 'informational':
        this.handleInformational(message)
        return
      case 'thinking_tokens':
        this.dropMessage(message, 'thinking estimates are not session token usage')
        return
      case 'background_tasks_changed':
        // Ambient tasks are watchers the SDK says to keep out of activity indicators.
        this.emitRuntimeNotification(
          'tasks.roster',
          {
            tasks: message.tasks
              .filter((task) => !task.ambient)
              .map((task) => ({
                description: task.description,
                taskId: task.task_id,
                taskType: task.task_type,
              })),
          },
          message,
        )
        return
      case 'commands_changed':
        this.dropMessage(message, 'no slash-command surface')
        return
      case 'local_command_output':
        this.dropMessage(message, 'no slash-command output surface')
        return
      case 'memory_recall':
        this.dropMessage(message, 'no memory surface')
        return
      case 'elicitation_complete':
        this.dropMessage(message, 'resolves an elicitation we never opened')
        return
      case 'plugin_install':
        this.dropMessage(message, `plugin install ${message.status}`)
        return
      default:
        message satisfies never
        this.recordUnmappedMessage(message)
    }
  }

  /**
   * The CLI patches a task in place. A terminal patch closes the task; every
   * other patch (pending/running/paused/backgrounded, a description or error
   * edit) is progress, which is the only other task event our union carries.
   */
  private rememberTaskType(taskId: string, taskType: string | undefined) {
    if (taskType) this.taskTypes.set(taskId, taskType)
  }

  private handleTaskUpdated(message: ClaudeSystemMessageOf<'task_updated'>) {
    const patch = message.patch
    const terminal = claudeTerminalTaskStatus(patch.status)
    if (terminal) {
      this.emitRuntimeNotification(
        'task.completed',
        {
          status: terminal,
          summary: patch.error ?? patch.description,
          taskId: message.task_id,
          taskType: this.taskTypes.get(message.task_id),
        },
        message,
      )
      this.taskTypes.delete(message.task_id)
      return
    }

    this.emitRuntimeNotification(
      'task.progress',
      {
        description: patch.description ?? `Task ${patch.status ?? 'updated'}`,
        taskId: message.task_id,
        taskType: this.taskTypes.get(message.task_id),
        status: patch.status,
      },
      message,
    )
  }

  /**
   * A denial the user was never prompted for — a permission rule, the mode, or
   * the classifier decided it. The tool item is already open from the
   * assistant's `tool_use` block, so it closes as `declined` rather than opening
   * an approval request nobody asked for.
   */
  private handlePermissionDenied(message: ClaudeSystemMessageOf<'permission_denied'>) {
    const itemType = claudeItemType(message.tool_name)
    const tool = this.inFlightTools.get(message.tool_use_id)
    this.inFlightTools.delete(message.tool_use_id)
    this.taskTypes.delete(message.tool_use_id)
    this.emitRuntimeNotification(
      'item.completed',
      {
        detail: message.message,
        itemType: tool?.itemType ?? itemType,
        status: 'declined',
        title: tool?.title ?? claudeToolTitle(itemType),
      },
      message,
      { itemId: message.tool_use_id },
    )
  }

  /** CLI-authored notice. Only the loud ones earn a row; the rest is chatter. */
  private handleNotification(message: ClaudeSystemMessageOf<'notification'>) {
    if (message.priority !== 'high' && message.priority !== 'immediate') {
      this.dropMessage(message, `notification priority ${message.priority}`)
      return
    }

    this.emitUserFacingWarning(message, message.text)
  }

  /**
   * `info`/`notice`/`suggestion` are transcript decoration in the CLI's own UI.
   * Only `warning` is something the user is expected to act on.
   */
  private handleInformational(message: ClaudeSystemMessageOf<'informational'>) {
    if (message.level !== 'warning') {
      this.dropMessage(message, `informational level ${message.level}`)
      return
    }

    this.emitUserFacingWarning(message, message.content)
  }

  private emitSessionState(
    message: ClaudeSystemMessage,
    state: 'ready' | 'running' | 'waiting',
    options: { reason: string },
  ) {
    this.emitRuntimeNotification(
      'runtime.state.changed',
      { detail: message, reason: options.reason, state },
      message,
    )
  }

  /** A warning the USER can act on, carrying the raw message for debugging. */
  private emitUserFacingWarning(message: SDKMessage, text: string) {
    this.emitRuntimeNotification('runtime.warning', { detail: message, message: text }, message)
  }

  /**
   * A message we understand but have no surface for. Dropping it is OUR mapping
   * decision, not something the user can act on, so it stays in `logs/*.jsonl`
   * and never becomes a work-log row.
   */
  dropMessage(message: SDKMessage, reason: string) {
    recordChatPipelineInfo('chat.pipeline.claude_session.message.dropped', {
      messageType: message.type,
      reason,
      subtype: claudeMessageSubtype(message),
      sessionId: this.sessionId,
    })
  }

  /**
   * A message the SDK grew that this adapter has not mapped yet — again a gap
   * on our side, so it is logged loudly enough to find and fix (type, subtype,
   * field names, and the raw payload) without painting a warning row.
   */
  recordUnmappedMessage(message: SDKMessage) {
    const record = asRecord(message)
    recordChatPipelineWarning('chat.pipeline.claude_session.message.unmapped', {
      fields: Object.keys(record),
      messageType: stringField(record, 'type'),
      payload: message,
      subtype: stringField(record, 'subtype'),
      sessionId: this.sessionId,
    })
  }

  handleStreamEvent(message: Extract<SDKMessage, { type: 'stream_event' }>) {
    // Subagent narration must not be written into the parent transcript.
    if (message.parent_tool_use_id) return
    if (!this.hasActiveTurn()) return

    const event = asRecord(message.event)
    if (stringField(event, 'type') !== 'content_block_delta') return

    const delta = asRecord(event.delta)
    const deltaType = stringField(delta, 'type') ?? ''
    const text = stringField(delta, 'text') ?? stringField(delta, 'thinking')
    if (!text) return

    this.emitRuntimeNotification(
      'content.delta',
      {
        contentIndex: numberField(event, 'index') ?? undefined,
        delta: text,
        streamKind: claudeStreamKind(deltaType),
      },
      message,
    )
  }

  handleAssistantMessage(message: Extract<SDKMessage, { type: 'assistant' }>) {
    if (message.parent_tool_use_id) return

    const content = message.message.content
    if (!Array.isArray(content)) return

    for (const block of content) {
      this.handleAssistantBlock(asRecord(block), message)
    }
  }

  private handleAssistantBlock(block: Record<string, unknown>, message: SDKMessage) {
    const blockType = stringField(block, 'type')
    if (blockType === 'text') {
      this.emitAssistantText(stringField(block, 'text') ?? '', message)
      return
    }
    if (blockType === 'thinking') {
      this.emitThinkingProgress(stringField(block, 'thinking') ?? '', message)
      return
    }
    if (blockType === 'tool_use') {
      this.handleToolUseBlock(block, message)
    }
  }

  private emitAssistantText(text: string, message: SDKMessage) {
    if (text.length === 0) return

    this.emitRuntimeNotification(
      'item.completed',
      {
        detail: text,
        itemType: 'assistant_message',
        status: 'completed',
        title: 'Assistant message',
      },
      message,
    )
  }

  private emitThinkingProgress(thinking: string, message: SDKMessage) {
    const summary = thinking.trim()
    if (summary.length === 0) return

    this.emitRuntimeNotification(
      'task.progress',
      {
        description: summary,
        summary,
        taskId: `reasoning:${this.reasoningScope()}`,
      },
      message,
    )
  }

  private handleToolUseBlock(block: Record<string, unknown>, message: SDKMessage) {
    const toolUseId = stringField(block, 'id')
    const toolName = stringField(block, 'name')
    if (!toolUseId || !toolName) return

    const toolInput = asRecord(block.input)
    const plan = claudePlanSteps(toolName, toolInput)
    if (plan) {
      this.emitRuntimeNotification('turn.plan.updated', { explanation: null, plan }, message)
      return
    }

    const itemType = claudeItemType(toolName)
    const title = claudeToolTitle(itemType)
    this.inFlightTools.set(toolUseId, { itemType, title, toolName })
    this.emitRuntimeNotification(
      'item.started',
      {
        data: block,
        detail: claudeToolSummary(toolName, toolInput),
        itemType,
        status: 'inProgress',
        title,
      },
      message,
      { itemId: toolUseId },
    )
    if (!isClaudeTaskTool(toolName)) return
    this.rememberTaskType(toolUseId, toolName)

    this.emitRuntimeNotification(
      'task.started',
      {
        description: claudeToolSummary(toolName, toolInput),
        taskId: toolUseId,
        taskType: toolName,
      },
      message,
      { itemId: toolUseId },
    )
  }

  handleUserMessage(message: Extract<SDKMessage, { type: 'user' }>) {
    const content = message.message.content
    if (!Array.isArray(content)) return

    for (const entry of content) {
      const block = asRecord(entry)
      if (stringField(block, 'type') !== 'tool_result') continue

      this.emitToolResult(block, message)
    }
  }

  private emitToolResult(block: Record<string, unknown>, message: SDKMessage) {
    const toolUseId = stringField(block, 'tool_use_id')
    if (!toolUseId) return

    const tool = this.inFlightTools.get(toolUseId)
    this.inFlightTools.delete(toolUseId)
    this.taskTypes.delete(toolUseId)
    this.emitRuntimeNotification(
      'item.completed',
      {
        data: block,
        detail: claudeToolResultText(block.content),
        itemType: tool?.itemType ?? 'dynamic_tool_call',
        status: block.is_error === true ? 'failed' : 'completed',
        title: tool?.title ?? 'Tool call',
      },
      message,
      { itemId: toolUseId },
    )
  }
}

type InFlightClaudeTool = {
  itemType: string
  title: string
  toolName: string
}

type ClaudeSystemMessage = Extract<SDKMessage, { type: 'system' }>

export type ClaudeSystemMessageOf<Subtype extends ClaudeSystemMessage['subtype']> = Extract<
  ClaudeSystemMessage,
  { subtype: Subtype }
>

/** `never` for the few event members that carry no payload — they use `emit`. */
export type ClaudeRuntimeEventPayload<Type extends ProviderRuntimeEvent['type']> = Extract<
  ProviderRuntimeEvent,
  { payload: unknown; type: Type }
>['payload']

function claudeStreamKind(deltaType: string) {
  return deltaType.includes('thinking') ? ('reasoning_text' as const) : ('assistant_text' as const)
}

/** The SDK's native tool names. A user's MCP tool is `mcp__server__tool`, whatever its display name. */
const CLAUDE_NATIVE_ITEM_TYPES: Readonly<Record<string, string>> = {
  Agent: 'unknown',
  Bash: 'command_execution',
  Edit: 'file_change',
  MultiEdit: 'file_change',
  NotebookEdit: 'file_change',
  PowerShell: 'command_execution',
  Read: 'image_view',
  Task: 'unknown',
  WebFetch: 'web_search',
  WebSearch: 'web_search',
  Write: 'file_change',
}

export function claudeItemType(toolName: string) {
  if (toolName.startsWith('mcp__')) return 'mcp_tool_call'

  return CLAUDE_NATIVE_ITEM_TYPES[toolName] ?? 'dynamic_tool_call'
}

function claudeToolTitle(itemType: string) {
  if (itemType === 'command_execution') return 'Command run'
  if (itemType === 'file_change') return 'File change'
  if (itemType === 'mcp_tool_call') return 'MCP tool call'
  if (itemType === 'web_search') return 'Web search'
  if (itemType === 'image_view') return 'File read'

  return 'Tool call'
}

function isClaudeTaskTool(toolName: string) {
  return toolName === 'Task' || toolName === 'Agent'
}

export function claudeToolSummary(toolName: string, toolInput: Record<string, unknown>) {
  const command = stringField(toolInput, 'command') ?? stringField(toolInput, 'cmd')
  if (command) return `${toolName}: ${command.slice(0, 400)}`

  const description =
    stringField(toolInput, 'description') ?? stringField(toolInput, 'file_path') ?? null
  if (description) return `${toolName}: ${description.slice(0, 400)}`

  return toolName
}

/** TodoWrite is Claude's plan surface; it becomes `turn.plan.updated`, not an item. */
function claudePlanSteps(toolName: string, toolInput: Record<string, unknown>) {
  if (toolName.toLowerCase() !== 'todowrite') return null

  const todos = toolInput.todos
  if (!Array.isArray(todos) || todos.length === 0) return null

  return todos.map((todo) => {
    const record = asRecord(todo)
    return {
      status: claudePlanStepStatus(stringField(record, 'status')),
      step: stringField(record, 'content') ?? 'Task',
    }
  })
}

function claudePlanStepStatus(value: string | null) {
  if (value === 'completed') return 'completed' as const
  if (value === 'in_progress') return 'inProgress' as const

  return 'pending' as const
}

function claudeToolResultText(value: unknown) {
  if (typeof value === 'string') return value.slice(0, 4000)
  if (!Array.isArray(value)) return undefined

  const text = value
    .map((entry) => stringField(asRecord(entry), 'text') ?? '')
    .filter(Boolean)
    .join('\n')

  return text.length > 0 ? text.slice(0, 4000) : undefined
}

function claudeMessageSubtype(message: SDKMessage) {
  return stringField(asRecord(message), 'subtype')
}

/** `compacting` is the CLI working with the turn parked, which is `waiting`. */
function claudeStatusState(status: 'compacting' | 'requesting' | null) {
  return status === 'compacting' ? ('waiting' as const) : ('running' as const)
}

function claudeSessionState(state: 'idle' | 'running' | 'requires_action') {
  if (state === 'running') return 'running' as const
  if (state === 'requires_action') return 'waiting' as const

  return 'ready' as const
}

/** Only these three patch statuses close a task; the rest are still in flight. */
function claudeTerminalTaskStatus(status: string | undefined) {
  if (status === 'completed') return 'completed' as const
  if (status === 'failed') return 'failed' as const
  if (status === 'killed') return 'stopped' as const

  return null
}

/** Exit code 2 is Claude Code's documented "block this action" signal. */
function claudeHookOutcome(message: { exit_code?: number; outcome: ProviderHookOutcome }) {
  if (message.outcome === 'error' && message.exit_code === 2) return 'blocked'

  return message.outcome
}
