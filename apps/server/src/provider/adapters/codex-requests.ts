import type { CodexAppServerRpcClient } from './codex-rpc'
import { recordChatPipelineWarning } from '../../observability/chat-pipeline'
import { requestGone } from '../structured-errors'
import type { ProviderApprovalResponseInput, ProviderUserInputResponseInput } from '../types'
import { rawNotification } from './codex-notifications'
import type { JsonRpcId, JsonRpcMessage } from './codex-rpc'
import { type ApprovalOffer, offeredOptions, offeredResponse } from './utils/approval-offers'
import { codexAsyncQuestions } from './utils/codex-async-questions'
import { notificationThreadId, notificationTurnId } from './utils/codex-child-notifications'
import { codexCommandApprovalOffers } from './utils/codex-command-approval'
import { parseCodexElicitation } from './utils/codex-elicitation'
import { codexUserInputAnswers } from './utils/codex-user-input'
import { asRecord, stringField } from './utils/records'
import { runtimeEventId } from './utils/runtime-ids'
import {
  type ApprovalRequestId,
  approvalRequestIdSchema,
  type ChatAgent,
  DEFAULT_APPROVAL_OPTIONS,
  DEFAULT_CODEX_PROVIDER_SETTINGS,
  providerApprovalDecisionSchema,
  type TurnId,
} from '@workspace/contracts'
import * as v from 'valibot'

import type { ProviderRuntimeEventPayload, ProviderRuntimeStartInput } from '../types'

type RequestScope = Pick<
  ProviderRuntimeStartInput,
  'providerInstanceId' | 'runtimeMode' | 'sessionId'
> & {
  providerBindingHandle: string
}

export class CodexRequests {
  private readonly client: Pick<CodexAppServerRpcClient, 'respondError' | 'respondSuccess'>
  private readonly scope: RequestScope
  private readonly emit: (event: ProviderRuntimeEventPayload) => void
  private readonly owner: (params: unknown) => { agent?: ChatAgent; turnId?: TurnId }

  constructor(
    client: Pick<CodexAppServerRpcClient, 'respondError' | 'respondSuccess'>,
    scope: RequestScope,
    emit: (event: ProviderRuntimeEventPayload) => void,
    owner: (params: unknown) => { agent?: ChatAgent; turnId?: TurnId },
  ) {
    this.client = client
    this.scope = scope
    this.emit = emit
    this.owner = owner
  }

  hasPending() {
    return this.pendingApprovals.size > 0 || this.pendingUserInputs.size > 0
  }

  async respondApproval(input: ProviderApprovalResponseInput) {
    const pending = this.pendingApprovals.get(input.requestId)
    if (!pending) throw requestGone('approval', input.requestId)

    const decision = v.parse(providerApprovalDecisionSchema, input.decision)
    const response = offeredResponse(pending.offers, decision, input.requestId)
    this.pendingApprovals.delete(input.requestId)
    this.client.respondSuccess(pending.id, response)
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-request-resolved'),
      agent: pending.agent,
      providerRefs: {
        providerThreadId: pending.providerThreadId,
        providerTurnId: pending.providerTurnId,
      },
      payload: {
        decision: input.decision,
        requestType: pending.requestType,
        resolution: { decision: input.decision },
      },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.scope.providerInstanceId,
      providerBindingHandle: this.scope.providerBindingHandle,
      requestId: input.requestId,
      runtimeMode: this.scope.runtimeMode,
      sessionId: this.scope.sessionId,
      turnId: pending.turnId,
      type: 'request.resolved',
    })
  }

  async respondUserInput(input: ProviderUserInputResponseInput) {
    const pending = this.pendingUserInputs.get(input.requestId)
    if (!pending) throw requestGone('user-input', input.requestId)

    const answers = codexUserInputAnswers(input.answers)
    this.pendingUserInputs.delete(input.requestId)
    this.client.respondSuccess(pending.id, { answers })
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-user-input-resolved'),
      agent: pending.agent,
      providerRefs: {
        providerThreadId: pending.providerThreadId,
        providerTurnId: pending.providerTurnId,
      },
      payload: { answers: input.answers },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.scope.providerInstanceId,
      providerBindingHandle: this.scope.providerBindingHandle,
      requestId: input.requestId,
      runtimeMode: this.scope.runtimeMode,
      sessionId: this.scope.sessionId,
      turnId: pending.turnId,
      type: 'user-input.resolved',
    })
  }

  async handleServerRequest(message: JsonRpcMessage) {
    if (!message.method || message.id === undefined) return
    if (this.handleApprovalRequest(message)) return
    if (this.handleUserInputRequest(message)) return

    this.client.respondError(message.id, -32601, `Unsupported Codex request: ${message.method}`)
  }

  handleServerRequestResolvedNotification(params: unknown) {
    const record = asRecord(params)
    const nativeId = String(record.requestId ?? '')
    const approval = Array.from(this.pendingApprovals).find(
      ([, pending]) => String(pending.id) === nativeId,
    )
    if (approval) {
      const [requestId, pending] = approval
      this.pendingApprovals.delete(requestId)
      this.emitRequestResolution(requestId, pending, params)
      return true
    }
    const userInput = Array.from(this.pendingUserInputs).find(
      ([, pending]) => String(pending.id) === nativeId,
    )
    if (!userInput) return true
    const [requestId, pending] = userInput
    this.pendingUserInputs.delete(requestId)
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-user-input-resolved'),
      ...this.requestResolutionContext(requestId, pending, params),
      type: 'user-input.resolved',
      payload: { answers: {} },
    })
    return true
  }

  handleAsyncQuestions(params: unknown) {
    const request = codexAsyncQuestions(asRecord(params).item)
    if (!request) return false
    const owner = this.owner(params)
    const requestId = `codex-async:${this.scope.sessionId}:${request.itemId}`
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: requestId,
      requestId,
      itemId: request.itemId,
      agent: owner.agent,
      turnId: owner.turnId,
      providerRefs: {
        providerThreadId: notificationThreadId(params),
        providerTurnId: notificationTurnId(params),
        providerItemId: request.itemId,
      },
      payload: { responseMode: 'message', questions: request.questions },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.scope.providerInstanceId,
      providerBindingHandle: this.scope.providerBindingHandle,
      runtimeMode: this.scope.runtimeMode,
      sessionId: this.scope.sessionId,
      type: 'user-input.requested',
    })
    return true
  }
  private readonly pendingApprovals = new Map<ApprovalRequestId, PendingCodexApproval>()
  private readonly pendingUserInputs = new Map<ApprovalRequestId, PendingCodexUserInput>()

  private handleApprovalRequest(message: JsonRpcMessage) {
    const method = message.method
    if (!method) return false

    const approval = pendingApprovalKind(method, message.params)
    if (!approval && method === 'mcpServer/elicitation/request' && message.id !== undefined) {
      const params = asRecord(message.params)
      recordChatPipelineWarning('chat.pipeline.codex_adapter.elicitation_declined', {
        mode: stringField(params, 'mode'),
        serverName: stringField(params, 'serverName'),
      })
      this.client.respondSuccess(message.id, { action: 'decline' })
      return true
    }
    if (!approval) return false
    const { requestType } = approval

    const requestId = v.parse(approvalRequestIdSchema, `codex:${crypto.randomUUID()}`)
    const params = asRecord(message.params)
    const { turnId, agent } = this.owner(params)
    const itemId = stringField(params, 'itemId') ?? stringField(params, 'approvalId') ?? undefined
    this.pendingApprovals.set(requestId, {
      id: message.id as JsonRpcId,
      ...approval,
      turnId,
      agent,
      providerThreadId: notificationThreadId(params),
      providerTurnId: notificationTurnId(params),
    })
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-request-opened'),
      agent,
      itemId,
      payload: {
        args: message.params,
        detail: approval.detail ?? approvalRequestDetail(requestType, params),
        options: offeredOptions(approval.offers),
        requestType,
      },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.scope.providerInstanceId,
      providerRefs: {
        providerItemId: itemId,
        providerThreadId: notificationThreadId(params),
        providerRequestId: stringField(params, 'approvalId') ?? String(message.id),
        providerTurnId: stringField(params, 'turnId') ?? undefined,
      },
      providerBindingHandle: this.scope.providerBindingHandle,
      raw: rawRequest(method, message.params),
      requestId,
      runtimeMode: this.scope.runtimeMode,
      sessionId: this.scope.sessionId,
      turnId,
      type: 'request.opened',
    })

    return true
  }

  private handleUserInputRequest(message: JsonRpcMessage) {
    if (message.method !== 'item/tool/requestUserInput') return false

    const requestId = v.parse(approvalRequestIdSchema, `codex:${crypto.randomUUID()}`)
    const params = asRecord(message.params)
    const { turnId, agent } = this.owner(params)
    const itemId = stringField(params, 'itemId') ?? undefined
    this.pendingUserInputs.set(requestId, {
      id: message.id as JsonRpcId,
      turnId,
      agent,
      providerThreadId: notificationThreadId(params),
      providerTurnId: notificationTurnId(params),
    })
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-user-input-requested'),
      agent,
      itemId,
      payload: { questions: userInputQuestions(params) },
      provider: DEFAULT_CODEX_PROVIDER_SETTINGS.driverKind,
      providerInstanceId: this.scope.providerInstanceId,
      providerRefs: {
        providerItemId: itemId,
        providerThreadId: notificationThreadId(params),
        providerRequestId: String(message.id),
        providerTurnId: stringField(params, 'turnId') ?? undefined,
      },
      providerBindingHandle: this.scope.providerBindingHandle,
      raw: rawRequest('item/tool/requestUserInput', message.params),
      requestId,
      runtimeMode: this.scope.runtimeMode,
      sessionId: this.scope.sessionId,
      turnId,
      type: 'user-input.requested',
    })

    return true
  }

  private emitRequestResolution(
    requestId: ApprovalRequestId,
    pending: PendingCodexApproval,
    params: unknown,
  ) {
    this.emit({
      createdAt: new Date().toISOString(),
      eventId: runtimeEventId('codex-request-resolved'),
      ...this.requestResolutionContext(requestId, pending, params),
      type: 'request.resolved',
      payload: {
        requestType: pending.requestType,
        decision: stringField(asRecord(params), 'decision') ?? undefined,
        resolution: params,
      },
    })
  }

  private requestResolutionContext(
    requestId: ApprovalRequestId,
    pending: PendingCodexUserInput,
    params: unknown,
  ) {
    return {
      agent: pending.agent,
      providerRefs: {
        providerThreadId: pending.providerThreadId,
        providerTurnId: pending.providerTurnId,
      },
      providerInstanceId: this.scope.providerInstanceId,
      providerBindingHandle: this.scope.providerBindingHandle,
      raw: rawNotification('serverRequest/resolved', params),
      requestId,
      sessionId: this.scope.sessionId,
      turnId: pending.turnId,
    }
  }
}

type PendingCodexApproval = CodexApprovalKind & {
  agent?: ChatAgent
  providerThreadId?: string
  providerTurnId?: string
  id: JsonRpcId
  turnId?: TurnId
}

type PendingCodexUserInput = {
  agent?: ChatAgent
  providerThreadId?: string
  providerTurnId?: string
  id: JsonRpcId
  turnId?: TurnId
}

function rawRequest(method: string, payload: unknown) {
  return {
    method,
    payload,
    source: 'codex.app-server.request' as const,
  }
}

type CodexApprovalRequestType =
  | 'mcp_elicitation_approval'
  | 'permissions_approval'
  | 'command_execution_approval'
  | 'apply_patch_approval'
  | 'exec_command_approval'
  | 'file_change_approval'

type CodexApprovalKind = {
  requestType: CodexApprovalRequestType
  offers: readonly ApprovalOffer<unknown>[]
  /** Set when the request carries its own prompt text. */
  detail?: string
}

const PLAIN_APPROVAL_TYPES = new Map<string, CodexApprovalRequestType>([
  ['item/fileChange/requestApproval', 'file_change_approval'],
  ['applyPatchApproval', 'apply_patch_approval'],
  ['execCommandApproval', 'exec_command_approval'],
])

function pendingApprovalKind(method: string, params: unknown): CodexApprovalKind | null {
  if (method === 'mcpServer/elicitation/request') {
    const elicitation = parseCodexElicitation(params)
    if (!elicitation) return null
    return {
      requestType: 'mcp_elicitation_approval',
      offers: elicitation.offers,
      detail: elicitation.detail,
    }
  }
  if (method === 'item/permissions/requestApproval') {
    const parsed = v.parse(v.object({ permissions: v.record(v.string(), v.unknown()) }), params)
    return { requestType: 'permissions_approval', offers: permissionOffers(parsed.permissions) }
  }
  if (method === 'item/commandExecution/requestApproval')
    return { requestType: 'command_execution_approval', offers: codexCommandApprovalOffers(params) }
  const requestType = PLAIN_APPROVAL_TYPES.get(method)
  if (!requestType) return null

  return {
    requestType,
    offers: DEFAULT_APPROVAL_OPTIONS.map((option) => ({
      option,
      response: { decision: option.decision },
    })),
  }
}

function permissionOffers(permissions: Record<string, unknown>) {
  return DEFAULT_APPROVAL_OPTIONS.map((option) => {
    if (option.decision === 'acceptForSession')
      return { option, response: { permissions, scope: 'session' } }
    if (option.decision === 'accept') return { option, response: { permissions } }
    return { option, response: { permissions: {} } }
  })
}

function approvalRequestDetail(
  requestType: PendingCodexApproval['requestType'],
  params: Record<string, unknown>,
) {
  return (
    stringField(params, 'command') ??
    stringField(params, 'summary') ??
    stringField(params, 'reason') ??
    requestType
  )
}

function userInputQuestions(params: Record<string, unknown>) {
  const questions = params.questions
  if (Array.isArray(questions)) return questions

  return []
}
