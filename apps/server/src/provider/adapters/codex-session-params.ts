import type {
  PlatformMcpBinding,
  ProviderForkStart,
  ProviderRuntimeStartInput,
  ProviderTurnInput,
} from '../types'
import { codexMcpConfig } from './codex-mcp'
import type { CodexClientRequestParamsByMethod } from './codex-protocol'
import { type CodexAppServerRpcClient, REQUEST_TIMEOUT_MS } from './codex-rpc'
import { normalizeCodexModel } from './utils/codex-models'
import { codexSessionResumeSchema } from './utils/codex-session'
import { type ModelOptions, modelOptionValue } from './utils/model-options'
import { asRecord, stringField } from './utils/records'
import type { InteractionMode, RuntimeMode } from '@workspace/contracts'
import * as v from 'valibot'

export type CodexModelOptions = {
  effort?: CodexReasoningEffort
  serviceTier?: NonNullable<CodexClientRequestParamsByMethod['turn/start']['serviceTier']>
}

type CodexReasoningEffort = NonNullable<CodexClientRequestParamsByMethod['turn/start']['effort']>

type CodexCollaborationMode = NonNullable<
  CodexClientRequestParamsByMethod['turn/start']['collaborationMode']
>

type CodexTurnInputItem = CodexClientRequestParamsByMethod['turn/start']['input'][number]

export async function openCodexSession(
  client: CodexAppServerRpcClient,
  input: {
    cwd: string
    ephemeral: boolean
    fork?: ProviderForkStart
    mcpOff: readonly string[]
    model: string
    modelOptions: CodexModelOptions
    platformMcp?: PlatformMcpBinding
    providerResumeCursor?: unknown | null
    runtimeMode: RuntimeMode
  },
) {
  if (input.fork) return forkCodexConversation(client, { ...input, fork: input.fork })
  const resumeSessionId =
    typeof input.providerResumeCursor === 'string' ? input.providerResumeCursor : null
  if (!resumeSessionId) return client.request('thread/start', threadStartParams(input))

  return client.requestRaw(
    'thread/resume',
    {
      ...threadResumeParams(input),
      threadId: resumeSessionId,
      excludeTurns: true,
    },
    REQUEST_TIMEOUT_MS,
    (response) => v.parse(codexSessionResumeSchema, response),
  )
}

/** A thread that never ran here was discovered, and a discovered session's id is its thread id. */
async function forkCodexConversation(
  client: CodexAppServerRpcClient,
  input: Parameters<typeof threadResumeParams>[0] & { fork: ProviderForkStart },
) {
  return client.request('thread/fork', {
    ...threadResumeParams(input),
    excludeTurns: true,
    lastTurnId: input.fork.boundaryId,
    threadId: input.fork.conversationId,
  })
}

function threadStartParams(input: {
  cwd: string
  ephemeral: boolean
  mcpOff: readonly string[]
  model: string
  modelOptions: CodexModelOptions
  platformMcp?: PlatformMcpBinding
  runtimeMode: RuntimeMode
}): CodexClientRequestParamsByMethod['thread/start'] {
  const runtime = runtimeModeToSessionConfig(input.runtimeMode)

  return {
    approvalPolicy: runtime.approvalPolicy,
    approvalsReviewer: runtime.approvalsReviewer,
    ...codexMcpConfig(input.platformMcp, input.mcpOff),
    cwd: input.cwd,
    ...(input.ephemeral ? { ephemeral: true } : {}),
    experimentalRawEvents: true,
    model: input.model,
    persistExtendedHistory: !input.ephemeral,
    sandbox: runtime.sandbox,
    ...(input.modelOptions.serviceTier ? { serviceTier: input.modelOptions.serviceTier } : {}),
  } as CodexClientRequestParamsByMethod['thread/start']
}

function threadResumeParams(input: {
  cwd: string
  mcpOff: readonly string[]
  model: string
  modelOptions: CodexModelOptions
  platformMcp?: PlatformMcpBinding
  runtimeMode: RuntimeMode
}) {
  const runtime = runtimeModeToSessionConfig(input.runtimeMode)

  return {
    approvalsReviewer: runtime.approvalsReviewer,
    ...codexMcpConfig(input.platformMcp, input.mcpOff),
    cwd: input.cwd,
    model: input.model,
    sandbox: runtime.sandbox,
    ...(input.modelOptions.serviceTier ? { serviceTier: input.modelOptions.serviceTier } : {}),
  }
}

export function turnStartParams(
  threadId: string,
  interactionMode: InteractionMode,
  input: ProviderTurnInput,
): CodexClientRequestParamsByMethod['turn/start'] {
  const runtime = runtimeModeToSessionConfig(input.runtimeMode)
  const modelOptions = codexModelOptions(input)
  const model = normalizeCodexModel(input.modelSelection.model)

  return {
    approvalPolicy: runtime.approvalPolicy,
    approvalsReviewer: runtime.approvalsReviewer,
    // The live session owns the mode, not the turn: `ensureRuntimeSession` has
    // already reconciled a mid-thread switch against the running app-server.
    collaborationMode: codexCollaborationMode({
      interactionMode,
      model,
      ...(modelOptions.effort ? { effort: modelOptions.effort } : {}),
    }),
    input: codexTurnInput(input),
    model,
    sandboxPolicy: runtime.sandboxPolicy,
    ...(modelOptions.effort ? { effort: modelOptions.effort } : {}),
    ...(modelOptions.serviceTier ? { serviceTier: modelOptions.serviceTier } : {}),
    ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
    threadId,
  } as CodexClientRequestParamsByMethod['turn/start']
}

/** Send the mode every turn so switching modes also replaces the active instructions. */
function codexCollaborationMode(input: {
  effort?: CodexReasoningEffort
  interactionMode: InteractionMode
  model: string
}): CodexCollaborationMode {
  return {
    mode: input.interactionMode,
    settings: {
      // Null selects Codex's built-in mode instructions, including its proposed-plan format.
      developer_instructions: null,
      model: input.model,
      // Omitted when unselected, so Codex keeps the model's own default effort
      // instead of being pinned to whatever this process would guess.
      ...(input.effort ? { reasoning_effort: input.effort } : {}),
    },
  }
}

export function codexTurnInput(
  input: Pick<ProviderTurnInput, 'messageText' | 'attachments'>,
): CodexTurnInputItem[] {
  const items: CodexTurnInputItem[] = []
  if (input.messageText.length > 0 || input.attachments.length === 0) {
    items.push(codexTextInput(input))
  }

  for (const attachment of input.attachments) {
    const image = codexImageInput(attachment)
    if (image) items.push(image)
  }

  return items.length > 0 ? items : [codexTextInput(input)]
}

function codexTextInput(
  input: Pick<ProviderTurnInput, 'messageText' | 'attachments'>,
): CodexTurnInputItem {
  return {
    text: input.messageText,
    text_elements: [],
    type: 'text',
  }
}

function codexImageInput(value: unknown): CodexTurnInputItem | null {
  const attachment = asRecord(value)
  if (stringField(attachment, 'type') === 'file') {
    const localPath = stringField(attachment, 'localPath')
    return localPath
      ? {
          type: 'text',
          text: `Attached file ${JSON.stringify(stringField(attachment, 'name'))}: ${JSON.stringify(localPath)}`,
          text_elements: [],
        }
      : null
  }
  if (stringField(attachment, 'type') !== 'image') return null

  const url = stringField(attachment, 'dataUrl') ?? stringField(attachment, 'url')
  if (url) return { type: 'image', url }
  const localPath = stringField(attachment, 'localPath')
  return localPath ? { type: 'localImage', path: localPath } : null
}

export function codexModelOptions(
  input: ProviderTurnInput | ProviderRuntimeStartInput,
): CodexModelOptions {
  if (input.modelSelection.providerInstanceId !== input.providerInstanceId) return {}

  const effort = codexReasoningEffort(input.modelSelection.options)
  const selectedTier = modelOptionValue(input.modelSelection.options, 'serviceTier')
  const serviceTier = typeof selectedTier === 'string' ? selectedTier.trim() : undefined

  return {
    ...(effort ? { effort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
  }
}

/**
 * The effort came out of the model's own `supportedReasoningEfforts`, so it is
 * relayed as-is rather than filtered against a list this process pins. Codex
 * rejects an effort it does not know, and a visible turn error beats silently
 * downgrading the user to the default.
 */
function codexReasoningEffort(options: ModelOptions): CodexReasoningEffort | undefined {
  const value = modelOptionValue(options, 'reasoningEffort')
  if (typeof value !== 'string') return undefined

  const effort = value.trim()
  return effort.length > 0 ? effort : undefined
}

/**
 * `approvalsReviewer` is always spelled out, never left to default. Codex keeps
 * whatever reviewer the thread was last configured with when the field is
 * omitted, so a runtime-mode switch would keep routing approvals the way the
 * previous mode wanted. Every mode we ship routes them to the user; Codex also
 * accepts `auto_review` and `guardian_subagent`, and a mode that wants one
 * changes this table rather than any call site.
 */
function runtimeModeToSessionConfig(runtimeMode: RuntimeMode) {
  if (runtimeMode === 'approval-required') {
    return {
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
      sandboxPolicy: { networkAccess: false, type: 'readOnly' },
    }
  }
  if (runtimeMode === 'auto-accept-edits') {
    return {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      sandboxPolicy: {
        excludeSlashTmp: false,
        excludeTmpdirEnvVar: false,
        networkAccess: true,
        type: 'workspaceWrite',
        writableRoots: [],
      },
    }
  }

  return {
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
  }
}
